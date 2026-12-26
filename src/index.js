import { randomBytes } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_BASE_URL,
  SparkRayActionError,
  createTask,
  downloadOutputs,
  normalizeBaseUrl,
  quoteTask,
  resolveOutputUrls,
  waitForTask,
} from "./client.js";
import { evaluateQuote } from "./money.js";

function readInput(env, name, fallback = "") {
  const envKey = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  const raw = env[envKey];
  return raw === undefined ? fallback : raw.trim();
}

function parseBoolean(value, fallback = false) {
  if (!value) return fallback;
  const lowered = value.toLowerCase();
  if (lowered === "true" || lowered === "1" || lowered === "yes") return true;
  if (lowered === "false" || lowered === "0" || lowered === "no") return false;
  throw new SparkRayActionError(`Expected boolean ("true" or "false"), got "${value}"`);
}

function parsePositiveNumber(value, name, { min, max }) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new SparkRayActionError(`${name} must be a number between ${min} and ${max} (got "${value}")`);
  }
  return num;
}

function parseInputJson(rawJson, prompt) {
  let payload = {};
  if (rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch (error) {
      throw new SparkRayActionError(
        `input_json must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SparkRayActionError("input_json must be a JSON object (for example: {\"aspect_ratio\":\"16:9\"})");
    }
    payload = { ...parsed };
  }
  if (prompt && payload.prompt === undefined) {
    payload.prompt = prompt;
  }
  return payload;
}

async function writeGithubOutputs(outputFile, values) {
  if (!outputFile) return;
  const delimiter = `ghadelimiter_${randomBytes(12).toString("hex")}`;
  const lines = [];
  for (const [key, value] of Object.entries(values)) {
    const str = value === undefined || value === null ? "" : String(value);
    lines.push(`${key}<<${delimiter}\n${str}\n${delimiter}\n`);
  }
  await appendFile(outputFile, lines.join(""), "utf8");
}

async function writeStepSummary(summaryFile, { model, status, taskId, estimatedCostUsd, costUsd, outputCount, localPath }) {
  if (!summaryFile) return;
  const rows = [
    "### SparkRay Media Generation",
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Model | \`${model}\` |`,
    `| Status | \`${status}\` |`,
    ...(taskId ? [`| Task ID | \`${taskId}\` |`] : []),
    `| Quoted Cost | \`$${estimatedCostUsd} USD\` |`,
    ...(costUsd ? [`| Final Cost | \`$${costUsd} USD\` |`] : []),
    ...(outputCount !== undefined ? [`| Outputs | ${outputCount} |`] : []),
    ...(localPath ? [`| Downloaded Path | \`${localPath}\` |`] : []),
    "",
  ];
  await appendFile(summaryFile, rows.join("\n"), "utf8");
}

export async function runAction(env = process.env, options = {}) {
  const log = options.log || ((msg) => process.stdout.write(`${msg}\n`));

  const apiKey = readInput(env, "api_key");
  if (!apiKey) {
    throw new SparkRayActionError("api_key is required. Pass secrets.SPARKRAY_API_KEY.");
  }
  if (env.GITHUB_ACTIONS === "true") {
    log(`::add-mask::${apiKey}`);
  }

  const model = readInput(env, "model");
  if (!model) {
    throw new SparkRayActionError("model is required (for example: flux/schnell).");
  }

  const prompt = readInput(env, "prompt");
  const inputJson = readInput(env, "input_json");
  const maxCostUsd = readInput(env, "max_cost_usd") || undefined;
  const dryRun = parseBoolean(readInput(env, "dry_run"), false);
  const outputPath = readInput(env, "output_path") || undefined;
  const baseUrl = normalizeBaseUrl(readInput(env, "base_url") || DEFAULT_BASE_URL);
  const timeoutSeconds = parsePositiveNumber(readInput(env, "timeout_seconds") || "600", "timeout_seconds", {
    min: 1,
    max: 86_400,
  });
  const pollIntervalSeconds = parsePositiveNumber(
    readInput(env, "poll_interval_seconds") || "2",
    "poll_interval_seconds",
    { min: 0.1, max: 60 },
  );
  const idempotencyKey = readInput(env, "idempotency_key") || undefined;

  const input = parseInputJson(inputJson, prompt);
  const clientConfig = {
    apiKey,
    baseUrl,
    fetchImpl: options.fetchImpl,
    sleep: options.sleep,
    now: options.now,
    requestTimeoutMs: options.requestTimeoutMs,
  };

  log(`Quoting ${model} via ${baseUrl} (free, read-only)...`);
  const quote = await quoteTask(clientConfig, { model, input });
  const check = evaluateQuote(quote, maxCostUsd);
  log(
    `Quote received: $${check.amountUsd} USD` +
      (check.worstCaseUsd !== check.amountUsd ? ` (worst case: $${check.worstCaseUsd} USD)` : "") +
      (maxCostUsd ? ` — within max_cost_usd ($${maxCostUsd} USD)` : ""),
  );

  if (dryRun) {
    const outputs = {
      task_id: "",
      status: "quoted",
      url: "",
      urls_json: "[]",
      local_path: "",
      cost_usd: "0",
      estimated_cost_usd: check.amountUsd,
    };
    await writeGithubOutputs(env.GITHUB_OUTPUT, outputs);
    await writeStepSummary(env.GITHUB_STEP_SUMMARY, {
      model,
      status: "quoted (dry_run)",
      estimatedCostUsd: check.amountUsd,
    });
    log("dry_run is enabled — no paid task was created.");
    return outputs;
  }

  log(`Creating task for ${model} with expectedCost=$${check.amountUsd} USD...`);
  const created = await createTask(clientConfig, {
    model,
    input,
    expectedCost: check.amountUsd,
    idempotencyKey,
  });
  log(`Task accepted: ${created.taskId} (state: ${created.state})`);

  const task = await waitForTask(clientConfig, created.taskId, {
    timeoutMs: Math.round(timeoutSeconds * 1_000),
    pollIntervalMs: Math.round(pollIntervalSeconds * 1_000),
    onPoll: (fresh) => {
      const note = fresh.errorCode === "review_pending" ? " (review_pending)" : "";
      log(`Task ${created.taskId}: ${fresh.state}${note}`);
    },
  });

  const resolvedFiles = await resolveOutputUrls(clientConfig, created.taskId, task.output);
  const urls = resolvedFiles.map((item) => item.url);

  let localPaths = [];
  if (outputPath && resolvedFiles.length > 0) {
    localPaths = await downloadOutputs(resolvedFiles, outputPath, created.taskId, {
      fetchImpl: options.fetchImpl,
    });
    log(`Downloaded ${localPaths.length} output file(s) to ${localPaths[0]}`);
  }

  const finalCost = typeof task.cost === "string" && task.cost ? task.cost : check.amountUsd;
  const outputs = {
    task_id: created.taskId,
    status: task.state,
    url: urls[0] || "",
    urls_json: JSON.stringify(urls),
    local_path: localPaths[0] || "",
    cost_usd: finalCost,
    estimated_cost_usd: check.amountUsd,
  };

  await writeGithubOutputs(env.GITHUB_OUTPUT, outputs);
  await writeStepSummary(env.GITHUB_STEP_SUMMARY, {
    model,
    status: task.state,
    taskId: created.taskId,
    estimatedCostUsd: check.amountUsd,
    costUsd: finalCost,
    outputCount: urls.length,
    localPath: localPaths[0],
  });

  log(`Task ${created.taskId} succeeded ($${finalCost} USD, ${urls.length} output(s)).`);
  return outputs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runAction().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`::error::${message}\n`);
    process.exitCode = 1;
  });
}
