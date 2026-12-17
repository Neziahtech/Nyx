import { describe, expect, it } from "vitest";

import {
  deriveTrustlineLimit,
  deriveTrustlineLimits,
  filterTrustlineLimits,
  formatFreshnessLabel,
  formatStroopsAmount,
  formatTrustlineHeadroom,
  formatTrustlineLimit,
  formatUtilisationPercent,
  isAtLeastUtilisationPercent,
  MAX_INT64_STROOPS,
  sortTrustlineLimits,
  summarizeTrustlineLimits,
  UNLIMITED_LIMIT_AMOUNT,
  type RawTrustlineBalanceLine,
} from "../lib/stellar/trustline-limits";

const ISSUER_A = "GISSUERA111111111111111111111111111111111111111111111111";
const ISSUER_B = "GISSUERB222222222222222222222222222222222222222222222222";
const ISSUER_C = "GISSUERC333333333333333333333333333333333333333333333333";

/** A healthy, authorised USDC trustline; override per test. */
function line(overrides: Partial<RawTrustlineBalanceLine> = {}): RawTrustlineBalanceLine {
  return {
    asset_type: "credit_alphanum4",
    asset_code: "USDC",
    asset_issuer: ISSUER_A,
    balance: "10.0000000",
    limit: "100.0000000",
    buying_liabilities: "0.0000000",
    selling_liabilities: "0.0000000",
    is_authorized: true,
    is_authorized_to_maintain_liabilities: true,
    ...overrides,
  };
}

function row(overrides: Partial<RawTrustlineBalanceLine> = {}) {
  const derived = deriveTrustlineLimit(line(overrides));
  if (!derived) throw new Error("expected a trustline row");
  return derived;
}

describe("headroom and liabilities (protocol semantics)", () => {
  it("headroom = limit − balance − buying liabilities, exactly in stroops", () => {
    const r = row({
      balance: "40.0000000",
      limit: "100.0000000",
      buying_liabilities: "25.5000000",
      selling_liabilities: "10.0000000",
    });
    expect(r.usedStroops).toBe(655_000_000n);
    expect(r.headroomStroops).toBe(345_000_000n);
    expect(r.headroom).toBe("34.5");
    expect(r.balance).toBe("40");
    expect(r.limit).toBe("100");
  });

  it("selling liabilities do not consume headroom but reduce spendable", () => {
    const r = row({
      balance: "40",
      limit: "100",
      buying_liabilities: "0",
      selling_liabilities: "39.9999999",
    });
    expect(r.headroom).toBe("60");
    expect(r.spendableStroops).toBe(1n);
    expect(r.spendable).toBe("0.0000001");
  });

  it("buying liabilities alone can push a trustline to full", () => {
    const r = row({ balance: "10", limit: "100", buying_liabilities: "90" });
    expect(r.isFull).toBe(true);
    expect(r.status).toBe("full");
    expect(r.headroomStroops).toBe(0n);
    expect(r.warnings[0].message).toContain("buying liabilities 90");
  });

  it("missing liabilities fields default to zero (older/partial data)", () => {
    const r = row({ buying_liabilities: undefined, selling_liabilities: undefined });
    expect(r.buyingLiabilitiesStroops).toBe(0n);
    expect(r.sellingLiabilitiesStroops).toBe(0n);
    expect(r.headroom).toBe("90");
  });

  it("selling liabilities above balance warn and spendable goes negative", () => {
    const r = row({ balance: "5", selling_liabilities: "7.5" });
    expect(r.spendable).toBe("-2.5");
    expect(r.warnings.map((w) => w.code)).toContain("selling-liabilities-exceed-balance");
    expect(r.hasWarning).toBe(true);
  });
});

describe("exclusion of native / pool / unsupported lines", () => {
  it("counts each excluded kind distinctly and keeps only trustlines", () => {
    const result = deriveTrustlineLimits([
      { asset_type: "native", balance: "100.0000000" },
      {
        asset_type: "liquidity_pool",
        balance: "3.0000000",
        liquidity_pool_id: "abc123",
      },
      {
        asset_type: "liquidity_pool",
        balance: "1.0000000",
        liquidity_pool_id: "def456",
      },
      { asset_type: "something_new", balance: "1.0000000" },
      line(),
      line({
        asset_type: "credit_alphanum12",
        asset_code: "LONGASSET123",
        asset_issuer: ISSUER_B,
      }),
    ]);
    expect(result.rows.map((r) => r.assetCode)).toEqual(["USDC", "LONGASSET123"]);
    expect(result.excludedNativeCount).toBe(1);
    expect(result.excludedLiquidityPoolCount).toBe(2);
    expect(result.excludedUnsupportedCount).toBe(1);
  });

  it("same code from different issuers stays two distinct rows", () => {
    const result = deriveTrustlineLimits([line(), line({ asset_issuer: ISSUER_B })]);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0].key).not.toBe(result.rows[1].key);
  });
});

