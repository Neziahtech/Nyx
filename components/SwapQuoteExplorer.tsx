"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Button } from "./ui/Button";
import { Input } from "./ui/Input";
import { useWallet } from "./WalletProvider";
import {
  assetKey,
  assetLabel,
  NATIVE_ASSET,
  type AssetRef,
} from "../lib/stellar/orderbook";
import {
  destinationMinStroops,
  fetchPathQuotes,
  sourceMaxStroops,
  type QuoteMode,
  type QuoteResult,
} from "../lib/stellar/paths";
import { isValidAmount, stroopsToAmount, toStroops } from "../lib/stellar/validation";

/**
 * Read-only swap quote explorer (issue #49). Quotes only: there is no
 * execution button and nothing here builds, signs, or submits a path
 * payment — that half is maintainer work specified by the ADR in
 * docs/architecture.md. Slippage/deadline are presented as design
 * parameters so users can see the bounds a maintainer-built payment
 * would enforce.
 */

export function SwapQuoteExplorer() {
  const { balances } = useWallet();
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
  const trustedKeys = useMemo(() => new Set(options.map(assetKey)), [options]);

  const [mode, setMode] = useState<QuoteMode>("strict-send");
  const [sourceKey, setSourceKey] = useState("native");
  const [destinationKey, setDestinationKey] = useState("");
  const [amount, setAmount] = useState("");
  const [slippageBps, setSlippageBps] = useState("50");
  const [result, setResult] = useState<QuoteResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [invalidated, setInvalidated] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const requestRef = useRef(0);

  const effectiveDestinationKey =
    destinationKey ||
    assetKey(options.find((o) => assetKey(o) !== sourceKey) ?? NATIVE_ASSET);

  const source = options.find((o) => assetKey(o) === sourceKey) ?? NATIVE_ASSET;
  const destination = options.find((o) => assetKey(o) === effectiveDestinationKey);
  const sourceBalance = balances.find((b) =>
    source.issuer
      ? b.assetCode === source.code && b.assetIssuer === source.issuer
      : b.assetCode === "native"
  );

  const invalidate = () => {
    requestRef.current += 1;
    if (result) setInvalidated(true);
    setResult(null);
    setError(null);
  };

  const load = useCallback(async () => {
    if (!destination || !isValidAmount(amount)) return;
    const id = ++requestRef.current;
    setLoading(true);
    try {
      const quotes = await fetchPathQuotes(
        { mode, source, destination, amount: amount.trim() },
        {
          trustedAssetKeys: trustedKeys,
          availableSourceStroops: sourceBalance?.available
            ? toStroops(sourceBalance.available)
            : undefined,
        }
      );
      if (requestRef.current !== id) return; // stale input, never display
      setResult(quotes);
      setInvalidated(false);
      setError(null);
    } catch (e) {
      if (requestRef.current !== id) return;
      setError(e instanceof Error ? e.message : "Could not fetch a quote.");
    } finally {
      if (requestRef.current === id) setLoading(false);
    }
    // source/destination derived from keys + balances
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, sourceKey, effectiveDestinationKey, amount, trustedKeys]);

  // Debounced requote on input change; expiry requotes automatically.
  useEffect(() => {
    if (!destination || !isValidAmount(amount) || sourceKey === effectiveDestinationKey) return;
    const timer = setTimeout(() => void load(), 600);
    return () => clearTimeout(timer);
  }, [load, destination, amount, sourceKey, effectiveDestinationKey]);

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(tick);
  }, []);

  const expired = result !== null && now >= result.expiresAt;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- requote on expiry (external Horizon data)
    if (expired) void load();
  }, [expired, load]);

  const secondsLeft = result
    ? Math.max(0, Math.ceil((result.expiresAt - now) / 1000))
    : null;
  const slippage = /^\d+$/.test(slippageBps) ? Number(slippageBps) : null;
  const slippageValid = slippage !== null && slippage <= 5_000;

  return (
    <Card>
      <CardTitle>Swap quotes (read-only)</CardTitle>
      <p className="mb-4 text-sm text-dim">
        Quotes come from Horizon path-finding and expire quickly. Nyx does not execute
        swaps: building and signing a path payment is maintainer work (see the ADR in the
        architecture docs), so there is deliberately no swap button here.
      </p>
      <div className="mb-4 flex flex-col gap-4">
        <fieldset>
          <legend className="mb-1 text-sm font-medium text-ink">Quote type</legend>
          <div className="flex gap-4 text-sm text-ink">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="quote-mode"
                checked={mode === "strict-send"}
                onChange={() => {
                  invalidate();
                  setMode("strict-send");
                }}
                className="accent-blush-500"
              />
              I send exactly this amount
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="quote-mode"
                checked={mode === "strict-receive"}
                onChange={() => {
                  invalidate();
                  setMode("strict-receive");
                }}
                className="accent-blush-500"
              />
              I receive exactly this amount
            </label>
          </div>
        </fieldset>
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="swap-source" className="text-sm font-medium text-ink">
              From
            </label>
            <select
              id="swap-source"
              value={sourceKey}
              onChange={(e) => {
                invalidate();
                setSourceKey(e.target.value);
              }}
              className="rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400"
            >
              {options.map((o) => (
                <option key={assetKey(o)} value={assetKey(o)}>
                  {assetLabel(o)}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="swap-destination" className="text-sm font-medium text-ink">
              To
            </label>
            <select
              id="swap-destination"
              value={effectiveDestinationKey}
              onChange={(e) => {
                invalidate();
                setDestinationKey(e.target.value);
              }}
              className="rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400"
            >
              {options.map((o) => (
                <option key={assetKey(o)} value={assetKey(o)}>
                  {assetLabel(o)}
                </option>
              ))}
            </select>
          </div>
          <Input
            label={mode === "strict-send" ? "Amount to send" : "Amount to receive"}
            placeholder="0.0000000"
            inputMode="decimal"
            value={amount}
            onChange={(e) => {
              invalidate();
              setAmount(e.target.value);
            }}
            error={
              amount && !isValidAmount(amount)
                ? "Enter a positive amount with at most 7 decimal places."
                : undefined
            }
          />
          <Button
            variant="secondary"
            onClick={() => void load()}
            disabled={loading || !destination || !isValidAmount(amount)}
          >
            {loading ? "Quoting…" : "Get quote"}
          </Button>
        </div>
        <Input
          label="Slippage tolerance (basis points, design parameter)"
          inputMode="numeric"
          value={slippageBps}
          onChange={(e) => setSlippageBps(e.target.value)}
          error={
            slippageValid
              ? undefined
              : "Whole basis points between 0 and 5000 (100 bps = 1%)."
          }
          hint="How much worse than the quote a future maintainer-built payment would accept before the network rejects it. Shown for understanding; nothing is submitted."
        />
      </div>

      {invalidated && !result && (
        <p className="mb-3 text-sm text-dim" role="status">
          Inputs changed — the previous quote was discarded.
        </p>
      )}
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      {sourceKey === effectiveDestinationKey && (
        <p className="text-sm text-dim" role="status">
          Pick two different assets to quote a conversion.
        </p>
      )}
      {result && destination && (
        <div aria-live="polite">
          <p className="mb-3 text-xs text-dim" role="status">
            {expired
              ? "Quote expired — requoting…"
              : `Quote expires in ${secondsLeft}s, then requotes automatically.`}
            {result.excludedPoolSharePaths > 0
              ? ` ${result.excludedPoolSharePaths} path(s) through liquidity-pool shares were excluded.`
              : ""}
          </p>
          {result.state === "no-path" && (
            <p className="text-sm text-dim" role="status">
              No path found between these assets for that amount. The market may have no
              liquidity for this pair or size.
            </p>
          )}
          {result.state === "destination-no-trustline" && (
            <p className="mb-3 text-sm text-danger" role="alert">
              You have no trustline for {assetLabel(destination)}, so you could not
              receive it. Add the trustline first (Trustlines tab) — quotes below are for
              information only.
            </p>
          )}
          {result.state === "untrusted-intermediate-only" && (
            <p className="mb-3 text-sm text-danger" role="alert">
              Every path routes through intermediate assets you do not trust. Treat these
              quotes with caution; same-code assets from other issuers are different
              assets.
            </p>
          )}
          <ul className="flex flex-col gap-3">
            {result.quotes.map((quote, i) => (
              <li
                key={`${quote.sourceAmount}-${quote.destinationAmount}-${i}`}
                className="rounded-xl border border-blush-200 bg-blush-50 px-3 py-3"
              >
                <p className="text-sm font-medium text-ink">
                  {quote.sourceAmount} {source.code} → {quote.destinationAmount}{" "}
                  {destination.code}
                  {i === 0 ? " (best)" : ""}
                </p>
                <p className="mt-1 text-xs text-dim">
                  Effective rate {quote.effectiveRateDisplay} {destination.code} per{" "}
                  {source.code} · path:{" "}
                  {[source, ...quote.path, destination]
                    .map((a) => assetLabel(a))
                    .join(" → ")}
                </p>
                {quote.untrustedHops.length > 0 && (
                  <p className="mt-1 text-xs text-danger">
                    Routes through untrusted/illiquid hop(s):{" "}
                    {quote.untrustedHops.map(assetLabel).join(", ")}
                  </p>
                )}
                {quote.path.length > 1 && (
                  <p className="mt-1 text-xs text-dim">
                    Multi-hop path — each hop depends on that market&apos;s liquidity at
                    execution time.
                  </p>
                )}
                {quote.unaffordable && (
                  <p className="mt-1 text-xs text-danger">
                    Unaffordable: needs {quote.sourceAmount} {source.code}, more than your
                    available balance.
                  </p>
                )}
                {slippageValid && slippage !== null && (
                  <p className="mt-1 text-xs text-dim">
                    {mode === "strict-send"
                      ? `At ${slippage} bps slippage a maintainer-built payment would set destination-min ${stroopsToAmount(destinationMinStroops(quote.destinationAmountStroops, slippage))} ${destination.code}.`
                      : `At ${slippage} bps slippage a maintainer-built payment would set source-max ${stroopsToAmount(sourceMaxStroops(quote.sourceAmountStroops, slippage))} ${source.code}.`}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
