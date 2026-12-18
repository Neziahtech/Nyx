import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { TxStatusList } from "../components/TxStatusPanel";
import {
  MAX_TRACKED_TRANSACTIONS,
  TX_STATUS_STORAGE_KEY,
  TrackedTxPollRegistry,
  clearTrackedTransactions,
  trackedForAccount,
  trackedHistoryBadge,
  describeResultCode,
  loadTrackedTransactions,
  pollTrackedTransaction,
  pruneTracked,
  reconcileWithHistory,
  trackSubmittedTransaction,
  type TrackedTransaction,
  type TxStatusRead,
  type TxStatusStorage,
} from "../lib/history/tx-status";

const HASH = "a".repeat(64);
const HASH2 = "b".repeat(64);

function fakeStorage(): TxStatusStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

function pending(overrides: Partial<TrackedTransaction> = {}): TrackedTransaction {
  return {
    hash: HASH,
    submittedAt: 1_000_000,
    type: "payment",
    amount: "25",
    assetCode: "native",
    counterparty: "GDEST",
    status: "pending",
    ...overrides,
  };
}

describe("tx-status storage", () => {
  it("persists pending across reload, deduplicates, stores no secret", () => {
    const storage = fakeStorage();
    trackSubmittedTransaction(
      { hash: HASH, submittedAt: 1000, type: "payment", amount: "1" },
      storage
    );
    trackSubmittedTransaction(
      { hash: HASH, submittedAt: 2000, type: "payment", amount: "1" },
      storage
    );
    const loaded = loadTrackedTransactions(storage, 3000);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].status).toBe("pending");
    const raw = [...storage.map.values()].join("");
    expect(raw).not.toMatch(/S[A-Z2-7]{55}/);
    expect(raw).not.toContain("secret");
  });

  it("corrupted or unavailable storage reads as empty, never throws", () => {
    const storage = fakeStorage();
    storage.setItem("nyx.tx-status.v1", "{not json");
    expect(loadTrackedTransactions(storage)).toEqual([]);
    expect(loadTrackedTransactions(null)).toEqual([]);
    const full: TxStatusStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => undefined,
    };
    expect(() =>
      trackSubmittedTransaction({ hash: HASH, submittedAt: 1, type: "payment" }, full)
    ).not.toThrow();
  });

  it("prunes resolved past retention and caps storage, pending first", () => {
    const now = 100 * 24 * 60 * 60 * 1000;
    const old = pending({
      hash: HASH2,
      status: "confirmed",
      submittedAt: 0,
      resolvedAt: 0,
    });
    expect(pruneTracked([old, pending({ submittedAt: now })], now)).toHaveLength(1);

    const many = Array.from({ length: MAX_TRACKED_TRANSACTIONS + 5 }, (_, i) =>
      pending({
        hash: i.toString(16).padStart(64, "0"),
        submittedAt: now - i,
        status: i === 0 ? "pending" : "confirmed",
        resolvedAt: now - i,
      })
    );
    const pruned = pruneTracked(many, now);
    expect(pruned).toHaveLength(MAX_TRACKED_TRANSACTIONS);
    expect(pruned.some((e) => e.status === "pending")).toBe(true);
  });
});

