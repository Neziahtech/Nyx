import { describe, expect, it } from "vitest";

import {
  buildFeeRows,
  checkLimits,
  computeFee,
  feeAssetKey,
  normalizeAnchorInfo,
  parseDecimal,
  type AnchorAssetFee,
  type AnchorInfoSnapshot,
  type FieldValue,
} from "../lib/anchors/fees";
import { rational, type Rational } from "../lib/stellar/rational";
import { toStroops } from "../lib/stellar/validation";

const ISSUER_A = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const ISSUER_B = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

// Synthetic /info shapes (example anchors only).
const SEP6_INFO = {
  deposit: {
    USDC: {
      enabled: true,
      authentication_required: true,
      fee_fixed: 0.5, // number form
      fee_percent: 1,
      min_amount: 10,
      max_amount: 10000,
    },
    EURC: { enabled: false },
  },
  withdraw: {
    USDC: {
      enabled: true,
      fee_fixed: "1.5", // string form
      fee_percent: "0.5",
      types: { bank_account: { fields: {} } },
    },
  },
  fee: { enabled: false },
  transactions: { enabled: true },
};

const SEP24_INFO = {
  deposit: {
    USDC: {
      enabled: true,
      fee_fixed: "0",
      fee_percent: "0.25",
      min_amount: "1",
      max_amount: "5000",
    },
  },
  withdraw: { USDC: { enabled: true } },
  fee: { enabled: true, authentication_required: false },
};

function snapshot(
  overrides: Partial<AnchorInfoSnapshot> & { info: unknown }
): AnchorInfoSnapshot {
  return {
    anchorId: "anchor-a",
    anchorName: "Anchor A (example.com)",
    sep: 6,
    fetchedAt: 1_000,
    issuers: { USDC: ISSUER_A, EURC: ISSUER_A },
    ...overrides,
  };
}

function entry(partial: Partial<AnchorAssetFee> = {}): AnchorAssetFee {
  const value = <T>(v: T): FieldValue<T> => ({ kind: "value", value: v });
  return {
    anchorId: "a",
    anchorName: "A",
    sep: 24,
    asset: { code: "USDC", issuer: ISSUER_A },
    direction: "deposit",
    fetchedAt: 0,
    enabled: value(true),
    feeFixed: value(rational(0n, 1n)),
    feePercent: value(rational(0n, 1n)),
    minAmount: { kind: "not-advertised" },
    maxAmount: { kind: "not-advertised" },
    ...partial,
  };
}

const pct = (n: bigint, d = 1n): FieldValue<Rational> => ({
  kind: "value",
  value: rational(n, d),
});
const amt = (text: string) => toStroops(text);

describe("parseDecimal", () => {
  it("accepts decimal strings and numbers as the same exact value", () => {
    expect(parseDecimal("0.5")).toEqual(rational(1n, 2n));
    expect(parseDecimal(0.5)).toEqual(rational(1n, 2n));
    expect(parseDecimal("1")).toEqual(rational(1n, 1n));
    expect(parseDecimal(0)).toEqual(rational(0n, 1n));
    expect(parseDecimal("0")).toEqual(rational(0n, 1n));
    expect(parseDecimal("  2.50 ")).toEqual(rational(5n, 2n));
  });

  it("reads a JSON number's exponent form exactly", () => {
    expect(parseDecimal(1e-7)).toEqual(rational(1n, 10_000_000n));
    expect(parseDecimal(2.5e3)).toEqual(rational(2500n, 1n));
  });

  it("rejects garbage with null instead of coercing it", () => {
    for (const bad of [
      "",
      "  ",
      "abc",
      "1,5",
      "-1",
      "+1",
      ".5",
      "5.",
      "1e3", // exponent only for numbers
      "0x10",
      "1".repeat(60),
      -1,
      NaN,
      Infinity,
      true,
      {},
      [],
      null,
      undefined,
    ]) {
      expect(parseDecimal(bad)).toBeNull();
    }
  });
});