describe("utilisation thresholds at exact boundaries", () => {
  it("just below 90% is healthy, exactly 90% is near-limit, above stays near", () => {
    const below = row({ balance: "899.9999999", limit: "1000" });
    expect(below.isNearLimit).toBe(false);
    expect(below.status).toBe("healthy");
    expect(below.hasWarning).toBe(false);

    const at = row({ balance: "900", limit: "1000" });
    expect(at.isNearLimit).toBe(true);
    expect(at.status).toBe("near-limit");
    expect(at.severity).toBe("warning");

    const above = row({ balance: "900.0000001", limit: "1000" });
    expect(above.isNearLimit).toBe(true);
    expect(above.isFull).toBe(false);
  });

  it("threshold comparison is exact rational, not float", () => {
    // 0.9 cannot be represented exactly in binary floating point; the
    // cross-multiplied BigInt comparison must still classify precisely.
    expect(isAtLeastUtilisationPercent({ usedStroops: 9n, limitStroops: 10n }, 90n)).toBe(
      true
    );
    expect(
      isAtLeastUtilisationPercent(
        { usedStroops: 89_999_999n, limitStroops: 100_000_000n },
        90n
      )
    ).toBe(false);
    expect(isAtLeastUtilisationPercent(null, 90n)).toBe(false);
  });

  it("exactly 100% is full; one stroop over is over-limit with negative headroom", () => {
    const full = row({ balance: "100", limit: "100" });
    expect(full.isFull).toBe(true);
    expect(full.isOverLimit).toBe(false);
    expect(formatUtilisationPercent(full)).toBe("100.00%");

    const over = row({ balance: "100.0000001", limit: "100" });
    expect(over.isOverLimit).toBe(true);
    expect(over.isFull).toBe(false);
    expect(over.status).toBe("over-limit");
    expect(over.severity).toBe("critical");
    expect(over.headroomStroops).toBe(-1n);
    expect(over.headroom).toBe("-0.0000001");
    expect(over.warnings[0].message).toContain("over the limit by 0.0000001");
  });

  it("limit lowered below balance shows honest negative headroom", () => {
    const r = row({ balance: "150", limit: "100", buying_liabilities: "10" });
    expect(r.headroom).toBe("-60");
    expect(formatUtilisationPercent(r)).toBe("160.00%");
    expect(r.utilisationBarBasisPoints).toBe(10_000);
  });

  it("percent text never rounds across the 0% / 100% truth boundaries", () => {
    expect(
      formatUtilisationPercent({ usedStroops: 1n, limitStroops: MAX_INT64_STROOPS })
    ).toBe("<0.01%");
    expect(
      formatUtilisationPercent({ usedStroops: 99_999n, limitStroops: 100_000n })
    ).toBe("<100.00%");
    expect(
      formatUtilisationPercent({ usedStroops: 100_001n, limitStroops: 100_000n })
    ).toBe(">100.00%");
    expect(formatUtilisationPercent({ usedStroops: 0n, limitStroops: 5n })).toBe("0.00%");
    expect(formatUtilisationPercent(null)).toBe("—");
    expect(formatUtilisationPercent({ usedStroops: 1n, limitStroops: 3n })).toBe(
      "33.33%"
    );
    expect(formatUtilisationPercent({ usedStroops: 2n, limitStroops: 3n }, 0)).toBe(
      "67%"
    );
  });
});

describe("zero-limit (closed) trustlines", () => {
  it("zero limit at zero balance is closed info, not an error or warning", () => {
    const r = row({ balance: "0", limit: "0" });
    expect(r.isClosed).toBe(true);
    expect(r.status).toBe("closed");
    expect(r.utilisation).toBeNull();
    expect(formatUtilisationPercent(r)).toBe("—");
    expect(r.severity).toBe("info");
    expect(r.hasWarning).toBe(false);
    expect(r.warnings[0].code).toBe("closed");
    expect(r.warnings[0].message).toContain("not an error");
  });

  it("zero limit with a remaining balance warns and headroom is negative", () => {
    const r = row({ balance: "5", limit: "0" });
    expect(r.isClosed).toBe(true);
    expect(r.isOverLimit).toBe(true);
    expect(r.headroom).toBe("-5");
    expect(r.hasWarning).toBe(true);
    expect(r.warnings[0].code).toBe("closed-with-balance");
  });
});

