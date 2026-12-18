"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";

import { Card, CardTitle } from "./ui/Card";
import { Button } from "./ui/Button";
import { useWallet } from "./WalletProvider";
import {
  assetKey,
  assetLabel,
  fetchOrderbook,
  parseAssetKey,
  NATIVE_ASSET,
  type AssetRef,
  type Orderbook,
  type OrderbookLevel,
} from "../lib/stellar/orderbook";
import { formatRationalPercent } from "../lib/stellar/rational";
import { MIN_REFRESH_INTERVAL_MS } from "../lib/stellar/client";

/**
 * Read-only DEX orderbook viewer (issue #48). Indicative data only —
 * Nyx never places or cancels offers, and testnet books can contain
 * self-trades/wash levels that are not trustworthy liquidity.
 */

const POLL_MS = Math.max(MIN_REFRESH_INTERVAL_MS, 15_000);
const STALE_AFTER_MS = 30_000;

function LevelTable({
  title,
  levels,
  base,
  counter,
  emptyText,
}: {
  title: string;
  levels: OrderbookLevel[];
  base: AssetRef;
  counter: AssetRef;
  emptyText: string;
}) {
  return (
    <div>
      <h3 className="mb-2 text-sm font-semibold text-ink">{title}</h3>
      {levels.length === 0 ? (
        <p className="text-sm text-dim" role="status">
          {emptyText}
        </p>
      ) : (
        <table className="w-full text-sm">
          <caption className="sr-only">
            {title} for {base.code} priced in {counter.code}
          </caption>
          <thead>
            <tr className="text-left text-xs text-dim">
              <th scope="col" className="py-1 pr-2 font-medium">
                Price ({counter.code} per {base.code})
              </th>
              <th scope="col" className="py-1 pr-2 font-medium">
                Amount ({base.code})
              </th>
              <th scope="col" className="py-1 font-medium">
                Cumulative ({base.code})
              </th>
            </tr>
          </thead>
          <tbody>
            {levels.map((level, i) => (
              <tr key={`${level.priceDisplay}-${i}`} className="relative">
                <td className="py-1 pr-2 font-mono text-xs text-ink">
                  <span
                    aria-hidden="true"
                    className="absolute inset-y-0 left-0 bg-blush-100"
                    style={{ width: `${level.depthBasisPoints / 100}%` }}
                  />
                  <span className="relative">{level.priceDisplay}</span>
                </td>
                <td className="py-1 pr-2 font-mono text-xs text-ink">{level.amount}</td>
                <td className="py-1 font-mono text-xs text-dim">{level.cumulative}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function OrderbookViewer() {
  const { balances, walletStatus } = useWallet();
  const router = useRouter();
  const searchParams = useSearchParams();

  const options = useMemo<AssetRef[]>(() => {
    const seen = new Map<string, AssetRef>([["native", NATIVE_ASSET]]);
    for (const b of balances) {
      if (b.assetIssuer) {
        const ref = { code: b.assetCode, issuer: b.assetIssuer };
        seen.set(assetKey(ref), ref);
      }
    }
    return [...seen.values()];
  }, [balances]);

  const [baseKey, setBaseKey] = useState(() => searchParams.get("base") ?? "native");
  const [counterKey, setCounterKey] = useState(() => searchParams.get("counter") ?? "");
  const [book, setBook] = useState<Orderbook | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const requestRef = useRef(0);

  // Default counter (derived): first trusted asset that is not the base.
  const effectiveCounterKey =
    counterKey ||
    assetKey(options.find((o) => assetKey(o) !== baseKey) ?? NATIVE_ASSET);

  const base = parseAssetKey(baseKey) ?? NATIVE_ASSET;
  const counter = parseAssetKey(effectiveCounterKey);

  const load = useCallback(async () => {
    if (!counter || assetKey(base) === assetKey(counter)) return;
    const id = ++requestRef.current;
    setLoading(true);
    try {
      const result = await fetchOrderbook(base, counter);
      if (requestRef.current !== id) return;
      setBook(result);
      setError(null);
    } catch (e) {
      if (requestRef.current !== id) return;
      setError(e instanceof Error ? e.message : "Could not load the orderbook.");
    } finally {
      if (requestRef.current === id) setLoading(false);
    }
    // base/counter are derived from keys; depend on the keys.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseKey, effectiveCounterKey]);

  // Initial load + visibility-aware polling. Pauses while the tab is
  // hidden or the wallet is locked; freshness label keeps ticking so
  // stale data is never presented as current.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetching orderbook from Horizon (external system)
    void load();
    const poll = setInterval(() => {
      if (document.hidden || walletStatus !== "unlocked") return;
      void load();
    }, POLL_MS);
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [load, walletStatus]);

  const selectPair = (nextBase: string, nextCounter: string) => {
    setBaseKey(nextBase);
    setCounterKey(nextCounter);
    setBook(null);
    router.replace(
      `/market?base=${encodeURIComponent(nextBase)}&counter=${encodeURIComponent(nextCounter)}`
    );
  };

  const ageMs = book ? now - book.fetchedAt : null;
  const stale = ageMs !== null && ageMs > STALE_AFTER_MS;

  return (
    <Card>
      <CardTitle>DEX orderbook (read-only)</CardTitle>
      <p className="mb-4 text-sm text-dim">
        Indicative only: this shows Horizon&apos;s aggregated book for a pair you hold or
        trust. Testnet books can contain self-trades and wash levels — do not treat
        displayed depth as trustworthy liquidity. Nyx never places or cancels offers.
      </p>
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor="market-base" className="text-sm font-medium text-ink">
            Base asset
          </label>
          <select
            id="market-base"
            value={baseKey}
            onChange={(e) => selectPair(e.target.value, counterKey)}
            className="rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400"
          >
            {options.map((o) => (
              <option key={assetKey(o)} value={assetKey(o)}>
                {assetLabel(o)}
              </option>
            ))}
          </select>
        </div>
        <Button
          variant="secondary"
          onClick={() => selectPair(effectiveCounterKey, baseKey)}
          disabled={!effectiveCounterKey}
        >
          Swap pair direction
        </Button>
        <div className="flex flex-col gap-1">
          <label htmlFor="market-counter" className="text-sm font-medium text-ink">
            Counter asset
          </label>
          <select
            id="market-counter"
            value={effectiveCounterKey}
            onChange={(e) => selectPair(baseKey, e.target.value)}
            className="rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400"
          >
            {options.map((o) => (
              <option key={assetKey(o)} value={assetKey(o)}>
                {assetLabel(o)}
              </option>
            ))}
          </select>
        </div>
        <Button variant="secondary" onClick={() => void load()} disabled={loading}>
          {loading ? "Refreshing…" : "Refresh"}
        </Button>
      </div>

      {!counter || assetKey(base) === assetKey(counter) ? (
        <p className="text-sm text-dim" role="status">
          Pick two different assets you hold or trust to see their book. Add a trustline
          first if the asset you want is not listed.
        </p>
      ) : error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : !book ? (
        <p className="text-sm text-dim" role="status">
          Loading orderbook…
        </p>
      ) : (
        <>
          <p className="mb-3 text-xs text-dim" role="status">
            {assetLabel(book.base)} / {assetLabel(book.counter)} · updated{" "}
            {ageMs !== null ? `${Math.max(0, Math.round(ageMs / 1000))}s ago` : ""}
            {stale ? " — stale, refresh to update" : ""}
            {book.truncatedLevels > 0
              ? ` · showing top levels, ${book.truncatedLevels} more not shown`
              : ""}
          </p>
          {book.state === "empty" ? (
            <p className="text-sm text-dim" role="status">
              No bids or asks for this pair right now — there is no visible market. That
              is different from a price of zero.
            </p>
          ) : (
            <>
              <dl className="mb-4 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                <div>
                  <dt className="text-dim">Best bid</dt>
                  <dd className="font-medium text-ink">
                    {book.bestBid ? book.bids[0].priceDisplay : "none"}
                  </dd>
                </div>
                <div>
                  <dt className="text-dim">Best ask</dt>
                  <dd className="font-medium text-ink">
                    {book.bestAsk ? book.asks[0].priceDisplay : "none"}
                  </dd>
                </div>
                <div>
                  <dt className="text-dim">Spread</dt>
                  <dd className="font-medium text-ink">
                    {book.spreadDisplay ?? "one-sided book"}
                  </dd>
                </div>
                <div>
                  <dt className="text-dim">Spread % of mid</dt>
                  <dd className="font-medium text-ink">
                    {book.spreadRatioOfMid
                      ? formatRationalPercent(book.spreadRatioOfMid)
                      : "one-sided book"}
                  </dd>
                </div>
              </dl>
              {book.state !== "two-sided" && (
                <p className="mb-3 text-sm text-dim" role="status">
                  One-sided book: only {book.state === "bids-only" ? "bids" : "asks"}{" "}
                  exist, so no spread can be computed.
                </p>
              )}
              <div className="grid gap-6 sm:grid-cols-2">
                <LevelTable
                  title="Bids"
                  levels={book.bids}
                  base={book.base}
                  counter={book.counter}
                  emptyText="No bids."
                />
                <LevelTable
                  title="Asks"
                  levels={book.asks}
                  base={book.base}
                  counter={book.counter}
                  emptyText="No asks."
                />
              </div>
            </>
          )}
        </>
      )}
    </Card>
  );
}
