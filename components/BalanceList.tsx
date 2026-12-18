"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Badge } from "./ui/Badge";
import { useWallet } from "./WalletProvider";
import { compareAmounts, subtractAmounts } from "../lib/stellar/validation";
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
  const { balances, reserve, notFunded, publicKey, status, refresh, walletStatus } =
    useWallet();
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

  return (
    <>
      <Card>
        <div className="flex items-center justify-between">
          <CardTitle>Balance</CardTitle>
          {status === "loading" && <span className="text-xs text-dim">Refreshing…</span>}
        </div>
        {balances.length === 0 && status !== "loading" ? (
          <p className="text-sm text-dim">No assets yet.</p>
        ) : (
          <ul className="divide-y divide-blush-200">
            {balances.map((b) => {
              const isXlm = b.assetCode === "native";
              const spendable =
                isXlm && reserve
                  ? subtractAmounts(b.total, reserve.totalReserved)
                  : b.total;
              const spendablePositive = compareAmounts(spendable, "0") > 0;
              return (
                <li
                  key={`${b.assetCode}-${b.assetIssuer ?? "xlm"}`}
                  className="flex items-center justify-between py-3"
                >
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
                      className={`text-sm font-medium ${spendablePositive ? "text-ink" : "text-dim"}`}
                    >
                      {spendable} {isXlm ? "XLM" : b.assetCode}
                    </p>
                    {isXlm && reserve && (
                      <p className="text-xs text-dim">
                        of {b.total} — {reserve.totalReserved} reserved
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {reserve && (
          <p className="mt-3 text-xs text-dim">
            Reserve: {reserve.baseReserveXlm} XLM base + {reserve.perEntryReserveXlm} XLM
            per trustline ({reserve.subentryCount} sub-entries). Reserved XLM can&apos;t
            be sent but is returned when you remove trustlines.
          </p>
        )}
      </Card>
      {balances.length > 0 && (
        <Card>
          <div className="flex items-center justify-between">
            <CardTitle>Indicative value</CardTitle>
            {valuationEnabled && valuationView?.stale && (
              <Badge tone="danger">Stale</Badge>
            )}
          </div>
          {!valuationEnabled ? (
            <p className="text-sm text-dim">
              Valuation is testnet-only for now; mainnet pricing has not been reviewed.
            </p>
          ) : (
            <>
              <p className="text-xs text-dim">
                Testnet DEX prices only — thin markets can be manipulated. Indicative, not
                financial advice.
              </p>
              {valuationView?.snapshot ? (
                <p className="mt-2 text-xs text-dim" role="status">
                  Source: {valuationView.snapshot.source} · as of{" "}
                  {new Date(valuationView.snapshot.fetchedAt).toLocaleString()}
                  {valuationView.stale ? " · stale" : ""}
                </p>
              ) : valuationView?.error ? (
                <p className="mt-2 text-xs text-danger" role="status">
                  Prices unavailable: {valuationView.error}
                </p>
              ) : (
                <p className="mt-2 text-xs text-dim" role="status">
                  Loading prices…
                </p>
              )}
              <ul className="mt-3 divide-y divide-blush-200">
                {portfolio.rows.map((row) => (
                  <li
                    key={row.key}
                    className="flex items-center justify-between py-2 text-sm"
                  >
                    <span className="text-ink">
                      {row.assetCode === "native" ? "XLM" : row.assetCode}
                    </span>
                    {row.valueAtomic !== null ? (
                      <span className="font-medium text-ink">
                        {formatDisplayValue(row.valueAtomic, {
                          currency: valuationCurrency,
                          precision: valuationPrecision,
                        })}
                      </span>
                    ) : (
                      <Badge tone="neutral">Unpriced</Badge>
                    )}
                  </li>
                ))}
              </ul>
              <div className="mt-3 flex items-center justify-between border-t border-blush-200 pt-3 text-sm">
                <span className="text-ink">
                  {portfolio.partial ? "Partial total" : "Total"}
                </span>
                <span className="font-semibold text-ink">
                  {portfolio.totalAvailable
                    ? formatDisplayValue(portfolio.totalAtomic, {
                        currency: valuationCurrency,
                        precision: valuationPrecision,
                      })
                    : "—"}
                </span>
              </div>
              {portfolio.partial && (
                <p className="mt-2 text-xs text-dim" role="status">
                  Excluded (no trustworthy price):{" "}
                  {portfolio.rows
                    .filter((row) => row.valueAtomic === null)
                    .map((row) => (row.assetCode === "native" ? "XLM" : row.assetCode))
                    .join(", ")}
                  . Total is partial.
                </p>
              )}
            </>
          )}
        </Card>
      )}
    </>
  );
}