describe("unlimited (max int64) limits", () => {
  it("displays as Unlimited with exact BigInt headroom, no float overflow", () => {
    const r = row({ balance: "1", limit: UNLIMITED_LIMIT_AMOUNT });
    expect(r.isUnlimited).toBe(true);
    expect(r.status).toBe("unlimited");
    expect(r.limitStroops).toBe(MAX_INT64_STROOPS);
    expect(r.headroomStroops).toBe(MAX_INT64_STROOPS - 10_000_000n);
    expect(formatTrustlineLimit(r)).toBe("Unlimited");
    expect(formatTrustlineHeadroom(r)).toBe("Unlimited");
    expect(formatUtilisationPercent(r)).toBe("<0.01%");
    expect(r.hasWarning).toBe(false);
  });

  it("one stroop below an unlimited limit is near-limit, exact headroom shown", () => {
    const r = row({
      balance: "922337203685.4775806",
      limit: UNLIMITED_LIMIT_AMOUNT,
    });
    expect(r.isUnlimited).toBe(true);
    expect(r.isNearLimit).toBe(true);
    expect(r.isFull).toBe(false);
    expect(r.headroomStroops).toBe(1n);
    expect(formatTrustlineHeadroom(r)).toBe("0.0000001");
    // Rounded percent would read 100.00%; the text must not claim full.
    expect(formatUtilisationPercent(r)).toBe("<100.00%");
  });
});

describe("dust limits", () => {
  it("100% of a dust limit is an info note with context, not a warning", () => {
    const r = row({ balance: "0.001", limit: "0.001" });
    expect(r.isDust).toBe(true);
    expect(r.isFull).toBe(true);
    expect(r.status).toBe("full");
    expect(r.severity).toBe("info");
    expect(r.hasWarning).toBe(false);
    expect(r.warnings[0].message).toContain("dust-sized limit");
    expect(r.warnings[0].message).toContain("0.001");
  });

  it("the same 100% on a non-dust limit is a real warning", () => {
    const r = row({ balance: "1", limit: "1" });
    expect(r.isDust).toBe(false);
    expect(r.severity).toBe("warning");
    expect(r.hasWarning).toBe(true);
  });

  it("dust boundary: limit of exactly 0.01 is dust, one stroop above is not", () => {
    expect(row({ balance: "0.01", limit: "0.01" }).isDust).toBe(true);
    expect(row({ balance: "0.0100001", limit: "0.0100001" }).isDust).toBe(false);
  });
});

describe("authorisation states", () => {
  it("authorised trustline has no authorisation warning", () => {
    const r = row({ is_authorized: true });
    expect(r.authorisation).toBe("authorized");
    expect(r.status).toBe("healthy");
  });

  it("unauthorised (frozen) is critical and distinct from merely full", () => {
    const r = row({
      balance: "0",
      is_authorized: false,
      is_authorized_to_maintain_liabilities: false,
    });
    expect(r.authorisation).toBe("unauthorized");
    expect(r.status).toBe("unauthorized");
    expect(r.severity).toBe("critical");
    expect(r.isFull).toBe(false);
    expect(r.warnings[0].code).toBe("unauthorized");
    expect(r.warnings[0].message).toContain("frozen");
  });

  it("maintain-liabilities-only is its own state, not frozen", () => {
    const r = row({
      is_authorized: false,
      is_authorized_to_maintain_liabilities: true,
    });
    expect(r.authorisation).toBe("maintain-liabilities-only");
    expect(r.status).toBe("maintain-liabilities-only");
    expect(r.severity).toBe("warning");
    expect(r.warnings[0].message).toContain("maintain existing liabilities");
  });

  it("authorisation takes status precedence but limit flags survive", () => {
    const r = row({
      balance: "100",
      limit: "100",
      is_authorized: false,
      is_authorized_to_maintain_liabilities: false,
    });
    expect(r.status).toBe("unauthorized");
    expect(r.isFull).toBe(true);
    expect(r.warnings.map((w) => w.code)).toEqual(["unauthorized", "full"]);
  });

  it("missing authorisation flags are unknown, not a false alarm", () => {
    const r = row({
      is_authorized: undefined,
      is_authorized_to_maintain_liabilities: undefined,
    });
    expect(r.authorisation).toBe("unknown");
    expect(r.hasWarning).toBe(false);
  });
});

