"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

import { Button } from "../../components/ui/Button";
import { Card, CardTitle } from "../../components/ui/Card";
import { HORIZON_TIMEOUT_MS, withTimeout } from "../../lib/stellar/client";
import { stellarConfig } from "../../lib/stellar/config";
import { friendlyErrorMessage } from "../../lib/errors";
import { BackupVerification } from "../../components/BackupVerification";
import { useWallet } from "../../components/WalletProvider";
import { loadBackupVerification, saveBackupVerification } from "../../lib/wallet/backup";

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
  const { publicKey, walletStatus } = useWallet();
  const [backupVerified, setBackupVerified] = useState<boolean | null>(null);
  const [state, setState] = useState<CheckState>("idle");
  const [detail, setDetail] = useState<string | null>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing from localStorage (external system)
    setBackupVerified(
      publicKey ? loadBackupVerification(publicKey)?.status === "verified" : null
    );
  }, [publicKey]);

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

      <div id="backup">
        <Card>
          <CardTitle>Backup verification</CardTitle>
          {walletStatus !== "unlocked" || !publicKey ? (
            <p className="text-sm text-dim">
              Unlock your wallet to check or verify your backup.
            </p>
          ) : backupVerified ? (
            <p className="text-sm text-success" aria-live="polite">
              Your backup is verified for this wallet. Keep it offline; Nyx will never ask
              for it.
            </p>
          ) : (
            <>
              <p className="mb-3 text-sm text-danger">
                This wallet&apos;s backup is not verified yet.
              </p>
              <BackupVerification
                mode="later"
                publicKey={publicKey}
                onVerified={() => {
                  saveBackupVerification("verified", publicKey);
                  setBackupVerified(true);
                }}
              />
            </>
          )}
        </Card>
      </div>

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
