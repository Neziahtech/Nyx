import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";

// Vitest runs without @vitejs/plugin-react, so classic JSX in .tsx components
// expects globalThis.React to be defined during SSR component tests.
(globalThis as unknown as { React: typeof React }).React = React;

// Mock Horizon client so no test can touch the network.
vi.mock("../lib/stellar/client", () => ({
  horizon: {
    accounts: () => ({ accountId: () => ({ call: vi.fn() }) }),
  },
  withTimeout: (promise: Promise<unknown>) => promise,
  MIN_REFRESH_INTERVAL_MS: 10_000,
  HORIZON_TIMEOUT_MS: 15_000,
}));

const mockUseWallet = vi.fn();
vi.mock("../components/WalletProvider", () => ({
  useWallet: () => mockUseWallet(),
}));

import {
  FALLBACK_BASE_FEE_STROOPS,
  RESERVE_REFUND_COPY,
  STALE_ACCOUNT_MS,
  isAccountDataStale,
  simulateTrustlinePreflight,
} from "../lib/stellar/trustline-preflight";
import {
  getBalances,
  getReserveInfo,
  type AccountRecord,
  type Balance,
  type ReserveInfo,
} from "../lib/stellar/account";
import { TrustlineManager } from "../components/TrustlineManager";

const OWN_KEY = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));
const ISSUER_A = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(2));
const ISSUER_B = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(3));
const UNKNOWN_ISSUER = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(9));

const NOW = 1_700_000_000_000;

function makeReserve(subentryCount: number): ReserveInfo {
  const total = 1 + 0.5 * subentryCount;
  return {
    baseReserveXlm: "1",
    perEntryReserveXlm: "0.5",
    subentryCount,
    totalReserved: total.toFixed(7),
  };
}

