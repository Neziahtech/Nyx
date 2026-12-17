"use client";

import { useCallback, useEffect, useState } from "react";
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
import {
  formatBytes,
  formatExactBytes,
  formatPercentUsed,
  getStorageHealth,
  requestPersistentStorage,
  type PersistenceState,
  type StorageHealth,
} from "../../lib/storage-health";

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

function persistenceLabel(state: PersistenceState): string {
  switch (state) {
    case "persisted":
      return "Persisted";
    case "not-persisted":
      return "Not persisted";
    case "denied":
      return "Denied (not persisted)";
    case "unsupported":
      return "Unsupported in this browser";
    case "unknown":
      return "Unknown (unavailable or private mode)";
  }
}

function persistenceTone(state: PersistenceState): string {
  switch (state) {
    case "persisted":
      return "text-success";
    case "denied":
      return "text-danger";
    default:
      return "text-ink";
  }
}

export default function StatusPage() {
  const { publicKey, accountLabel, setAccountLabel, clearAccountLabel, walletStatus, balances, reserve, notFunded, status, fetchedAt } = useWallet();
  const [labelDraft, setLabelDraft] = useState(accountLabel ?? "");
  const [labelError, setLabelError] = useState<string | null>(null);
  const [state, setState] = useState<CheckState>("idle");
  const [detail, setDetail] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [storageHealth, setStorageHealth] = useState<StorageHealth | null>(null);
  const [requestingPersist, setRequestingPersist] = useState(false);
  const [persistNote, setPersistNote] = useState<string | null>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync local editor with wallet label from provider
    setLabelDraft(accountLabel ?? "");
  }, [accountLabel]);

  const refreshStorageHealth = useCallback(async () => {
    const next = await getStorageHealth();
    setStorageHealth((prev) => {
      // Preserve an explicit "denied" state from this session unless the
      // browser now reports persisted or unsupported.
      if (prev?.persistence === "denied" && next.persistence === "not-persisted") {
        return { ...next, persistence: "denied" };
      }
      return next;
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const next = await getStorageHealth();
      if (cancelled) return;
      setStorageHealth((prev) => {
        if (prev?.persistence === "denied" && next.persistence === "not-persisted") {
          return { ...next, persistence: "denied" };
        }
        return next;
      });
    };
    void load();
    const handleStorageChange = () => {
      // Never read event.newValue / event.oldValue; only re-query browser storage metadata.
      void load();
    };
    window.addEventListener("storage", handleStorageChange);
    return () => {
      cancelled = true;
      window.removeEventListener("storage", handleStorageChange);
    };
  }, []);

  const handleRequestPersistence = async () => {
    setRequestingPersist(true);
    setPersistNote(null);
    try {
      const outcome = await requestPersistentStorage();
      const updated = await getStorageHealth();
      setStorageHealth({
        ...updated,
        persistence: outcome === "denied" ? "denied" : updated.persistence,
      });
      if (outcome === "persisted") {
        setPersistNote(
          "Your browser granted persistent storage for this site. Still keep your secret-key backup safe — site data can always be cleared manually or by browser settings."
        );
      } else if (outcome === "denied") {
        setPersistNote(
          "The browser did not grant persistent storage. Bookmarking or installing this site can help in some browsers; always keep your secret-key backup."
        );
      } else if (outcome === "unsupported") {
        setPersistNote("This browser does not support requesting persistent storage.");
      } else {
        setPersistNote(
          "Could not determine persistence status (this is common in private browsing mode)."
        );
      }
    } finally {
      setRequestingPersist(false);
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
        <CardTitle>Browser storage health</CardTitle>
        <p className="text-sm text-dim">
          Your encrypted wallet lives in this browser&apos;s local storage. Browsers may
          evict non-persistent site data under storage pressure. This panel checks
          browser-level storage metadata only and never reads your keystore.
        </p>
        <dl className="mt-4 space-y-2 text-sm">
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim">Persistence</dt>
            <dd
              className={`font-medium ${
                storageHealth ? persistenceTone(storageHealth.persistence) : "text-dim"
              }`}
            >
              {storageHealth
                ? persistenceLabel(storageHealth.persistence)
                : "Checking…"}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim">Usage</dt>
            <dd
              className="font-mono text-xs text-ink"
              title={
                storageHealth?.quota.usageBytes !== null &&
                storageHealth?.quota.usageBytes !== undefined
                  ? formatExactBytes(storageHealth.quota.usageBytes)
                  : undefined
              }
            >
              {!storageHealth
                ? "Checking…"
                : storageHealth.quota.usageBytes !== null
                  ? formatBytes(storageHealth.quota.usageBytes)
                  : storageHealth.quota.status === "unsupported"
                    ? "Unsupported"
                    : "Unknown"}
            </dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            <dt className="text-dim">Quota</dt>
            <dd
              className="font-mono text-xs text-ink"
              title={
                storageHealth?.quota.quotaBytes !== null &&
                storageHealth?.quota.quotaBytes !== undefined
                  ? formatExactBytes(storageHealth.quota.quotaBytes)
                  : undefined
              }
            >
              {!storageHealth
                ? "Checking…"
                : storageHealth.quota.quotaBytes !== null
                  ? (() => {
                      const pct = formatPercentUsed(
                        storageHealth.quota.usageBytes,
                        storageHealth.quota.quotaBytes
                      );
                      const base = formatBytes(storageHealth.quota.quotaBytes);
                      return pct ? `${base} (${pct} used)` : base;
                    })()
                  : storageHealth.quota.status === "unsupported"
                    ? "Unsupported"
                    : "Unknown"}
            </dd>
          </div>
        </dl>

        <div className="mt-4 flex flex-wrap gap-2">
          {storageHealth?.canRequestPersistence &&
            storageHealth.persistence !== "persisted" && (
              <Button
                variant="secondary"
                disabled={requestingPersist}
                onClick={() => void handleRequestPersistence()}
              >
                {requestingPersist ? "Requesting…" : "Request persistent storage"}
              </Button>
            )}
          <Button variant="secondary" onClick={() => void refreshStorageHealth()}>
            Refresh
          </Button>
        </div>

        {persistNote && (
          <p aria-live="polite" className="mt-3 text-sm text-dim">
            {persistNote}
          </p>
        )}

        <p className="mt-3 text-xs text-dim">
          Persistent storage asks the browser not to evict this site&apos;s data
          automatically, but it is not a guarantee — you or your browser can still clear
          site data at any time. Always keep your secret-key backup stored safely offline.
          Bookmarking or installing Nyx can help some browsers grant persistence.
        </p>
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