describe("normalizeAnchorInfo: SEP-6 and SEP-24 shapes", () => {
  it("produces one typed entry per asset and direction", () => {
    const { entries, unresolved, warnings } = normalizeAnchorInfo(
      snapshot({ info: SEP6_INFO })
    );
    expect(unresolved).toEqual([]);
    expect(warnings).toEqual([]);
    expect(entries.map((e) => `${e.direction}:${e.asset.code}`)).toEqual([
      "deposit:USDC",
      "deposit:EURC",
      "withdraw:USDC",
    ]);
    const dep = entries[0];
    expect(dep.feeFixed).toEqual({ kind: "value", value: rational(1n, 2n) });
    expect(dep.feePercent).toEqual({ kind: "value", value: rational(1n, 1n) });
    expect(dep.minAmount).toEqual({ kind: "value", value: rational(10n, 1n) });
    expect(dep.maxAmount).toEqual({ kind: "value", value: rational(10000n, 1n) });
    expect(dep.enabled).toEqual({ kind: "value", value: true });
    // String-typed fields read the same as number-typed ones.
    const wd = entries[2];
    expect(wd.feeFixed).toEqual({ kind: "value", value: rational(3n, 2n) });
    expect(wd.feePercent).toEqual({ kind: "value", value: rational(1n, 2n) });
  });

  it("reads SEP-24 info, keeping an advertised 0 distinct from a missing field", () => {
    const { entries } = normalizeAnchorInfo(snapshot({ sep: 24, info: SEP24_INFO }));
    const dep = entries.find((e) => e.direction === "deposit")!;
    expect(dep.feeFixed).toEqual({ kind: "value", value: rational(0n, 1n) }); // advertised 0
    const wd = entries.find((e) => e.direction === "withdraw")!;
    expect(wd.feeFixed).toEqual({ kind: "not-advertised" }); // never 0
    expect(wd.feePercent).toEqual({ kind: "not-advertised" });
    expect(wd.minAmount).toEqual({ kind: "not-advertised" });
  });

  it("treats null as not advertised and marks unusable values invalid", () => {
    const { entries } = normalizeAnchorInfo(
      snapshot({
        info: {
          deposit: {
            USDC: {
              enabled: "yes",
              fee_fixed: null,
              fee_percent: "abc",
              min_amount: -5,
              max_amount: {},
            },
            EURC: { enabled: true, fee_percent: 101 },
          },
        },
      })
    );
    const [usdc, eurc] = entries;
    expect(usdc.enabled.kind).toBe("invalid");
    expect(usdc.feeFixed).toEqual({ kind: "not-advertised" });
    expect(usdc.feePercent.kind).toBe("invalid");
    expect(usdc.minAmount.kind).toBe("invalid");
    expect(usdc.maxAmount.kind).toBe("invalid");
    expect(eurc.feePercent.kind).toBe("invalid"); // over 100 %
  });

  it("keeps same-code assets from different issuers apart", () => {
    const a = normalizeAnchorInfo(snapshot({ info: SEP6_INFO })).entries[0];
    const b = normalizeAnchorInfo(
      snapshot({ anchorId: "anchor-b", info: SEP6_INFO, issuers: { USDC: ISSUER_B } })
    ).entries[0];
    expect(a.asset.code).toBe(b.asset.code);
    expect(feeAssetKey(a.asset)).not.toBe(feeAssetKey(b.asset));
  });

  it("identifies native XLM by a null issuer", () => {
    const { entries } = normalizeAnchorInfo(
      snapshot({ info: { deposit: { XLM: { enabled: true } } }, issuers: { XLM: null } })
    );
    expect(feeAssetKey(entries[0].asset)).toBe("native");
  });

  it("reports codes with no issuer as unresolved instead of guessing", () => {
    const { entries, unresolved } = normalizeAnchorInfo(
      snapshot({ info: SEP6_INFO, issuers: { USDC: ISSUER_A } })
    );
    expect(entries.map((e) => e.asset.code)).not.toContain("EURC");
    expect(unresolved).toEqual([{ code: "EURC", direction: "deposit" }]);
  });

  it("skips malformed sections with a warning and never throws", () => {
    for (const info of [null, "x", [], 42]) {
      const result = normalizeAnchorInfo(snapshot({ info }));
      expect(result.entries).toEqual([]);
      expect(result.warnings.length).toBeGreaterThan(0);
    }
    const mixed = normalizeAnchorInfo(
      snapshot({
        info: {
          deposit: "nope",
          withdraw: { USDC: { enabled: true }, BAD: "x", "not a code!": {} },
        },
      })
    );
    expect(mixed.entries.map((e) => e.asset.code)).toEqual(["USDC"]);
    expect(mixed.warnings).toHaveLength(3);
  });

  it("ignores prototype-pollution keys in untrusted /info", () => {
    const info = JSON.parse(
      '{"deposit":{"__proto__":{"enabled":true},"USDC":{"enabled":true}}}'
    );
    const { entries } = normalizeAnchorInfo(snapshot({ info }));
    expect(entries.map((e) => e.asset.code)).toEqual(["USDC"]);
    expect(({} as Record<string, unknown>).enabled).toBeUndefined();
  });
});

