import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockTxCall } = vi.hoisted(() => ({ mockTxCall: vi.fn() }));

vi.mock("../lib/stellar/client", () => ({
  horizon: {
    transactions: () => ({
      transaction: (hash: string) => ({ call: () => mockTxCall(hash) }),
    }),
  },
  withTimeout: (promise: Promise<unknown>) => promise,
  HORIZON_TIMEOUT_MS: 15_000,
  MIN_REFRESH_INTERVAL_MS: 10_000,
}));

import {
  applyTrackerMaintenance,
  classifyHorizonTransaction,
  extractResultCodes,
  fetchHorizonTransaction,
  loadTrackedTransactions,
  mergeTrackedIntoHistory,
  nextPollDelayMs,
  parseTrackerState,
  POLL_MAX_DELAY_MS,
  pollTrackedTransaction,
  recordSubmittedTransaction,
  retireReconciledTransactions,
  retireTrackedTransaction,
  saveTrackedTransaction,
  trackTransactionUntilFinal,
  TRACKER_MAX_ENTRIES,
  TRACKER_RETENTION_MS,
  TRACKING_WINDOW_MS,
  translateTxFailure,
  TX_TRACKER_SCHEMA_VERSION,
  TX_TRACKER_STORAGE_KEY,
  type HorizonTxFetchResult,
  type TrackedTransaction,
} from "../lib/stellar/tx-tracker";
import type { HistoryEntry } from "../lib/stellar/payments";
import type { NonSecretStorage } from "../lib/wallet/storage";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const ACCOUNT = "G".concat("A".repeat(55));
const DEST = "G".concat("B".repeat(55));
const NOW = 1_800_000_000_000;

function memoryStorage(): NonSecretStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    hash: HASH_A,
    network: "testnet" as const,
    account: ACCOUNT,
    destination: DEST,
    assetCode: "native",
    amountStroops: "250000000",
    ...overrides,
  };
}

function pendingEntry(overrides: Partial<TrackedTransaction> = {}): TrackedTransaction {
  return {
    version: TX_TRACKER_SCHEMA_VERSION,
    hash: HASH_A,
    network: "testnet",
    account: ACCOUNT,
    destination: DEST,
    assetCode: "native",
    amountStroops: "250000000",
    submittedAt: NOW,
    status: "pending",
    attempts: 0,
    ...overrides,
  };
}

function historyEntry(hash: string, overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: `id-${hash.slice(0, 4)}`,
    hash,
    direction: "sent",
    assetCode: "native",
    amount: "25",
    counterparty: DEST,
    createdAt: new Date(NOW).toISOString(),
    successful: true,
    ...overrides,
  };
}

