"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Button } from "./ui/Button";
import { Badge } from "./ui/Badge";
import { useWallet } from "./WalletProvider";
import { useConnectivity } from "./ConnectivityProvider";
import { explorerTxUrl, stellarConfig } from "../lib/stellar/config";
import { fetchHistoryPage, type HistoryEntry } from "../lib/stellar/payments";
import {
  mergeTrackedIntoHistory,
  retireReconciledTransactions,
} from "../lib/stellar/tx-tracker";
import { friendlyErrorMessage } from "../lib/errors";
import { useTxTracker } from "./useTxTracker";

/**
 * Recent payments and operations from Horizon, newest first, with
 * cursor-based "Load more" pagination. Received rows use the muted green
 * and sent rows the deep neutral, so debits never read as errors.
 */
export function HistoryList() {
  const { publicKey, status, friendlyError } = useWallet();
  const { snapshot, checkNow } = useConnectivity();
  const { entries: tracked, refresh: refreshTracked } = useTxTracker();
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const requestId = useRef(0);
  const staleLabel = loadedAt
    ? `Activity shown was last loaded at ${new Date(loadedAt).toLocaleTimeString()}.`
    : "Activity may be out of date.";
  const connectivityBlocked =
    snapshot.state === "offline" ||
    (snapshot.state === "degraded" && snapshot.reason !== "slow");

  const load = useCallback(
    async (after?: string) => {
      if (!publicKey) return;
      const id = ++requestId.current;
      setLoading(true);
      setError(null);
      try {
        const page = await fetchHistoryPage(publicKey, after);
        if (id !== requestId.current) return; // stale response
        setEntries((prev) => (after ? [...prev, ...page.entries] : page.entries));
        setCursor(page.nextCursor);
        setLoadedAt(Date.now());
        // Reconcile: a finalized tracked payment that history now contains
        // retires its tracker entry so it is shown once, from history.
        const retired = retireReconciledTransactions(
          page.entries.map((entry) => entry.hash),
          { network: stellarConfig.name, account: publicKey }
        );
        if (retired.length > 0) refreshTracked();
      } catch (e) {
        if (id !== requestId.current) return;
        console.error(friendlyErrorMessage(e));
        setError(friendlyError(e));
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [publicKey, friendlyError, refreshTracked]
  );

  useEffect(() => {
    if (publicKey) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- fetching history from Horizon (external system) on account change
      void load();
    } else {
      setEntries([]);
    }
  }, [publicKey, load]);

  if (!publicKey) return null;

  // Show a finalized tracked payment immediately, even if history lags, and
  // never twice: rows already in history win (matched by hash).
  const shownEntries = mergeTrackedIntoHistory(entries, tracked, publicKey);

  return (
    <Card>
      <CardTitle>Activity</CardTitle>
      {(error || connectivityBlocked) && (
        <div
          role="status"
          aria-live="polite"
          className="mb-3 rounded-xl border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger"
        >
          <p>
            {error
              ? `Could not load activity. ${staleLabel}`
              : `You are offline or Stellar is unreachable. ${staleLabel}`}
          </p>
          <div className="mt-2">
            <Button
              variant="secondary"
              onClick={() => {
                if (snapshot.state !== "online") checkNow();
                void load();
              }}
              disabled={loading}
            >
              {loading ? "Retrying…" : "Retry"}
            </Button>
          </div>
        </div>
      )}
      {!error && !connectivityBlocked && snapshot.state === "degraded" && (
        <p role="status" aria-live="polite" className="mb-3 text-sm text-dim">
          Your connection to Stellar is slow. Activity may take longer to load.
        </p>
      )}
      {shownEntries.length === 0 && !loading && !error && !connectivityBlocked ? (
        <p className="text-sm text-dim">No transactions yet on this account.</p>
      ) : (
        <ul className="divide-y divide-blush-200">
          {shownEntries.map((entry) => (
            <li key={entry.id} className="flex items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p
                  className={`truncate text-sm font-medium ${
                    entry.direction === "received" ? "text-success" : "text-ink"
                  }`}
                >
                  {entry.direction === "received" ? "+" : "−"}
                  {entry.amount} {entry.assetCode === "native" ? "XLM" : entry.assetCode}
                </p>
                <p className="truncate text-xs text-dim">
                  {entry.direction === "received" ? "from" : "to"}{" "}
                  {entry.counterparty.slice(0, 6)}…{entry.counterparty.slice(-4)}
                  {entry.memo ? ` · ${entry.memo}` : ""}
                </p>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <span className="text-xs text-dim">
                  {new Date(entry.createdAt).toLocaleString()}
                </span>
                {!entry.successful ? (
                  <Badge tone="danger">failed</Badge>
                ) : (
                  <a
                    href={explorerTxUrl(entry.hash)}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs font-medium text-blush-500 hover:text-blush-600"
                  >
                    view in explorer
                  </a>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {cursor && (
        <div className="mt-4 text-center">
          <Button
            variant="secondary"
            onClick={() => void load(cursor ?? undefined)}
            disabled={loading}
          >
            {loading ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
      {loading && entries.length === 0 && (
        <p className="mt-2 text-center text-xs text-dim">Loading activity…</p>
      )}
    </Card>
  );
}
