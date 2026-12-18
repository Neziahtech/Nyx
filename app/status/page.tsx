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
  clearAllNonSecretData,
  clearEntry,
  getStorage,
  listStorageEntries,
  type StorageEntry,
} from "../../lib/data/local-data";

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

// ---------------------------------------------------------------------------
// Local Data Panel
// ---------------------------------------------------------------------------

type ClearAllState = "idle" | "confirming" | "done";

function LocalDataPanel() {
  // null = unavailable, [] = empty, [...] = entries
  const [entries, setEntries] = useState<StorageEntry[] | null | undefined>(
    undefined // undefined = not yet loaded (SSR guard)
  );
  const [clearingKey, setClearingKey] = useState<string | null>(null);
  const [clearAllState, setClearAllState] = useState<ClearAllState>("idle");
  const [clearedCount, setClearedCount] = useState(0);

  const refresh = useCallback(() => {
    setEntries(listStorageEntries());
  }, []);

  // Load only on the client to avoid SSR mismatch.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing from localStorage (external system) on mount
    refresh();
  }, [refresh]);

  // Not yet hydrated — render nothing to avoid a flicker/mismatch.
  if (entries === undefined) return null;

  // Storage unavailable (private mode / SSR fallthrough).
  if (entries === null) {
    return (
      <Card>
        <CardTitle>Local data</CardTitle>
        <p className="text-sm text-dim" role="status">
          Storage is unavailable in this browser context (private/incognito mode or
          content-blocking). No wallet data is stored here; preferences cannot be cleared.
        </p>
      </Card>
    );
  }

  const clearableEntries = entries.filter((e) => e.clearable);
  const storage = getStorage();

  const handleClearOne = (key: string) => {
    setClearingKey(key);
    clearEntry(key, storage);
    refresh();
    setClearingKey(null);
  };

  const handleClearAllConfirm = () => {
    const removed = clearAllNonSecretData(storage);
    setClearedCount(removed.length);
    setClearAllState("done");
    refresh();
  };

  return (
    <Card>
      <CardTitle>Local data</CardTitle>
      <p className="text-sm text-dim">
        Everything Nyx keeps in your browser&apos;s localStorage. Sizes are approximate
        (UTF-16 bytes). Values are never shown here.
      </p>

      {entries.length === 0 ? (
        <p className="mt-4 text-sm text-dim" role="status">
          Nothing is stored locally right now.
        </p>
      ) : (
        <ul
          aria-label="Stored entries"
          className="mt-4 divide-y divide-blush-100"
          role="list"
        >
          {entries.map((entry) => (
            <li
              key={entry.key}
              className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-3"
            >
              <div className="min-w-0 flex-1">
                <p className="break-all font-mono text-xs font-medium text-ink">
                  {entry.key}
                </p>
                {entry.isKeystore ? (
                  <p className="mt-0.5 text-xs text-dim">
                    {entry.purpose}{" "}
                    {entry.removalPath && (
                      <Link
                        href={entry.removalPath}
                        className="font-medium text-blush-500 hover:text-blush-600"
                      >
                        Go to wallet →
                      </Link>
                    )}
                  </p>
                ) : entry.purpose ? (
                  <p className="mt-0.5 text-xs text-dim">{entry.purpose}</p>
                ) : (
                  <p className="mt-0.5 text-xs text-dim italic">
                    Unknown key — name and size only; value not shown.
                  </p>
                )}
                <p className="mt-0.5 text-xs text-dim">{entry.sizeLabel}</p>
              </div>

              <div className="shrink-0">
                {entry.isKeystore ? (
                  <span
                    className="inline-block rounded-lg bg-blush-100 px-3 py-1.5 text-xs font-medium text-blush-500"
                    aria-label="Encrypted wallet — not clearable here"
                  >
                    Protected
                  </span>
                ) : (
                  <Button
                    variant="ghost"
                    className="text-xs"
                    aria-label={`Clear ${entry.key}`}
                    disabled={clearingKey === entry.key}
                    onClick={() => handleClearOne(entry.key)}
                  >
                    {clearingKey === entry.key ? "Clearing…" : "Clear"}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {/* Clear-all action */}
      {clearableEntries.length > 0 && (
        <div className="mt-4 border-t border-blush-100 pt-4">
          {clearAllState === "idle" && (
            <Button
              variant="danger"
              onClick={() => setClearAllState("confirming")}
              aria-label="Clear all non-secret data"
            >
              Clear all non-secret data
            </Button>
          )}

          {clearAllState === "confirming" && (
            <div
              role="alertdialog"
              aria-modal="false"
              aria-label="Confirm clear all non-secret data"
              className="rounded-xl border border-danger bg-white p-4"
            >
              <p className="text-sm font-medium text-ink">Clear all non-secret data?</p>
              <p className="mt-1 text-xs text-dim">
                This will remove preferences, recent contract calls, and pending anchor
                sessions — but{" "}
                <strong className="font-semibold text-ink">
                  not your encrypted wallet
                </strong>
                . The wallet stays in its current lock state; nothing will log you out.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button
                  variant="danger"
                  onClick={handleClearAllConfirm}
                  aria-label="Confirm: clear all non-secret data"
                >
                  Yes, clear non-secret data
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => setClearAllState("idle")}
                  aria-label="Cancel clear"
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}

          {clearAllState === "done" && (
            <p role="status" aria-live="polite" className="text-sm text-success">
              {clearedCount === 0
                ? "Nothing to clear — no non-secret data was stored."
                : `Cleared ${clearedCount} entr${clearedCount === 1 ? "y" : "ies"}. Your wallet is untouched.`}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

export default function StatusPage() {
  const { publicKey, accountLabel, setAccountLabel, clearAccountLabel, walletStatus, balances, reserve, notFunded, status, fetchedAt } = useWallet();
  const [labelDraft, setLabelDraft] = useState(accountLabel ?? "");
  const [labelError, setLabelError] = useState<string | null>(null);
  const [state, setState] = useState<CheckState>("idle");
  const [detail, setDetail] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync local editor with wallet label from provider
    setLabelDraft(accountLabel ?? "");
  }, [accountLabel]);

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

      <LocalDataPanel />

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
