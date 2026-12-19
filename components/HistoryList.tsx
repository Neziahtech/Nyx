"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Button } from "./ui/Button";
import { Badge } from "./ui/Badge";
import { useWallet } from "./WalletProvider";
import { explorerTxUrl } from "../lib/stellar/config";
import { fetchHistoryPage, type HistoryEntry } from "../lib/stellar/payments";
import { friendlyErrorMessage } from "../lib/errors";
import { explainHistoryFailure } from "../lib/stellar/history-errors";
import { formatAbsoluteHistoryTime, formatRelativeHistoryTime, groupHistoryEntries } from "../lib/history/grouping";

/**
 * Recent payments and operations from Horizon, newest first, with
 * cursor-based "Load more" pagination. Received rows use the muted green
 * and sent rows the deep neutral, so debits never read as errors.
 */
export function HistoryList() {
  const { publicKey, status, friendlyError } = useWallet();
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedFailures, setExpandedFailures] = useState<string[]>([]);
  const requestId = useRef(0);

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
      } catch (e) {
        if (id !== requestId.current) return;
        console.error(friendlyErrorMessage(e));
        setError(friendlyError(e));
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [publicKey, friendlyError]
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

  const groups = groupHistoryEntries(entries);

  return (
    <Card>
      <CardTitle>Activity</CardTitle>
      {error && <p className="mb-3 text-sm text-danger">{error}</p>}
      {entries.length === 0 && !loading && !error ? (
        <p className="text-sm text-dim">No transactions yet on this account.</p>
      ) : (
        <ul className="divide-y divide-blush-200">
          {entries.map((entry) => (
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
                  <button type="button" aria-expanded={expandedFailures.includes(entry.id)} aria-controls={`failure-${entry.id}`} onClick={() => setExpandedFailures((current) => current.includes(entry.id) ? current.filter((id) => id !== entry.id) : [...current, entry.id])} className="text-xs font-medium text-danger underline underline-offset-2">failed · details</button>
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
              {!entry.successful && expandedFailures.includes(entry.id) && (() => {
                const explanation = explainHistoryFailure(entry.resultCode);
                return <div id={`failure-${entry.id}`} className="mt-2 w-full rounded-xl bg-blush-50 p-3 text-xs text-ink" role="region" aria-label="Failure explanation">
                  <p className="font-medium">Funds did not move.</p>
                  <p className="mt-1">{explanation.cause}</p>
                  <p className="mt-1"><span className="font-medium">Next step:</span> {explanation.nextStep}</p>
                  {entry.resultCode && <p className="mt-1 text-dim">Result code: <code>{entry.resultCode}</code></p>}
                  {entry.feeCharged && <p className="mt-1 text-dim">Network fee charged: {(Number(entry.feeCharged) / 10_000_000).toFixed(7)} XLM. Failed transactions can still incur a network fee.</p>}
                  <a href={explorerTxUrl(entry.hash)} target="_blank" rel="noreferrer" className="mt-2 inline-block font-medium text-blush-600 underline">View transaction in explorer</a>
                </div>;
              })()}
            </li>
        <div className="flex flex-col gap-5">
          {groups.map((group) => (
            <section key={group.key} aria-labelledby={`history-group-${group.key}`}>
              <h3
                id={`history-group-${group.key}`}
                className="mb-1 text-xs font-semibold uppercase tracking-wide text-dim"
              >
                {group.label}
              </h3>
              <ul className="divide-y divide-blush-200">
                {group.entries.map((entry) => (
                  <li key={entry.id} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <p className={`truncate text-sm font-medium ${entry.direction === "received" ? "text-success" : "text-ink"}`}>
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
                      <time
                        dateTime={entry.createdAt}
                        tabIndex={0}
                        title={formatAbsoluteHistoryTime(entry.createdAt)}
                        aria-label={formatAbsoluteHistoryTime(entry.createdAt)}
                        className="text-xs text-dim"
                      >
                        {formatRelativeHistoryTime(entry.createdAt)}
                      </time>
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
            </section>
          ))}
        </div>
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
