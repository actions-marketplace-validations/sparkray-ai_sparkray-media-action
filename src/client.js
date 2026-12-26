import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

export const DEFAULT_BASE_URL = "https://api.sparkray.ai";
export const ACTION_USER_AGENT = "SparkRay-Media-Action/0.1.0";

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const TERMINAL_STATES = new Set(["succeeded", "failed", "expired", "canceled"]);
const OUTPUT_LIST_KEYS = [
  "assets",
  "images",
  "videos",
  "audios",
  "outputs",
  "files",
  "resultUrls",
  "urls",
  "data",
];
const MIN_POLL_HINT_MS = 500;
const MAX_POLL_HINT_MS = 30_000;
const MAX_BACKOFF_POLL_MS = 20_000;

export class SparkRayActionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "SparkRayActionError";
    Object.assign(this, details);
  }
}

function isLoopbackOrInternal(hostname) {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized.startsWith("127.") ||
    normalized.endsWith(".internal")
  );
}

/** Validate API base URL and normalize to origin (dropping trailing /api/v1 or /v1). */
export function normalizeBaseUrl(rawUrl) {
  const value = (rawUrl || DEFAULT_BASE_URL).trim();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new SparkRayActionError(`base_url must be a valid absolute URL (got "${value}")`);
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackOrInternal(parsed.hostname))) {
    throw new SparkRayActionError(
      "base_url must use HTTPS (HTTP is allowed only for localhost, 127.0.0.1, ::1, or .internal)",
    );
  }
  if (parsed.username || parsed.password) {
    throw new SparkRayActionError("base_url must not contain credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new SparkRayActionError("base_url must not contain query parameters or fragments");
  }
  return parsed
    .toString()
    .replace(/\/+$/, "")
    .replace(/\/(?:api\/)?v1$/, "");
}

function parseRetryAfterMs(headerValue, nowMs) {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.min(60_000, Math.round(seconds * 1_000)) : undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) return undefined;
  return Math.min(60_000, Math.max(0, timestamp - nowMs));
}

