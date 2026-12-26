/**
 * Exact USD decimal parsing and spend-guard math using integer nano-dollars (BigInt).
 * Floating-point math is never used for money comparisons.
 */

const NANOS_PER_USD = 1_000_000_000n;
const DECIMAL_USD = /^([+-])?(\d+)(?:\.(\d{1,9}))?$/;
const WIRE_DECIMAL = /^\d+(?:\.\d{1,9})?$/;

/**
 * Parse a decimal USD string or finite number into nano-dollars.
 * Returns undefined for invalid, empty, scientific-notation, or >9-decimal inputs.
 */
export function parseUsdNanos(value) {
  let text;
  if (typeof value === "string") {
    text = value.trim();
  } else if (typeof value === "number" && Number.isFinite(value)) {
    text = String(value);
  } else {
    return undefined;
  }
  const match = DECIMAL_USD.exec(text);
  if (!match) return undefined;
  const [, sign, whole, fraction = ""] = match;
  const nanos = BigInt(whole) * NANOS_PER_USD + BigInt(fraction.padEnd(9, "0"));
  return sign === "-" ? -nanos : nanos;
}

/** Format nano-dollars to a trimmed decimal string (at least 2 fractional digits). */
export function formatUsdNanos(nanos) {
  const negative = nanos < 0n;
  const absolute = negative ? -nanos : nanos;
  const whole = absolute / NANOS_PER_USD;
  const fraction = (absolute % NANOS_PER_USD).toString().padStart(9, "0").replace(/0+$/, "");
  const padded = fraction.length < 2 ? fraction.padEnd(2, "0") : fraction;
  return `${negative ? "-" : ""}${whole}.${padded}`;
}

/** Validate and normalize an optional positive max_cost_usd ceiling. */
export function normalizeMaxCostUsd(value) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return undefined;
  }
  const nanos = parseUsdNanos(String(value));
  if (nanos === undefined || nanos <= 0n) {
    throw new Error(
      "max_cost_usd must be a positive decimal USD amount with at most 9 fractional digits (for example: 0.25)",
    );
  }
  return { raw: String(value).trim(), nanos };
}

/**
 * Validate a quote from POST /api/v1/jobs/quote and enforce an optional max_cost_usd ceiling.
 * Fails closed if the quote has no positive decimal USD amount.
 */
export function evaluateQuote(quote, maxCostUsd) {
  const ceiling = normalizeMaxCostUsd(maxCostUsd);
  if (!quote || typeof quote !== "object" || Array.isArray(quote)) {
    throw new Error("SparkRay returned an invalid quote response; refusing to submit a paid task.");
  }
  if (quote.currency !== undefined && quote.currency !== "USD") {
    throw new Error(
      `Unsupported quote currency "${String(quote.currency)}"; only USD quotes are accepted.`,
    );
  }
  const raw =
    quote.amountUsd !== undefined && quote.amountUsd !== null && quote.amountUsd !== ""
      ? quote.amountUsd
      : quote.amount;
  if (typeof raw !== "string" || !WIRE_DECIMAL.test(raw)) {
    throw new Error("SparkRay quote did not include a usable decimal USD amount; refusing to proceed.");
  }
  const amountNanos = parseUsdNanos(raw);
  if (amountNanos === undefined || amountNanos <= 0n) {
    throw new Error("SparkRay quote amount must be greater than zero; refusing to proceed.");
  }

  let worstCaseUsd = raw;
  let worstCaseNanos = amountNanos;
  if (typeof quote.maxAmountUsd === "string" && WIRE_DECIMAL.test(quote.maxAmountUsd)) {
    const maxNanos = parseUsdNanos(quote.maxAmountUsd);
    if (maxNanos !== undefined && maxNanos > worstCaseNanos) {
      worstCaseNanos = maxNanos;
      worstCaseUsd = quote.maxAmountUsd;
    }
  }

  if (ceiling !== undefined && worstCaseNanos > ceiling.nanos) {
    throw new Error(
      `Quoted worst-case cost ($${worstCaseUsd} USD) exceeds max_cost_usd ($${ceiling.raw} USD). No paid task was created.`,
    );
  }

  return {
    amountUsd: raw,
    worstCaseUsd,
    amountNanos,
    worstCaseNanos,
  };
}
