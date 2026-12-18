"use client";

import Link from "next/link";

import { stellarConfig } from "../lib/stellar/config";
import { describeConnectivity } from "../lib/connectivity";
import { useConnectivity } from "./ConnectivityProvider";

/**
 * Always-visible network banner.
 *
 * A public testnet wallet gets opened by people who paste real secret keys and
 * expect real balances, so the network is stated on every screen — including
 * `/create` and `/unlock`, which is where the wrong key gets imported. This is
 * deliberately outside `WalletGate` so it also renders while locked.
 *
 * Connectivity state is announced politely (aria-live) without taking focus.
 * Probes pause while locked, so the banner says so instead of guessing.
 */
export function NetworkBanner() {
  const isTestnet = stellarConfig.name === "testnet";
  const { snapshot, active, checkNow } = useConnectivity();
  const stateLabel = describeConnectivity(snapshot);
  const stateTone =
    snapshot.state === "online"
      ? "text-success"
      : snapshot.state === "offline"
        ? "text-danger"
        : "text-ink";

  return (
    <div
      className={`border-b px-4 py-1.5 text-center text-xs ${
        isTestnet
          ? "border-blush-200 bg-blush-100 text-ink"
          : "border-danger/30 bg-danger/10 text-danger"
      }`}
    >
      <span className="font-semibold uppercase tracking-wide">{stellarConfig.name}</span>
      <span className="mx-2 text-dim" aria-hidden="true">
        ·
      </span>
      {isTestnet ? (
        <span>
          Funds here have no value. Never import a secret key that holds real assets.
        </span>
      ) : (
        <span>
          Real funds. Transactions are irreversible — double-check every address.
        </span>
      )}
      <span className="mx-2 text-dim" aria-hidden="true">
        ·
      </span>
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className={`font-semibold ${active ? stateTone : "text-dim"}`}
      >
        {active
          ? snapshot.probing
            ? "Checking…"
            : stateLabel
          : "Connectivity paused while locked"}
      </span>
      {active && (
        <>
          <span className="mx-2 text-dim" aria-hidden="true">
            ·
          </span>
          <button
            type="button"
            onClick={checkNow}
            disabled={snapshot.probing}
            className="font-medium text-blush-500 hover:text-blush-600 disabled:opacity-50"
          >
            {snapshot.probing ? "Checking…" : "Check again"}
          </button>
        </>
      )}
      <span className="mx-2 text-dim" aria-hidden="true">
        ·
      </span>
      <a
        className="font-medium text-blush-500 hover:text-blush-600"
        href={stellarConfig.explorerBaseUrl}
        target="_blank"
        rel="noreferrer"
      >
        Explorer
      </a>
      {stellarConfig.friendbotUrl && (
        <>
          <span className="mx-2 text-dim" aria-hidden="true">
            ·
          </span>
          <a
            className="font-medium text-blush-500 hover:text-blush-600"
            href={stellarConfig.friendbotUrl}
            target="_blank"
            rel="noreferrer"
          >
            Friendbot
          </a>
        </>
      )}
      <span className="mx-2 text-dim" aria-hidden="true">
        ·
      </span>
      <Link className="font-medium text-blush-500 hover:text-blush-600" href="/status">
        Status
      </Link>
    </div>
  );
}
