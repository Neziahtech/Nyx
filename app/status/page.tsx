"use client";

import { useState } from "react";
import Link from "next/link";

import { Button } from "../../components/ui/Button";
import { Card, CardTitle } from "../../components/ui/Card";
import { HORIZON_TIMEOUT_MS, withTimeout } from "../../lib/stellar/client";
import { stellarConfig } from "../../lib/stellar/config";
import { friendlyErrorMessage } from "../../lib/errors";
import { useWallet } from "../../components/WalletProvider";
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
  const { publicKey, walletStatus, balances, reserve, notFunded, status, fetchedAt } =
    useWallet();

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
        <p className="text-sm text-dim dark:text-dim-dark">
          What this build talks to. Useful when reporting a testnet problem: include the
          network and commit below.
        </p>
        <dl className="mt-4 space-y-2 text-sm">
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim dark:text-dim-dark">Network</dt>
            <dd className="font-medium text-ink dark:text-ink-dark">
              {stellarConfig.name}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim dark:text-dim-dark">Horizon</dt>
            <dd className="break-all font-mono text-xs text-ink dark:text-ink-dark">
              {stellarConfig.horizonUrl}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim dark:text-dim-dark">Network passphrase</dt>
            <dd className="break-all font-mono text-xs text-ink dark:text-ink-dark">
              {stellarConfig.networkPassphrase}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim dark:text-dim-dark">Explorer</dt>
            <dd className="break-all font-mono text-xs text-ink dark:text-ink-dark">
              {stellarConfig.explorerBaseUrl}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim dark:text-dim-dark">Build commit</dt>
            <dd className="font-mono text-xs text-ink dark:text-ink-dark">
              {BUILD_COMMIT}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim dark:text-dim-dark">Request timeout</dt>
            <dd className="font-mono text-xs text-ink dark:text-ink-dark">
              {Math.round(HORIZON_TIMEOUT_MS / 1000)}s
            </dd>
          </div>
        </dl>
      </Card>

      <Card>
        <CardTitle>Horizon reachability</CardTitle>
        <p className="text-sm text-dim dark:text-dim-dark">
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
              state === "error"
                ? "text-danger dark:text-danger-dark"
                : "text-success dark:text-success-dark"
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
