import { beforeEach, describe, expect, it, vi } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";

const { mockCall, mockClaimableBuilder } = vi.hoisted(() => ({
  mockCall: vi.fn(),
  mockClaimableBuilder: {} as Record<string, unknown>,
}));

Object.assign(mockClaimableBuilder, {
  claimant: vi.fn(() => mockClaimableBuilder),
  limit: vi.fn(() => mockClaimableBuilder),
  cursor: vi.fn(() => mockClaimableBuilder),
  call: mockCall,
});

vi.mock("../lib/stellar/client", () => ({
  horizon: {
    claimableBalances: () => mockClaimableBuilder,
  },
  withTimeout: <T>(promise: Promise<T>) => promise,
  HORIZON_TIMEOUT_MS: 15_000,
  MIN_REFRESH_INTERVAL_MS: 10_000,
}));

import {
  decodePredicate,
  describePredicate,
  evaluatePredicate,
  fetchClaimableBalances,
  fetchClaimableBalancesPage,
  formatCountdown,
  formatStroops,
  MAX_PREDICATE_DEPTH,
  normalizeClaimableBalance,
  parseAmountToStroops,
  parseClaimableAsset,
  type RawHorizonClaimableBalance,
  type RawHorizonPredicate,
} from "../lib/stellar/claimable";

const ACCOUNT = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));
const OTHER = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(2));
const ISSUER = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(3));
const SPONSOR = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(4));

const T_2026 = Date.UTC(2026, 0, 1, 0, 0, 0);
const T_2027 = Date.UTC(2027, 0, 1, 0, 0, 0);
const T_2028 = Date.UTC(2028, 0, 1, 0, 0, 0);

describe("stroop amount parsing and formatting", () => {
  it("parses and formats exact BigInt stroops without floating-point drift", () => {
    expect(parseAmountToStroops("0.0000001")).toBe(1n);
    expect(parseAmountToStroops("10.5000000")).toBe(105_000_000n);
    expect(parseAmountToStroops("922337203685.4775807")).toBe(9_223_372_036_854_775_807n);

    expect(formatStroops(1n)).toBe("0.0000001");
    expect(formatStroops(105_000_000n)).toBe("10.5");
    expect(formatStroops(100_000_000n)).toBe("10");
    expect(formatStroops(9_223_372_036_854_775_807n)).toBe("922337203685.4775807");
  });

  it("rejects malformed amounts", () => {
    expect(() => parseAmountToStroops("-1")).toThrow();
    expect(() => parseAmountToStroops("1.12345678")).toThrow();
    expect(() => parseAmountToStroops("abc")).toThrow();
  });
});

describe("parseClaimableAsset", () => {
  it("normalises native and issued assets", () => {
    expect(parseClaimableAsset("native")).toEqual({
      code: "native",
      issuer: null,
      isNative: true,
    });
    expect(parseClaimableAsset(`USDC:${ISSUER}`)).toEqual({
      code: "USDC",
      issuer: ISSUER,
      isNative: false,
    });
  });
});

