"use client";

import { useState } from "react";
import Link from "next/link";

import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Card, CardTitle } from "../../components/ui/Card";
import { useTxTracker } from "../../components/useTxTracker";
import {
  translateTxFailure,
  type TrackedTransaction,
} from "../../lib/stellar/tx-tracker";
import { explorerTxUrl } from "../../lib/stellar/config";
import { stroopsToAmount } from "../../lib/stellar/validation";
import { HORIZON_TIMEOUT_MS, withTimeout } from "../../lib/stellar/client";
import { stellarConfig } from "../../lib/stellar/config";
import { friendlyErrorMessage } from "../../lib/errors";
import { useWallet } from "../../components/WalletProvider";
import { useConnectivity } from "../../components/ConnectivityProvider";
import { describeConnectivity } from "../../lib/connectivity";
import {
  accountSummaryFilename,
  buildAccountSummary,
  serializeAccountSummary,
} from "../../lib/account-summary";

/**
 * Build/network transparency page.
 *
 * Answers the first question in every testnet bug report — "is the network
 * down or is this build broken?" — with the active network, the Horizon
 * endpoint, the commit the site was built from, and a Horizon ping the user
 * can run themselves. Nothing here is secret.
 */

const BUILD_COMMIT = process.env.NEXT_PUBLIC_COMMIT_SHA ?? "local";

type CheckState = "idle" | "checking" | "ok" | "error";

