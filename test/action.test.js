import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { runAction } from "../src/index.js";
import { evaluateQuote, parseUsdNanos } from "../src/money.js";

function parseGithubOutputFile(raw) {
  const result = {};
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const match = /^([^<]+)<<(.+)$/.exec(line);
    if (!match) continue;
    const [, key, delimiter] = match;
    const valueLines = [];
    i += 1;
    while (i < lines.length && lines[i] !== delimiter) {
      valueLines.push(lines[i]);
      i += 1;
    }
    result[key] = valueLines.join("\n");
  }
  return result;
}

describe("money and quote evaluation", () => {
  it("parses exact USD nano-dollars without floating-point drift", () => {
    assert.equal(parseUsdNanos("0.1"), 100_000_000n);
    assert.equal(parseUsdNanos("0.2"), 200_000_000n);
    assert.equal(parseUsdNanos("0.3"), 300_000_000n);
    assert.equal(parseUsdNanos("0.1") + parseUsdNanos("0.2"), parseUsdNanos("0.3"));
    assert.equal(parseUsdNanos("1e-5"), undefined);
    assert.equal(parseUsdNanos(""), undefined);
  });

  it("fails closed when quote amount is missing, zero, or non-USD", () => {
    assert.throws(() => evaluateQuote({}), /usable decimal USD/);
    assert.throws(() => evaluateQuote({ amountUsd: "0" }), /greater than zero/);
    assert.throws(() => evaluateQuote({ amountUsd: "0.05", currency: "EUR" }), /Unsupported quote currency/);
  });

  it("enforces max_cost_usd against worst-case maxAmountUsd", () => {
    assert.throws(
      () => evaluateQuote({ amountUsd: "0.08", maxAmountUsd: "0.15", currency: "USD" }, "0.10"),
      /exceeds max_cost_usd/,
    );
    const ok = evaluateQuote({ amountUsd: "0.08", maxAmountUsd: "0.10", currency: "USD" }, "0.10");
    assert.equal(ok.amountUsd, "0.08");
    assert.equal(ok.worstCaseUsd, "0.10");
  });
});

