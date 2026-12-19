"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

import { Button } from "../../components/ui/Button";
import { Card, CardTitle } from "../../components/ui/Card";
import { HORIZON_TIMEOUT_MS, withTimeout } from "../../lib/stellar/client";
import { stellarConfig } from "../../lib/stellar/config";
import { friendlyErrorMessage } from "../../lib/errors";
import { Input } from "../../components/ui/Input";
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
  const { publicKey, accountLabel, setAccountLabel, clearAccountLabel, walletStatus, balances, reserve, notFunded, status, fetchedAt } = useWallet();
  const [labelDraft, setLabelDraft] = useState(accountLabel ?? "");
  const [labelError, setLabelError] = useState<string | null>(null);
  const [state, setState] = useState<CheckState>("idle");
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync local editor with wallet label from provider
    setLabelDraft(accountLabel ?? "");
  }, [accountLabel]);

  useEffect(() => {
    const updateEnvironment = () => {
      setEnvironment({
        userAgent: navigator.userAgent,
        width: window.innerWidth,
        height: window.innerHeight,
        standalone: window.matchMedia("(display-mode: standalone)").matches,
        online: navigator.onLine,
      });
    };
    updateEnvironment();
    window.addEventListener("resize", updateEnvironment);
    window.addEventListener("online", updateEnvironment);
    window.addEventListener("offline", updateEnvironment);
    return () => {
      window.removeEventListener("resize", updateEnvironment);
      window.removeEventListener("online", updateEnvironment);
      window.removeEventListener("offline", updateEnvironment);
    };
  }, []);

  const checkHorizon = async () => {
    setState("checking");
    setDetail(null);
    setLatencyMs(null);
    const startedAt = performance.now();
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
      setLatencyMs(performance.now() - startedAt);
      setDetail(
        typeof body.history_latest_ledger === "number"
          ? `Reached Horizon at ledger ${body.history_latest_ledger}.`
          : "Reached Horizon."
      );
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      setState("error");
      setLatencyMs(performance.now() - startedAt);
      setDetail(friendlyErrorMessage(e, "Could not reach Horizon."));
    }
  };

  const diagnostics = useMemo(
    () =>
      buildDiagnostics({
        buildCommit: BUILD_COMMIT,
        network: stellarConfig.name,
        horizonUrl: stellarConfig.horizonUrl,
        horizonPing: {
          status:
            state === "idle"
              ? "not-run"
              : state === "error"
                ? "failed"
                : state,
          latencyMs,
        },
        userAgent: environment.userAgent,
        viewport: { width: environment.width, height: environment.height },
        standalone: environment.standalone,
        online: environment.online,
        walletState:
          walletStatus === "locked"
            ? "locked"
            : walletStatus === "unlocked"
              ? "unlocked"
              : "no-wallet",
        includePublicKey,
        publicKey,
      }),
    [environment, includePublicKey, latencyMs, publicKey, state, walletStatus]
  );

  const copyDiagnostics = async () => {
    setCopyMessage(null);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable.");
      await navigator.clipboard.writeText(diagnostics);
      setCopyMessage("Diagnostics copied.");
    } catch {
      setCopyMessage("Clipboard unavailable. The preview is selected; copy it manually.");
      previewRef.current?.focus();
      previewRef.current?.select();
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

      {publicKey && (
        <Card>
          <CardTitle>Account nickname</CardTitle>
          <p className="mb-3 text-sm text-dim">
            This nickname stays in this browser and is tied to this wallet. Your
            public address remains the account identity.
          </p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              try {
                setAccountLabel(labelDraft);
                setLabelError(null);
              } catch (error) {
                setLabelError(
                  error instanceof Error ? error.message : "Could not save nickname."
                );
              }
            }}
          >
            <Input
              label="Nickname"
              value={labelDraft}
              maxLength={32}
              onChange={(event) => setLabelDraft(event.target.value)}
              hint="Up to 32 characters. Stored only on this device."
              error={labelError ?? undefined}
            />
            <div className="mt-3 flex gap-2">
              <Button type="submit">Save nickname</Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  clearAccountLabel();
                  setLabelDraft("");
                  setLabelError(null);
                }}
              >
                Clear
              </Button>
            </div>
          </form>
        </Card>
      )}

      <Card>
        <CardTitle>Copy diagnostics</CardTitle>
        <p className="text-sm text-dim">
          Review this redacted bundle before sharing. It never includes secrets, keystore
          data, balances, or history. Your public key is excluded unless you opt in.
        </p>
        <label className="mt-3 flex items-center gap-2 text-sm text-ink">
          <input
            type="checkbox"
            checked={includePublicKey}
            onChange={(event) => setIncludePublicKey(event.target.checked)}
          />
          Include public key
        </label>
        <textarea
          ref={previewRef}
          aria-label="Diagnostics preview"
          className="mt-3 min-h-56 w-full rounded-md border border-line bg-surface p-3 font-mono text-xs text-ink"
          value={diagnostics}
          readOnly
          onFocus={(event) => event.currentTarget.select()}
        />
        <div className="mt-3">
          <Button variant="secondary" onClick={() => void copyDiagnostics()}>
            Copy diagnostics
          </Button>
        </div>
        {copyMessage && (
          <p aria-live="polite" className="mt-3 text-sm text-dim">
            {copyMessage}
          </p>
        )}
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