describe("decodePredicate", () => {
  it("decodes unconditional, abs_before (epoch & ISO), rel_before, and/or/not", () => {
    expect(decodePredicate({ unconditional: true })).toEqual({ kind: "unconditional" });

    expect(
      decodePredicate({
        abs_before: "2027-01-01T00:00:00Z",
        abs_before_epoch: String(T_2027 / 1000),
      })
    ).toEqual({
      kind: "abs_before",
      epochMs: T_2027,
      iso: "2027-01-01T00:00:00Z",
    });

    expect(decodePredicate({ abs_before: "2027-01-01T00:00:00Z" })).toEqual({
      kind: "abs_before",
      epochMs: T_2027,
      iso: "2027-01-01T00:00:00Z",
    });

    expect(decodePredicate({ rel_before: "86400" })).toEqual({
      kind: "rel_before",
      seconds: 86400n,
    });

    expect(
      decodePredicate({
        and: [
          { not: { abs_before: "2027-01-01T00:00:00Z" } },
          { abs_before: "2028-01-01T00:00:00Z" },
        ],
      })
    ).toEqual({
      kind: "and",
      left: {
        kind: "not",
        inner: { kind: "abs_before", epochMs: T_2027, iso: "2027-01-01T00:00:00Z" },
      },
      right: { kind: "abs_before", epochMs: T_2028, iso: "2028-01-01T00:00:00Z" },
    });
  });

  it("caps deeply nested predicates at MAX_PREDICATE_DEPTH", () => {
    let raw: RawHorizonPredicate = { unconditional: true };
    for (let i = 0; i < MAX_PREDICATE_DEPTH + 3; i += 1) {
      raw = { not: raw };
    }
    const decoded = decodePredicate(raw);
    expect(evaluatePredicate(decoded, T_2026)).toEqual({
      status: "indeterminate",
      reason: "depth-exceeded",
    });
  });

  it("returns unknown for unrecognised shapes", () => {
    expect(decodePredicate({})).toEqual({ kind: "unknown" });
    expect(decodePredicate(null)).toEqual({ kind: "unknown" });
  });
});