describe("SparkRay Media Action end-to-end against mock HTTP server", () => {
  let server;
  let baseUrl;
  let handler;
  let requests;
  let tempDir;

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "sparkray-action-test-"));
    requests = [];
    server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let jsonBody;
      try {
        jsonBody = rawBody ? JSON.parse(rawBody) : undefined;
      } catch {
        jsonBody = undefined;
      }
      const record = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: jsonBody,
      };
      requests.push(record);
      await handler(record, res);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(tempDir, { recursive: true, force: true });
  });

  it("quotes, creates with expectedCost + Idempotency-Key, polls through review_pending, downloads without API key, and writes GITHUB_OUTPUT", async () => {
    requests.length = 0;
    let pollCount = 0;
    const outputFile = join(tempDir, "github-output-1.txt");
    const summaryFile = join(tempDir, "github-summary-1.md");
    const targetImage = join(tempDir, "nested", "hero.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    handler = (req, res) => {
      if (req.method === "POST" && req.url === "/api/v1/jobs/quote") {
        assert.equal(req.headers.authorization, "Bearer sk-sr-test-secret");
        assert.deepEqual(req.body, {
          model: "flux/schnell",
          input: { prompt: "Minimal studio product render", aspect_ratio: "16:9" },
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 200, data: { amountUsd: "0.0300", currency: "USD" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/tasks") {
        assert.equal(req.body.expectedCost, "0.0300");
        assert.ok(req.headers["idempotency-key"]);
        res.writeHead(202, { "Content-Type": "application/json", "X-SparkRay-Request-Id": "req-1" });
        res.end(JSON.stringify({ taskId: "tsk_01", state: "queued", estimatedCost: "0.0300" }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/tasks/tsk_01") {
        pollCount += 1;
        if (pollCount === 1) {
          res.writeHead(200, { "Content-Type": "application/json", "X-SparkRay-Poll-After-Ms": "500" });
          res.end(JSON.stringify({ taskId: "tsk_01", state: "running", errorCode: "review_pending" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            taskId: "tsk_01",
            state: "succeeded",
            cost: "0.0300",
            settled: true,
            output: { images: [{ url: `${baseUrl}/storage/hero.png` }] },
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/storage/hero.png") {
        // Storage download must never receive the SparkRay API key.
        assert.equal(req.headers.authorization, undefined);
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    };

    const logs = [];
    const result = await runAction(
      {
        GITHUB_ACTIONS: "true",
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        INPUT_API_KEY: "sk-sr-test-secret",
        INPUT_MODEL: "flux/schnell",
        INPUT_PROMPT: "Minimal studio product render",
        INPUT_INPUT_JSON: '{"aspect_ratio":"16:9"}',
        INPUT_MAX_COST_USD: "0.10",
        INPUT_OUTPUT_PATH: targetImage,
        INPUT_BASE_URL: baseUrl,
        INPUT_POLL_INTERVAL_SECONDS: "0.1",
      },
      { log: (m) => logs.push(m), sleep: async () => {} },
    );

    assert.equal(logs[0], "::add-mask::sk-sr-test-secret");
    assert.equal(result.task_id, "tsk_01");
    assert.equal(result.status, "succeeded");
    assert.equal(result.url, `${baseUrl}/storage/hero.png`);
    assert.equal(result.local_path, targetImage);
    assert.equal(result.cost_usd, "0.0300");
    assert.equal(result.estimated_cost_usd, "0.0300");

    const downloaded = await readFile(targetImage);
    assert.deepEqual(downloaded, pngBytes);

    const parsedOutputs = parseGithubOutputFile(await readFile(outputFile, "utf8"));
    assert.equal(parsedOutputs.task_id, "tsk_01");
    assert.equal(parsedOutputs.cost_usd, "0.0300");

    const summary = await readFile(summaryFile, "utf8");
    assert.match(summary, /tsk_01/);
    assert.doesNotMatch(summary, /sk-sr-test-secret/);
  });

  it("aborts before POST /v1/tasks when max_cost_usd is exceeded", async () => {
    requests.length = 0;
    handler = (req, res) => {
      if (req.method === "POST" && req.url === "/api/v1/jobs/quote") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 200, data: { amountUsd: "0.25", maxAmountUsd: "0.40", currency: "USD" } }));
        return;
      }
      res.writeHead(500);
      res.end("should not be called");
    };

    await assert.rejects(
      () =>
        runAction(
          {
            INPUT_API_KEY: "sk-sr-test",
            INPUT_MODEL: "kling/2.5",
            INPUT_PROMPT: "A drone flyover",
            INPUT_MAX_COST_USD: "0.30",
            INPUT_BASE_URL: baseUrl,
          },
          { log: () => {}, sleep: async () => {} },
        ),
      /exceeds max_cost_usd/,
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/api/v1/jobs/quote");
  });

  it("supports dry_run mode without creating a paid task", async () => {
    requests.length = 0;
    const outputFile = join(tempDir, "github-output-dry.txt");
    handler = (req, res) => {
      if (req.method === "POST" && req.url === "/api/v1/jobs/quote") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 200, data: { amountUsd: "0.12", currency: "USD" } }));
        return;
      }
      res.writeHead(500);
      res.end("should not create task");
    };

    const result = await runAction(
      {
        GITHUB_OUTPUT: outputFile,
        INPUT_API_KEY: "sk-sr-test",
        INPUT_MODEL: "flux/schnell",
        INPUT_PROMPT: "Dry run check",
        INPUT_DRY_RUN: "true",
        INPUT_MAX_COST_USD: "0.50",
        INPUT_BASE_URL: baseUrl,
      },
      { log: () => {}, sleep: async () => {} },
    );
    assert.equal(result.status, "quoted");
    assert.equal(result.task_id, "");
    assert.equal(result.estimated_cost_usd, "0.12");
    assert.equal(requests.length, 1);
  });

  it("reuses the exact same Idempotency-Key across transient 503 create retries and stops immediately on 409 price change", async () => {
    requests.length = 0;
    const seenKeys = [];
    let createCalls = 0;

    handler = (req, res) => {
      if (req.method === "POST" && req.url === "/api/v1/jobs/quote") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 200, data: { amountUsd: "0.05", currency: "USD" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/tasks") {
        createCalls += 1;
        seenKeys.push(req.headers["idempotency-key"]);
        if (createCalls === 1) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "temporary upstream timeout" } }));
          return;
        }
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "price_changed", message: "review the updated price" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    };

    await assert.rejects(
      () =>
        runAction(
          {
            INPUT_API_KEY: "sk-sr-test",
            INPUT_MODEL: "flux/schnell",
            INPUT_PROMPT: "Test idempotency",
            INPUT_BASE_URL: baseUrl,
          },
          { log: () => {}, sleep: async () => {} },
        ),
      /Price changed above the quoted expectedCost/,
    );
    assert.equal(createCalls, 2);
    assert.equal(seenKeys[0], seenKeys[1]);
  });

  it("handles 429 Retry-After during polling and resolves key-only outputs via /common/download-url into a directory", async () => {
    requests.length = 0;
    let pollCalls = 0;
    const outDir = join(tempDir, "multi-out");

    handler = (req, res) => {
      if (req.method === "POST" && req.url === "/api/v1/jobs/quote") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 200, data: { amountUsd: "0.07", currency: "USD" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/tasks") {
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ taskId: "tsk_multi", state: "queued" }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/tasks/tsk_multi") {
        pollCalls += 1;
        if (pollCalls === 1) {
          res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "1" });
          res.end(JSON.stringify({ error: { message: "rate limited" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            taskId: "tsk_multi",
            state: "succeeded",
            cost: "0.07",
            output: { assets: [{ key: "out/a.mp3" }, { key: "out/b.mp3" }] },
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/api/v1/common/download-url") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            code: 200,
            data: { key: req.body.key, url: `${baseUrl}/files/${req.body.key}`, expiresAt: "2026-12-27T00:00:00Z" },
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url.startsWith("/files/out/")) {
        res.writeHead(200, { "Content-Type": "audio/mpeg" });
        res.end(Buffer.from(`audio:${req.url}`));
        return;
      }
      res.writeHead(404);
      res.end();
    };

    const sleeps = [];
    const result = await runAction(
      {
        INPUT_API_KEY: "sk-sr-test",
        INPUT_MODEL: "suno/v6",
        INPUT_INPUT_JSON: '{"prompt":"Ambient synth loop"}',
        INPUT_OUTPUT_PATH: `${outDir}/`,
        INPUT_BASE_URL: baseUrl,
        INPUT_POLL_INTERVAL_SECONDS: "0.1",
      },
      { log: () => {}, sleep: async (ms) => sleeps.push(ms) },
    );

    assert.equal(pollCalls, 2);
    assert.ok(sleeps.some((ms) => ms >= 1000));
    const urls = JSON.parse(result.urls_json);
    assert.equal(urls.length, 2);
    const info = await stat(result.local_path);
    assert.ok(info.isFile());
  });

  it("reports task failure and polling timeout with taskId", async () => {
    handler = (req, res) => {
      if (req.method === "POST" && req.url === "/api/v1/jobs/quote") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 200, data: { amountUsd: "0.02", currency: "USD" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/tasks") {
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ taskId: "tsk_fail", state: "queued" }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/tasks/tsk_fail") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ taskId: "tsk_fail", state: "failed", errorMessage: "invalid aspect ratio" }));
        return;
      }
      res.writeHead(404);
      res.end();
    };

    await assert.rejects(
      () =>
        runAction(
          {
            INPUT_API_KEY: "sk-sr-test",
            INPUT_MODEL: "flux/schnell",
            INPUT_PROMPT: "Bad ratio",
            INPUT_BASE_URL: baseUrl,
          },
          { log: () => {}, sleep: async () => {} },
        ),
      /tsk_fail failed: invalid aspect ratio/,
    );

    let fakeNow = 0;
    handler = (req, res) => {
      if (req.method === "POST" && req.url === "/api/v1/jobs/quote") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 200, data: { amountUsd: "0.02", currency: "USD" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/tasks") {
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ taskId: "tsk_slow", state: "queued" }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/tasks/tsk_slow") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ taskId: "tsk_slow", state: "running" }));
        return;
      }
      res.writeHead(404);
      res.end();
    };

    await assert.rejects(
      () =>
        runAction(
          {
            INPUT_API_KEY: "sk-sr-test",
            INPUT_MODEL: "flux/schnell",
            INPUT_PROMPT: "Slow job",
            INPUT_TIMEOUT_SECONDS: "5",
            INPUT_BASE_URL: baseUrl,
          },
          {
            log: () => {},
            now: () => fakeNow,
            sleep: async (ms) => {
              fakeNow += ms;
            },
          },
        ),
      /Timed out waiting for SparkRay task tsk_slow/,
    );
  });

  it("rejects unsafe base_url and invalid input_json locally before any network call", async () => {
    requests.length = 0;
    await assert.rejects(
      () =>
        runAction(
          {
            INPUT_API_KEY: "sk-sr-test",
            INPUT_MODEL: "flux/schnell",
            INPUT_BASE_URL: "http://api.sparkray.ai",
          },
          { log: () => {} },
        ),
      /must use HTTPS/,
    );
    await assert.rejects(
      () =>
        runAction(
          {
            INPUT_API_KEY: "sk-sr-test",
            INPUT_MODEL: "flux/schnell",
            INPUT_INPUT_JSON: "[1,2,3]",
            INPUT_BASE_URL: baseUrl,
          },
          { log: () => {} },
        ),
      /must be a JSON object/,
    );
    assert.equal(requests.length, 0);
  });
});
