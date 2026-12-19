"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { useWallet } from "./WalletProvider";
import {
  fetchOffersPage,
  formatRationalPrice,
  OFFER_RESERVE_XLM,
  OFFERS_PAGE_LIMIT,
  type OfferAsset,
  type OpenOffer,
  type OffersPage,
} from "../lib/stellar/offers";
import { explorerAccountUrl } from "../lib/stellar/config";
import { MIN_REFRESH_INTERVAL_MS } from "../lib/stellar/client";

/**
 * Read-only viewer for the connected account's open DEX offers.
 *
 * Shows each offer's pair, amount, price (exact rational — no float rounding),
 * and the 0.5 XLM subentry reserve it consumes. Explains why spendable
 * balance may be lower than expected.
 *
 * No write path: creating or cancelling offers is out of scope.
 */

type LoadState = "idle" | "loading" | "ready" | "error";

function copyToClipboard(text: string) {
  void navigator.clipboard.writeText(text).catch(() => undefined);
}

/** Render a single asset column: "XLM" or "CODE + truncated issuer + copy". */
function AssetCell({ asset }: { asset: OfferAsset }) {
  const [copied, setCopied] = useState(false);

  if (asset.code === "native") {
    return <span className="font-medium text-ink">XLM</span>;
  }

  const handleCopy = () => {
    if (!asset.issuer) return;
    copyToClipboard(asset.issuer);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="font-medium text-ink">{asset.code}</span>
      {asset.issuer && (
        <Badge tone="neutral">
          <span className="font-mono">{asset.issuer.slice(0, 8)}…</span>
          <button
            type="button"
            aria-label={copied ? "Copied" : `Copy issuer address for ${asset.code}`}
            className="ml-1 cursor-pointer opacity-60 hover:opacity-100"
            onClick={handleCopy}
          >
            {copied ? "✓" : "⎘"}
          </button>
        </Badge>
      )}
    </span>
  );
}

/** Format "SELL_ASSET → BUY_ASSET" for a compact pair column. */
function PairCell({ offer }: { offer: OpenOffer }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1 text-sm">
      <AssetCell asset={offer.selling} />
      <span className="text-dim">→</span>
      <AssetCell asset={offer.buying} />
    </span>
  );
}

function FreshnessLabel({ fetchedAt }: { fetchedAt: number | null }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!fetchedAt) return;
    const id = setInterval(() => {
      setNow(Date.now());
    }, 5_000);
    return () => clearInterval(id);
  }, [fetchedAt]);

  if (!fetchedAt) return null;
  const seconds = Math.floor((now - fetchedAt) / 1000);
  const label =
    seconds < 5
      ? "just now"
      : seconds < 60
        ? `${seconds}s ago`
        : `${Math.floor(seconds / 60)}m ago`;
  return <span className="text-xs text-dim">Updated {label}</span>;
}

