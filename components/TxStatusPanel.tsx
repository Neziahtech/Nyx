"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Badge } from "./ui/Badge";
import { useWallet } from "./WalletProvider";
import { explorerTxUrl } from "../lib/stellar/config";
import {
  TX_STATUS_STORAGE_KEY,
  fetchTxStatusFromHorizon,
  loadTrackedTransactions,
  pollTrackedTransaction,
  reconcileWithHistory,
  saveTrackedTransactions,
  updateTrackedTransaction,
  type TrackedTransaction,
} from "../lib/history/tx-status";

/**
 * Tracked-submission status UI (issue #74).
 *
 * Loads pending submissions from non-secret local storage, polls each to a
 * terminal state with bounded backoff, and reconciles with history. Polling
 * stops on unmount and when the wallet locks; only hash-level status is
 * ever stored or shown. Nothing here resubmits anything.
 */
export function useTrackedTransactions(
  history: { hash: string; successful: boolean }[] = []
): TrackedTransaction[] {
  const { walletStatus } = useWallet();
  const [entries, setEntries] = useState<TrackedTransaction[]>([]);
  const polling = useRef<Set<string>>(new Set());
  const historyKey = history.map((h) => `${h.hash}:${h.successful}`).join(",");

  const reload = useCallback(() => {
    setEntries((prev) => {
      const loaded = loadTrackedTransactions();
      const reconciled = reconcileWithHistory(loaded, history);
      if (JSON.stringify(reconciled) !== JSON.stringify(loaded)) {
        saveTrackedTransactions(reconciled);
      }
      return JSON.stringify(reconciled) === JSON.stringify(prev) ? prev : reconciled;
    });
    // historyKey captures history contents without a new array identity loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyKey]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing from localStorage (external system)
    reload();
    const onStorage = (event: StorageEvent) => {
      if (event.key === TX_STATUS_STORAGE_KEY) reload();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [reload]);

  useEffect(() => {
    if (walletStatus !== "unlocked") return;
    let stopped = false;
    for (const entry of entries) {
      if (entry.status !== "pending" || polling.current.has(entry.hash)) continue;
      polling.current.add(entry.hash);
      void pollTrackedTransaction(entry, fetchTxStatusFromHorizon, {
        shouldStop: () => stopped,
        onUpdate: (updated) => {
          updateTrackedTransaction(updated);
          if (!stopped) reload();
        },
      }).finally(() => polling.current.delete(entry.hash));
    }
    return () => {
      stopped = true;
    };
  }, [entries, walletStatus, reload]);

  return entries;
}

const STATUS_LABEL: Record<TrackedTransaction["status"], string> = {
  pending: "pending",
  confirmed: "confirmed",
  failed: "failed",
  unknown: "unknown — check explorer",
};

const STATUS_TONE = {
  pending: "neutral",
  confirmed: "success",
  failed: "danger",
  unknown: "danger",
} as const;

/** Status rows for tracked submissions, newest first. */
export function TxStatusList({ entries }: { entries: TrackedTransaction[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="mt-3">
      <p className="text-sm font-medium text-ink">Submitted transactions</p>
      <ul className="divide-y divide-blush-200">
        {entries.map((entry) => (
          <li key={entry.hash} className="py-3">
            <div className="flex items-center justify-between gap-3">
              <p className="min-w-0 truncate text-sm text-ink">
                {entry.type === "payment"
                  ? `Payment${entry.amount ? ` of ${entry.amount} ${entry.assetCode === "native" ? "XLM" : (entry.assetCode ?? "")}` : ""}`
                  : entry.type === "trustline-add"
                    ? `Add trustline${entry.assetCode ? ` ${entry.assetCode}` : ""}`
                    : `Remove trustline${entry.assetCode ? ` ${entry.assetCode}` : ""}`}
                {entry.counterparty
                  ? ` · ${entry.counterparty.slice(0, 6)}…${entry.counterparty.slice(-4)}`
                  : ""}
              </p>
              <Badge tone={STATUS_TONE[entry.status]}>{STATUS_LABEL[entry.status]}</Badge>
            </div>
            <p className="mt-1 break-all font-mono text-xs text-dim">{entry.hash}</p>
            {entry.status === "pending" && (
              <p className="mt-1 text-xs text-dim" aria-live="polite">
                Waiting for the network to confirm. This survives a reload; do not send
                again while it is pending.
              </p>
            )}
            {entry.detail && (
              <p className="mt-1 text-xs text-danger" aria-live="polite">
                {entry.detail}
              </p>
            )}
            <a
              href={explorerTxUrl(entry.hash)}
              target="_blank"
              rel="noreferrer"
              className="mt-1 inline-block text-xs font-medium text-blush-500 hover:text-blush-600"
            >
              view in explorer
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Status panel for one hash (send/trustline confirmation screens). */
export function TxStatusPanel({ hash }: { hash: string }) {
  const entries = useTrackedTransactions();
  const entry = entries.find((e) => e.hash === hash);
  if (!entry) return null;
  return <TxStatusList entries={[entry]} />;
}
