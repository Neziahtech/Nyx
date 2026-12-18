"use client";

import { useEffect, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { useWallet } from "./WalletProvider";
import { useConnectivity } from "./ConnectivityProvider";
import { compareAmounts, subtractAmounts } from "../lib/stellar/validation";
import { stellarConfig } from "../lib/stellar/config";
import { MIN_REFRESH_INTERVAL_MS } from "../lib/stellar/client";
import {
  confirmFriendbotFunding,
  FRIENDBOT_MESSAGES,
  requestFriendbotFunding,
  type FriendbotOutcome,
} from "../lib/stellar/friendbot";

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
    refresh,
    walletStatus,
    fetchedAt,
  } = useWallet();
  const { snapshot, checkNow } = useConnectivity();
  const staleLabel = fetchedAt
    ? `Balances shown were last updated at ${new Date(fetchedAt).toLocaleTimeString()}.`
    : "Balances may be out of date.";
  const connectivityBlocked =
    snapshot.state === "offline" ||
    (snapshot.state === "degraded" && snapshot.reason !== "slow");
  const showStale = status === "error" || connectivityBlocked;
  const retry = () => {
    if (snapshot.state !== "online") checkNow();
    void refresh();
  };
  const [funding, setFunding] = useState<FundingState>("idle");
  const [message, setMessage] = useState<string | null>(null);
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
    <Card>
      <div className="flex items-center justify-between">
        <CardTitle>Balance</CardTitle>
        {status === "loading" && <span className="text-xs text-dim">Refreshing…</span>}
      </div>
      {showStale && (
        <div
          role="status"
          aria-live="polite"
          className="mb-3 rounded-xl border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger"
        >
          <p>
            {status === "error"
              ? `Could not refresh balances. ${staleLabel}`
              : `You are offline or Stellar is unreachable. ${staleLabel}`}
          </p>
          <div className="mt-2">
            <Button variant="secondary" onClick={retry} disabled={status === "loading"}>
              Retry
            </Button>
          </div>
        </div>
      )}
      {!showStale && snapshot.state === "degraded" && snapshot.reason === "slow" && (
        <p role="status" aria-live="polite" className="mb-3 text-sm text-dim">
          Your connection to Stellar is slow. Balances may take longer to refresh.
        </p>
      )}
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
                  {!isXlm && <Badge tone="neutral">{b.assetIssuer?.slice(0, 8)}…</Badge>}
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
          per trustline ({reserve.subentryCount} sub-entries). Reserved XLM can&apos;t be
          sent but is returned when you remove trustlines.
        </p>
      )}
    </Card>
  );
}
