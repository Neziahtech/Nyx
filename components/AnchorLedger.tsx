"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import {
  acknowledgeAnchorRecord,
  exportAnchorLedgerCsv,
  exportAnchorLedgerJson,
  importAnchorLedgerJson,
  loadAnchorLedger,
  RECONCILIATION_LABELS,
  reconcileAnchorLedger,
  saveAnchorLedger,
  type AnchorLedgerRecord,
  type ReconciliationResult,
} from "../lib/anchors/ledger";
import { fetchHistoryPage } from "../lib/stellar/payments";
import { describeHorizonReadError } from "../lib/stellar/retry";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { Card, CardTitle } from "./ui/Card";
import { useWallet } from "./WalletProvider";

const RECONCILE_PAGE_LIMIT = 5;

function downloadText(filename: string, text: string, mime: string) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function toneForState(state: ReconciliationResult["rows"][number]["state"]) {
  if (state === "matched") return "success" as const;
  if (state === "amount-mismatch" || state === "unmatched-anchor")
    return "danger" as const;
  return "neutral" as const;
}

/**
 * Local anchor ledger: export/import and reconciliation against Horizon
 * (issue #126). Everything stays on this device. Anchor status is advisory;
 * Horizon is the source of truth for settlement, and Nyx never marks a
 * record complete from anchor status alone.
 */