describe("pollTrackedTransaction", () => {
  const noSleep = async () => undefined;

  it("404 then 200 confirms, with backoff between reads", async () => {
    const reads: TxStatusRead[] = [
      { state: "not-found" },
      { state: "not-found" },
      { state: "confirmed" },
    ];
    const fetchStatus = vi.fn(async () => reads.shift()!);
    const sleeps: number[] = [];
    let clock = 1_000_000;
    const result = await pollTrackedTransaction(pending(), fetchStatus, {
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      baseDelayMs: 100,
    });
    expect(result.status).toBe("confirmed");
    expect(fetchStatus).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([100, 200]);
  });

  it("failed on-chain result shows plain-language reason, stops polling", async () => {
    const fetchStatus = vi.fn(async (): Promise<TxStatusRead> => ({
      state: "failed",
      resultCode: "op_underfunded",
    }));
    const result = await pollTrackedTransaction(pending(), fetchStatus, {
      sleep: noSleep,
      now: () => 1_001_000,
    });
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("not have enough of this asset");
    expect(fetchStatus).toHaveBeenCalledTimes(1);
  });

  it("404 past the pending window becomes unknown, never success", async () => {
    const fetchStatus = vi.fn(async (): Promise<TxStatusRead> => ({
      state: "not-found",
    }));
    const result = await pollTrackedTransaction(pending(), fetchStatus, {
      sleep: noSleep,
      now: () => 1_000_000 + 10 * 60 * 1000,
      pendingWindowMs: 120_000,
    });
    expect(result.status).toBe("unknown");
    expect(result.detail).toContain("Check the explorer");
    expect(result.detail).toContain("never assume it failed");
  });

  it("read errors back off and are bounded by maxAttempts", async () => {
    const fetchStatus = vi.fn(async (): Promise<TxStatusRead> => {
      throw new Error("429");
    });
    const result = await pollTrackedTransaction(pending(), fetchStatus, {
      sleep: noSleep,
      now: () => 1_000_000,
      maxAttempts: 3,
      pendingWindowMs: 60 * 60 * 1000,
    });
    expect(fetchStatus).toHaveBeenCalledTimes(3);
    expect(result.status).toBe("unknown");
  });

  it("stops when the wallet locks, leaving only pending hash status", async () => {
    const fetchStatus = vi.fn(async (): Promise<TxStatusRead> => ({
      state: "not-found",
    }));
    let locked = false;
    const result = await pollTrackedTransaction(pending(), fetchStatus, {
      now: () => 1_000_000,
      pendingWindowMs: 60 * 60 * 1000,
      shouldStop: () => locked,
      sleep: async () => {
        locked = true; // lock fires while waiting between polls
      },
    });
    expect(result.status).toBe("pending");
    expect(fetchStatus).toHaveBeenCalledTimes(1);
  });

  it("terminal entries are not polled again", async () => {
    const fetchStatus = vi.fn(async (): Promise<TxStatusRead> => ({
      state: "confirmed",
    }));
    const done = pending({ status: "confirmed", resolvedAt: 5 });
    await expect(
      pollTrackedTransaction(done, fetchStatus, { sleep: noSleep })
    ).resolves.toBe(done);
    expect(fetchStatus).not.toHaveBeenCalled();
  });
});

describe("reconcileWithHistory and result codes", () => {
  it("history presence confirms even before polling catches up", () => {
    const [entry] = reconcileWithHistory(
      [pending()],
      [{ hash: HASH, successful: true }],
      42
    );
    expect(entry.status).toBe("confirmed");
    expect(entry.resolvedAt).toBe(42);
    const [failed] = reconcileWithHistory(
      [pending()],
      [{ hash: HASH, successful: false }],
      42
    );
    expect(failed.status).toBe("failed");
    const [untouched] = reconcileWithHistory(
      [pending()],
      [{ hash: HASH2, successful: true }],
      42
    );
    expect(untouched.status).toBe("pending");
  });

  it("result codes map to plain language with next steps", () => {
    expect(describeResultCode("tx_bad_seq")).toContain("sequence");
    expect(describeResultCode("op_no_trust_line")).toContain("trustline");
    expect(describeResultCode("something_new")).toContain("something_new");
    expect(describeResultCode(undefined)).toContain("failed");
  });
});

describe("TxStatusList component", () => {
  it("renders pending/confirmed/failed/unknown with explorer links", () => {
    const html = renderToStaticMarkup(
      createElement(TxStatusList, {
        entries: [
          pending(),
          pending({ hash: HASH2, status: "unknown", detail: "Check explorer." }),
        ],
      })
    );
    expect(html).toContain("pending");
    expect(html).toContain("unknown — check explorer");
    expect(html).toContain("do not send again while it is pending");
    expect(html).toContain(`/tx/${HASH}`);
  });
});

