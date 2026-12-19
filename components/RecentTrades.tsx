"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Button } from "./ui/Button";
import { useWallet } from "./WalletProvider";
import {
  NATIVE_ASSET,
  assetKey,
  assetLabel,
  parseAssetKey,
  type AssetRef,
} from "../lib/stellar/orderbook";
import {
  appendTrades,
  applyRefresh,
  fetchTradesPage,
  type OfferSide,
  type Trade,
} from "../lib/stellar/trades";
import { MIN_REFRESH_INTERVAL_MS } from "../lib/stellar/client";
import { stellarConfig } from "../lib/stellar/config";

/**
 * Read-only recent DEX trades for a pair the user holds or trusts
 * (issue #116). Prices and amounts are exact (see `lib/stellar/trades.ts`);
 * Nyx never places offers or trades. Testnet markets are often illiquid, so
 * an empty list is reported as a property of the market, not an app error.
 */

/** Auto-refresh no faster than the app's polling floor, and paused when hidden. */
const POLL_MS = Math.max(MIN_REFRESH_INTERVAL_MS, 15_000);
const STALE_AFTER_MS = 60_000;

const OFFER_LABEL: Record<OfferSide, string> = {
  "sold-base": "Offer sold base",
  "bought-base": "Offer bought base",
  "not-reported": "Not reported",
};

interface TradesView {
  key: string;
  trades: Trade[];
  cursor: string | null;
  done: boolean;
  fetchedAt: number;
}