describe("low-headroom floor (opt-in)", () => {
  it("warns below the floor, not at or above it", () => {
    const below = deriveTrustlineLimit(line({ balance: "97", limit: "1000" }), {
      lowHeadroomThreshold: "1000",
    });
    // Utilisation is 9.7% (not near-limit) but headroom 903 < floor 1000.
    expect(below?.warnings.map((w) => w.code)).toContain("low-headroom");

    const atFloor = deriveTrustlineLimit(line({ balance: "0", limit: "100" }), {
      lowHeadroomThreshold: "100",
    });
    expect(atFloor?.hasWarning).toBe(false);
  });

  it("accepts a bigint stroop threshold and rejects malformed thresholds", () => {
    const r = deriveTrustlineLimit(line({ balance: "99", limit: "1000" }), {
      lowHeadroomThreshold: 10_000_000_000n, // 1000 units in stroops
    });
    expect(r?.warnings.map((w) => w.code)).toContain("low-headroom");
    expect(() => deriveTrustlineLimit(line(), { lowHeadroomThreshold: "-1" })).toThrow(
      TypeError
    );
    expect(() => deriveTrustlineLimit(line(), { lowHeadroomThreshold: -1n })).toThrow(
      RangeError
    );
  });
});

describe("malformed raw data fails loudly", () => {
  it.each([
    [{ balance: "-1" }, /Invalid balance/],
    [{ balance: "1.00000001" }, /Invalid balance/], // 8 decimals: would truncate
    [{ balance: "abc" }, /Invalid balance/],
    [{ balance: "" }, /Invalid balance/],
    [{ limit: undefined }, /missing limit/],
    [{ limit: "922337203685.4775808" }, /maximum int64/], // one stroop over max
    [{ buying_liabilities: "-0.5" }, /Invalid buying_liabilities/],
    [{ asset_code: undefined }, /asset_code and asset_issuer/],
    [{ asset_issuer: "" }, /asset_code and asset_issuer/],
  ] as const)("rejects %o", (overrides, pattern) => {
    expect(() => deriveTrustlineLimit(line(overrides))).toThrow(pattern);
  });

  it("formatStroopsAmount keeps signs and trims zeros", () => {
    expect(formatStroopsAmount(0n)).toBe("0");
    expect(formatStroopsAmount(15_000_000n)).toBe("1.5");
    expect(formatStroopsAmount(-1n)).toBe("-0.0000001");
    expect(formatStroopsAmount(-25_000_000n)).toBe("-2.5");
  });
});

describe("sort and filter helpers", () => {
  const rows = deriveTrustlineLimits([
    line({ asset_code: "AAA", asset_issuer: ISSUER_A, balance: "50", limit: "100" }),
    line({ asset_code: "BBB", asset_issuer: ISSUER_B, balance: "95", limit: "100" }),
    line({
      asset_code: "CCC",
      asset_issuer: ISSUER_C,
      balance: "1",
      limit: UNLIMITED_LIMIT_AMOUNT,
    }),
    line({ asset_code: "DDD", asset_issuer: ISSUER_A, balance: "0", limit: "0" }),
    line({
      asset_code: "EEE",
      asset_issuer: ISSUER_B,
      balance: "120",
      limit: "100",
    }),
  ]).rows;

  it("sorts by utilisation exactly, zero-limit (undefined ratio) last", () => {
    expect(sortTrustlineLimits(rows, "utilisation-desc").map((r) => r.assetCode)).toEqual(
      ["EEE", "BBB", "AAA", "CCC", "DDD"]
    );
    expect(sortTrustlineLimits(rows, "utilisation-asc").map((r) => r.assetCode)).toEqual([
      "CCC",
      "AAA",
      "BBB",
      "EEE",
      "DDD",
    ]);
  });

  it("sorts by headroom with negative first and unlimited last (ascending)", () => {
    expect(sortTrustlineLimits(rows, "headroom-asc").map((r) => r.assetCode)).toEqual([
      "EEE",
      "DDD",
      "BBB",
      "AAA",
      "CCC",
    ]);
    expect(sortTrustlineLimits(rows, "headroom-desc").map((r) => r.assetCode)).toEqual([
      "CCC",
      "AAA",
      "BBB",
      "DDD",
      "EEE",
    ]);
  });

  it("warnings-first puts critical, then warning, then info/none", () => {
    const sorted = sortTrustlineLimits(rows, "warnings-first");
    expect(sorted[0].assetCode).toBe("EEE"); // over-limit, critical
    expect(sorted[1].assetCode).toBe("BBB"); // near-limit, warning
    expect(sorted.map((r) => r.assetCode)).toContain("DDD");
  });

  it("does not mutate the input array", () => {
    const before = rows.map((r) => r.assetCode);
    sortTrustlineLimits(rows, "asset-asc");
    filterTrustlineLimits(rows, "warnings");
    expect(rows.map((r) => r.assetCode)).toEqual(before);
  });

  it("filters by warning and state", () => {
    const codes = (filter: Parameters<typeof filterTrustlineLimits>[1]) =>
      filterTrustlineLimits(rows, filter).map((r) => r.assetCode);
    expect(codes("all")).toHaveLength(5);
    expect(codes("warnings")).toEqual(["BBB", "EEE"]);
    expect(codes("near-or-full")).toEqual(["BBB", "EEE"]);
    expect(codes("full-or-over")).toEqual(["EEE"]);
    expect(codes("closed")).toEqual(["DDD"]);
    expect(codes("unlimited")).toEqual(["CCC"]);
    expect(codes("no-warnings")).toEqual(["AAA", "CCC", "DDD"]);
    expect(codes("unauthorized")).toEqual([]);
  });

  it("unauthorized filter includes maintain-liabilities-only", () => {
    const authRows = deriveTrustlineLimits([
      line({ is_authorized: false, is_authorized_to_maintain_liabilities: false }),
      line({
        asset_issuer: ISSUER_B,
        is_authorized: false,
        is_authorized_to_maintain_liabilities: true,
      }),
      line({ asset_issuer: ISSUER_C }),
    ]).rows;
    expect(filterTrustlineLimits(authRows, "unauthorized")).toHaveLength(2);
  });

  it("summarises counts for dashboard chips", () => {
    expect(summarizeTrustlineLimits(rows)).toEqual({
      total: 5,
      withWarnings: 2,
      nearLimit: 1,
      full: 0,
      overLimit: 1,
      unauthorized: 0,
      maintainLiabilitiesOnly: 0,
      closed: 1,
      unlimited: 1,
    });
  });

  it("sorting 60 trustlines is deterministic with asset tie-breaking", () => {
    const many = deriveTrustlineLimits(
      Array.from({ length: 60 }, (_, i) =>
        line({
          asset_code: `A${String(i).padStart(2, "0")}`,
          asset_issuer: ISSUER_A,
          balance: "50",
          limit: "100",
        })
      )
    ).rows;
    const sorted = sortTrustlineLimits(many, "utilisation-desc");
    expect(sorted.map((r) => r.assetCode)).toEqual(
      [...many].map((r) => r.assetCode).sort()
    );
  });
});

