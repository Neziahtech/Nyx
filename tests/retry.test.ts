import { describe, expect, it, vi } from "vitest";

import {
  describeHorizonReadError,
  horizonStatus,
  isRetryableReadError,
  READ_RETRY_ATTEMPTS,
  withReadRetry,
} from "../lib/stellar/retry";

/** Shaped like a Horizon/axios error carrying an HTTP status. */
const httpError = (status: number) => ({
  response: { status },
  message: `HTTP ${status}`,
});

describe("horizonStatus", () => {
  it("reads the HTTP status off a Horizon error", () => {
    expect(horizonStatus(httpError(429))).toBe(429);
  });

  it("returns undefined when there is no numeric status", () => {
    expect(horizonStatus(new Error("boom"))).toBeUndefined();
    expect(horizonStatus(null)).toBeUndefined();
    expect(horizonStatus({ response: { status: "429" } })).toBeUndefined();
  });
});

describe("isRetryableReadError", () => {
  it("retries rate limits and server errors", () => {
    expect(isRetryableReadError(httpError(429))).toBe(true);
    expect(isRetryableReadError(httpError(503))).toBe(true);
  });

  it("does not retry client errors", () => {
    expect(isRetryableReadError(httpError(404))).toBe(false);
    expect(isRetryableReadError(httpError(400))).toBe(false);
  });

  it("does not retry our own timeout budget", () => {
    expect(
      isRetryableReadError({ name: "HorizonTimeoutError", message: "too slow" })
    ).toBe(false);
  });

  it("retries known network reset codes", () => {
    expect(isRetryableReadError({ code: "ECONNRESET" })).toBe(true);
    expect(isRetryableReadError({ code: "SOMETHING_ELSE" })).toBe(false);
  });
});

describe("withReadRetry", () => {
  it("returns the first successful result without retrying", async () => {
    const request = vi.fn().mockResolvedValue("ok");
    await expect(withReadRetry(request, { baseDelayMs: 0 })).resolves.toBe("ok");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("retries transient failures and then succeeds", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(httpError(429))
      .mockRejectedValueOnce(httpError(503))
      .mockResolvedValue("ok");

    await expect(withReadRetry(request, { baseDelayMs: 0 })).resolves.toBe("ok");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("gives up after the attempt budget and throws the last error", async () => {
    const request = vi.fn().mockRejectedValue(httpError(503));

    await expect(
      withReadRetry(request, { attempts: 2, baseDelayMs: 0 })
    ).rejects.toMatchObject({ response: { status: 503 } });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not retry a non-retryable failure", async () => {
    const request = vi.fn().mockRejectedValue(httpError(404));

    await expect(withReadRetry(request, { baseDelayMs: 0 })).rejects.toBeDefined();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("defaults to the documented attempt budget", () => {
    expect(READ_RETRY_ATTEMPTS).toBe(3);
  });
});

describe("describeHorizonReadError", () => {
  it("explains rate limiting", () => {
    expect(describeHorizonReadError(httpError(429))).toMatch(/rate-limiting/);
  });

  it("explains a server-side outage", () => {
    expect(describeHorizonReadError(httpError(502))).toMatch(/having trouble/);
  });

  it("passes our timeout message through", () => {
    expect(
      describeHorizonReadError({
        name: "HorizonTimeoutError",
        message: "The Stellar network took too long to respond (over 15s).",
      })
    ).toMatch(/took too long/);
  });

  it("falls back to a connection message", () => {
    expect(describeHorizonReadError(new Error("socket hang up"))).toMatch(
      /Could not reach the Stellar network/
    );
  });
});