describe("evaluatePredicate", () => {
  it("evaluates unconditional as claimable-now with no expiry", () => {
    expect(evaluatePredicate({ kind: "unconditional" }, T_2026)).toEqual({
      status: "claimable-now",
      expiresAtMs: null,
    });
  });

  it("evaluates abs_before including exact expiry boundary", () => {
    const pred = decodePredicate({ abs_before: "2027-01-01T00:00:00Z" });
    expect(evaluatePredicate(pred, T_2027 - 1)).toEqual({
      status: "claimable-now",
      expiresAtMs: T_2027,
    });
    // Exactly at expiry: abs_before(T) is strictly `< T`, so expired!
    expect(evaluatePredicate(pred, T_2027)).toEqual({ status: "expired" });
    expect(evaluatePredicate(pred, T_2027 + 1)).toEqual({ status: "expired" });
  });

  it("evaluates not(abs_before) (claimable after) including exact unlock boundary", () => {
    const pred = decodePredicate({ not: { abs_before: "2027-01-01T00:00:00Z" } });
    expect(evaluatePredicate(pred, T_2027 - 1)).toEqual({
      status: "not-yet",
      earliestAtMs: T_2027,
    });
    // Exactly at unlock: not(abs_before(T)) is `>= T`, so claimable-now!
    expect(evaluatePredicate(pred, T_2027)).toEqual({
      status: "claimable-now",
      expiresAtMs: null,
    });
  });

  it("evaluates a time-window AND predicate across all phases", () => {
    const windowPred = decodePredicate({
      and: [
        { not: { abs_before: "2027-01-01T00:00:00Z" } },
        { abs_before: "2028-01-01T00:00:00Z" },
      ],
    });

    expect(evaluatePredicate(windowPred, T_2026)).toEqual({
      status: "not-yet",
      earliestAtMs: T_2027,
    });
    expect(evaluatePredicate(windowPred, T_2027)).toEqual({
      status: "claimable-now",
      expiresAtMs: T_2028,
    });
    expect(evaluatePredicate(windowPred, T_2028 - 1)).toEqual({
      status: "claimable-now",
      expiresAtMs: T_2028,
    });
    expect(evaluatePredicate(windowPred, T_2028)).toEqual({
      status: "expired",
    });
  });

  it("evaluates impossible time-window AND as expired", () => {
    const impossible = decodePredicate({
      and: [
        { not: { abs_before: "2028-01-01T00:00:00Z" } },
        { abs_before: "2027-01-01T00:00:00Z" },
      ],
    });
    expect(evaluatePredicate(impossible, T_2026)).toEqual({ status: "expired" });
  });

  it("evaluates OR predicates and picks earliest unlock time", () => {
    const orPred = decodePredicate({
      or: [
        { not: { abs_before: "2028-01-01T00:00:00Z" } },
        { not: { abs_before: "2027-01-01T00:00:00Z" } },
      ],
    });
    expect(evaluatePredicate(orPred, T_2026)).toEqual({
      status: "not-yet",
      earliestAtMs: T_2027,
    });
    expect(evaluatePredicate(orPred, T_2027)).toEqual({
      status: "claimable-now",
      expiresAtMs: null,
    });
  });

  it("evaluates not(unconditional) as expired and double negation cleanly", () => {
    expect(
      evaluatePredicate(decodePredicate({ not: { unconditional: true } }), T_2026)
    ).toEqual({
      status: "expired",
    });
    expect(
      evaluatePredicate(
        decodePredicate({ not: { not: { unconditional: true } } }),
        T_2026
      )
    ).toEqual({
      status: "claimable-now",
      expiresAtMs: null,
    });
  });

  it("evaluates relative-time predicates as indeterminate without fabricating a date", () => {
    const rel = decodePredicate({ rel_before: "3600" });
    expect(evaluatePredicate(rel, T_2026)).toEqual({
      status: "indeterminate",
      reason: "relative-time",
    });

    const notRel = decodePredicate({ not: { rel_before: "3600" } });
    expect(evaluatePredicate(notRel, T_2026)).toEqual({
      status: "indeterminate",
      reason: "relative-time",
    });
  });

  it("short-circuits AND with expired and OR with claimable-now when combined with indeterminate", () => {
    // expired AND rel_before => expired
    const andExpired = decodePredicate({
      and: [{ abs_before: "2026-01-01T00:00:00Z" }, { rel_before: "3600" }],
    });
    expect(evaluatePredicate(andExpired, T_2027)).toEqual({ status: "expired" });

    // claimable-now AND rel_before => indeterminate
    const andOpen = decodePredicate({
      and: [{ unconditional: true }, { rel_before: "3600" }],
    });
    expect(evaluatePredicate(andOpen, T_2026)).toEqual({
      status: "indeterminate",
      reason: "relative-time",
    });

    // claimable-now OR rel_before => claimable-now
    const orOpen = decodePredicate({
      or: [{ abs_before: "2027-01-01T00:00:00Z" }, { rel_before: "3600" }],
    });
    expect(evaluatePredicate(orOpen, T_2026)).toEqual({
      status: "claimable-now",
      expiresAtMs: null,
    });

    // not-yet OR rel_before => indeterminate (rel_before might already be claimable)
    const orNotYet = decodePredicate({
      or: [{ not: { abs_before: "2028-01-01T00:00:00Z" } }, { rel_before: "3600" }],
    });
    expect(evaluatePredicate(orNotYet, T_2026)).toEqual({
      status: "indeterminate",
      reason: "relative-time",
    });
  });
});

describe("describePredicate and formatCountdown", () => {
  it("produces plain-language descriptions", () => {
    expect(describePredicate(decodePredicate({ unconditional: true }))).toContain(
      "Unconditional"
    );
    expect(
      describePredicate(decodePredicate({ not: { abs_before: "2027-01-01T00:00:00Z" } }))
    ).toBe("Claimable after 2027-01-01");
    expect(
      describePredicate(decodePredicate({ abs_before: "2027-01-01T00:00:00Z" }))
    ).toBe("Expires 2027-01-01");
    expect(
      describePredicate(
        decodePredicate({
          and: [
            { not: { abs_before: "2027-01-01T00:00:00Z" } },
            { abs_before: "2028-01-01T00:00:00Z" },
          ],
        })
      )
    ).toBe("Claimable after 2027-01-01, expires 2028-01-01");
    expect(describePredicate(decodePredicate({ rel_before: "7200" }))).toContain(
      "cannot be resolved client-side"
    );
  });

  it("formats countdowns cleanly", () => {
    expect(formatCountdown(T_2026, T_2026)).toBeNull();
    expect(formatCountdown(T_2026 - 1000, T_2026)).toBeNull();
    expect(formatCountdown(T_2026 + 30_000, T_2026)).toBe("< 1m");
    expect(formatCountdown(T_2026 + 45 * 60_000, T_2026)).toBe("45m");
    expect(formatCountdown(T_2026 + (2 * 60 + 15) * 60_000, T_2026)).toBe("2h 15m");
    expect(formatCountdown(T_2026 + (3 * 24 + 4) * 3600_000, T_2026)).toBe("3d 4h");
  });
});

