"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Button } from "./ui/Button";
import { Badge } from "./ui/Badge";
import { useWallet } from "./WalletProvider";
import { explorerTxUrl } from "../lib/stellar/config";
import { fetchHistoryPage, type HistoryEntry } from "../lib/stellar/payments";
import { friendlyErrorMessage } from "../lib/errors";
import { formatHistoryReceipt } from "../lib/history/receipt";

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
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [fallback, setFallback] = useState<{ id: string; text: string } | null>(null);
  const [announcement, setAnnouncement] = useState("");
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

  const copyReceipt = async (entry: HistoryEntry) => {
    const text = formatHistoryReceipt(entry, { accountAddress: publicKey ?? undefined });
    try {
      if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
      await navigator.clipboard.writeText(text);
      setCopiedId(entry.id);
      setFallback(null);
      setAnnouncement("Receipt copied.");
    } catch {
      // Clipboard denied or unavailable: show the receipt as selectable
      // text so the user can still copy it by hand.
      setCopiedId(null);
      setFallback({ id: entry.id, text });
      setAnnouncement("Copy failed. Select the receipt text to copy it.");
    }
  };

  if (!publicKey) return null;

  return (
    <Card>
      <CardTitle>Activity</CardTitle>
      <p className="mb-3 text-xs text-dim">
        Copy receipt shares that one payment&apos;s amount and counterparty with whoever
        you send it to. It does not include your balance or other activity.
      </p>
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
      {error && <p className="mb-3 text-sm text-danger">{error}</p>}
      {entries.length === 0 && !loading && !error ? (
        <p className="text-sm text-dim">No transactions yet on this account.</p>
      ) : (
        <ul className="divide-y divide-blush-200">
          {entries.map((entry) => (
            <li
              key={entry.id}
              className="flex flex-wrap items-center justify-between gap-3 py-3"
            >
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
                <button
                  type="button"
                  onClick={() => void copyReceipt(entry)}
                  className="text-xs font-medium text-blush-500 hover:text-blush-600"
                >
                  {copiedId === entry.id ? "Copied" : "Copy receipt"}
                </button>
              </div>
              {fallback?.id === entry.id && (
                <div className="w-full">
                  <label htmlFor={`receipt-${entry.id}`} className="text-xs text-dim">
                    Receipt text. Select it and copy:
                  </label>
                  <textarea
                    id={`receipt-${entry.id}`}
                    readOnly
                    value={fallback.text}
                    rows={10}
                    autoFocus
                    onFocus={(e) => e.currentTarget.select()}
                    className="mt-1 w-full rounded-xl border border-blush-200 bg-white p-2 font-mono text-xs text-ink"
                  />
                </div>
              )}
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
