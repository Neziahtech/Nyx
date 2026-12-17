import { describe, expect, it } from "vitest";
import { Asset, Networks, StrKey } from "@stellar/stellar-sdk";

import {
  accruedStroops,
  claimableStroops,
  evaluateClaimReadiness,
  fetchStreamView,
  formatStroops,
  isPauseStateUnknown,
  parseStreamPayConfig,
  parseStreamReference,
  resolveAsOfLedger,
  resolveStreamAsset,
  streamPayClaimUrl,
  validateTokenDecimals,
  MAX_TOKEN_DECIMALS,
  streamPhase,
  InvalidStreamReferenceError,
  StreamLookupError,
  StreamNotFoundError,
  WrongStreamContractError,
  type StreamRecord,
  type StreamSnapshot,
  type StreamTransport,
  type StreamView,
} from "../lib/stellar/streampay";
import type { Balance } from "../lib/stellar/account";

/**
 * Fixture-driven tests for the read-only StreamPay companion. No network:
 * the transport is an in-memory fixture map, exactly as the module's
 * injectable-transport design intends.
 */

const SENDER = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));
const RECIPIENT = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(2));
const OTHER = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(3));
const ISSUER = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(4));
const OTHER_ISSUER = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(5));
// The well-known testnet native-XLM Stellar Asset Contract id.
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const TOKEN_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(6));

// A one-hour window: t=1_000 .. 4_600. Total 3_600_0000000 stroops
// (3600 XLM) accrues at exactly 1 XLM (10_000_000 stroops) per second.
const START = 1_000;
const END = 4_600;
const TOTAL = 36_000_000_000n;

function makeStream(overrides: Partial<StreamRecord> = {}): StreamRecord {
  return {
    id: 42n,
    sender: SENDER,
    recipient: RECIPIENT,
    asset: { code: "XLM", issuer: null, contractId: XLM_SAC, decimals: 7 },
    totalStroops: TOTAL,
    claimedStroops: 0n,
    startTime: START,
    endTime: END,
    status: "active",
    pausedAt: null,
    cancelable: true,
    ...overrides,
  };
}

function fixtureTransport(
  streams: Map<bigint, StreamRecord>,
  asOfLedgerTime: number
): StreamTransport {
  return {
    async fetchStream(id: bigint): Promise<StreamSnapshot | null> {
      const stream = streams.get(id);
      if (!stream) return null;
      return { stream, asOfLedgerTime, asOfLedgerSequence: 123_456 };
    },
  };
}

function makeView(stream: StreamRecord, asOfLedgerTime: number): StreamView {
  return {
    stream,
    phase: streamPhase(stream, asOfLedgerTime),
    accruedStroops: accruedStroops(stream, asOfLedgerTime),
    claimableStroops: claimableStroops(stream, asOfLedgerTime),
    asOfLedgerTime,
    pauseStateUnknown: isPauseStateUnknown(stream, asOfLedgerTime),
  };
}

describe("parseStreamReference", () => {
  it("accepts a bare numeric id", () => {
    expect(parseStreamReference("42")).toEqual({ streamId: 42n });
    expect(parseStreamReference("  7  ")).toEqual({ streamId: 7n });
    expect(parseStreamReference("0")).toEqual({ streamId: 0n });
  });

  it("accepts a contract-qualified reference", () => {
    expect(parseStreamReference(`${XLM_SAC}:42`)).toEqual({
      streamId: 42n,
      contractId: XLM_SAC,
    });
  });

  it("rejects malformed references instead of coercing them", () => {
    for (const bad of ["", " ", "abc", "4.2", "-1", "0x2a", "42 streams", "1e3", "+42"]) {
      expect(() => parseStreamReference(bad)).toThrow(InvalidStreamReferenceError);
    }
  });

  it("rejects ids beyond u64 and bad contract checksums", () => {
    expect(() => parseStreamReference("18446744073709551616")).toThrow(
      InvalidStreamReferenceError
    );
    expect(parseStreamReference("18446744073709551615").streamId).toBe(
      18_446_744_073_709_551_615n
    );
    const badContract = `C${"A".repeat(55)}`;
    expect(() => parseStreamReference(`${badContract}:42`)).toThrow(
      InvalidStreamReferenceError
    );
  });
});

