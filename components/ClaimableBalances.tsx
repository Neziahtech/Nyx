"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { useWallet } from "./WalletProvider";
import {
  describePredicate,
  evaluatePredicate,
  fetchClaimableBalancesPage,
  formatCountdown,
  type ClaimableBalance,
  type PredicateReadiness,
} from "../lib/stellar/claimable";
import { friendlyErrorMessage } from "../lib/errors";

function truncateAddress(address: string): string {
  if (address.length <= 14) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function readinessBadge(readiness: PredicateReadiness): {
  label: string;
  tone: "success" | "blush" | "danger" | "neutral";
} {
  switch (readiness.status) {
    case "claimable-now":
      return { label: "Claimable now", tone: "success" };
    case "not-yet":
      return { label: "Not yet claimable", tone: "blush" };
    case "expired":
      return { label: "Expired", tone: "danger" };
    case "indeterminate":
      return { label: "Indeterminate", tone: "neutral" };
  }
}

function CopyableAddress({ label, address }: { label: string; address: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }, [address]);

  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-dim">
      <span>{label}:</span>
      <code className="font-mono text-ink" title={address}>
        {truncateAddress(address)}
      </code>
      <button
        type="button"
        onClick={() => void handleCopy()}
        className="rounded px-1.5 py-0.5 text-[11px] font-medium text-blush-600 transition hover:bg-blush-100"
        aria-label={`Copy full ${label.toLowerCase()} address`}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}

/**
 * Read-only viewer for Stellar claimable balances addressed to the active
 * account, with predicate decoding, device-clock readiness evaluation, and
 * trustline prerequisite notices.
 */
export function ClaimableBalances() {
  const { publicKey, balances, friendlyError } = useWallet();
  const [items, setItems] = useState<ClaimableBalance[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const requestId = useRef(0);

  const load = useCallback(
    async (after?: string) => {
      if (!publicKey) return;
      const id = ++requestId.current;
      setLoading(true);
      setError(null);
      try {
        const page = await fetchClaimableBalancesPage(publicKey, after);
        if (id !== requestId.current) return;
        setItems((prev) => (after ? [...prev, ...page.items] : page.items));
        setCursor(page.nextCursor);
        setNowMs(Date.now());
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
      // eslint-disable-next-line react-hooks/set-state-in-effect -- fetching claimable balances from Horizon on account change
      void load();
    } else {
      setItems([]);
      setCursor(null);
      setError(null);
    }
  }, [publicKey, load]);

  // Keep device-clock countdowns fresh while items are displayed.
  useEffect(() => {
    if (items.length === 0) return;
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [items.length]);

  if (!publicKey) return null;

  const hasTrustline = (item: ClaimableBalance): boolean => {
    if (item.asset.isNative) return true;
    return balances.some(
      (b) => b.assetCode === item.asset.code && b.assetIssuer === item.asset.issuer
    );
  };

  return (
    <Card>
      <div className="flex items-center justify-between gap-2">
        <CardTitle>Claimable balances</CardTitle>
        <div className="flex items-center gap-2">
          {loading && <span className="text-xs text-dim">Loading…</span>}
          <span className="text-[11px] text-dim">Readiness based on device time</span>
        </div>
      </div>

      {error && (
        <div className="mb-3 rounded-xl border border-danger/30 bg-danger/5 p-3">
          <p className="text-sm text-danger">{error}</p>
          <div className="mt-2">
            <Button variant="secondary" onClick={() => void load()}>
              Retry
            </Button>
          </div>
        </div>
      )}

      {items.length === 0 && !loading && !error ? (
        <p className="text-sm text-dim">
          Claimable balances are conditional Stellar payments, such as airdrops or
          escrows, that wait on-chain until a recipient claims them. You don&apos;t have
          any claimable balances for this account right now.
        </p>
      ) : (
        <ul className="divide-y divide-blush-200">
          {items.map((item) => {
            const readiness = evaluatePredicate(item.predicate, nowMs);
            const badge = readinessBadge(readiness);
            const conditionText = describePredicate(item.predicate);
            const assetLabel = item.asset.isNative ? "XLM" : item.asset.code;
            const missingTrustline = !hasTrustline(item);

            let countdownText: string | null = null;
            if (readiness.status === "not-yet" && readiness.earliestAtMs !== null) {
              const cd = formatCountdown(readiness.earliestAtMs, nowMs);
              if (cd) countdownText = `Opens in ${cd}`;
            } else if (
              readiness.status === "claimable-now" &&
              readiness.expiresAtMs !== null
            ) {
              const cd = formatCountdown(readiness.expiresAtMs, nowMs);
              if (cd) countdownText = `Expires in ${cd}`;
            }

            return (
              <li key={item.id} className="flex flex-col gap-2 py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-baseline gap-2">
                    <span className="text-sm font-semibold text-ink">
                      {item.amount} {assetLabel}
                    </span>
                    <Badge tone={badge.tone}>{badge.label}</Badge>
                  </div>
                  {countdownText && (
                    <span className="text-xs font-medium text-dim">{countdownText}</span>
                  )}
                </div>

                <p className="text-xs text-ink">{conditionText}</p>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  {!item.asset.isNative && item.asset.issuer && (
                    <CopyableAddress label="Issuer" address={item.asset.issuer} />
                  )}
                  {item.sponsor && (
                    <CopyableAddress label="Sponsor" address={item.sponsor} />
                  )}
                </div>

                {missingTrustline && (
                  <p className="text-xs text-blush-600">
                    No trustline for {assetLabel} yet — you&apos;ll need to add a
                    trustline before this balance can be claimed.
                  </p>
                )}

                <p className="text-xs text-dim">
                  Nyx cannot claim yet — claiming is a maintainer-gated follow-up.
                </p>
              </li>
            );
          })}
        </ul>
      )}
      {cursor && (
        <div className="mt-4 text-center">
          <Button
            variant="secondary"
            onClick={() => void load(cursor)}
            disabled={loading}
          >
            {loading ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
    </Card>
  );
}