export function OpenOffers() {
  const { publicKey, notFunded } = useWallet();

  const [offers, setOffers] = useState<OpenOffer[]>([]);
  const [state, setState] = useState<LoadState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const lastFetchRef = useRef<number>(0);
  // Track which account the in-flight fetch was started for so we can discard
  // responses that arrive after the account changes.
  const fetchKeyRef = useRef<string | null>(null);

  const load = useCallback(async (key: string) => {
    const now = Date.now();
    if (now - lastFetchRef.current < MIN_REFRESH_INTERVAL_MS) return;
    lastFetchRef.current = now;
    fetchKeyRef.current = key;

    setState("loading");
    setError(null);
    try {
      const page: OffersPage = await fetchOffersPage(key);
      // Discard the response if the account changed while the fetch was in-flight.
      if (fetchKeyRef.current !== key) return;
      setOffers(page.offers);
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
      setFetchedAt(Date.now());
      setState("ready");
    } catch (e) {
      if (fetchKeyRef.current !== key) return;
      setError(e instanceof Error ? e.message : "Could not load offers.");
      setState("error");
    }
  }, []);

  const refresh = useCallback(() => {
    if (!publicKey) return;
    // Manual refresh respects the ≥10s posture — no bypass.
    void load(publicKey);
  }, [publicKey, load]);

  const loadMore = useCallback(async () => {
    if (!publicKey || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page: OffersPage = await fetchOffersPage(publicKey, nextCursor);
      setOffers((prev) => [...prev, ...page.offers]);
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
      setFetchedAt(Date.now());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load more offers.");
    } finally {
      setLoadingMore(false);
    }
  }, [publicKey, nextCursor, loadingMore]);

  useEffect(() => {
    // Clear stale offers immediately when the account changes so we never
    // show one account's offers while loading another's.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reset to blank state when the external account identity changes
    setOffers([]);
    setState("idle");
    setError(null);
    setFetchedAt(null);
    setHasMore(false);
    setNextCursor(null);
    lastFetchRef.current = 0;

    if (publicKey && !notFunded) {
      void load(publicKey);
    }
  }, [publicKey, notFunded, load]);

  // Not connected or not funded: nothing to show here (BalanceList handles
  // the not-funded state; this component is silent while locked).
  if (!publicKey || notFunded) return null;

  return (
    <Card>
      <div className="mb-3 flex items-center justify-between">
        <CardTitle>Open offers</CardTitle>
        <div className="flex items-center gap-3">
          <FreshnessLabel fetchedAt={fetchedAt} />
          <Button
            variant="ghost"
            onClick={refresh}
            disabled={state === "loading"}
            aria-label="Refresh open offers"
          >
            {state === "loading" ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
      </div>

      {state === "error" && error && (
        <div className="rounded-lg bg-danger/10 p-3 text-sm text-danger">
          <p>{error}</p>
          <Button variant="ghost" className="mt-2 text-danger" onClick={refresh}>
            Try again
          </Button>
        </div>
      )}

      {state === "ready" && offers.length === 0 && (
        <p className="text-sm text-dim">
          No open offers — nothing is locked in orders.
        </p>
      )}

      {offers.length > 0 && (
        <>
          {hasMore && (
            <p className="mb-2 text-xs text-dim">
              Showing first {offers.length} offers (page limit {OFFERS_PAGE_LIMIT}).
            </p>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-blush-200 text-left text-xs font-medium text-dim">
                  <th className="pb-2 pr-4">Pair</th>
                  <th className="pb-2 pr-4">Amount (selling)</th>
                  <th className="pb-2 pr-4">Price (selling/buying)</th>
                  <th className="pb-2 pr-4">Reserve</th>
                  <th className="pb-2">Explorer</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-blush-100">
                {offers.map((offer) => (
                  <tr key={offer.id} className="py-2">
                    <td className="py-2.5 pr-4">
                      <PairCell offer={offer} />
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-xs text-ink">
                      {offer.amount}
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-xs text-ink">
                      {formatRationalPrice(offer.price)}
                    </td>
                    <td className="py-2.5 pr-4 text-xs text-dim">
                      {OFFER_RESERVE_XLM} XLM
                    </td>
                    <td className="py-2.5">
                      <a
                        href={explorerAccountUrl(publicKey)}
                        target="_blank"
                        rel="noreferrer"
                        className="text-blush-500 hover:text-blush-600 text-xs"
                        aria-label={`View account in explorer (offer ${offer.id})`}
                      >
                        View ↗
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {hasMore && nextCursor && (
            <div className="mt-4">
              <Button
                variant="secondary"
                onClick={() => void loadMore()}
                disabled={loadingMore}
              >
                {loadingMore ? "Loading…" : "Load more offers"}
              </Button>
            </div>
          )}
        </>
      )}

      <p className="mt-3 text-xs text-dim">
        Each open offer locks {OFFER_RESERVE_XLM} XLM as a subentry reserve until the
        offer is filled or cancelled. This reduces your spendable XLM balance.
      </p>
    </Card>
  );
}