describe("accrual and claimable math", () => {
  it("accrues nothing before or exactly at start", () => {
    const stream = makeStream();
    expect(accruedStroops(stream, START - 1)).toBe(0n);
    expect(accruedStroops(stream, START)).toBe(0n);
    expect(claimableStroops(stream, START)).toBe(0n);
    expect(streamPhase(stream, START - 1)).toBe("not-started");
  });

  it("accrues linearly mid-stream, exact to the stroop", () => {
    const stream = makeStream();
    // 1_800 of 3_600 seconds elapsed: exactly half.
    expect(accruedStroops(stream, START + 1_800)).toBe(TOTAL / 2n);
    expect(accruedStroops(stream, START + 1)).toBe(10_000_000n);
    expect(streamPhase(stream, START + 1_800)).toBe("active");
  });

  it("floors fractional stroops like the contract does", () => {
    // 10 stroops over 3 seconds: 3, 6, 10 — never rounded up.
    const stream = makeStream({ totalStroops: 10n, startTime: 0, endTime: 3 });
    expect(accruedStroops(stream, 1)).toBe(3n);
    expect(accruedStroops(stream, 2)).toBe(6n);
    expect(accruedStroops(stream, 3)).toBe(10n);
  });

  it("accrues the full total exactly at end and stays there after", () => {
    const stream = makeStream();
    expect(accruedStroops(stream, END)).toBe(TOTAL);
    expect(accruedStroops(stream, END + 86_400)).toBe(TOTAL);
    expect(streamPhase(stream, END)).toBe("completed");
  });

  it("claimable is accrued minus claimed, floored at zero", () => {
    const stream = makeStream({ claimedStroops: 10_000_000_000n });
    expect(claimableStroops(stream, START + 1_800)).toBe(TOTAL / 2n - 10_000_000_000n);
    // Claimed ahead of accrual (e.g. read at an earlier ledger time):
    // never negative, never invented.
    expect(claimableStroops(stream, START + 10)).toBe(0n);
  });

  it("claimable after full claim is exactly zero", () => {
    const stream = makeStream({ claimedStroops: TOTAL });
    expect(claimableStroops(stream, END)).toBe(0n);
    expect(claimableStroops(stream, END + 1_000)).toBe(0n);
  });

  it("freezes accrual at the pause point", () => {
    const stream = makeStream({ pausedAt: START + 600 });
    expect(accruedStroops(stream, START + 600)).toBe(6_000_000_000n);
    expect(accruedStroops(stream, START + 3_000)).toBe(6_000_000_000n);
    expect(streamPhase(stream, START + 3_000)).toBe("paused");
    expect(claimableStroops(stream, START + 3_000)).toBe(6_000_000_000n);
  });

  it("cancelled streams are settled: streamed = claimed, claimable = 0", () => {
    const stream = makeStream({
      status: "cancelled",
      claimedStroops: 12_345_678_900n,
    });
    expect(streamPhase(stream, START + 1_800)).toBe("cancelled");
    expect(accruedStroops(stream, START + 1_800)).toBe(12_345_678_900n);
    expect(claimableStroops(stream, START + 1_800)).toBe(0n);
    expect(claimableStroops(stream, END + 1)).toBe(0n);
  });

  it("depleted streams show the full total streamed and nothing claimable", () => {
    const stream = makeStream({ status: "depleted", claimedStroops: TOTAL });
    expect(streamPhase(stream, END + 1)).toBe("depleted");
    expect(accruedStroops(stream, END + 1)).toBe(TOTAL);
    expect(claimableStroops(stream, END + 1)).toBe(0n);
  });

  it("handles very large deposits without float drift", () => {
    const huge = 170_141_183_460_469_231_731_687_303_715_884_105_727n; // i128 max
    const stream = makeStream({ totalStroops: huge, startTime: 0, endTime: 3 });
    expect(accruedStroops(stream, 1)).toBe(huge / 3n);
    expect(accruedStroops(stream, 3)).toBe(huge);
  });
});

describe("formatStroops", () => {
  it("formats with exactly 7 decimal places", () => {
    expect(formatStroops(0n)).toBe("0.0000000");
    expect(formatStroops(1n)).toBe("0.0000001");
    expect(formatStroops(10_000_000n)).toBe("1.0000000");
    expect(formatStroops(12_345_678_900n)).toBe("1234.5678900");
    expect(formatStroops(TOTAL)).toBe("3600.0000000");
  });

  it("honours non-7 decimals and signs", () => {
    expect(formatStroops(1_500_000n, 6)).toBe("1.500000");
    expect(formatStroops(-1n)).toBe("-0.0000001");
  });
});