describe("computeFee: exact percent math with documented rounding (up to a stroop)", () => {
  it("is exact when the percent part lands on a whole stroop", () => {
    // 1 % of 100 stroops = 1 stroop
    const r = computeFee(entry({ feePercent: pct(1n) }), 100n);
    expect(r).toMatchObject({ kind: "exact", feeStroops: 1n, exact: true });
  });

  it("rounds a fractional-stroop fee UP at the 1-stroop boundary", () => {
    // 1 % of 1 stroop = 0.01 stroop → 1 stroop, flagged as rounded
    const r = computeFee(entry({ feePercent: pct(1n) }), 1n);
    expect(r).toMatchObject({
      kind: "exact",
      feeStroops: 1n,
      exact: false,
      fee: "0.0000001",
    });
  });

  it("rounds up other fractional cases, never down", () => {
    // 0.5 % of 3 stroops = 0.015 → 1
    expect(computeFee(entry({ feePercent: pct(1n, 2n) }), 3n)).toMatchObject({
      feeStroops: 1n,
      exact: false,
    });
    // 1 % of 101 stroops = 1.01 → 2
    expect(computeFee(entry({ feePercent: pct(1n) }), 101n)).toMatchObject({
      feeStroops: 2n,
      exact: false,
    });
    // 1 % of 199 stroops = 1.99 → 2
    expect(computeFee(entry({ feePercent: pct(1n) }), 199n)).toMatchObject({
      feeStroops: 2n,
    });
    // 33.333333 % of 7 stroops = 2.333… → 3
    expect(
      computeFee(entry({ feePercent: pct(33_333_333n, 1_000_000n) }), 7n)
    ).toMatchObject({ feeStroops: 3n, exact: false });
  });

  it("adds a fixed fee exactly, including sub-stroop fixed fees", () => {
    // 0.5 + 1 % of 100 XLM = 1.5 exactly
    const r = computeFee(
      entry({ feeFixed: pct(1n, 2n), feePercent: pct(1n) }),
      amt("100")
    );
    expect(r).toMatchObject({ kind: "exact", fee: "1.5", exact: true });
    // fixed 0.00000015 (1.5 stroops) + 0 % → 2 stroops, rounded up
    const sub = computeFee(
      entry({ feeFixed: pct(15n, 100_000_000n), feePercent: pct(0n) }),
      amt("5")
    );
    expect(sub).toMatchObject({ feeStroops: 2n, exact: false });
  });

  it("stays exact for the largest amount with no float drift", () => {
    const amount = amt("922337203685.4775807"); // max int64 stroops
    const percent = rational(999_999_999n, 10_000_000n); // 99.9999999 %
    const expected =
      (amount * percent.numerator + 100n * percent.denominator - 1n) /
      (100n * percent.denominator);
    const r = computeFee(
      entry({ feePercent: { kind: "value", value: percent } }),
      amount
    );
    expect(r).toMatchObject({ kind: "exact", feeStroops: expected });
  });

  it("an advertised zero fee is a real 0, not unknown", () => {
    expect(computeFee(entry(), amt("50"))).toMatchObject({
      kind: "exact",
      feeStroops: 0n,
      fee: "0",
    });
  });

  it("is partial when only one fee field is advertised, never an exact total", () => {
    const onlyFixed = computeFee(
      entry({ feePercent: { kind: "not-advertised" }, feeFixed: pct(2n) }),
      amt("100")
    );
    expect(onlyFixed).toMatchObject({
      kind: "partial",
      known: "2",
      missing: "fee_percent",
    });
    const onlyPercent = computeFee(
      entry({ feeFixed: { kind: "not-advertised" }, feePercent: pct(1n) }),
      amt("100")
    );
    expect(onlyPercent).toMatchObject({
      kind: "partial",
      known: "1",
      missing: "fee_fixed",
    });
  });

  it("is unknown, not 0, when nothing is advertised or the data is invalid", () => {
    const none = computeFee(
      entry({
        feeFixed: { kind: "not-advertised" },
        feePercent: { kind: "not-advertised" },
      }),
      amt("100")
    );
    expect(none).toEqual({ kind: "unknown", reason: "not-advertised" });
    const bad = computeFee(
      entry({ feeFixed: { kind: "invalid", reason: "x" }, feePercent: pct(1n) }),
      amt("100")
    );
    expect(bad).toEqual({ kind: "unknown", reason: "invalid" });
  });

  it("reports a disabled direction as disabled", () => {
    expect(
      computeFee(entry({ enabled: { kind: "value", value: false } }), amt("1"))
    ).toEqual({ kind: "disabled" });
  });
});