describe("simulateTrustlinePreflight", () => {
  it("returns ok with exact spendable-after math when spendable XLM is sufficient", () => {
    const balances: Balance[] = [{ assetCode: "native", total: "10.0000000" }];
    const result = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances,
      reserve: makeReserve(0), // 1.0 XLM reserved -> 9.0 XLM spendable
      assetCode: "USDC",
      assetIssuer: ISSUER_A,
      baseFeeStroops: "100",
      fetchedAt: NOW - 5_000,
      nowMs: NOW,
    });

    expect(result.verdict).toBe("ok");
    expect(result.severity).toBe("ok");
    expect(result.canSubmit).toBe(true);
    expect(result.isStale).toBe(false);
    expect(result.warnings).toEqual([]);
    expect(result.math).toEqual({
      spendableBeforeXlm: "9",
      reserveDeltaXlm: "0.5",
      feeXlm: "0.00001",
      totalRequiredXlm: "0.50001",
      spendableAfterXlm: "8.49999",
      shortfallXlm: null,
      feeEstimated: false,
    });
    expect(result.refundCopy).toBe(RESERVE_REFUND_COPY);
  });

  it("exact-boundary case: spendable === reserve + fee passes; one stroop less blocks", () => {
    // 1.0 base reserve + 0.50001 required = 1.5000100 XLM exact boundary
    const exactPass = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances: [{ assetCode: "native", total: "1.5000100" }],
      reserve: makeReserve(0),
      assetCode: "USDC",
      assetIssuer: ISSUER_A,
      baseFeeStroops: "100",
      fetchedAt: NOW,
      nowMs: NOW,
    });
    expect(exactPass.verdict).toBe("ok");
    expect(exactPass.severity).toBe("ok");
    expect(exactPass.canSubmit).toBe(true);
    expect(exactPass.math?.spendableAfterXlm).toBe("0");
    expect(exactPass.math?.shortfallXlm).toBeNull();

    // One stroop less: 1.5000099 XLM -> spendable is 0.5000099 XLM (short by 0.0000001 XLM)
    const oneStroopShort = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances: [{ assetCode: "native", total: "1.5000099" }],
      reserve: makeReserve(0),
      assetCode: "USDC",
      assetIssuer: ISSUER_A,
      baseFeeStroops: "100",
      fetchedAt: NOW,
      nowMs: NOW,
    });
    expect(oneStroopShort.verdict).toBe("insufficient");
    expect(oneStroopShort.severity).toBe("block");
    expect(oneStroopShort.canSubmit).toBe(false);
    expect(oneStroopShort.math?.spendableAfterXlm).toBeNull();
    expect(oneStroopShort.math?.shortfallXlm).toBe("0.0000001");
  });

  it("blocks duplicate trustlines (case-sensitive on code and exact on issuer)", () => {
    const balances: Balance[] = [
      { assetCode: "native", total: "20.0000000" },
      { assetCode: "USDC", assetIssuer: ISSUER_A, total: "5.0000000" },
    ];
    const reserve = makeReserve(1);

    // Exact match -> blocked as duplicate
    const dup = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances,
      reserve,
      assetCode: "USDC",
      assetIssuer: ISSUER_A,
      baseFeeStroops: "100",
      fetchedAt: NOW,
      nowMs: NOW,
    });
    expect(dup.verdict).toBe("duplicate");
    expect(dup.severity).toBe("block");
    expect(dup.canSubmit).toBe(false);

    // Different case on code, same issuer -> allowed (case-sensitive)
    const diffCase = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances,
      reserve,
      assetCode: "usdc",
      assetIssuer: ISSUER_A,
      baseFeeStroops: "100",
      fetchedAt: NOW,
      nowMs: NOW,
    });
    expect(diffCase.verdict).toBe("ok");
    expect(diffCase.canSubmit).toBe(true);

    // Copycat code, different issuer -> allowed (existing issuer-confirmation behaviour)
    const copycat = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances,
      reserve,
      assetCode: "USDC",
      assetIssuer: ISSUER_B,
      baseFeeStroops: "100",
      fetchedAt: NOW,
      nowMs: NOW,
    });
    expect(copycat.verdict).toBe("ok");
    expect(copycat.canSubmit).toBe(true);
  });

  it("blocks when issuer equals own account", () => {
    const result = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances: [{ assetCode: "native", total: "20.0000000" }],
      reserve: makeReserve(0),
      assetCode: "MYTOKEN",
      assetIssuer: OWN_KEY,
      baseFeeStroops: "100",
      fetchedAt: NOW,
      nowMs: NOW,
    });
    expect(result.verdict).toBe("self-issuer");
    expect(result.severity).toBe("block");
    expect(result.canSubmit).toBe(false);
  });

  it("shows fund-first guidance instead of reserve math for unfunded accounts", () => {
    const result = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances: [],
      reserve: null,
      notFunded: true,
      assetCode: "USDC",
      assetIssuer: ISSUER_A,
      fetchedAt: null,
      nowMs: NOW,
    });
    expect(result.verdict).toBe("unfunded");
    expect(result.severity).toBe("warning");
    expect(result.canSubmit).toBe(true);
    expect(result.math).toBeNull();
    expect(result.message).toMatch(/Fund it with XLM first/i);
    expect(result.warnings.some((w) => w.code === "unfunded-account")).toBe(true);
  });

  it("warns about zero-balance existing trustlines without blocking submit", () => {
    const balances: Balance[] = [
      { assetCode: "native", total: "10.0000000" },
      { assetCode: "EURT", assetIssuer: ISSUER_B, total: "0.0000000" },
    ];
    const result = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances,
      reserve: makeReserve(1),
      assetCode: "USDC",
      assetIssuer: ISSUER_A,
      baseFeeStroops: "100",
      fetchedAt: NOW,
      nowMs: NOW,
    });
    expect(result.verdict).toBe("ok");
    expect(result.canSubmit).toBe(true);
    expect(result.warnings.some((w) => w.code === "zero-balance-trustline")).toBe(true);
  });

  it("does not double-count subentries when offers/signers inflate subentryCount", () => {
    // Account has 1 trustline, plus 4 offers/signers -> subentry_count = 5
    // Total reserved = 1 + 0.5 * 5 = 3.5 XLM.
    // Total XLM = 4.0000100 -> spendable = 0.5000100 -> exact pass!
    // If trustlines were double-counted, reserved would be 4.0 and this would falsely fail.
    const account = {
      subentry_count: 5,
      balances: [
        { asset_type: "native", balance: "4.0000100" },
        {
          asset_type: "credit_alphanum4",
          asset_code: "EURT",
          asset_issuer: ISSUER_B,
          balance: "10.0000000",
          limit: "1000.0000000",
        },
      ],
    } as unknown as AccountRecord;

    const balances = getBalances(account);
    const reserve = getReserveInfo(account);
    expect(reserve.totalReserved).toBe("3.5000000");

    const result = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances,
      reserve,
      assetCode: "USDC",
      assetIssuer: ISSUER_A,
      baseFeeStroops: "100",
      fetchedAt: NOW,
      nowMs: NOW,
    });
    expect(result.verdict).toBe("ok");
    expect(result.math?.spendableBeforeXlm).toBe("0.50001");
    expect(result.math?.spendableAfterXlm).toBe("0");
  });

  it("uses documented fallback fee and labels it estimated when fee is unavailable", () => {
    for (const missingFee of [undefined, null, "", "not-a-number"]) {
      const result = simulateTrustlinePreflight({
        ownPublicKey: OWN_KEY,
        balances: [{ assetCode: "native", total: "10.0000000" }],
        reserve: makeReserve(0),
        assetCode: "USDC",
        assetIssuer: ISSUER_A,
        baseFeeStroops: missingFee,
        fetchedAt: NOW,
        nowMs: NOW,
      });
      expect(FALLBACK_BASE_FEE_STROOPS).toBe("100");
      expect(result.math?.feeEstimated).toBe(true);
      expect(result.math?.feeXlm).toBe("0.00001");
      expect(result.warnings.some((w) => w.code === "fee-estimated")).toBe(true);
      expect(result.canSubmit).toBe(true);
    }
  });

  it("stays silent on issuer existence when issuer format is valid (no network check)", () => {
    const result = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances: [{ assetCode: "native", total: "10.0000000" }],
      reserve: makeReserve(0),
      assetCode: "NEWCOIN",
      assetIssuer: UNKNOWN_ISSUER,
      baseFeeStroops: "100",
      fetchedAt: NOW,
      nowMs: NOW,
    });
    expect(result.verdict).toBe("ok");
    expect(result.message).not.toMatch(/exists|verified/i);
  });

  it("labels stale account data and recomputes cleanly when balances refresh", () => {
    expect(isAccountDataStale(null, NOW)).toBe(true);
    expect(isAccountDataStale(NOW - STALE_ACCOUNT_MS - 1, NOW)).toBe(true);
    expect(isAccountDataStale(NOW - STALE_ACCOUNT_MS, NOW)).toBe(false);

    const stale = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances: [{ assetCode: "native", total: "1.2000000" }],
      reserve: makeReserve(0),
      assetCode: "USDC",
      assetIssuer: ISSUER_A,
      baseFeeStroops: "100",
      fetchedAt: NOW - STALE_ACCOUNT_MS - 5_000,
      nowMs: NOW,
    });
    expect(stale.isStale).toBe(true);
    expect(stale.verdict).toBe("insufficient");
    expect(stale.warnings.some((w) => w.code === "stale-account-data")).toBe(true);

    // After refresh with more XLM and fresh fetchedAt
    const refreshed = simulateTrustlinePreflight({
      ownPublicKey: OWN_KEY,
      balances: [{ assetCode: "native", total: "10.0000000" }],
      reserve: makeReserve(0),
      assetCode: "USDC",
      assetIssuer: ISSUER_A,
      baseFeeStroops: "100",
      fetchedAt: NOW,
      nowMs: NOW,
    });
    expect(refreshed.isStale).toBe(false);
    expect(refreshed.verdict).toBe("ok");
    expect(refreshed.canSubmit).toBe(true);
  });
});