describe("fetchStreamView", () => {
  const streams = new Map<bigint, StreamRecord>([
    [42n, makeStream()],
    [43n, makeStream({ id: 43n, status: "cancelled", claimedStroops: 5n })],
    [44n, makeStream({ id: 44n, claimedStroops: TOTAL / 4n })],
  ]);

  it("renders an active stream end-to-end from fixtures", async () => {
    const view = await fetchStreamView(fixtureTransport(streams, START + 1_800), "42");
    expect(view.phase).toBe("active");
    expect(view.accruedStroops).toBe(TOTAL / 2n);
    expect(view.claimableStroops).toBe(TOTAL / 2n);
    expect(view.asOfLedgerTime).toBe(START + 1_800);
    expect(view.asOfLedgerSequence).toBe(123_456);
  });

  it("covers completed, cancelled, and not-yet-started fixtures", async () => {
    const completed = await fetchStreamView(fixtureTransport(streams, END + 60), "44");
    expect(completed.phase).toBe("completed");
    expect(completed.claimableStroops).toBe(TOTAL - TOTAL / 4n);

    const cancelled = await fetchStreamView(fixtureTransport(streams, START + 60), "43");
    expect(cancelled.phase).toBe("cancelled");
    expect(cancelled.claimableStroops).toBe(0n);

    const notStarted = await fetchStreamView(fixtureTransport(streams, START - 60), "42");
    expect(notStarted.phase).toBe("not-started");
    expect(notStarted.accruedStroops).toBe(0n);
    expect(notStarted.claimableStroops).toBe(0n);
  });

  it("unknown id is a not-found error, not zeroes", async () => {
    await expect(
      fetchStreamView(fixtureTransport(streams, START), "999")
    ).rejects.toThrow(StreamNotFoundError);
  });

  it("malformed id never reaches the transport", async () => {
    let called = false;
    const transport: StreamTransport = {
      async fetchStream() {
        called = true;
        return null;
      },
    };
    await expect(fetchStreamView(transport, "not-an-id")).rejects.toThrow(
      InvalidStreamReferenceError
    );
    expect(called).toBe(false);
  });

  it("a reference naming another contract is rejected", async () => {
    await expect(
      fetchStreamView(fixtureTransport(streams, START), `${TOKEN_CONTRACT}:42`, {
        configuredContractId: XLM_SAC,
      })
    ).rejects.toThrow(WrongStreamContractError);
  });

  it("transport failure is a recoverable lookup error, not zeroes", async () => {
    const failing: StreamTransport = {
      async fetchStream() {
        throw new Error("socket hang up");
      },
    };
    await expect(fetchStreamView(failing, "42")).rejects.toThrow(StreamLookupError);
    await expect(fetchStreamView(failing, "42")).rejects.toThrow(/try again/);
  });
});