export function RecentTrades() {
  const { balances, walletStatus } = useWallet();

  // Only XLM and assets the account trusts can be picked.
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

  const [baseChoice, setBaseChoice] = useState("native");
  const [counterChoice, setCounterChoice] = useState("");
  const [view, setView] = useState<TradesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const requestRef = useRef(0);

  // Selections must stay within the trusted set; fall back if one disappears.
  const optionKeys = options.map(assetKey);
  const baseKey = optionKeys.includes(baseChoice) ? baseChoice : "native";
  const counterKey =
    counterChoice && optionKeys.includes(counterChoice)
      ? counterChoice
      : (optionKeys.find((k) => k !== baseKey) ?? "");

  const base = parseAssetKey(baseKey) ?? NATIVE_ASSET;
  const counter = counterKey ? parseAssetKey(counterKey) : null;
  const sameAsset = counter !== null && assetKey(base) === assetKey(counter);
  const pairKey = counter && !sameAsset ? `${assetKey(base)}/${assetKey(counter)}` : null;
  const current = view && view.key === pairKey ? view : null;

  // First page: replace what is shown for this pair.
  const loadFirst = useCallback(async () => {
    if (!pairKey || !counter) return;
    const id = ++requestRef.current;
    setLoading(true);
    try {
      const page = await fetchTradesPage(base, counter);
      if (requestRef.current !== id) return;
      setView({
        key: pairKey,
        trades: page.trades,
        cursor: page.nextCursor,
        done: !page.hasMore,
        fetchedAt: page.fetchedAt,
      });
      setError(null);
    } catch (e) {
      if (requestRef.current !== id) return;
      setError(e instanceof Error ? e.message : "Could not load trades.");
    } finally {
      if (requestRef.current === id) setLoading(false);
    }
    // base/counter derive from the keys.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairKey]);

  // Refresh: merge the newest page into what is loaded, never losing older pages.
  const refresh = useCallback(async () => {
    if (!pairKey || !counter) return;
    const id = ++requestRef.current;
    setLoading(true);
    try {
      const page = await fetchTradesPage(base, counter);
      if (requestRef.current !== id) return;
      setView((prev) => {
        if (!prev || prev.key !== pairKey) {
          return {
            key: pairKey,
            trades: page.trades,
            cursor: page.nextCursor,
            done: !page.hasMore,
            fetchedAt: page.fetchedAt,
          };
        }
        const merged = applyRefresh(prev.trades, page);
        return merged.reset
          ? {
              key: pairKey,
              trades: merged.trades,
              cursor: page.nextCursor,
              done: !page.hasMore,
              fetchedAt: page.fetchedAt,
            }
          : { ...prev, trades: merged.trades, fetchedAt: page.fetchedAt };
      });
      setError(null);
    } catch (e) {
      if (requestRef.current !== id) return;
      setError(e instanceof Error ? e.message : "Could not refresh trades.");
    } finally {
      if (requestRef.current === id) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairKey]);

  const loadMore = async () => {
    if (!current || !counter || current.done || !current.cursor || loadingMore) return;
    const startKey = current.key;
    const cursor = current.cursor;
    setLoadingMore(true);
    try {
      const page = await fetchTradesPage(base, counter, { cursor });
      setView((prev) =>
        prev && prev.key === startKey
          ? {
              ...prev,
              trades: appendTrades(prev.trades, page.trades),
              cursor: page.nextCursor,
              done: !page.hasMore,
            }
          : prev
      );
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load more trades.");
    } finally {
      setLoadingMore(false);
    }
  };

  // Load when the pair changes; poll while the tab is visible and unlocked.
  useEffect(() => {
    void loadFirst();
  }, [loadFirst]);

  useEffect(() => {
    const poll = setInterval(() => {
      if (document.hidden || walletStatus !== "unlocked") return;
      void refresh();
    }, POLL_MS);
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [refresh, walletStatus]);

  const ageMs = current ? now - current.fetchedAt : null;
  const stale = ageMs !== null && ageMs > STALE_AFTER_MS;

  const select = (
    id: string,
    label: string,
    value: string,
    onChange: (next: string) => void
  ) => (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-ink">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400"
      >
        {options.map((o) => (
          <option key={assetKey(o)} value={assetKey(o)}>
            {assetLabel(o)}
          </option>
        ))}
      </select>
    </div>
  );

  return (
    <Card>
      <CardTitle>Recent trades (read-only)</CardTitle>
      <p className="mb-4 text-sm text-dim">
        Executed trades on the Stellar DEX for a pair you hold or trust, newest first.
        Price is always shown as the counter asset per one base asset. Testnet markets are
        thin and can include test or self-trades, so treat prices as indicative. Nyx never
        places offers or trades.
      </p>
      <div className="mb-4 flex flex-wrap items-end gap-3">
        {select("trades-base", "Base asset", baseKey, setBaseChoice)}
        {select("trades-counter", "Counter asset", counterKey, setCounterChoice)}
        <Button
          variant="secondary"
          onClick={() => void refresh()}
          disabled={loading || pairKey === null}
        >
          {loading ? "Refreshing…" : "Refresh"}
        </Button>
      </div>

      {sameAsset ? (
        <p className="text-sm text-dim" role="status">
          Pick two different assets: a trade needs a base and a counter asset, and a pair
          of the same asset has no price.
        </p>
      ) : !pairKey ? (
        <p className="text-sm text-dim" role="status">
          Add a trustline first. Trades can only be viewed for XLM and assets this account
          trusts.
        </p>
      ) : (
        <>
          {error && (
            <p className="mb-3 text-sm text-danger" role="alert">
              {error}
            </p>
          )}
          {!current && !error ? (
            <p className="text-sm text-dim" role="status">
              Loading trades…
            </p>
          ) : current ? (
            <>
              <p className="mb-3 text-xs text-dim" role="status">
                {assetLabel(base)} / {assetLabel(counter!)} · updated{" "}
                {Math.max(0, Math.round((ageMs ?? 0) / 1000))}s ago
                {stale ? " — stale, refresh to update" : ""}
              </p>
              {current.trades.length === 0 ? (
                <p className="text-sm text-dim" role="status">
                  No recent trades — this asset may be illiquid on {stellarConfig.name}.
                  That is a property of the market, not an error in Nyx.
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <caption className="sr-only">
                      Recent trades of {base.code} priced in {counter!.code}, newest first
                    </caption>
                    <thead>
                      <tr className="text-left text-xs text-dim">
                        <th scope="col" className="py-1 pr-3 font-medium">
                          Time
                        </th>
                        <th scope="col" className="py-1 pr-3 font-medium">
                          Amount ({base.code})
                        </th>
                        <th scope="col" className="py-1 pr-3 font-medium">
                          Total ({counter!.code})
                        </th>
                        <th scope="col" className="py-1 pr-3 font-medium">
                          Price ({counter!.code} per {base.code})
                        </th>
                        <th scope="col" className="py-1 font-medium">
                          Offer side
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {current.trades.map((t) => (
                        <tr key={t.id} className="border-t border-blush-200">
                          <td className="py-1 pr-3 text-xs text-ink">
                            <time dateTime={t.closedAt} title={t.closedAt}>
                              {new Date(t.closedAtMs).toLocaleString()}
                            </time>
                            {t.type === "liquidity_pool" && (
                              <span className="ml-1 text-dim">(pool)</span>
                            )}
                          </td>
                          <td className="py-1 pr-3 font-mono text-xs text-ink">
                            {t.baseAmount}
                          </td>
                          <td className="py-1 pr-3 font-mono text-xs text-ink">
                            {t.counterAmount}
                          </td>
                          <td
                            className="py-1 pr-3 font-mono text-xs text-ink"
                            title={`${t.price.numerator}/${t.price.denominator}`}
                          >
                            {t.priceExact ? "" : "≈ "}
                            {t.priceDisplay}
                          </td>
                          <td className="py-1 text-xs text-dim">
                            {OFFER_LABEL[t.offerSide]}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {current.trades.length > 0 && (
                <p className="mt-2 text-xs text-dim">
                  &quot;≈&quot; marks a price rounded to 7 decimals (hover for the exact
                  fraction). Offer side is as reported by Horizon for the resting offer,
                  relative to {base.code}.
                </p>
              )}
              <div className="mt-3">
                {current.done ? (
                  current.trades.length > 0 && (
                    <p className="text-xs text-dim" role="status">
                      End of trade history.
                    </p>
                  )
                ) : (
                  <Button
                    variant="secondary"
                    onClick={() => void loadMore()}
                    disabled={loadingMore}
                  >
                    {loadingMore ? "Loading…" : "Load more"}
                  </Button>
                )}
              </div>
            </>
          ) : null}
        </>
      )}
    </Card>
  );
}