describe("tracker storage: record, dedupe, parse, and expiry policy", () => {
  it("records a submitted hash with intent and merges duplicate records for the same hash", () => {
    const storage = memoryStorage();
    recordSubmittedTransaction(input(), { storage, nowMs: NOW });
    recordSubmittedTransaction(
      input({
        hash: HASH_A.toUpperCase(),
        amountStroops: "250000000",
        destination: DEST,
      }),
      { storage, nowMs: NOW + 5_000 }
    );
    const entries = loadTrackedTransactions({ storage, nowMs: NOW + 6_000 });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      hash: HASH_A,
      status: "pending",
      submittedAt: NOW,
      destination: DEST,
      amountStroops: "250000000",
      attempts: 0,
    });
  });

  it("does not duplicate a hash that already reached a final state", () => {
    const storage = memoryStorage();
    const first = recordSubmittedTransaction(input(), { storage, nowMs: NOW })!;
    saveTrackedTransaction(
      { ...first, status: "success", finalizedAt: NOW + 1000 },
      { storage }
    );
    recordSubmittedTransaction(input(), { storage, nowMs: NOW + 2000 });
    const entries = loadTrackedTransactions({ storage, nowMs: NOW + 3000 });
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe("success");
  });

  it("filters by network and account without deleting other networks' entries", () => {
    const storage = memoryStorage();
    recordSubmittedTransaction(input({ hash: HASH_A, network: "testnet" }), {
      storage,
      nowMs: NOW,
    });
    recordSubmittedTransaction(input({ hash: HASH_B, network: "mainnet" }), {
      storage,
      nowMs: NOW,
    });
    recordSubmittedTransaction(input({ hash: HASH_C, network: "testnet" }), {
      storage,
      nowMs: NOW,
    });

    const testnet = loadTrackedTransactions({ storage, network: "testnet", nowMs: NOW });
    expect(testnet.map((e) => e.hash)).toEqual([HASH_A, HASH_C]);
    const mainnet = loadTrackedTransactions({ storage, network: "mainnet", nowMs: NOW });
    expect(mainnet.map((e) => e.hash)).toEqual([HASH_B]);
    // Stored entries for both networks remain available.
    expect(loadTrackedTransactions({ storage, nowMs: NOW })).toHaveLength(3);
  });

  it("rejects malformed hashes and non-integer stroops amounts", () => {
    const storage = memoryStorage();
    expect(
      recordSubmittedTransaction(input({ hash: "not-a-hash" }), { storage })
    ).toBeNull();
    expect(
      recordSubmittedTransaction(input({ amountStroops: "25.5" }), { storage })
    ).toBeNull();
    expect(loadTrackedTransactions({ storage })).toEqual([]);
  });

  it("parses corrupt, wrong-version, and partially-damaged payloads without throwing", () => {
    expect(parseTrackerState("{broken")).toEqual({ entries: [], discarded: true });
    expect(parseTrackerState(JSON.stringify({ version: 99, entries: [] }))).toEqual({
      entries: [],
      discarded: true,
    });
    const good = { ...pendingEntry(), hash: HASH_A };
    const bad = { ...pendingEntry(), hash: HASH_B, status: "weird" };
    const parsed = parseTrackerState(
      JSON.stringify({ version: TX_TRACKER_SCHEMA_VERSION, entries: [good, bad] })
    );
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.discarded).toBe(true);
  });

  it("turns pending entries past the window into unknown, not failed", () => {
    const entries = [pendingEntry()];
    const atWindow = applyTrackerMaintenance(entries, NOW + TRACKING_WINDOW_MS);
    expect(atWindow.entries[0].status).toBe("pending");
    const pastWindow = applyTrackerMaintenance(entries, NOW + TRACKING_WINDOW_MS + 1);
    expect(pastWindow.entries[0].status).toBe("unknown");
    expect(pastWindow.entries[0].unknownAt).toBe(NOW + TRACKING_WINDOW_MS + 1);
    expect(pastWindow.changed).toBe(true);
  });

  it("retires finalized entries past retention and caps the stored list", () => {
    const old: TrackedTransaction = {
      ...pendingEntry({ hash: HASH_A }),
      status: "success",
      finalizedAt: NOW,
    };
    const retained = applyTrackerMaintenance([old], NOW + TRACKER_RETENTION_MS + 1);
    expect(retained.entries).toHaveLength(0);

    const many = Array.from({ length: TRACKER_MAX_ENTRIES + 5 }, (_, i) => ({
      ...pendingEntry({
        hash: i.toString(16).padStart(64, "0"),
        submittedAt: NOW + i,
      }),
      status: "success" as const,
      finalizedAt: NOW + i,
    }));
    const capped = applyTrackerMaintenance(many, NOW + 100);
    expect(capped.entries.length).toBe(TRACKER_MAX_ENTRIES);
    // Oldest finalized entries were dropped; newest kept.
    expect(capped.entries.some((e) => e.submittedAt === NOW)).toBe(false);
    expect(
      capped.entries.some((e) => e.submittedAt === NOW + TRACKER_MAX_ENTRIES + 4)
    ).toBe(true);
  });

  it("expires pending entries on load so browser-close past the window becomes unknown", () => {
    const storage = memoryStorage();
    recordSubmittedTransaction(input(), { storage, nowMs: NOW });
    const loaded = loadTrackedTransactions({
      storage,
      network: "testnet",
      nowMs: NOW + TRACKING_WINDOW_MS + 10_000,
    });
    expect(loaded).toHaveLength(1);
    expect(loaded[0].status).toBe("unknown");
    const persisted = JSON.parse(storage.getItem(TX_TRACKER_STORAGE_KEY)!);
    expect(persisted.entries[0].status).toBe("unknown");
  });

  it("dismisses and retires entries explicitly", () => {
    const storage = memoryStorage();
    recordSubmittedTransaction(input(), { storage, nowMs: NOW });
    expect(retireTrackedTransaction(HASH_A, { storage })).toBe(true);
    expect(loadTrackedTransactions({ storage, nowMs: NOW })).toEqual([]);
    expect(retireTrackedTransaction(HASH_A, { storage })).toBe(false);
  });
});