describe("evaluateClaimReadiness", () => {
  const usdc = {
    code: "USDC",
    issuer: ISSUER,
    contractId: TOKEN_CONTRACT,
    decimals: 7,
  };
  const balance = (assetCode: string, assetIssuer?: string): Balance => ({
    assetCode,
    assetIssuer,
    total: "0.0000000",
  });

  it("all checks pass for the recipient with a trustline and claimable funds", () => {
    const view = makeView(makeStream({ asset: usdc }), START + 1_800);
    const readiness = evaluateClaimReadiness({
      view,
      connectedAccount: RECIPIENT,
      balances: [balance("native"), balance("USDC", ISSUER)],
    });
    expect(readiness.ready).toBe(true);
    expect(readiness.checks.every((c) => c.state === "pass")).toBe(true);
  });

  it("XLM streams need no trustline", () => {
    const view = makeView(makeStream(), START + 1_800);
    const readiness = evaluateClaimReadiness({
      view,
      connectedAccount: RECIPIENT,
      balances: [balance("native")],
    });
    expect(readiness.ready).toBe(true);
  });

  it("a different recipient never reads as claimable by the connected account", () => {
    const view = makeView(makeStream(), START + 1_800);
    const readiness = evaluateClaimReadiness({
      view,
      connectedAccount: OTHER,
      balances: [balance("native")],
    });
    expect(readiness.ready).toBe(false);
    const recipient = readiness.checks.find((c) => c.id === "recipient");
    expect(recipient?.state).toBe("blocked");
    expect(recipient?.message).toContain(RECIPIENT);
    expect(recipient?.message).toContain("Only the recipient can claim");
  });

  it("missing trustline blocks and points at the trustlines page", () => {
    const view = makeView(makeStream({ asset: usdc }), START + 1_800);
    const readiness = evaluateClaimReadiness({
      view,
      connectedAccount: RECIPIENT,
      balances: [balance("native")],
    });
    const trustline = readiness.checks.find((c) => c.id === "trustline");
    expect(readiness.ready).toBe(false);
    expect(trustline?.state).toBe("blocked");
    expect(trustline?.trustlinesLink).toBe(true);
    expect(trustline?.message).toContain(ISSUER);
  });

  it("same-code asset from a different issuer does not satisfy the trustline", () => {
    const view = makeView(makeStream({ asset: usdc }), START + 1_800);
    const readiness = evaluateClaimReadiness({
      view,
      connectedAccount: RECIPIENT,
      balances: [balance("USDC", OTHER_ISSUER)],
    });
    const trustline = readiness.checks.find((c) => c.id === "trustline");
    expect(readiness.ready).toBe(false);
    expect(trustline?.state).toBe("blocked");
    // Both issuers shown in full — the anti-spoof point of the check.
    expect(trustline?.message).toContain(ISSUER);
    expect(trustline?.message).toContain(OTHER_ISSUER);
  });

  it("unloaded balances are unknown, never a pass", () => {
    const view = makeView(makeStream({ asset: usdc }), START + 1_800);
    const readiness = evaluateClaimReadiness({
      view,
      connectedAccount: RECIPIENT,
      balances: null,
    });
    expect(readiness.ready).toBe(false);
    expect(readiness.checks.find((c) => c.id === "trustline")?.state).toBe("unknown");
  });

  it("locked wallet leaves recipient and trustline unknown", () => {
    const view = makeView(makeStream({ asset: usdc }), START + 1_800);
    const readiness = evaluateClaimReadiness({
      view,
      connectedAccount: null,
      balances: null,
    });
    expect(readiness.ready).toBe(false);
    expect(readiness.checks.find((c) => c.id === "recipient")?.state).toBe("unknown");
    expect(readiness.checks.find((c) => c.id === "trustline")?.state).toBe("unknown");
  });

  it("zero claimable blocks with a phase-specific reason", () => {
    const cases: Array<[StreamRecord, number, RegExp]> = [
      [makeStream(), START - 1, /not started/],
      [makeStream({ status: "cancelled", claimedStroops: 5n }), START + 60, /cancelled/],
      [
        makeStream({ status: "depleted", claimedStroops: TOTAL }),
        END + 1,
        /fully claimed/,
      ],
      [makeStream({ claimedStroops: TOTAL }), END + 1, /already been claimed/],
      [
        makeStream({ pausedAt: START + 600, claimedStroops: 6_000_000_000n }),
        START + 3_000,
        /paused/,
      ],
    ];
    for (const [stream, asOf, pattern] of cases) {
      const readiness = evaluateClaimReadiness({
        view: makeView(stream, asOf),
        connectedAccount: RECIPIENT,
        balances: [balance("native")],
      });
      const claimable = readiness.checks.find((c) => c.id === "claimable");
      expect(readiness.ready).toBe(false);
      expect(claimable?.state).toBe("blocked");
      expect(claimable?.message).toMatch(pattern);
    }
  });
});

describe("parseStreamPayConfig", () => {
  it("unset values mean not configured", () => {
    expect(parseStreamPayConfig({})).toEqual({ contractId: null, appUrl: null });
    expect(parseStreamPayConfig({ contractId: " ", appUrl: "" })).toEqual({
      contractId: null,
      appUrl: null,
    });
  });

  it("accepts a valid contract id and https app url", () => {
    expect(
      parseStreamPayConfig({
        contractId: XLM_SAC,
        appUrl: "https://streampay.example",
      })
    ).toEqual({ contractId: XLM_SAC, appUrl: "https://streampay.example/" });
  });

  it("fails fast on malformed values", () => {
    expect(() => parseStreamPayConfig({ contractId: "not-a-contract" })).toThrow(
      StreamLookupError
    );
    expect(() => parseStreamPayConfig({ appUrl: "http://streampay.example" })).toThrow(
      /https/
    );
    expect(() => parseStreamPayConfig({ appUrl: "not a url" })).toThrow(
      StreamLookupError
    );
  });

  it("builds the claim deep-link only when configured", () => {
    expect(streamPayClaimUrl({ contractId: XLM_SAC, appUrl: null }, 42n)).toBeNull();
    expect(
      streamPayClaimUrl(
        { contractId: XLM_SAC, appUrl: "https://streampay.example/" },
        42n
      )
    ).toBe("https://streampay.example/streams/42");
  });
});