describe("checkLimits: flagged exactly at the boundaries", () => {
  const limited = entry({
    minAmount: { kind: "value", value: rational(10n, 1n) },
    maxAmount: { kind: "value", value: rational(1000n, 1n) },
  });

  it("flags below min and above max without hiding anything", () => {
    expect(checkLimits(limited, amt("9.9999999"))).toEqual({
      kind: "below-min",
      min: "10",
    });
    expect(checkLimits(limited, amt("1000.0000001"))).toEqual({
      kind: "above-max",
      max: "1000",
    });
  });

  it("treats exactly min and exactly max as within limits", () => {
    expect(checkLimits(limited, amt("10"))).toEqual({ kind: "ok" });
    expect(checkLimits(limited, amt("1000"))).toEqual({ kind: "ok" });
  });

  it("handles fractional limits exactly", () => {
    const e = entry({ minAmount: { kind: "value", value: rational(1n, 3n) } });
    expect(checkLimits(e, 3_333_333n).kind).toBe("below-min"); // 0.3333333 < 1/3
    expect(checkLimits(e, 3_333_334n).kind).toBe("ok");
  });

  it("checks only the limits that are advertised", () => {
    const minOnly = entry({ minAmount: { kind: "value", value: rational(5n, 1n) } });
    expect(checkLimits(minOnly, amt("1000000"))).toEqual({ kind: "ok" });
    expect(checkLimits(entry(), amt("1"))).toEqual({ kind: "not-advertised" });
  });
});

describe("buildFeeRows: sorting", () => {
  const fixedFee = (id: string, fee: bigint) =>
    entry({ anchorId: id, feeFixed: pct(fee), feePercent: pct(0n) });
  const unknown = (id: string) =>
    entry({
      anchorId: id,
      feeFixed: { kind: "not-advertised" },
      feePercent: { kind: "not-advertised" },
    });
  const ids = (rows: ReturnType<typeof buildFeeRows>) =>
    rows.map((r) => r.entry.anchorId);

  it("sorts by computed total ascending", () => {
    const rows = buildFeeRows(
      [fixedFee("c", 3n), fixedFee("a", 1n), fixedFee("b", 2n)],
      amt("10")
    );
    expect(ids(rows)).toEqual(["a", "b", "c"]);
  });

  it("never ranks unknown or partial fees ahead of a known fee", () => {
    const partialZero = entry({
      anchorId: "partial",
      feeFixed: { kind: "not-advertised" },
      feePercent: pct(0n), // known part is 0, but the total is not known
    });
    const rows = buildFeeRows(
      [unknown("unk"), partialZero, fixedFee("expensive", 50n)],
      amt("10")
    );
    expect(ids(rows)).toEqual(["expensive", "unk", "partial"]);
  });

  it("is stable for ties and keeps unknowns in input order", () => {
    const rows = buildFeeRows(
      [
        unknown("u1"),
        fixedFee("t1", 2n),
        fixedFee("t2", 2n),
        unknown("u2"),
        fixedFee("t0", 2n),
      ],
      amt("10")
    );
    expect(ids(rows)).toEqual(["t1", "t2", "t0", "u1", "u2"]);
  });

  it("puts a disabled direction last, after unknowns", () => {
    const disabled = entry({ anchorId: "off", enabled: { kind: "value", value: false } });
    const rows = buildFeeRows([disabled, unknown("unk"), fixedFee("ok", 9n)], amt("10"));
    expect(ids(rows)).toEqual(["ok", "unk", "off"]);
  });

  it("keeps rows that violate limits, flagging them", () => {
    const tooBig = entry({
      anchorId: "limited",
      feeFixed: pct(1n),
      feePercent: pct(0n),
      maxAmount: { kind: "value", value: rational(5n, 1n) },
    });
    const rows = buildFeeRows([tooBig, fixedFee("free", 2n)], amt("10"));
    expect(ids(rows)).toEqual(["limited", "free"]); // still listed and still sorted by fee
    expect(rows[0].limits).toEqual({ kind: "above-max", max: "5" });
  });

  it("keeps input order and computes nothing without an amount", () => {
    const rows = buildFeeRows([fixedFee("z", 9n), fixedFee("a", 1n)], null);
    expect(ids(rows)).toEqual(["z", "a"]);
    expect(rows.every((r) => r.fee === null && r.limits === null)).toBe(true);
  });
});
