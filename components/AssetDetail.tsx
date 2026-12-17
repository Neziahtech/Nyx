"use client";

import {
  default as React,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { explorerAccountUrl } from "../lib/stellar/config";
import {
  formatExactAmount,
  loadAssetStats,
  type AssetStats,
  type AssetStatsResult,
} from "../lib/stellar/asset-stats";

export interface AssetDetailProps {
  assetCode: string;
  assetIssuer?: string;
  balance: string;
  limit?: string;
  onClose: () => void;
}

const BREAKDOWN_LABELS: {
  key: keyof AssetStats["balances"];
  label: string;
  explanation: string;
}[] = [
  {
    key: "authorized",
    label: "Authorised",
    explanation: "Held by accounts the issuer has authorised.",
  },
  {
    key: "authorizedToMaintainLiabilities",
    label: "Authorised to maintain liabilities",
    explanation:
      "Held by accounts allowed to fulfil existing liabilities but not take on new ones.",
  },
  {
    key: "unauthorized",
    label: "Unauthorised",
    explanation: "Held by accounts the issuer has not authorised.",
  },
  {
    key: "claimable",
    label: "Claimable balances",
    explanation: "Held in claimable balance entries, not in account trustlines.",
  },
  {
    key: "pool",
    label: "Liquidity pools",
    explanation: "Held as reserves in liquidity pools.",
  },
];

export function AssetDetail({
  assetCode,
  assetIssuer,
  balance,
  limit,
  onClose,
}: AssetDetailProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [result, setResult] = useState<AssetStatsResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const [copyMessage, setCopyMessage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!assetIssuer) return;
    setLoading(true);
    setError(null);
    try {
      const nextResult = await loadAssetStats(assetCode, assetIssuer);
      setResult(nextResult);
      setFetchedAt(Date.now());
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not load asset statistics. Try again."
      );
    } finally {
      setLoading(false);
    }
  }, [assetCode, assetIssuer]);

  useEffect(() => {
    const previouslyFocused = document.activeElement;
    dialogRef.current?.querySelector<HTMLElement>("button")?.focus();
    return () => {
      if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) {
        previouslyFocused.focus();
      }
    };
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetches Horizon data on mount
    if (assetIssuer) void refresh();
  }, [assetIssuer, refresh]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
    );
    if (!focusable?.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const copyIssuer = async () => {
    if (!assetIssuer) return;
    try {
      await navigator.clipboard.writeText(assetIssuer);
      setCopyMessage("Issuer copied.");
    } catch {
      setCopyMessage("Could not copy the issuer. Select and copy the address above.");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30 px-4 py-6"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="asset-detail-title"
        aria-describedby="asset-detail-note"
        onKeyDown={handleKeyDown}
        onClick={(event) => event.stopPropagation()}
        className="max-h-full w-full max-w-lg overflow-y-auto rounded-xl border border-blush-200 bg-white p-5 shadow-card"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="asset-detail-title" className="text-base font-semibold text-ink">
              {assetCode} asset details
            </h2>
            <p className="mt-1 text-xs text-dim">
              Your balance: {balance} {assetCode}
              {limit !== undefined && <> · Trustline limit: {limit}</>}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-2 py-1 text-sm text-dim hover:bg-blush-100 hover:text-ink"
            aria-label="Close asset details"
          >
            Close
          </button>
        </div>

        {assetIssuer ? (
          <>
            <div className="mt-4 rounded-lg bg-blush-50 p-3">
              <p className="text-xs font-medium text-ink">Issuer</p>
              <p className="mt-1 break-all font-mono text-xs text-ink">{assetIssuer}</p>
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => void copyIssuer()}
                  className="text-xs font-medium text-blush-600 hover:text-blush-700"
                >
                  Copy issuer
                </button>
                <a
                  href={explorerAccountUrl(assetIssuer)}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs font-medium text-blush-600 hover:text-blush-700"
                >
                  View issuer in Stellar Expert →
                </a>
                {copyMessage && (
                  <span role="status" className="text-xs text-dim">
                    {copyMessage}
                  </span>
                )}
              </div>
            </div>

            <div className="mt-4" aria-live="polite">
              {loading && !result && (
                <p className="text-sm text-dim">Loading Horizon statistics…</p>
              )}
              {loading && result && (
                <p className="text-xs text-dim">Refreshing statistics…</p>
              )}
              {error && (
                <div role="alert" className="mt-2">
                  <p className="text-sm text-danger">{error}</p>
                  {result && (
                    <p className="mt-1 text-xs text-dim">
                      Showing the previous Horizon response; it may be stale.
                    </p>
                  )}
                  <button
                    type="button"
                    onClick={() => void refresh()}
                    disabled={loading}
                    className="mt-2 text-sm font-medium text-blush-600 hover:text-blush-700 disabled:opacity-50"
                  >
                    Retry
                  </button>
                </div>
              )}
              {!loading && !error && result?.kind === "not-found" && (
                <div>
                  <p className="text-sm text-dim">
                    Horizon has no statistics record for this asset. It may have no
                    trustlines or accounts elsewhere on this network.
                  </p>
                  <button
                    type="button"
                    onClick={() => void refresh()}
                    disabled={loading}
                    className="mt-2 text-sm font-medium text-blush-600 hover:text-blush-700 disabled:opacity-50"
                  >
                    Check again
                  </button>
                </div>
              )}
              {result?.kind === "found" && (
                <>
                  <dl className="divide-y divide-blush-200">
                    <div className="flex justify-between gap-4 py-2 text-sm">
                      <dt className="text-dim">Total supply</dt>
                      <dd className="break-all text-right font-medium text-ink">
                        {formatExactAmount(result.stats.amount)} {assetCode}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-4 py-2 text-sm">
                      <dt className="text-dim">Accounts</dt>
                      <dd className="font-medium text-ink">
                        {result.stats.numAccounts.toLocaleString("en-US")}
                      </dd>
                    </div>
                  </dl>
                  <h3 className="mt-3 text-sm font-medium text-ink">Supply breakdown</h3>
                  <dl className="mt-1 divide-y divide-blush-200">
                    {BREAKDOWN_LABELS.map(({ key, label, explanation }) => (
                      <div key={key} className="py-2">
                        <div className="flex justify-between gap-4 text-sm">
                          <dt className="text-dim">{label}</dt>
                          <dd className="break-all text-right font-medium text-ink">
                            {result.stats.balances[key] === null
                              ? "Not reported"
                              : `${formatExactAmount(result.stats.balances[key]!)} ${assetCode}`}
                          </dd>
                        </div>
                        <p className="mt-0.5 text-xs text-dim">{explanation}</p>
                      </div>
                    ))}
                  </dl>
                  {fetchedAt !== null && (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs text-dim">
                        Retrieved {new Date(fetchedAt).toLocaleTimeString()}.
                      </p>
                      {!error && (
                        <button
                          type="button"
                          onClick={() => void refresh()}
                          disabled={loading}
                          className="text-xs font-medium text-blush-600 hover:text-blush-700 disabled:opacity-50"
                        >
                          Refresh statistics
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </>
        ) : (
          <p className="mt-4 text-sm text-dim">
            XLM is Stellar&apos;s native asset and has no issuer or asset supply
            statistics endpoint. Your balance above is reported by your account data.
          </p>
        )}

        <p id="asset-detail-note" className="mt-4 text-xs text-dim">
          Statistics are Horizon-reported and can lag.
        </p>
      </div>
    </div>
  );
}