export function AnchorLedger() {
  const { publicKey } = useWallet();
  const [records, setRecords] = useState<AnchorLedgerRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const [importReport, setImportReport] = useState<string>();
  const [reconciling, setReconciling] = useState(false);
  const [reconciliation, setReconciliation] = useState<ReconciliationResult>();
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    // Read storage after mount, never during render or SSR.
    queueMicrotask(() => {
      if (cancelled) return;
      setRecords(loadAnchorLedger());
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const announceSave = (next: AnchorLedgerRecord[]) => {
    setRecords(next);
    const result = saveAnchorLedger(next);
    if (!result.ok) setError(result.error);
  };

  const importFile = async (file: File | undefined) => {
    setError(undefined);
    setImportReport(undefined);
    if (!file) return;
    let text: string;
    try {
      text = await file.text();
    } catch {
      setError("This file could not be read. Choose a Nyx anchor ledger JSON export.");
      return;
    }
    const result = importAnchorLedgerJson(text, records);
    if (result.error) {
      setError(result.error);
      return;
    }
    announceSave(result.records);
    const { added, duplicates, conflicting, rejected } = result.report;
    const parts = [
      `${added} added`,
      `${duplicates} duplicate${duplicates === 1 ? "" : "s"} skipped`,
      `${conflicting} conflict${conflicting === 1 ? "" : "s"} kept the existing record`,
      `${rejected.length} rejected`,
    ];
    setImportReport(`Import finished: ${parts.join(", ")}.`);
    if (rejected.length > 0) {
      setError(
        `Rejected ${rejected.length} record${rejected.length === 1 ? "" : "s"}: ${rejected[0].reason} Nothing secret or personal can enter the ledger.`
      );
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const exportJson = () => {
    downloadText(
      "nyx-anchor-ledger.json",
      exportAnchorLedgerJson(records),
      "application/json"
    );
  };

  const exportCsv = () => {
    downloadText("nyx-anchor-ledger.csv", exportAnchorLedgerCsv(records), "text/csv");
  };

  const reconcile = async () => {
    setError(undefined);
    setNotice(undefined);
    if (!publicKey) {
      setError(
        "Unlock your wallet first: reconciliation reads your Horizon payment history."
      );
      return;
    }
    setReconciling(true);
    try {
      const entries = [];
      let cursor: string | undefined;
      for (let page = 0; page < RECONCILE_PAGE_LIMIT; page += 1) {
        const result = await fetchHistoryPage(publicKey, cursor);
        entries.push(...result.entries);
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
      const anchorSourcedHashes = records
        .map((record) => record.onChainTxHash)
        .filter((hash): hash is string => typeof hash === "string" && hash !== "");
      setReconciliation(reconcileAnchorLedger(records, entries, { anchorSourcedHashes }));
      setNotice(
        `Compared ${records.length} local record${records.length === 1 ? "" : "s"} with ${entries.length} Horizon payment${entries.length === 1 ? "" : "s"} (up to ${RECONCILE_PAGE_LIMIT} pages). Horizon is the source of truth for settlement.`
      );
    } catch (cause) {
      setError(describeHorizonReadError(cause));
      setReconciliation(undefined);
    } finally {
      setReconciling(false);
    }
  };

  const acknowledge = (key: string) => {
    announceSave(acknowledgeAnchorRecord(records, key, true));
  };

  const totals = useMemo(() => {
    if (!reconciliation) return null;
    return reconciliation.counts;
  }, [reconciliation]);

  return (
    <Card>
      <CardTitle>Local anchor ledger</CardTitle>
      <p className="mb-4 text-sm text-dim">
        Keep your own record of anchor deposits and withdrawals, export it for support or
        bookkeeping, and compare it with Horizon. Everything stays in this browser. Anchor
        status is advisory; Horizon is the source of truth for settlement.
      </p>

      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={exportJson} disabled={records.length === 0}>
          Export JSON
        </Button>
        <Button variant="secondary" onClick={exportCsv} disabled={records.length === 0}>
          Export CSV
        </Button>
        <Button
          type="button"
          variant="secondary"
          onClick={() => fileInputRef.current?.click()}
        >
          Import Nyx JSON
        </Button>
        <Button
          onClick={() => void reconcile()}
          disabled={reconciling || records.length === 0}
        >
          {reconciling ? "Comparing with Horizon…" : "Reconcile with Horizon"}
        </Button>
      </div>
      <label className="mt-3 block text-xs text-dim">
        Import reads only a Nyx JSON export. Credentials, memos, and KYC fields are
        rejected.
        <input
          ref={fileInputRef}
          type="file"
          accept="application/json,.json"
          className="sr-only"
          onChange={(event) => void importFile(event.target.files?.[0])}
        />
      </label>

      {loaded && records.length === 0 && (
        <p
          role="status"
          className="mt-4 rounded-lg bg-blush-100 px-3 py-2 text-sm text-ink"
        >
          No local anchor records yet. Import a Nyx JSON export to start a ledger. Nyx
          never stores credentials, memos, or KYC data here.
        </p>
      )}

      {importReport && (
        <p
          role="status"
          className="mt-3 rounded-lg bg-blush-100 px-3 py-2 text-sm text-ink"
        >
          {importReport}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-3 text-xs text-dim">
          {notice}
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="mt-3 rounded-lg border border-danger px-3 py-2 text-sm text-ink"
        >
          {error}
        </p>
      )}

      {records.length > 0 && (
        <div className="mt-5">
          <h3 className="mb-2 text-sm font-semibold text-ink">
            {records.length} local record{records.length === 1 ? "" : "s"}
          </h3>
          <ul className="divide-y divide-blush-200">
            {records.map((record) => (
              <li
                key={`${record.anchorId}:${record.transactionId}`}
                className="flex min-w-0 flex-col gap-1 py-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={record.direction === "deposit" ? "success" : "neutral"}>
                    {record.direction}
                  </Badge>
                  <span className="text-sm font-medium text-ink">
                    {record.amount
                      ? `${record.amount} ${record.assetCode}`
                      : `Amount not recorded (${record.assetCode})`}
                  </span>
                  <span className="text-xs text-dim">{record.status}</span>
                </div>
                <p className="break-all text-xs text-dim">
                  {record.anchorDomain} · transaction {record.transactionId}
                </p>
                <p className="break-all text-xs text-dim">
                  {record.onChainTxHash
                    ? `On-chain hash ${record.onChainTxHash}`
                    : "No on-chain transaction hash recorded"}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {reconciliation && totals && (
        <div className="mt-5">
          <h3 className="mb-2 text-sm font-semibold text-ink">Reconciliation report</h3>
          <p className="mb-3 text-xs text-dim">
            {totals.matched} matched · {totals.amountMismatch} amount mismatch ·{" "}
            {totals.unmatchedAnchor} anchor record not on-chain · {totals.pendingOnChain}{" "}
            waiting for an on-chain hash · {totals.acknowledged} acknowledged by you
          </p>
          <ul className="flex flex-col gap-2">
            {reconciliation.rows.map((row) => (
              <li key={row.key} className="rounded-lg border border-blush-200 px-3 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={toneForState(row.state)}>
                    {RECONCILIATION_LABELS[row.state]}
                  </Badge>
                  <span className="text-xs text-dim">
                    {row.record.anchorDomain} · {row.record.transactionId}
                  </span>
                </div>
                <p className="mt-1 text-sm text-ink">{row.explanation}</p>
                {row.state === "pending-on-chain" && (
                  <Button
                    variant="ghost"
                    className="mt-1"
                    onClick={() => acknowledge(row.key)}
                  >
                    I checked this outside Nyx
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {reconciliation.unmatchedOnChain.length > 0 && (
            <div className="mt-3">
              <h4 className="text-sm font-semibold text-ink">
                Anchor-sourced payments with no local record
              </h4>
              <ul className="mt-1 flex flex-col gap-1">
                {reconciliation.unmatchedOnChain.map((entry) => (
                  <li key={entry.id} className="break-all text-xs text-dim">
                    {entry.amount} {entry.assetCode} · {entry.direction} · Horizon hash{" "}
                    {entry.hash}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
