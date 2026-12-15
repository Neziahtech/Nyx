/**
 * Horizon read policy: bounded retry with exponential backoff, plus the
 * plain-language messages the UI shows when a read finally fails.
 *
 * Why this exists separately from `client.ts`: public Horizon nodes
 * rate-limit (HTTP 429) and occasionally return 5xx under load, and a testnet
 * demo will hit both. Reads are safe to repeat, so they get one bounded retry
 * budget. Submissions never go through here — retrying a signed transaction
 * can double-spend a payment and is always the wrong default.
 *
 * Nothing in this module imports `client.ts`, so it can be used (and tested)
 * without a Horizon instance, and modules that mock `client.ts` in tests still
 * get the real retry behavior.
 */

/** HTTP status carried by a Horizon/SDK error, when the error has one. */
export function horizonStatus(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } })?.response?.status;
  return typeof status === "number" ? status : undefined;
}

/** Total attempts (first try + retries) for a read-only Horizon request. */
export const READ_RETRY_ATTEMPTS = 3;

/** Base backoff delay in milliseconds; doubles per attempt. */
export const READ_RETRY_BASE_DELAY_MS = 400;

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/**
 * Whether a failed read is worth repeating.
 *
 * Deliberately false for timeouts: the timeout is our own budget running out,
 * so retrying would leave the UI waiting several times longer. The user gets
 * a readable error and a Retry button instead.
 */
export function isRetryableReadError(error: unknown): boolean {
  if ((error as { name?: string })?.name === "HorizonTimeoutError") return false;

  const status = horizonStatus(error);
  if (status !== undefined) return RETRYABLE_STATUSES.has(status);

  const code = (error as { code?: string })?.code;
  return typeof code === "string" && RETRYABLE_NETWORK_CODES.has(code);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run a read-only Horizon request, retrying transient failures.
 *
 * @param request Function that performs the request (must be safe to repeat).
 * @param options Attempt count and base delay; tests lower the delay to 0.
 * @throws The last error, unchanged, once the budget is spent or the failure
 *   is not retryable.
 */
export async function withReadRetry<T>(
  request: () => Promise<T>,
  options: { attempts?: number; baseDelayMs?: number } = {}
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? READ_RETRY_ATTEMPTS);
  const baseDelayMs = options.baseDelayMs ?? READ_RETRY_BASE_DELAY_MS;

  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      lastError = error;
      const isLastAttempt = attempt === attempts - 1;
      if (isLastAttempt || !isRetryableReadError(error)) break;
      await sleep(baseDelayMs * 2 ** attempt);
    }
  }

  throw lastError;
}

/**
 * Turn a failed Horizon read into something a user can act on.
 *
 * @param error The error that escaped {@link withReadRetry}.
 */
export function describeHorizonReadError(error: unknown): string {
  if ((error as { name?: string })?.name === "HorizonTimeoutError") {
    const message = (error as { message?: string }).message;
    if (message) return message;
  }

  const status = horizonStatus(error);
  if (status === 429) {
    return "The Stellar network is rate-limiting requests right now. Wait a few seconds and try again.";
  }
  if (status !== undefined && status >= 500) {
    return "The Stellar network is having trouble responding. Try again in a moment.";
  }
  return "Could not reach the Stellar network. Check your connection and try again.";
}