describe("fetchClaimableBalances", () => {
  beforeEach(() => {
    mockCall.mockReset();
  });

  it("fetches and normalises Horizon claimable balance fixtures", async () => {
    const records: RawHorizonClaimableBalance[] = [
      {
        id: "00000000cb1",
        asset: "native",
        amount: "25.5000000",
        sponsor: SPONSOR,
        last_modified_ledger: 12345,
        last_modified_time: "2026-06-01T12:00:00Z",
        claimants: [
          { destination: OTHER, predicate: { unconditional: true } },
          {
            destination: ACCOUNT,
            predicate: { not: { abs_before: "2027-01-01T00:00:00Z" } },
          },
        ],
      },
      {
        id: "00000000cb2",
        asset: `USDC:${ISSUER}`,
        amount: "100.0000001",
        last_modified_ledger: 12346,
        claimants: [{ destination: ACCOUNT, predicate: { unconditional: true } }],
      },
    ];
    mockCall.mockResolvedValueOnce({ records });

    const result = await fetchClaimableBalances(ACCOUNT);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      id: "00000000cb1",
      asset: { code: "native", issuer: null, isNative: true },
      amountStroops: 255_000_000n,
      amount: "25.5",
      sponsor: SPONSOR,
      lastModifiedLedger: 12345,
    });
    expect(result[1]).toMatchObject({
      id: "00000000cb2",
      asset: { code: "USDC", issuer: ISSUER, isNative: false },
      amountStroops: 1_000_000_001n,
      amount: "100.0000001",
      sponsor: null,
    });
  });

  it("skips records where the account is not a claimant", () => {
    const raw: RawHorizonClaimableBalance = {
      id: "00000000cb3",
      asset: "native",
      amount: "1.0000000",
      last_modified_ledger: 1,
      claimants: [{ destination: OTHER, predicate: { unconditional: true } }],
    };
    expect(normalizeClaimableBalance(raw, ACCOUNT)).toBeNull();
  });

  it("paginates with paging_token cursor when a full page is returned", async () => {
    const page1Records: RawHorizonClaimableBalance[] = [
      {
        id: "00000000cb1",
        paging_token: "tok-1",
        asset: "native",
        amount: "5.0000000",
        last_modified_ledger: 100,
        claimants: [{ destination: ACCOUNT, predicate: { unconditional: true } }],
      },
      {
        id: "00000000cb2",
        paging_token: "tok-2",
        asset: "native",
        amount: "10.0000000",
        last_modified_ledger: 101,
        claimants: [{ destination: ACCOUNT, predicate: { unconditional: true } }],
      },
    ];
    mockCall.mockResolvedValueOnce({ records: page1Records });

    const page1 = await fetchClaimableBalancesPage(ACCOUNT, undefined, 2);
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBe("tok-2");

    mockCall.mockResolvedValueOnce({ records: [] });
    const page2 = await fetchClaimableBalancesPage(ACCOUNT, "tok-2", 2);
    expect(mockClaimableBuilder.cursor).toHaveBeenCalledWith("tok-2");
    expect(page2.items).toHaveLength(0);
    expect(page2.nextCursor).toBeNull();
  });
});
