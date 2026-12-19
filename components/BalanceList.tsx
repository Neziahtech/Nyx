"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Badge } from "./ui/Badge";
import { useWallet } from "./WalletProvider";
import { compareAmounts, stroopsToAmount } from "../lib/stellar/validation";
import { stellarConfig } from "../lib/stellar/config";
import { MIN_REFRESH_INTERVAL_MS } from "../lib/stellar/client";
import {
  confirmFriendbotFunding,
  FRIENDBOT_MESSAGES,
  requestFriendbotFunding,
  type FriendbotOutcome,
} from "../lib/stellar/friendbot";
import {
  assetKey,
  createHorizonOrderbookTransport,
  DEFAULT_STALE_AFTER_MS,
  formatDisplayValue,
  MIN_PRICE_REFRESH_INTERVAL_MS,
  ValuationStore,
  valuatePortfolio,
  type ValuationView,
} from "../lib/stellar/valuation";

type FundingState = "idle" | "requesting" | "confirming" | "funded" | "failed";

/** Confirming polls, one per minimum refresh interval, then stops. */
const MAX_CONFIRM_POLLS = 6;

/**
 * Balances dashboard card: XLM and issued assets, with the reserved XLM
 * explained so users know why spendable is lower than total.
 */
export function BalanceList() {
  const {
    balances,
    reserve,
    notFunded,
    publicKey,
    status,
    error,
    refresh,
    walletStatus,
  } = useWallet();
  const [funding, setFunding] = useState<FundingState>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [valuationView, setValuationView] = useState<ValuationView | null>(null);
  const assetSignatureRef = useRef("");
  const valuationEnabled = stellarConfig.name === "testnet";
  const valuationCurrency = "XLM";
  const valuationPrecision = 7;
  const valuationStore = useMemo(
    () =>
      new ValuationStore({
        transport: createHorizonOrderbookTransport({
          horizonUrl: stellarConfig.horizonUrl,
        }),
        network: stellarConfig.name,
        refreshIntervalMs: MIN_PRICE_REFRESH_INTERVAL_MS,
        staleAfterMs: DEFAULT_STALE_AFTER_MS,
      }),
    []
  );
  const aliveRef = useRef(true);
  const busyRef = useRef(false);
  const runRef = useRef(0);
  const notFundedRef = useRef(notFunded);

  // Polling stops on unmount and on lock: both flip this off, and every
  // wait below checks it before refreshing again.
  useEffect(() => {
    notFundedRef.current = notFunded;
  }, [notFunded]);

  useEffect(() => {
    aliveRef.current = walletStatus === "unlocked";
    if (walletStatus !== "unlocked") {
      // Lock resets the funding flow, so unlocking again starts clean
      // instead of showing a stale waiting or failed state. Bumping the
      // run number also stops any request still in flight from writing
      // its result into the next session.
      runRef.current++;
      busyRef.current = false;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reset on lock, an external session change
      setFunding("idle");
      setMessage(null);
    }
    return () => {
      aliveRef.current = false;
    };
  }, [walletStatus]);

  // Valuation refresh respects visibility and the store's rate limit. A
  // failed refresh keeps the last snapshot, labelled stale.
  useEffect(() => {
    if (walletStatus !== "unlocked" || !publicKey || !valuationEnabled) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reset on lock/network change
      setValuationView(null);
      return;
    }
    valuationStore.setNetwork(stellarConfig.name);
    const assets = balances.map((b) => ({
      assetCode: b.assetCode,
      assetIssuer: b.assetIssuer,
    }));
    if (assets.length === 0) {
      setValuationView(null);
      return;
    }
    const signature = assets.map(assetKey).sort().join("|");
    let pendingForce = signature !== assetSignatureRef.current;
    assetSignatureRef.current = signature;
    let cancelled = false;
    const apply = () => {
      if (!cancelled) setValuationView(valuationStore.getView());
    };
    const refreshIfVisible = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      apply();
      const force = pendingForce;
      pendingForce = false;
      await valuationStore.refresh(assets, { visible: true, force });
      apply();
    };
    void refreshIfVisible();
    const timer = setInterval(() => {
      void refreshIfVisible();
    }, 10_000);
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) void refreshIfVisible();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      cancelled = true;
      clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [balances, publicKey, walletStatus, valuationEnabled, valuationStore]);

  const portfolio = useMemo(
    () =>
      valuatePortfolio({
        balances,
        quotes: valuationView?.snapshot?.quotes ?? null,
        currency: valuationCurrency,
        precision: valuationPrecision,
      }),
    [balances, valuationView]
  );

  async function confirmFunded(run: number) {
    setFunding("confirming");
    const funded = await confirmFriendbotFunding({
      refresh,
      isFunded: () => !notFundedRef.current,
      isHidden: () => typeof document !== "undefined" && document.hidden,
      isActive: () => aliveRef.current && runRef.current === run,
      wait: () => new Promise((resolve) => setTimeout(resolve, MIN_REFRESH_INTERVAL_MS)),
      maxPolls: MAX_CONFIRM_POLLS,
    });
    if (!aliveRef.current || runRef.current !== run) return;
    if (funded) {
      setFunding("funded");
    } else {
      setFunding("failed");
      setMessage(
        "Friendbot answered, but the balance has not shown up yet. " +
          "Horizon can lag a little. Wait, then try again."
      );
    }
  }

  async function fund() {
    if (!publicKey || busyRef.current) return; // double-click guard
    busyRef.current = true;
    const run = ++runRef.current;
    setFunding("requesting");
    setMessage(null);
    try {
      const outcome: FriendbotOutcome = await requestFriendbotFunding(publicKey);
      if (!aliveRef.current || runRef.current !== run) return;
      setMessage(FRIENDBOT_MESSAGES[outcome]);
      if (outcome === "funded" || outcome === "already-funded") {
        await confirmFunded(run);
      } else {
        setFunding("failed");
      }
    } finally {
      if (runRef.current === run) busyRef.current = false;
    }
  }

  if (notFunded && publicKey) {
    const busy = funding === "requesting" || funding === "confirming";
    return (
      <Card>
        <CardTitle>Balance</CardTitle>
        <p className="text-sm text-dim">
          This account doesn&apos;t exist on the {stellarConfig.name} network yet. Stellar
          accounts must hold a small starting balance before they can receive anything.
        </p>
        {stellarConfig.friendbotUrl && (
          <>
            <p className="mt-2 text-sm text-dim">
              Friendbot is testnet-only play money with no real value. It never appears on
              mainnet.
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={() => void fund()}
              className="mt-3 text-sm font-medium text-blush-500 hover:text-blush-600 disabled:opacity-50"
            >
              {funding === "requesting"
                ? "Asking Friendbot…"
                : funding === "confirming"
                  ? "Waiting for your balance…"
                  : funding === "failed"
                    ? "Try Friendbot again"
                    : "Fund this account with Friendbot"}
            </button>
            {message && (
              <p className="mt-2 text-sm text-dim" role="status">
                {message}
              </p>
            )}
          </>
        )}
      </Card>
    );
  }

  const breakdown = reserve?.breakdown;
  return (
    <Card>
      <div className="flex items-center justify-between">
        <CardTitle>Balance</CardTitle>
        {status === "loading" && balances.length > 0 && (
          <span className="text-xs text-dim">Refreshing…</span>
        )}
      </div>
      {status === "error" && error && (
        <p className="mb-3 text-sm text-danger" role="alert">
          Could not load balances: {error}
        </p>
      )}
      {status === "loading" && balances.length === 0 ? (
        <p className="text-sm text-dim" role="status">
          Loading balances…
        </p>
      ) : balances.length === 0 && status !== "error" ? (
        <p className="text-sm text-dim">No assets yet.</p>
      ) : (
        <ul className="divide-y divide-blush-200">
          {balances.map((b) => {
            const isXlm = b.assetCode === "native";
            const available = b.available ?? b.total;
            const availablePositive = compareAmounts(available, "0") > 0;
            const assetBreakdown = breakdown?.assets.find(
              (a) =>
                a.assetCode === b.assetCode &&
                (a.assetIssuer ?? undefined) === b.assetIssuer
            );
            return (
              <li key={`${b.assetCode}-${b.assetIssuer ?? "xlm"}`} className="py-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-ink">
                      {isXlm ? "XLM" : b.assetCode}
                    </span>
                    {!isXlm && (
                      <Badge tone="neutral">{b.assetIssuer?.slice(0, 8)}…</Badge>
                    )}
                  </div>
                  <div className="text-right">
                    <p
                      className={`text-sm font-medium ${availablePositive ? "text-ink" : "text-dim"}`}
                    >
                      {available} {isXlm ? "XLM" : b.assetCode} available
                    </p>
                    <p className="text-xs text-dim">of {b.total} total</p>
                  </div>
                </div>
                {assetBreakdown && (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-xs font-medium text-blush-500">
                      Why isn&apos;t it all available?
                    </summary>
                    <dl className="mt-2 space-y-1 text-xs text-dim">
                      <div className="flex justify-between">
                        <dt>Total</dt>
                        <dd>{assetBreakdown.total}</dd>
                      </div>
                      {isXlm && breakdown && (
                        <>
                          <div className="flex justify-between">
                            <dt>
                              Account reserve (2 × {breakdown.baseReserve} XLM
                              {breakdown.estimated ? ", estimated" : ""})
                            </dt>
                            <dd>−{stroopsToAmount(breakdown.accountComponentStroops)}</dd>
                          </div>
                          <div className="flex justify-between">
                            <dt>
                              Sub-entry reserves ({breakdown.subentryCount}:{" "}
                              {breakdown.composition.trustlines} trustlines
                              {breakdown.composition.poolShareTrustlines > 0
                                ? `, ${breakdown.composition.poolShareTrustlines} pool-share`
                                : ""}
                              {breakdown.composition.offers !== null
                                ? `, ${breakdown.composition.offers} offers`
                                : ""}
                              {breakdown.composition.extraSigners > 0
                                ? `, ${breakdown.composition.extraSigners} extra signers`
                                : ""}
                              {breakdown.composition.dataEntries > 0
                                ? `, ${breakdown.composition.dataEntries} data entries`
                                : ""}
                              )
                            </dt>
                            <dd>
                              −{stroopsToAmount(breakdown.subentryComponentStroops)}
                            </dd>
                          </div>
                          {breakdown.hasSponsorship && (
                            <div className="flex justify-between">
                              <dt>
                                Sponsorship ({breakdown.numSponsoring} sponsoring,{" "}
                                {breakdown.numSponsored} sponsored)
                              </dt>
                              <dd>included above</dd>
                            </div>
                          )}
                        </>
                      )}
                      <div className="flex justify-between">
                        <dt>Committed to open offers (selling liabilities)</dt>
                        <dd>−{assetBreakdown.sellingLiabilities}</dd>
                      </div>
                      <div className="flex justify-between font-medium text-ink">
                        <dt>Available to send</dt>
                        <dd>{assetBreakdown.available}</dd>
                      </div>
                      {assetBreakdown.shortfallStroops > 0n && (
                        <p className="text-danger" role="alert">
                          Reserves and offer commitments exceed this balance by{" "}
                          {assetBreakdown.shortfall}, so nothing is available to send
                          until offers are cancelled or the account is funded.
                        </p>
                      )}
                      {isXlm && breakdown?.estimated && (
                        <p>
                          Estimated: the live base reserve could not be read from Horizon,
                          so {breakdown.baseReserve} XLM per entry is assumed.
                        </p>
                      )}
                    </dl>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {reserve && (
        <p className="mt-3 text-xs text-dim">
          Minimum balance: {reserve.totalReserved} XLM ({reserve.baseReserveXlm} account +{" "}
          {reserve.perEntryReserveXlm} XLM per sub-entry × {reserve.subentryCount}
          {reserve.estimated ? ", estimated" : ""}). Reserved XLM can&apos;t be sent but
          is returned when you remove trustlines or offers.
        </p>
      )}
    </>
  );
}