describe("polling, backoff, and stop conditions", () => {
  const success: HorizonTxFetchResult = { state: "success", hash: HASH_A };
  const notFound: HorizonTxFetchResult = { state: "not-found" };
  const failed: HorizonTxFetchResult = {
    state: "failed",
    resultCodes: { transaction: "tx_failed", operations: ["op_underfunded"] },
  };

  it("uses exponential backoff capped at the maximum delay", () => {
    expect(nextPollDelayMs(1)).toBe(1_000);
    expect(nextPollDelayMs(2)).toBe(2_000);
    expect(nextPollDelayMs(3)).toBe(4_000);
    expect(nextPollDelayMs(4)).toBe(8_000);
    expect(nextPollDelayMs(5)).toBe(POLL_MAX_DELAY_MS);
    expect(nextPollDelayMs(50)).toBe(POLL_MAX_DELAY_MS);
  });

  it("resolves success to a final state and stops polling", async () => {
    const result = await pollTrackedTransaction(pendingEntry(), {
      fetchTx: async () => success,
      nowMs: NOW + 2000,
    });
    expect(result.outcome).toBe("success");
    expect(result.entry.status).toBe("success");
    expect(result.entry.finalizedAt).toBe(NOW + 2000);
    expect(result.nextDelayMs).toBeNull();

    const again = await pollTrackedTransaction(result.entry, {
      fetchTx: async () => notFound,
      nowMs: NOW + 3000,
    });
    expect(again.entry.status).toBe("success");
    expect(again.nextDelayMs).toBeNull();
  });

  it("resolves an authoritative failure with result codes", async () => {
    const result = await pollTrackedTransaction(pendingEntry(), {
      fetchTx: async () => failed,
      nowMs: NOW + 2000,
    });
    expect(result.outcome).toBe("failed");
    expect(result.entry.status).toBe("failed");
    expect(result.entry.resultCodes).toEqual({
      transaction: "tx_failed",
      operations: ["op_underfunded"],
    });
  });

  it("keeps not-found-yet pending with growing backoff", async () => {
    let entry = pendingEntry();
    const delays: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const result = await pollTrackedTransaction(entry, {
        fetchTx: async () => notFound,
        nowMs: NOW + 1000 + i * 1000,
      });
      expect(result.outcome).toBe("pending");
      expect(result.nextDelayMs).not.toBeNull();
      delays.push(result.nextDelayMs!);
      entry = result.entry;
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(entry.attempts).toBe(4);
  });

  it("ends not-found-for-full-window as explicit unknown, not failure", async () => {
    const result = await pollTrackedTransaction(pendingEntry(), {
      fetchTx: async () => notFound,
      nowMs: NOW + TRACKING_WINDOW_MS + 1,
    });
    expect(result.outcome).toBe("unknown");
    expect(result.entry.status).toBe("unknown");
    expect(result.entry.status).not.toBe("failed");
    expect(result.entry.unknownAt).toBe(NOW + TRACKING_WINDOW_MS + 1);
    expect(result.nextDelayMs).toBeNull();
  });

  it("treats transient/network errors as pending, not failure, and still expires to unknown", async () => {
    const pending = await pollTrackedTransaction(pendingEntry(), {
      fetchTx: async () => ({ state: "error", transient: true }),
      nowMs: NOW + 2000,
    });
    expect(pending.outcome).toBe("pending");
    expect(pending.entry.status).toBe("pending");

    const thrown = await pollTrackedTransaction(pendingEntry(), {
      fetchTx: async () => {
        throw new Error("offline");
      },
      nowMs: NOW + 2000,
    });
    expect(thrown.outcome).toBe("pending");
    expect(thrown.entry.status).toBe("pending");

    const expired = await pollTrackedTransaction(pendingEntry(), {
      fetchTx: async () => ({ state: "error", transient: true }),
      nowMs: NOW + TRACKING_WINDOW_MS + 1,
    });
    expect(expired.outcome).toBe("unknown");
  });

  it("handles clock changes: backward clock does not expire; forward jump becomes unknown", async () => {
    const backward = await pollTrackedTransaction(pendingEntry({ submittedAt: NOW }), {
      fetchTx: async () => notFound,
      nowMs: NOW - 60_000,
    });
    expect(backward.outcome).toBe("pending");
    expect(backward.entry.status).toBe("pending");

    const forward = await pollTrackedTransaction(pendingEntry({ submittedAt: NOW }), {
      fetchTx: async () => notFound,
      nowMs: NOW + TRACKING_WINDOW_MS * 5,
    });
    expect(forward.outcome).toBe("unknown");
  });

  it("polls until final with injected clock and sleep", async () => {
    let clock = NOW;
    let calls = 0;
    const sleeps: number[] = [];
    const final = await trackTransactionUntilFinal(pendingEntry(), {
      fetchTx: async () => {
        calls += 1;
        return calls < 3 ? notFound : success;
      },
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(final.status).toBe("success");
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1_000, 2_000]);
  });
});

