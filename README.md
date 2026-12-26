# SparkRay Media Generation Action

Generate AI images, video, and audio in GitHub Actions via the [SparkRay](https://sparkray.ai) unified API — metered directly in USD pay-as-you-go with mandatory pre-flight quotes, spend-cap enforcement, idempotent task creation, and zero external runtime dependencies.

## Features

- **Pre-flight USD quote before every paid task**: calls `POST /api/v1/jobs/quote` (free, read-only) before creating a task and sends `expectedCost` so higher-than-quoted reservations are refused with `409`.
- **Hard budget guard (`max_cost_usd`)**: compares exact integer nano-dollars (`BigInt`) against `max(amountUsd, maxAmountUsd)` and aborts before spending if the quote exceeds your cap.
- **Dry-run cost estimation**: set `dry_run: true` in pull requests to estimate USD cost without starting a paid task.
- **Safe retries and polling**: generates an `Idempotency-Key` reused across transient `5xx` retries, honors `X-SparkRay-Poll-After-Ms` and `Retry-After`, and keeps polling during `review_pending`.
- **Zero runtime dependencies**: runs natively on GitHub Actions `node24` using Node's built-in `fetch`, `crypto`, and `fs`.

## Quickstart

```yaml
name: Generate Release Hero Image

on:
  workflow_dispatch:

jobs:
  generate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6

      - name: Generate image with SparkRay
        id: media
        uses: sparkray-ai/sparkray-media-action@v0.1.0
        with:
          api_key: ${{ secrets.SPARKRAY_API_KEY }}
          model: flux/schnell
          prompt: "Minimalist studio photograph of matte graphite hardware on warm concrete"
          input_json: '{"aspect_ratio":"16:9"}'
          max_cost_usd: "0.10"
          output_path: artifacts/hero.png

      - name: Upload artifact
        uses: actions/upload-artifact@v4
        with:
          name: release-hero
          path: ${{ steps.media.outputs.local_path }}
```

### Dry-Run Cost Check in Pull Requests

```yaml
- name: Estimate media generation cost
  id: quote
  uses: sparkray-ai/sparkray-media-action@v0.1.0
  with:
    api_key: ${{ secrets.SPARKRAY_API_KEY }}
    model: kling/2.5
    input_json: '{"prompt":"Slow aerial orbit over misty pines","duration":5}'
    max_cost_usd: "1.00"
    dry_run: "true"

- run: echo "Estimated USD cost: ${{ steps.quote.outputs.estimated_cost_usd }}"
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api_key` | Yes | — | SparkRay API key (`sk-sr-...`). Pass via `${{ secrets.SPARKRAY_API_KEY }}`. Automatically masked in logs. |
| `model` | Yes | — | Callable SparkRay model ID from `GET /api/v1/models` (see [SparkRay Docs](https://sparkray.ai/docs)). |
| `prompt` | No | `""` | Prompt text merged into `input.prompt` unless already set in `input_json`. |
| `input_json` | No | `"{}"` | JSON object of model-specific parameters merged with `prompt`. |
| `max_cost_usd` | No | — | Optional maximum USD cost (decimal string, e.g. `0.25`). Fails closed before task creation if exceeded. |
| `dry_run` | No | `"false"` | If `"true"`, quotes and checks `max_cost_usd` without creating a paid task. |
| `output_path` | No | — | File path (single output) or directory path (trailing `/` or no extension for multi-file download). |
| `base_url` | No | `https://api.sparkray.ai` | SparkRay API origin (HTTPS required). |
| `timeout_seconds` | No | `"600"` | Maximum seconds to wait for a terminal task state. |
| `poll_interval_seconds` | No | `"2"` | Initial poll interval in seconds (exponentially backs off up to 20s and respects server hints). |
| `idempotency_key` | No | UUID v4 | Optional idempotency key for safe create retries. |

## Outputs

| Output | Description |
| --- | --- |
| `task_id` | SparkRay task ID (empty in `dry_run` mode). |
| `status` | Terminal task state (`succeeded`), or `quoted` in `dry_run` mode. |
| `url` | Primary output URL (short-lived signed URL when available). |
| `urls_json` | JSON array of all output URLs returned by the task. |
| `local_path` | Downloaded file path when `output_path` is provided. |
| `cost_usd` | Final settled USD cost (or reserved amount if settlement is still pending). |
| `estimated_cost_usd` | Free pre-flight USD quote from `POST /api/v1/jobs/quote`. |

## Security Notes

- `api_key` is masked immediately via `::add-mask::` and is never written to step summaries or forwarded to presigned storage download URLs.
- Output URLs returned by SparkRay are short-lived signed links — download them into your workflow workspace or upload them as GitHub Actions artifacts rather than persisting raw URLs.

## Documentation & Links

- Website: [https://sparkray.ai](https://sparkray.ai)
- API Documentation: [https://sparkray.ai/docs](https://sparkray.ai/docs)
- TypeScript SDK: [`@sparkray/sdk`](https://github.com/sparkray-ai/sparkray-sdk)
- License: [MIT](./LICENSE)