describe("unknown pause state honesty", () => {
  it("flags unknown pause state once the window has started", async () => {
    const stream = makeStream({ pausedAt: undefined });
    const transport = fixtureTransport(new Map([[42n, stream]]), START + 1_800);
    const view = await fetchStreamView(transport, "42");
    expect(view.pauseStateUnknown).toBe(true);
    // Phase still computes, but the flag is what forces the UI warning —
    // "active" here must never be presented as known-running.
    expect(view.phase).toBe("active");
  });

  it("does not flag known not-paused or known paused streams", () => {
    expect(isPauseStateUnknown(makeStream({ pausedAt: null }), START + 1_800)).toBe(
      false
    );
    expect(
      isPauseStateUnknown(makeStream({ pausedAt: START + 600 }), START + 1_800)
    ).toBe(false);
  });

  it("does not flag unknown pause state before start or when terminal", () => {
    const unknown = makeStream({ pausedAt: undefined });
    expect(isPauseStateUnknown(unknown, START - 1)).toBe(false);
    expect(
      isPauseStateUnknown(
        makeStream({ pausedAt: undefined, status: "cancelled" }),
        START + 1_800
      )
    ).toBe(false);
    expect(
      isPauseStateUnknown(
        makeStream({ pausedAt: undefined, status: "depleted" }),
        START + 1_800
      )
    ).toBe(false);
  });

  it("still flags a completed window, whose figure could also read high", () => {
    expect(isPauseStateUnknown(makeStream({ pausedAt: undefined }), END + 10)).toBe(true);
  });

  it("caveats the claimable readiness message when pause state is unknown", () => {
    const view = makeView(makeStream({ pausedAt: undefined }), START + 1_800);
    const readiness = evaluateClaimReadiness({
      view,
      connectedAccount: RECIPIENT,
      balances: [],
    });
    const claimable = readiness.checks.find((c) => c.id === "claimable");
    expect(claimable?.message).toMatch(/pause state is unknown/i);
    expect(claimable?.message).toMatch(/may read high/i);
  });

  it("omits the caveat when pause state is known", () => {
    const view = makeView(makeStream({ pausedAt: null }), START + 1_800);
    const readiness = evaluateClaimReadiness({
      view,
      connectedAccount: RECIPIENT,
      balances: [],
    });
    const claimable = readiness.checks.find((c) => c.id === "claimable");
    expect(claimable?.message).not.toMatch(/pause state is unknown/i);
  });
});

describe("resolveAsOfLedger", () => {
  it("returns ledger time and sequence from a good reply", () => {
    expect(resolveAsOfLedger({ closeTime: 1_700_000_000, sequence: 123 })).toEqual({
      asOfLedgerTime: 1_700_000_000,
      asOfLedgerSequence: 123,
    });
    expect(resolveAsOfLedger({ closeTime: "1700000000" })).toEqual({
      asOfLedgerTime: 1_700_000_000,
      asOfLedgerSequence: undefined,
    });
  });

  it("throws instead of falling back to browser time when lookup fails", () => {
    // The regression this pins: a failed getLatestLedger used to substitute
    // Date.now() and label it ledger time.
    expect(() => resolveAsOfLedger(null)).toThrow(StreamLookupError);
    expect(() => resolveAsOfLedger({})).toThrow(StreamLookupError);
    expect(() => resolveAsOfLedger({ closeTime: "soon" })).toThrow(StreamLookupError);
    expect(() => resolveAsOfLedger({ closeTime: 0 })).toThrow(StreamLookupError);
    expect(() => resolveAsOfLedger({ closeTime: -5 })).toThrow(StreamLookupError);
  });
});

