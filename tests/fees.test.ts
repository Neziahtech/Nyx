import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock the Horizon client before importing the module under test, so no
// test ever touches the network.
const mockFeeStats = vi.hoisted(() => vi.fn());
vi.mock("../lib/stellar/client", () => ({
  horizon: {
    feeStats: mockFeeStats,
  },
  withTimeout: (promise: Promise<unknown>) => promise,
  HORIZON_TIMEOUT_MS: 15_000,
  MIN_REFRESH_INTERVAL_MS: 10_000,
}));

import {
  getFeeTiers,
  getBaseFeeFallback,
  FEE_STALE_THRESHOLD_MS,
} from "../lib/stellar/fees";

/** A normal (flat) fee_stats fixture: percentiles all equal to base fee. */
const FLAT_FIXTURE = {
  last_ledger_base_fee: "100",
  base_fee: "100",
  base_fee_percentile_10: "100",
  base_fee_percentile_25: "100",
  base_fee_percentile_50: "100",
  base_fee_percentile_75: "100",
  base_fee_percentile_90: "100",
  base_fee_percentile_99: "100",
  base_fee_mode: "100",
  with_ledger_close_time: Math.floor(Date.now() / 1000),
};

/** A surge fixture: p50 ≫ base fee. */
const SURGE_FIXTURE = {
  last_ledger_base_fee: "100",
  base_fee: "100",
  base_fee_percentile_10: "100",
  base_fee_percentile_25: "200",
  base_fee_percentile_50: "5000",
  base_fee_percentile_75: "8000",
  base_fee_percentile_90: "10000",
  base_fee_percentile_99: "15000",
  base_fee_mode: "5000",
  with_ledger_close_time: Math.floor(Date.now() / 1000),
};

/** A malformed fixture: missing fields, zero values, non-numeric. */
const MALFORMED_FIXTURE = {
  last_ledger_base_fee: "0",
  base_fee: "abc",
  with_ledger_close_time: Math.floor(Date.now() / 1000),
};

/** An out-of-order fixture: percentiles out of order. */
const OUT_OF_ORDER_FIXTURE = {
  last_ledger_base_fee: "100",
  base_fee: "100",
  base_fee_percentile_10: "10000",
  base_fee_percentile_25: "5000",
  base_fee_percentile_50: "100",
  base_fee_percentile_75: "200",
  base_fee_percentile_90: "50",
  base_fee_percentile_99: "10",
  base_fee_mode: "100",
  with_ledger_close_time: Math.floor(Date.now() / 1000),
};

/** A stale fixture: ledger close time older than threshold. */
const STALE_FIXTURE = {
  ...FLAT_FIXTURE,
  with_ledger_close_time: Math.floor((Date.now() - 10 * 60_000) / 1000),
};