describe("account tying, logout clear, badge (#74 review)", () => {
  it("tracked entries are only visible to their own account", () => {
    const storage = fakeStorage();
    trackSubmittedTransaction(
      { hash: HASH, account: "GAAA", submittedAt: 1000, type: "payment" },
      storage
    );
    trackSubmittedTransaction(
      { hash: HASH2, account: "GBBB", submittedAt: 1001, type: "payment" },
      storage
    );
    const all = loadTrackedTransactions(storage, 2000);
    expect(trackedForAccount(all, "GAAA").map((e) => e.hash)).toEqual([HASH]);
    expect(trackedForAccount(all, "GBBB").map((e) => e.hash)).toEqual([HASH2]);
    expect(trackedForAccount(all, null)).toEqual([]);
    // Legacy untied entries are not shown to any account.
    expect(trackedForAccount([pending()], "GAAA")).toEqual([]);
  });

  it("clearTrackedTransactions erases storage (logout)", () => {
    const storage = fakeStorage();
    trackSubmittedTransaction(
      { hash: HASH, account: "GAAA", submittedAt: 1000, type: "payment" },
      storage
    );
    expect(storage.map.has(TX_STATUS_STORAGE_KEY)).toBe(true);
    clearTrackedTransactions(storage);
    expect(storage.map.has(TX_STATUS_STORAGE_KEY)).toBe(false);
    expect(loadTrackedTransactions(storage, 2000)).toEqual([]);
  });

  it("failed tracked tx never gets a confirmed badge", () => {
    expect(trackedHistoryBadge(true, "confirmed")?.label).toContain("confirmed");
    expect(trackedHistoryBadge(true, "pending")?.tone).toBe("success");
    expect(trackedHistoryBadge(false, "pending")).toEqual({
      tone: "danger",
      label: "tracked · failed in history",
    });
    expect(trackedHistoryBadge(true, "failed")?.tone).toBe("danger");
    expect(trackedHistoryBadge(false, "failed")?.label).not.toContain("confirmed");
    expect(trackedHistoryBadge(true, undefined)).toBeNull();
  });
});

describe("TrackedTxPollRegistry (polling death race regression)", () => {
  it("re-starting while polling neither kills nor duplicates the poll", async () => {
    const registry = new TrackedTxPollRegistry();
    let resolveFetch: (read: TxStatusRead) => void = () => {};
    const fetchStatus = vi.fn(
      () =>
        new Promise<TxStatusRead>((resolve) => {
          resolveFetch = resolve;
        })
    );
    const updates: TrackedTransaction[] = [];
    const entry = pending({ account: "GAAA" });
    const options = {
      sleep: async () => {},
      onUpdate: (e: TrackedTransaction) => updates.push(e),
    };

    expect(registry.start(entry, fetchStatus, options)).toBe(true);
    // Entries change / re-render: the old hook killed the poll here and
    // nothing restarted it. The registry must no-op instead.
    expect(registry.start(entry, fetchStatus, options)).toBe(false);
    expect(registry.start(entry, fetchStatus, options)).toBe(false);
    expect(fetchStatus).toHaveBeenCalledTimes(1);
    expect(registry.isPolling(HASH)).toBe(true);

    resolveFetch({ state: "confirmed" });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0].status).toBe("confirmed");
    await vi.waitFor(() => expect(registry.isPolling(HASH)).toBe(false));
    expect(fetchStatus).toHaveBeenCalledTimes(1);
  });

  it("stopAll (lock) ends polling; a later start (unlock) re-polls", async () => {
    const registry = new TrackedTxPollRegistry();
    const fetchStatus = vi.fn(async (): Promise<TxStatusRead> => ({
      state: "not-found",
    }));
    const entry = pending({ account: "GAAA", submittedAt: Date.now() });
    const options = {
      sleep: async () => {},
      maxAttempts: 50,
      baseDelayMs: 1,
      pendingWindowMs: 60_000,
    };
    expect(registry.start(entry, fetchStatus, options)).toBe(true);
    registry.stopAll();
    expect(registry.isPolling(HASH)).toBe(false);
    const callsAfterStop = fetchStatus.mock.calls.length;

    const confirm = vi.fn(async (): Promise<TxStatusRead> => ({
      state: "confirmed",
    }));
    const updates: TrackedTransaction[] = [];
    expect(
      registry.start(entry, confirm, {
        sleep: async () => {},
        onUpdate: (e) => updates.push(e),
      })
    ).toBe(true);
    await vi.waitFor(() => expect(updates[0]?.status).toBe("confirmed"));
    expect(callsAfterStop).toBeGreaterThan(0);
  });

  it("terminal entries never start polling", () => {
    const registry = new TrackedTxPollRegistry();
    const fetchStatus = vi.fn(async (): Promise<TxStatusRead> => ({
      state: "confirmed",
    }));
    expect(
      registry.start(pending({ status: "failed", resolvedAt: 1 }), fetchStatus)
    ).toBe(false);
    expect(fetchStatus).not.toHaveBeenCalled();
  });
});