export default function StatusPage() {
  const [state, setState] = useState<CheckState>("idle");
  const [detail, setDetail] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [copiedHash, setCopiedHash] = useState<string | null>(null);
  const { entries: tracked, dismiss: dismissTracked } = useTxTracker();
  const { publicKey, walletStatus, balances, reserve, notFunded, status, fetchedAt } =
    useWallet();
  const { snapshot, active, checkNow } = useConnectivity();

  const copyHash = async (hash: string) => {
    try {
      await navigator.clipboard.writeText(hash);
      setCopiedHash(hash);
    } catch {
      setCopiedHash(null);
    }
  };

  const checkHorizon = async () => {
    setState("checking");
    setDetail(null);
    try {
      const response = await withTimeout(
        fetch(`${stellarConfig.horizonUrl}/`, {
          headers: { Accept: "application/json" },
        })
      );
      if (!response.ok) {
        throw new Error(`Horizon answered HTTP ${response.status}.`);
      }
      const body = (await response.json()) as { history_latest_ledger?: number };
      setState("ok");
      setDetail(
        typeof body.history_latest_ledger === "number"
          ? `Reached Horizon at ledger ${body.history_latest_ledger}.`
          : "Reached Horizon."
      );
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      setState("error");
      setDetail(friendlyErrorMessage(e, "Could not reach Horizon."));
    }
  };

  const canExport =
    walletStatus === "unlocked" && publicKey !== null && status === "ready";

  const downloadSummary = () => {
    setExportError(null);
    if (!canExport || !publicKey) {
      setExportError("Unlock the wallet and wait for balances to load before exporting.");
      return;
    }
    try {
      const summary = buildAccountSummary({
        network: stellarConfig.name,
        publicKey,
        funded: !notFunded,
        balances,
        reserve,
        balancesAsOf: fetchedAt,
        buildCommit: BUILD_COMMIT,
      });
      const blob = new Blob([serializeAccountSummary(summary)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = accountSummaryFilename(stellarConfig.name, publicKey);
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (e) {
      setExportError(friendlyErrorMessage(e, "Could not build the account summary."));
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <Card>
        <CardTitle>Status</CardTitle>
        <p className="text-sm text-dim">
          What this build talks to. Useful when reporting a testnet problem: include the
          network and commit below.
        </p>
        <dl className="mt-4 space-y-2 text-sm">
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim">Network</dt>
            <dd className="font-medium text-ink">{stellarConfig.name}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim">Horizon</dt>
            <dd className="break-all font-mono text-xs text-ink">
              {stellarConfig.horizonUrl}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim">Network passphrase</dt>
            <dd className="break-all font-mono text-xs text-ink">
              {stellarConfig.networkPassphrase}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim">Explorer</dt>
            <dd className="break-all font-mono text-xs text-ink">
              {stellarConfig.explorerBaseUrl}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim">Build commit</dt>
            <dd className="font-mono text-xs text-ink">{BUILD_COMMIT}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim">Request timeout</dt>
            <dd className="font-mono text-xs text-ink">
              {Math.round(HORIZON_TIMEOUT_MS / 1000)}s
            </dd>
          </div>
        </dl>
      </Card>

      <Card>
        <CardTitle>Connectivity</CardTitle>
        <dl className="mt-2 space-y-2 text-sm">
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim">State</dt>
            <dd className="font-medium text-ink" role="status" aria-live="polite">
              {active ? describeConnectivity(snapshot) : "Paused while locked"}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim">Last checked</dt>
            <dd className="text-ink">
              {active && snapshot.checkedAt
                ? new Date(snapshot.checkedAt).toLocaleTimeString()
                : "Not yet"}
            </dd>
          </div>
          {active && snapshot.latencyMs !== null && (
            <div className="flex flex-wrap justify-between gap-2">
              <dt className="text-dim">Last round-trip</dt>
              <dd className="text-ink">{Math.round(snapshot.latencyMs)} ms</dd>
            </div>
          )}
        </dl>
        <p className="mt-2 text-xs text-dim">
          Nyx checks only the configured Horizon URL, and only while the wallet is
          unlocked and this tab is visible. No third-party services are contacted.
        </p>
        <div className="mt-3">
          <Button
            variant="secondary"
            onClick={checkNow}
            disabled={!active || snapshot.probing}
          >
            {snapshot.probing ? "Checking…" : "Check again"}
          </Button>
        </div>
      </Card>

      <Card>
        <CardTitle>Horizon reachability</CardTitle>
        <p className="text-sm text-dim">
          Makes one request to the Horizon endpoint above, from this browser.
        </p>
        <div className="mt-3">
          <Button variant="secondary" onClick={() => void checkHorizon()}>
            {state === "checking" ? "Checking…" : "Check Horizon"}
          </Button>
        </div>
        {detail && (
          <p
            aria-live="polite"
            className={`mt-3 text-sm ${
              state === "error" ? "text-danger" : "text-success"
            }`}
          >
            {detail}
          </p>
        )}
      </Card>

      <Card>
        <CardTitle>Public account summary</CardTitle>
        <p className="text-sm text-dim">
          Download a JSON snapshot of your public address, balances, and trustlines. It
          contains no secret and is safe to share for support, but whoever receives it can
          see your balances.
        </p>
        <div className="mt-3">
          <Button variant="secondary" onClick={downloadSummary} disabled={!canExport}>
            Download account summary
          </Button>
        </div>
        {!canExport && (
          <p className="mt-3 text-sm text-dim">
            Unlock the wallet and wait for balances to load before exporting.
          </p>
        )}
        {exportError && (
          <p aria-live="polite" className="mt-3 text-sm text-danger">
            {exportError}
          </p>
        )}
      </Card>

      <Card>
        <CardTitle>Submitted transactions</CardTitle>
        <p className="text-sm text-dim">
          Pending payments tracked from this browser. Nyx checks Horizon by hash until the
          result is final. Tracking is read-only and never resubmits a transaction.
        </p>
        {tracked.length === 0 ? (
          <p className="mt-3 text-sm text-dim">
            No tracked transactions on this network.
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-blush-200">
            {tracked.map((entry) => (
              <TrackedRow
                key={entry.hash}
                entry={entry}
                copied={copiedHash === entry.hash}
                onCopy={() => void copyHash(entry.hash)}
                onDismiss={() => dismissTracked(entry.hash)}
              />
            ))}
          </ul>
        )}
      </Card>

      <div className="text-center">
        <Link
          href="/"
          className="text-sm font-medium text-blush-500 hover:text-blush-600"
        >
          ← Back to the wallet
        </Link>
      </div>
    </div>
  );
}

function TrackedRow({
  entry,
  copied,
  onCopy,
  onDismiss,
}: {
  entry: TrackedTransaction;
  copied: boolean;
  onCopy: () => void;
  onDismiss: () => void;
}) {
  const amount = stroopsToAmount(BigInt(entry.amountStroops));
  const asset = entry.assetCode === "native" ? "XLM" : entry.assetCode;
  const failure =
    entry.status === "failed" && entry.resultCodes
      ? translateTxFailure(entry.resultCodes)
      : null;

  return (
    <li className="flex flex-col gap-2 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-ink">
          {amount} {asset} to {entry.destination.slice(0, 6)}…
          {entry.destination.slice(-4)}
        </span>
        {entry.status === "pending" && <Badge tone="blush">pending</Badge>}
        {entry.status === "success" && <Badge tone="success">confirmed</Badge>}
        {entry.status === "failed" && <Badge tone="danger">failed</Badge>}
        {entry.status === "unknown" && (
          <Badge tone="neutral">unknown — check explorer</Badge>
        )}
      </div>
      <p className="break-all font-mono text-xs text-dim">{entry.hash}</p>
      {entry.status === "pending" && (
        <p className="text-xs text-dim" aria-live="polite">
          Waiting for the network to confirm this transaction. Poll attempts:{" "}
          {entry.attempts}.
        </p>
      )}
      {entry.status === "unknown" && (
        <p className="text-xs text-dim">
          Nyx did not find this hash within the tracking window. It is not assumed failed
          — copy the hash and check the explorer.
        </p>
      )}
      {failure && (
        <div className="rounded-xl border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-danger">
          <p>{failure.summary}</p>
          <p className="mt-1 font-medium">Next step: {failure.nextStep}</p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={onCopy}
          className="text-xs font-medium text-blush-500 hover:text-blush-600"
        >
          {copied ? "Copied!" : "Copy hash"}
        </button>
        <a
          href={explorerTxUrl(entry.hash)}
          target="_blank"
          rel="noreferrer"
          className="text-xs font-medium text-blush-500 hover:text-blush-600"
        >
          View in explorer
        </a>
        <button
          type="button"
          onClick={onDismiss}
          className="text-xs font-medium text-dim hover:text-ink"
        >
          {entry.status === "pending" ? "Stop tracking" : "Dismiss"}
        </button>
      </div>
    </li>
  );
}