describe("freshness label", () => {
  const now = new Date("2026-12-17T12:00:00Z");

  it("labels recent, minute, hour, and day-old data", () => {
    expect(formatFreshnessLabel(new Date(now.getTime() - 5_000), now)).toBe(
      "Updated just now."
    );
    expect(formatFreshnessLabel(new Date(now.getTime() - 60_000), now)).toBe(
      "Updated 1 minute ago."
    );
    expect(formatFreshnessLabel(new Date(now.getTime() - 5 * 60_000), now)).toBe(
      "Updated 5 minutes ago."
    );
    expect(formatFreshnessLabel(new Date(now.getTime() - 3_600_000), now)).toBe(
      "Updated 1 hour ago."
    );
    expect(formatFreshnessLabel(new Date(now.getTime() - 86_400_000), now)).toBe(
      "Updated 1 day ago."
    );
    expect(formatFreshnessLabel("2026-12-01T00:00:00Z", now)).toBe(
      "Updated on 2026-12-01."
    );
  });

  it("ages as `now` advances (the dashboard ticks `now` every 15s)", () => {
    // Same fetchedAt, successive clock readings: the label the ticking
    // dashboard re-renders must move on instead of freezing at load.
    const fetchedAt = new Date(now.getTime() - 10_000);
    expect(formatFreshnessLabel(fetchedAt, now)).toBe("Updated just now.");
    expect(formatFreshnessLabel(fetchedAt, new Date(now.getTime() + 60_000))).toBe(
      "Updated 1 minute ago."
    );
    expect(formatFreshnessLabel(fetchedAt, new Date(now.getTime() + 10 * 60_000))).toBe(
      "Updated 10 minutes ago."
    );
    // Cleared on lock/logout/error: unknown, never the stale age.
    expect(formatFreshnessLabel(null, new Date(now.getTime() + 60_000))).toContain(
      "Freshness unknown"
    );
  });

  it("unknown or invalid fetch times are labelled, never shown as current", () => {
    expect(formatFreshnessLabel(undefined, now)).toContain("Freshness unknown");
    expect(formatFreshnessLabel(null, now)).toContain("Freshness unknown");
    expect(formatFreshnessLabel("not-a-date", now)).toContain("Freshness unknown");
    expect(formatFreshnessLabel(new Date(now.getTime() + 60_000), now)).toContain(
      "in the future"
    );
  });
});