describe("getFeeTiers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFeeStats.mockReset();
  });

  it("returns three tiers from a flat fixture", async () => {
    mockFeeStats.mockResolvedValue(FLAT_FIXTURE);

    const result = await getFeeTiers();

    expect(result.tiers).toHaveLength(3);
    expect(result.tiers.map((t) => t.label)).toEqual(["economy", "standard", "priority"]);
    // Flat fixture: all tiers should be 100 stroops.
    expect(result.tiers[0].stroops).toBe(100n);
    expect(result.tiers[1].stroops).toBe(100n);
    expect(result.tiers[2].stroops).toBe(100n);
    expect(result.fresh).toBe(true);
    expect(result.stale).toBe(false);
    expect(result.error).toBeNull();
  });

  it("produces visibly different tiers from a surge fixture", async () => {
    mockFeeStats.mockResolvedValue(SURGE_FIXTURE);

    const result = await getFeeTiers();

    expect(result.tiers).toHaveLength(3);
    expect(result.tiers[0].stroops).toBe(100n); // economy = p10
    expect(result.tiers[1].stroops).toBe(5000n); // standard = p50
    expect(result.tiers[2].stroops).toBe(15000n); // priority = p99
    // Tiers should be visibly different.
    expect(result.tiers[0].stroops).not.toBe(result.tiers[1].stroops);
    expect(result.tiers[1].stroops).not.toBe(result.tiers[2].stroops);
  });

  it("handles malformed fixture with fallback values", async () => {
    mockFeeStats.mockResolvedValue(MALFORMED_FIXTURE);

    const result = await getFeeTiers();

    expect(result.tiers).toHaveLength(3);
    // Base fee is 0, so fallback should be used.
    // The effective base is 1000 stroops (sentinel).
    for (const tier of result.tiers) {
      expect(tier.stroops).toBe(1000n);
    }
    expect(result.error).toBeNull();
  });

  it("handles fetch failure gracefully", async () => {
    mockFeeStats.mockRejectedValue(new Error("Network error"));

    const result = await getFeeTiers();

    expect(result.tiers).toHaveLength(3);
    expect(result.fresh).toBe(false);
    expect(result.stale).toBe(false);
    expect(result.freshness).toBe("fetch failed");
    expect(result.error).toContain("Network error");
  });

  it("marks stale data correctly", async () => {
    mockFeeStats.mockResolvedValue(STALE_FIXTURE);

    const result = await getFeeTiers();

    expect(result.tiers).toHaveLength(3);
    expect(result.stale).toBe(true);
    expect(result.fresh).toBe(false);
    expect(result.freshness).toBe("stale");
  });

  it("handles out-of-order percentiles", async () => {
    mockFeeStats.mockResolvedValue(OUT_OF_ORDER_FIXTURE);

    const result = await getFeeTiers();

    expect(result.tiers).toHaveLength(3);
    // Economy = p10 = 10000 (even though it's higher, we use it as-is)
    expect(result.tiers[0].stroops).toBe(10000n);
    // Standard = p50 = 100
    expect(result.tiers[1].stroops).toBe(100n);
    // Priority = p99 = 10
    expect(result.tiers[2].stroops).toBe(10n);
    // Note: this is a degenerate case (out-of-order percentiles shouldn't
    // happen in practice), but the module still returns all three tiers.
  });

  it("formats XLM correctly for 100 stroops", async () => {
    mockFeeStats.mockResolvedValue(FLAT_FIXTURE);

    const result = await getFeeTiers();
    const tier = result.tiers[0];

    expect(tier.stroops).toBe(100n);
    // 100 stroops = 0.0000100 XLM
    expect(tier.xlm).toBe("0.00001");
  });

  it("formats XLM correctly for 1 XLM (10_000_000 stroops)", async () => {
    const fixture = {
      ...FLAT_FIXTURE,
      last_ledger_base_fee: "10000000",
      base_fee: "10000000",
      base_fee_percentile_10: "10000000",
      base_fee_percentile_25: "10000000",
      base_fee_percentile_50: "10000000",
      base_fee_percentile_75: "10000000",
      base_fee_percentile_90: "10000000",
      base_fee_percentile_99: "10000000",
      base_fee_mode: "10000000",
    };
    mockFeeStats.mockResolvedValue(fixture);

    const result = await getFeeTiers();
    const tier = result.tiers[0];

    expect(tier.stroops).toBe(10_000_000n);
    expect(tier.xlm).toBe("1");
  });

  it("formats XLM correctly for values above 2^53 stroops", async () => {
    // 2^53 = 9_007_199_254_740_992
    // Let's use a value larger than 2^53 stroops.
    const bigValue = 9_007_199_254_741_000n;
    const fixture = {
      ...FLAT_FIXTURE,
      last_ledger_base_fee: bigValue.toString(),
      base_fee: bigValue.toString(),
      base_fee_percentile_10: bigValue.toString(),
      base_fee_percentile_25: bigValue.toString(),
      base_fee_percentile_50: bigValue.toString(),
      base_fee_percentile_75: bigValue.toString(),
      base_fee_percentile_90: bigValue.toString(),
      base_fee_percentile_99: bigValue.toString(),
      base_fee_mode: bigValue.toString(),
    };
    mockFeeStats.mockResolvedValue(fixture);

    const result = await getFeeTiers();
    const tier = result.tiers[0];

    expect(tier.stroops).toBe(bigValue);
    // Formatting should be exact.
    const expectedXlm = stroopsToXlmString(bigValue);
    expect(tier.xlm).toBe(expectedXlm);
  });

  it("handles missing fields gracefully", async () => {
    mockFeeStats.mockResolvedValue({
      with_ledger_close_time: Math.floor(Date.now() / 1000),
    });

    const result = await getFeeTiers();

    expect(result.tiers).toHaveLength(3);
    // All zero → fallback to sentinel.
    for (const tier of result.tiers) {
      expect(tier.stroops).toBe(1000n);
    }
  });

  it("handles non-numeric values gracefully", async () => {
    const fixture = {
      last_ledger_base_fee: "abc",
      base_fee: "def",
      base_fee_percentile_10: "xyz",
      base_fee_percentile_25: "123",
      base_fee_percentile_50: "456",
      base_fee_percentile_75: "789",
      base_fee_percentile_90: "101112",
      base_fee_percentile_99: "131415",
      base_fee_mode: "161718",
      with_ledger_close_time: Math.floor(Date.now() / 1000),
    };
    mockFeeStats.mockResolvedValue(fixture);

    const result = await getFeeTiers();

    expect(result.tiers).toHaveLength(3);
    // p10 is non-numeric → fallback to sentinel.
    expect(result.tiers[0].stroops).toBe(1000n);
    // p50 is 456 → should be used.
    expect(result.tiers[1].stroops).toBe(456n);
    // p99 is 131415 → should be used.
    expect(result.tiers[2].stroops).toBe(131415n);
  });
});

describe("getBaseFeeFallback", () => {
  it("returns a clearly-labelled base fee", () => {
    const fallback = getBaseFeeFallback();

    expect(fallback.stroops).toBe(1000n);
    expect(fallback.xlm).toBe("0.0001");
    expect(fallback.label).toBe("base fee (estimated)");
  });
});

// Helper to format stroops as XLM string for test verification.
function stroopsToXlmString(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}