describe("Horizon classification and failure translation", () => {
  beforeEach(() => vi.clearAllMocks());

  it("classifies success, failed-with-result-codes, and not-found", async () => {
    expect(classifyHorizonTransaction(HASH_A, { successful: true })).toEqual({
      state: "success",
      hash: HASH_A,
    });
    expect(
      classifyHorizonTransaction(HASH_A, {
        successful: false,
        result_codes: { transaction: "tx_failed", operations: ["op_no_trust_line"] },
      })
    ).toEqual({
      state: "failed",
      resultCodes: { transaction: "tx_failed", operations: ["op_no_trust_line"] },
    });

    mockTxCall.mockResolvedValueOnce({ successful: true });
    await expect(fetchHorizonTransaction(HASH_A)).resolves.toEqual({
      state: "success",
      hash: HASH_A,
    });

    mockTxCall.mockRejectedValueOnce({ response: { status: 404 } });
    await expect(fetchHorizonTransaction(HASH_A)).resolves.toEqual({
      state: "not-found",
    });

    mockTxCall.mockRejectedValueOnce({ response: { status: 503 } });
    await expect(fetchHorizonTransaction(HASH_A)).resolves.toEqual({
      state: "error",
      transient: true,
    });
  });

  it("extracts nested Horizon result codes", () => {
    expect(
      extractResultCodes({
        response: {
          data: {
            extras: {
              result_codes: { transaction: "tx_failed", operations: ["op_low_reserve"] },
            },
          },
        },
      })
    ).toEqual({ transaction: "tx_failed", operations: ["op_low_reserve"] });
  });

  it("translates failures to plain language with a next step and no raw XDR", () => {
    const cases: Array<[string, RegExp, RegExp]> = [
      ["tx_insufficient_balance", /enough XLM/i, /Add XLM|lower/i],
      ["op_no_trust_line", /trustline/i, /recipient/i],
      ["tx_bad_seq", /sequence/i, /Refresh/i],
      ["op_underfunded", /enough of this asset/i, /smaller amount/i],
      ["op_low_reserve", /minimum XLM reserve/i, /1 XLM plus 0.5/i],
    ];
    for (const [code, summary, nextStep] of cases) {
      const explanation = translateTxFailure({ transaction: code, operations: [] });
      expect(explanation.summary).toMatch(summary);
      expect(explanation.nextStep).toMatch(nextStep);
      expect(explanation.summary).not.toMatch(/AAAA/);
      expect(explanation.codes).toContain(code);
    }
    const opCode = translateTxFailure({
      transaction: "tx_failed",
      operations: ["op_no_trust_line"],
    });
    expect(opCode.summary).toMatch(/recipient does not have a trustline/i);
  });
});

describe("history reconciliation", () => {
  it("shows a tracked success immediately when history lags and never twice", () => {
    const tracked: TrackedTransaction = {
      ...pendingEntry(),
      status: "success",
      finalizedAt: NOW + 1000,
    };
    const lagging = mergeTrackedIntoHistory([], [tracked], ACCOUNT);
    expect(lagging).toHaveLength(1);
    expect(lagging[0]).toMatchObject({
      hash: HASH_A,
      direction: "sent",
      amount: "25",
      assetCode: "native",
      counterparty: DEST,
      successful: true,
    });

    const caughtUp = mergeTrackedIntoHistory([historyEntry(HASH_A)], [tracked], ACCOUNT);
    expect(caughtUp).toHaveLength(1);
    expect(caughtUp[0].id).toBe(`id-${HASH_A.slice(0, 4)}`);
  });

  it("does not merge other accounts' entries or pending/failed entries", () => {
    const otherAccount: TrackedTransaction = {
      ...pendingEntry(),
      status: "success",
    };
    const pending = pendingEntry({ hash: HASH_B });
    const failed: TrackedTransaction = {
      ...pendingEntry({ hash: HASH_C }),
      status: "failed",
      resultCodes: { transaction: "tx_failed", operations: [] },
    };
    expect(
      mergeTrackedIntoHistory(
        [],
        [otherAccount, pending, failed],
        "G".concat("Z".repeat(55))
      )
    ).toEqual([]);
    expect(mergeTrackedIntoHistory([], [pending, failed], ACCOUNT)).toEqual([]);
  });

  it("retires tracker entries once their hash appears in history", () => {
    const storage = memoryStorage();
    const base = recordSubmittedTransaction(input({ hash: HASH_A }), {
      storage,
      nowMs: NOW,
    })!;
    saveTrackedTransaction(
      { ...base, status: "success", finalizedAt: NOW + 100 },
      { storage }
    );
    recordSubmittedTransaction(input({ hash: HASH_B }), { storage, nowMs: NOW });

    const retired = retireReconciledTransactions([HASH_A], {
      storage,
      network: "testnet",
      account: ACCOUNT,
    });
    expect(retired).toEqual([HASH_A]);
    const left = loadTrackedTransactions({ storage, nowMs: NOW });
    expect(left.map((e) => e.hash)).toEqual([HASH_B]);
  });
});
