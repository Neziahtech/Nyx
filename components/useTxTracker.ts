"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useWallet } from "./WalletProvider";
import { stellarConfig } from "../lib/stellar/config";
import {
  fetchHorizonTransaction,
  loadTrackedTransactions,
  nextPollDelayMs,
  pollTrackedTransaction,
  retireTrackedTransaction,
  saveTrackedTransaction,
  TX_TRACKER_STORAGE_KEY,
  type TrackedTransaction,
} from "../lib/stellar/tx-tracker";

const EMPTY: TrackedTransaction[] = [];

/**
 * Read-only transaction tracker hook for the current unlocked account and
 * network. Polls pending hashes with backoff, persists state, and stops all
 * timers when the wallet locks or the component unmounts. It never resubmits.
 */
export function useTxTracker(): {
  entries: TrackedTransaction[];
  refresh: () => void;
  dismiss: (hash: string) => void;
} {
  const { publicKey, walletStatus } = useWallet();
  const [entries, setEntries] = useState<TrackedTransaction[]>(EMPTY);
  const [reloadTick, setReloadTick] = useState(0);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const activeRef = useRef(true);

  const refresh = useCallback(() => setReloadTick((tick) => tick + 1), []);

  const dismiss = useCallback((hash: string) => {
    retireTrackedTransaction(hash);
    setEntries((prev) => prev.filter((entry) => entry.hash !== hash.toLowerCase()));
  }, []);

  useEffect(() => {
    activeRef.current = true;
    const timers = timersRef.current;
    const clearTimers = () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };

    if (walletStatus !== "unlocked" || !publicKey) {
      clearTimers();
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reflect locked state
      setEntries(EMPTY);
      return;
    }

    let cancelled = false;
    const network = stellarConfig.name;
    const account = publicKey;

    const upsertLocal = (updated: TrackedTransaction) => {
      if (cancelled) return;
      setEntries((prev) => {
        const idx = prev.findIndex((entry) => entry.hash === updated.hash);
        if (idx < 0) return [...prev, updated];
        const next = [...prev];
        next[idx] = updated;
        return next;
      });
    };

    const schedule = (entry: TrackedTransaction, delayMs: number) => {
      if (cancelled) return;
      const existing = timers.get(entry.hash);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(
        () => {
          timers.delete(entry.hash);
          void poll(entry);
        },
        Math.max(0, delayMs)
      );
      timers.set(entry.hash, timer);
    };

    const poll = async (entry: TrackedTransaction) => {
      if (cancelled || !activeRef.current) return;
      const result = await pollTrackedTransaction(entry, {
        fetchTx: fetchHorizonTransaction,
      });
      if (cancelled) return;
      saveTrackedTransaction(result.entry);
      upsertLocal(result.entry);
      if (result.outcome === "pending" && result.nextDelayMs !== null) {
        schedule(result.entry, result.nextDelayMs);
      }
    };

    const stored = loadTrackedTransactions({ network, account });
    setEntries(stored);
    for (const entry of stored) {
      if (entry.status !== "pending") continue;
      // Resuming after reload: poll soon, respecting the backoff if a recent
      // attempt was already made (clock changes are clamped to 0).
      const delay =
        entry.lastCheckedAt !== undefined
          ? Math.max(
              0,
              entry.lastCheckedAt + nextPollDelayMs(entry.attempts) - Date.now()
            )
          : 0;
      schedule(entry, delay);
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key !== TX_TRACKER_STORAGE_KEY) return;
      if (cancelled) return;
      clearTimers();
      const reloaded = loadTrackedTransactions({ network, account });
      setEntries(reloaded);
      for (const entry of reloaded) {
        if (entry.status === "pending") schedule(entry, 0);
      }
    };
    window.addEventListener("storage", onStorage);

    return () => {
      cancelled = true;
      activeRef.current = false;
      clearTimers();
      window.removeEventListener("storage", onStorage);
    };
  }, [publicKey, walletStatus, reloadTick]);

  return { entries, refresh, dismiss };
}
