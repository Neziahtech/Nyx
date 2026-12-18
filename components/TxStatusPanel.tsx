"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Badge } from "./ui/Badge";
import { useWallet } from "./WalletProvider";
import { explorerTxUrl } from "../lib/stellar/config";
import {
  TX_STATUS_STORAGE_KEY,
  TrackedTxPollRegistry,
  fetchTxStatusFromHorizon,
  loadTrackedTransactions,
  reconcileWithHistory,
  saveTrackedTransactions,
  trackedForAccount,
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
  const { walletStatus, publicKey } = useWallet();
  const [entries, setEntries] = useState<TrackedTransaction[]>([]);
  // One registry for the hook's lifetime. Entries changes re-call start(),
  // which is a no-op for hashes already polling — the poll is never killed
  // by an effect cleanup (the #74 polling death race).
  const registry = useRef<TrackedTxPollRegistry | null>(null);
  if (registry.current === null) registry.current = new TrackedTxPollRegistry();
  const historyKey = history.map((h) => `${h.hash}:${h.successful}`).join(",");

  const reload = useCallback(() => {
    setEntries((prev) => {
      // Only this account's submissions are shown or polled (#74 review).
      const loaded = trackedForAccount(loadTrackedTransactions(), publicKey);
      const reconciled = reconcileWithHistory(loaded, history);
      if (JSON.stringify(reconciled) !== JSON.stringify(loaded)) {
        // Persist reconciled statuses without dropping other accounts'
        // entries that share the storage key.
        const others = loadTrackedTransactions().filter((e) => e.account !== publicKey);
        saveTrackedTransactions([...reconciled, ...others]);
      }
      return JSON.stringify(reconciled) === JSON.stringify(prev) ? prev : reconciled;
    });
    // historyKey captures history contents without a new array identity loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyKey, publicKey]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing from localStorage (external system)
    reload();
    const onStorage = (event: StorageEvent) => {
      if (event.key === TX_STATUS_STORAGE_KEY) reload();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [reload]);

  // Lock, logout, or account switch ends every poll; the next unlock /
  // account re-starts polling for its still-pending entries below. This
  // effect is declared before the start effect so a same-commit account
  // switch stops the old account's polls before starting the new one's.
  useEffect(() => {
    if (walletStatus !== "unlocked") registry.current?.stopAll();
    // Cleanup runs when status or account changes (incl. unlocked account
    // switch and unmount): the previous account's polls never carry over.
    return () => registry.current?.stopAll();
  }, [walletStatus, publicKey]);

  useEffect(() => {
    if (walletStatus !== "unlocked" || !publicKey) return;
    for (const entry of entries) {
      // Entries state may lag an account switch by one render; never poll
      // another account's submissions.
      if (entry.account !== publicKey) continue;
      registry.current?.start(entry, fetchTxStatusFromHorizon, {
        onUpdate: (updated) => {
          updateTrackedTransaction(updated);
          reload();
        },
      });
    }
    // Deliberately no cleanup stopping polls: entries changing must not
    // kill a running poll. Lock/unmount/account-switch stop via the
    // effects above/below.
  }, [entries, walletStatus, publicKey, reload]);

  // Unmount only.
  useEffect(() => {
    const reg = registry.current;
    return () => reg?.stopAll();
  }, []);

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