function parsePollAfterMs(headerValue) {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const ms = Number(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.max(MIN_POLL_HINT_MS, Math.min(MAX_POLL_HINT_MS, Math.round(ms)));
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractErrorMessage(parsed, status, fallbackText) {
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    if (parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string") {
      return parsed.error.message;
    }
    if (typeof parsed.msg === "string" && parsed.msg.trim()) {
      return parsed.msg;
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message;
    }
  }
  const snippet = (fallbackText || "").trim().slice(0, 200);
  return snippet ? `HTTP ${status}: ${snippet}` : `SparkRay API request failed with HTTP ${status}`;
}

function isConcurrencyLimit(parsed, message) {
  const code = parsed?.error?.code ?? parsed?.code;
  if (typeof code === "string" && /concurren/i.test(code)) return true;
  return /too many active tasks|concurrency limit/i.test(message || "");
}

function formatHttpError(status, message, { requestId, isCreate } = {}) {
  const suffix = requestId ? ` (request_id: ${requestId})` : "";
  if (status === 401) {
    return `Authentication failed: check that api_key is a valid SparkRay API key.${suffix}`;
  }
  if (status === 402) {
    return `Insufficient SparkRay USD balance: ${message}${suffix}`;
  }
  if (status === 403) {
    return `Permission or model access denied: ${message}${suffix}`;
  }
  if (status === 409 && isCreate) {
    return `Price changed above the quoted expectedCost (${message}). No task was created and nothing was charged.${suffix}`;
  }
  return `${message}${suffix}`;
}

async function requestJson(
  config,
  { method, path, surface, body, headers = {}, retryable = false, isCreate = false, maxRetries = 2 },
) {
  const fetchImpl = config.fetchImpl || fetch;
  const sleep = config.sleep || defaultSleep;
  const now = config.now || Date.now;
  const prefix = surface === "job" ? "/api/v1" : "/v1";
  const url = `${config.baseUrl}${prefix}${path}`;

  for (let attempt = 0; ; attempt += 1) {
    let response;
    let text;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${config.apiKey}`,
          "User-Agent": ACTION_USER_AGENT,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(config.requestTimeoutMs || 30_000),
      });
      text = await response.text();
    } catch (error) {
      if (retryable && attempt < maxRetries) {
        await sleep(Math.min(8_000, 500 * 2 ** attempt));
        continue;
      }
      throw new SparkRayActionError(
        `Network error calling SparkRay API (${method} ${prefix}${path}): ${error instanceof Error ? error.message : String(error)}`,
        { retryable: true },
      );
    }

    let parsed;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }

    const requestId =
      parsed?.request_id ||
      response.headers.get("x-sparkray-request-id") ||
      response.headers.get("x-request-id") ||
      undefined;
    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), now());
    const jobEnvelopeFailed = surface === "job" && response.ok && parsed && parsed.code !== 200;

    if (!response.ok || jobEnvelopeFailed) {
      const effectiveStatus = !response.ok ? response.status : Number(parsed?.code) || 500;
      const rawMessage = extractErrorMessage(parsed, effectiveStatus, text);
      const concurrency = effectiveStatus === 429 && isConcurrencyLimit(parsed, rawMessage);
      if (retryable && !concurrency && RETRYABLE_STATUSES.has(effectiveStatus) && attempt < maxRetries) {
        const delay = retryAfterMs ?? Math.min(8_000, 500 * 2 ** attempt);
        await sleep(delay);
        continue;
      }
      throw new SparkRayActionError(
        formatHttpError(effectiveStatus, rawMessage, { requestId, isCreate }),
        {
          status: effectiveStatus,
          requestId,
          retryAfterMs,
          concurrency,
        },
      );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SparkRayActionError(
        `Unexpected non-JSON response from SparkRay API (${method} ${prefix}${path}, HTTP ${response.status})`,
        { status: response.status, requestId },
      );
    }

    if (surface === "job") {
      if (!("data" in parsed)) {
        throw new SparkRayActionError(
          `SparkRay API response omitted expected data envelope (${method} ${prefix}${path})`,
          { status: response.status, requestId },
        );
      }
      return { data: parsed.data, headers: response.headers, status: response.status, requestId };
    }

    return { data: parsed, headers: response.headers, status: response.status, requestId };
  }
}

/** Free read-only quote via POST /api/v1/jobs/quote. */
export async function quoteTask(config, { model, input }) {
  const { data } = await requestJson(config, {
    method: "POST",
    path: "/jobs/quote",
    surface: "job",
    body: { model, input },
    retryable: true,
  });
  return data;
}

/** Paid guarded create via POST /v1/tasks with expectedCost and Idempotency-Key. */
export async function createTask(config, { model, input, expectedCost, idempotencyKey }) {
  const key = (idempotencyKey || "").trim() || randomUUID();
  const { data, requestId } = await requestJson(config, {
    method: "POST",
    path: "/tasks",
    surface: "unified",
    body: { model, input, expectedCost },
    headers: { "Idempotency-Key": key },
    retryable: true,
    isCreate: true,
  });
  const taskId = typeof data.taskId === "string" ? data.taskId : typeof data.id === "string" ? data.id : "";
  if (!taskId) {
    throw new SparkRayActionError("SparkRay create task response did not include a taskId", { requestId });
  }
  return {
    taskId,
    state: typeof data.state === "string" ? data.state : "queued",
    estimatedCost: typeof data.estimatedCost === "string" ? data.estimatedCost : expectedCost,
    idempotencyKey: key,
    requestId,
  };
}

/** Poll GET /v1/tasks/{taskId} until a terminal state is reached. */
export async function waitForTask(config, taskId, { timeoutMs, pollIntervalMs, onPoll } = {}) {
  const sleep = config.sleep || defaultSleep;
  const now = config.now || Date.now;
  const startedAt = now();
  const initialMs = Math.max(100, pollIntervalMs ?? 2_000);
  const maxWaitMs = Math.max(1_000, timeoutMs ?? 600_000);
  const encodedId = encodeURIComponent(taskId);

  let attempt = 0;
  let consecutiveErrors = 0;

  for (;;) {
    const elapsed = now() - startedAt;
    if (elapsed >= maxWaitMs) {
      throw new SparkRayActionError(
        `Timed out waiting for SparkRay task ${taskId} after ${Math.round(maxWaitMs / 1_000)}s. ` +
          "The task may still be running and settling; inspect it by task_id instead of resubmitting.",
        { taskId, code: "wait_timeout" },
      );
    }

    let task;
    let pollHintMs;
    let retryAfterMs;
    let hadTransientError = false;

    try {
      const result = await requestJson(config, {
        method: "GET",
        path: `/tasks/${encodedId}`,
        surface: "unified",
        retryable: false,
      });
      task = result.data;
      pollHintMs = parsePollAfterMs(result.headers.get("x-sparkray-poll-after-ms"));
      consecutiveErrors = 0;
    } catch (error) {
      const transient =
        error instanceof SparkRayActionError &&
        !error.concurrency &&
        (error.retryable === true || error.status === 429 || (typeof error.status === "number" && error.status >= 500));
      if (!transient) throw error;
      hadTransientError = true;
      consecutiveErrors += 1;
      retryAfterMs = error.retryAfterMs;
    }

    if (task) {
      const state = typeof task.state === "string" ? task.state : "";
      if (onPoll) onPoll(task);
      if (TERMINAL_STATES.has(state)) {
        if (state !== "succeeded") {
          const detail = task.errorMessage || task.errorCode || `task ended in state "${state}"`;
          throw new SparkRayActionError(`SparkRay task ${taskId} ${state}: ${detail}`, {
            taskId,
            state,
            errorCode: task.errorCode,
          });
        }
        return task;
      }
    }

    const remaining = maxWaitMs - (now() - startedAt);
    if (remaining <= 0) {
      throw new SparkRayActionError(
        `Timed out waiting for SparkRay task ${taskId} after ${Math.round(maxWaitMs / 1_000)}s. ` +
          "The task may still be running and settling; inspect it by task_id instead of resubmitting.",
        { taskId, code: "wait_timeout" },
      );
    }

    const backoffMs = Math.min(MAX_BACKOFF_POLL_MS, Math.round(initialMs * 1.5 ** attempt));
    let delayMs = !hadTransientError && pollHintMs !== undefined ? pollHintMs : backoffMs;
    if (hadTransientError) {
      const errBackoff = Math.min(MAX_BACKOFF_POLL_MS, Math.round(initialMs * 2 ** Math.min(consecutiveErrors, 6)));
      delayMs = Math.max(delayMs, errBackoff, retryAfterMs ?? 0);
    }
    attempt += 1;
    await sleep(Math.min(delayMs, remaining));
  }
}

/** Shape-tolerant output extractor matching @sparkray/sdk's OUTPUT_LIST_KEYS. */
export function collectOutputFiles(output) {
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return [];
  }
  for (const key of OUTPUT_LIST_KEYS) {
    const list = output[key];
    if (!Array.isArray(list)) continue;
    const files = [];
    for (const entry of list) {
      if (typeof entry === "string" && entry.trim()) {
        files.push({ url: entry.trim() });
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        if (entry.pending === true || entry.unavailable === true) continue;
        const url =
          typeof entry.url === "string"
            ? entry.url
            : typeof entry.uri === "string"
              ? entry.uri
              : typeof entry.href === "string"
                ? entry.href
                : undefined;
        const fileKey = typeof entry.key === "string" ? entry.key : undefined;
        if (url || fileKey) {
          files.push({ ...(url ? { url } : {}), ...(fileKey ? { key: fileKey } : {}) });
        }
      }
    }
    if (files.length > 0) return files;
  }
  if (typeof output.url === "string" && output.url.trim()) {
    return [{ url: output.url.trim() }];
  }
  return [];
}

/** Resolve short-lived download URLs for all output files (calling /common/download-url when only key is present). */
export async function resolveOutputUrls(config, taskId, output) {
  const files = collectOutputFiles(output);
  const resolved = [];
  for (const file of files) {
    if (file.url) {
      resolved.push({ url: file.url, key: file.key });
      continue;
    }
    if (file.key) {
      const { data } = await requestJson(config, {
        method: "POST",
        path: "/common/download-url",
        surface: "job",
        body: { taskId, key: file.key, download: true },
        retryable: true,
      });
      if (typeof data?.url === "string" && data.url) {
        resolved.push({ url: data.url, key: data.key || file.key });
      }
    }
  }
  return resolved;
}

function sanitizeFilename(value) {
  return value.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(-100) || "output";
}

function validateDownloadUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SparkRayActionError("Output URL is not a valid URL");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackOrInternal(parsed.hostname))) {
    throw new SparkRayActionError("Refusing to download from a non-HTTPS output URL");
  }
  if (parsed.username || parsed.password) {
    throw new SparkRayActionError("Refusing to download from a URL containing embedded credentials");
  }
  return parsed;
}

/**
 * Download generated media files to outputPath without sending SPARKRAY_API_KEY to storage hosts.
 * - If outputPath ends with "/" or is an existing directory or has no file extension, saves all files inside it.
 * - Otherwise writes the first output to outputPath (and additional outputs beside it with indexed suffixes).
 */
export async function downloadOutputs(items, outputPath, taskId, { fetchImpl = fetch } = {}) {
  if (!items.length) return [];

  let treatAsDir = outputPath.endsWith("/") || outputPath.endsWith("\\");
  if (!treatAsDir) {
    try {
      const info = await stat(outputPath);
      if (info.isDirectory()) treatAsDir = true;
    } catch {
      treatAsDir = extname(basename(outputPath)) === "";
    }
  }

  const savedPaths = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const parsedUrl = validateDownloadUrl(item.url);

    // Never forward SparkRay Authorization headers to third-party/presigned storage URLs.
    const response = await fetchImpl(parsedUrl.href, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      throw new SparkRayActionError(`Failed to download output #${i + 1} (HTTP ${response.status})`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());

    let destination;
    if (treatAsDir) {
      await mkdir(outputPath, { recursive: true });
      const rawName = (item.key || parsedUrl.pathname).split("/").pop() || `output-${i + 1}`;
      destination = join(outputPath, `${sanitizeFilename(taskId)}-${i + 1}-${sanitizeFilename(rawName)}`);
    } else if (i === 0) {
      await mkdir(dirname(outputPath), { recursive: true });
      destination = outputPath;
    } else {
      const ext = extname(outputPath);
      const stem = ext ? outputPath.slice(0, -ext.length) : outputPath;
      destination = `${stem}-${i + 1}${ext}`;
    }

    await writeFile(destination, bytes);
    savedPaths.push(destination);
  }
  return savedPaths;
}