describe("resolveStreamAsset (SAC identity verification)", () => {
  const passphrase = Networks.TESTNET;
  const usdcSac = new Asset("USDC", ISSUER).contractId(passphrase);

  it("labels the genuine native SAC as XLM", () => {
    // XLM_SAC is the well-known testnet vector; derivation must agree.
    expect(Asset.native().contractId(passphrase)).toBe(XLM_SAC);
    expect(
      resolveStreamAsset({
        tokenContractId: XLM_SAC,
        symbol: "native",
        name: "native",
        decimals: 7,
        networkPassphrase: passphrase,
      })
    ).toEqual({ code: "XLM", issuer: null, contractId: XLM_SAC, decimals: 7 });
  });

  it("labels the genuine classic-asset SAC with its issuer", () => {
    expect(
      resolveStreamAsset({
        tokenContractId: usdcSac,
        symbol: "USDC",
        name: `USDC:${ISSUER}`,
        decimals: 7,
        networkPassphrase: passphrase,
      })
    ).toEqual({ code: "USDC", issuer: ISSUER, contractId: usdcSac, decimals: 7 });
  });

  it("a custom token claiming to be native is not XLM", () => {
    const asset = resolveStreamAsset({
      tokenContractId: TOKEN_CONTRACT,
      symbol: "native",
      name: "native",
      decimals: 7,
      networkPassphrase: passphrase,
    });
    expect(asset.code).not.toBe("XLM");
    expect(asset.issuer).toBe(TOKEN_CONTRACT);
    // And readiness must not wave it through as trustline-free XLM.
    const view = makeView(makeStream({ asset }), START + 1_800);
    const readiness = evaluateClaimReadiness({
      view,
      connectedAccount: RECIPIENT,
      balances: [{ assetCode: "native", total: "1.0000000" }],
    });
    expect(readiness.ready).toBe(false);
    expect(readiness.checks.find((c) => c.id === "trustline")?.state).toBe("blocked");
  });

  it("a custom token claiming USDC:<issuer> does not pass as that asset", () => {
    const asset = resolveStreamAsset({
      tokenContractId: TOKEN_CONTRACT,
      symbol: "USDC",
      name: `USDC:${ISSUER}`,
      decimals: 7,
      networkPassphrase: passphrase,
    });
    expect(asset.issuer).toBe(TOKEN_CONTRACT);
    const view = makeView(makeStream({ asset }), START + 1_800);
    const readiness = evaluateClaimReadiness({
      view,
      connectedAccount: RECIPIENT,
      // Even holding the real USDC trustline must not satisfy it.
      balances: [{ assetCode: "USDC", assetIssuer: ISSUER, total: "1.0000000" }],
    });
    expect(readiness.ready).toBe(false);
    const trustline = readiness.checks.find((c) => c.id === "trustline");
    expect(trustline?.state).toBe("blocked");
    expect(trustline?.message).toContain(TOKEN_CONTRACT);
  });

  it("the same SAC id on the wrong passphrase is not verified", () => {
    const asset = resolveStreamAsset({
      tokenContractId: XLM_SAC,
      symbol: "native",
      name: "native",
      decimals: 7,
      networkPassphrase: Networks.PUBLIC,
    });
    expect(asset.issuer).toBe(XLM_SAC);
  });

  it("malformed asset codes in name() fall back instead of throwing", () => {
    const asset = resolveStreamAsset({
      tokenContractId: TOKEN_CONTRACT,
      symbol: "EVIL",
      name: `NOT A CODE!:${ISSUER}`,
      decimals: 7,
      networkPassphrase: passphrase,
    });
    expect(asset).toEqual({
      code: "EVIL",
      issuer: TOKEN_CONTRACT,
      contractId: TOKEN_CONTRACT,
      decimals: 7,
    });
  });
});

describe("validateTokenDecimals", () => {
  it("accepts sane values", () => {
    expect(validateTokenDecimals(0)).toBe(0);
    expect(validateTokenDecimals(7)).toBe(7);
    expect(validateTokenDecimals(MAX_TOKEN_DECIMALS)).toBe(MAX_TOKEN_DECIMALS);
    expect(validateTokenDecimals(7n)).toBe(7);
  });

  it("rejects huge, negative, fractional, and non-numeric values", () => {
    for (const bad of [
      MAX_TOKEN_DECIMALS + 1,
      1_000_000,
      2 ** 32 - 1,
      -1,
      7.5,
      NaN,
      "7",
      null,
      undefined,
      10n ** 30n,
    ]) {
      expect(() => validateTokenDecimals(bad)).toThrow(StreamLookupError);
    }
    expect(() =>
      resolveStreamAsset({
        tokenContractId: XLM_SAC,
        symbol: "native",
        name: "native",
        decimals: 1_000_000,
        networkPassphrase: Networks.TESTNET,
      })
    ).toThrow(StreamLookupError);
  });

  it("formatStroops refuses an absurd scale instead of freezing", () => {
    expect(() => formatStroops(1n, 1_000_000)).toThrow(RangeError);
    expect(() => formatStroops(1n, -1)).toThrow(RangeError);
  });
});