describe("TrustlineManager preflight rendering & submit gating", () => {
  it("renders fund-first guidance when account is unfunded without reserve math", () => {
    mockUseWallet.mockReturnValue({
      publicKey: OWN_KEY,
      account: null,
      balances: [],
      reserve: null,
      notFunded: true,
      status: "ready",
      fetchedAt: null,
      signAndSubmit: vi.fn(),
      friendlyError: (e: unknown) => String(e),
      refresh: vi.fn(),
    });

    const html = renderToStaticMarkup(React.createElement(TrustlineManager));
    expect(html).toContain('data-testid="trustline-preflight"');
    expect(html).toContain("Account not funded yet");
    expect(html).toContain("Fund it with XLM first");
    expect(html).not.toContain("Spendable now");
    expect(html).toContain(RESERVE_REFUND_COPY);
  });

  it("renders Add trustline enabled for a funded account with no hard verdict", () => {
    mockUseWallet.mockReturnValue({
      publicKey: OWN_KEY,
      account: { sequence: "1", balances: [] },
      balances: [{ assetCode: "native", total: "10.0000000" }],
      reserve: makeReserve(0),
      notFunded: false,
      status: "ready",
      fetchedAt: Date.now(),
      signAndSubmit: vi.fn(),
      friendlyError: (e: unknown) => String(e),
      refresh: vi.fn(),
    });

    const html = renderToStaticMarkup(React.createElement(TrustlineManager));
    expect(html).toContain("Add trustline");
    // Button should not have the HTML disabled attribute when there is no hard verdict and status is ready
    expect(html).not.toMatch(
      /<button[^>]*\sdisabled(?:=|\s|>)[^>]*>Add trustline<\/button>/
    );
  });
});
