import { describe, expect, it } from "vitest";

import {
  MAX_INT64_STROOPS,
  UNLIMITED_LIMIT,
  parseTrustlineLimit,
  validateTrustlineLimit,
  isValidTrustlineLimit,
  isUnlimitedTrustlineLimit,
  compareTrustlineLimitToBalance,
  trustlineLimitBalanceWarning,
  trustlineLimitReviewCopy,
} from "../lib/stellar/trustline-limit";

describe("parseTrustlineLimit", () => {
  it("parses a normal limit to stroops", () => {
    expect(parseTrustlineLimit("10.5")).toBe(105_000_000n);
  });

  it("empty and 'unlimited' map to the sentinel", () => {
    expect(parseTrustlineLimit("")).toBe(MAX_INT64_STROOPS);
    expect(parseTrustlineLimit("Unlimited")).toBe(MAX_INT64_STROOPS);
  });

  it("rejects zero", () => {
    expect(() => parseTrustlineLimit("0")).toThrow(/greater than zero/i);
    expect(() => parseTrustlineLimit("0.0000000")).toThrow(/greater than zero/i);
  });

  it("rejects negative", () => {
    expect(() => parseTrustlineLimit("-1")).toThrow(/negative/i);
  });

  it("rejects 8 decimal places", () => {
    expect(() => parseTrustlineLimit("1.00000001")).toThrow(/7 decimal places/i);
  });

  it("rejects values above int64 max stroops", () => {
    expect(() => parseTrustlineLimit("922337203685.4775808")).toThrow(/int64 max/i);
  });

  it("accepts 1 stroop", () => {
    expect(parseTrustlineLimit("0.0000001")).toBe(1n);
  });

  it("accepts int64 max (sentinel)", () => {
    expect(parseTrustlineLimit(UNLIMITED_LIMIT)).toBe(MAX_INT64_STROOPS);
  });

  it("rejects int64 max + 1 stroop", () => {
    // 922337203685.4775808 is one stroop above max
    expect(() => parseTrustlineLimit("922337203685.4775808")).toThrow();
  });

  it("does not hang on very long digit strings", () => {
    const long = "9".repeat(10000);
    expect(() => parseTrustlineLimit(long)).toThrow();
  });
});

describe("validateTrustlineLimit", () => {
  it("returns null for valid and empty", () => {
    expect(validateTrustlineLimit("")).toBeNull();
    expect(validateTrustlineLimit("5")).toBeNull();
    expect(validateTrustlineLimit("unlimited")).toBeNull();
  });

  it("returns message for invalid", () => {
    expect(validateTrustlineLimit("0")).not.toBeNull();
    expect(validateTrustlineLimit("-1")).not.toBeNull();
    expect(validateTrustlineLimit("1.00000001")).not.toBeNull();
    expect(validateTrustlineLimit("922337203685.4775808")).not.toBeNull();
  });

  it("isValidTrustlineLimit", () => {
    expect(isValidTrustlineLimit("1")).toBe(true);
    expect(isValidTrustlineLimit("0")).toBe(false);
  });
});

describe("isUnlimitedTrustlineLimit", () => {
  it("distinguishes sentinel from explicit huge limit", () => {
    expect(isUnlimitedTrustlineLimit(UNLIMITED_LIMIT)).toBe(true);
    expect(isUnlimitedTrustlineLimit("922337203685.4775806")).toBe(false);
    expect(isUnlimitedTrustlineLimit(MAX_INT64_STROOPS - 1n)).toBe(false);
  });
});

describe("compareTrustlineLimitToBalance", () => {
  it("equal returns 0", () => {
    expect(compareTrustlineLimitToBalance("10", "10")).toBe(0);
  });

  it("one stroop below returns -1", () => {
    expect(compareTrustlineLimitToBalance("9.9999999", "10")).toBe(-1);
  });

  it("unlimited returns 1", () => {
    expect(compareTrustlineLimitToBalance(UNLIMITED_LIMIT, "10")).toBe(1);
  });
});

describe("trustlineLimitBalanceWarning", () => {
  it("warns when below balance", () => {
    expect(trustlineLimitBalanceWarning("9.9999999", "10")).not.toBeNull();
  });

  it("no warn when equal", () => {
    expect(trustlineLimitBalanceWarning("10", "10")).toBeNull();
  });

  it("no warn when unlimited", () => {
    expect(trustlineLimitBalanceWarning(UNLIMITED_LIMIT, "10")).toBeNull();
  });
});

describe("trustlineLimitReviewCopy", () => {
  it("distinct copy for unlimited", () => {
    expect(trustlineLimitReviewCopy(UNLIMITED_LIMIT, "10")).toContain("Unlimited");
  });

  it("distinct copy for equal to balance", () => {
    const copy = trustlineLimitReviewCopy("10", "10");
    expect(copy).toContain("equal to current balance");
  });

  it("distinct copy for one stroop below balance", () => {
    const copy = trustlineLimitReviewCopy("9.9999999", "10");
    expect(copy).toContain("below current balance");
  });
});
