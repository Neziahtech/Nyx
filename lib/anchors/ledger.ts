import type { HistoryEntry } from "../stellar/payments";
import { compareAmounts, isValidAddress, isValidAssetCode } from "../stellar/validation";

/**
 * Local anchor-transaction ledger and reconciliation report (issue #126).
 *
 * Everything is on-device: records live in localStorage behind a small
 * interface, export to JSON/CSV, and import only Nyx's own export. The
 * record shape is guarded by an allowlist at runtime, so a hand-edited or
 * hostile file cannot smuggle a token, secret, memo, or KYC field in.
 *
 * Horizon is the source of truth for settlement: an anchor's own status is
 * advisory, and a record is never "complete" without an on-chain match or
 * an explicit user acknowledgement.
 */

export const ANCHOR_LEDGER_STORAGE_KEY = "nyx.anchor-ledger.v1";
export const ANCHOR_LEDGER_VERSION = 1;
export const ANCHOR_LEDGER_KIND = "nyx-anchor-ledger";

export type AnchorLedgerDirection = "deposit" | "withdraw";

/** One local anchor-transaction record. Deliberately no free-text or KYC data. */
export interface AnchorLedgerRecord {
  /** Allowlisted anchor id (from `lib/anchors/sep24.ts`). */
  anchorId: string;
  /** Anchor home domain shown to the user at flow time. */
  anchorDomain: string;
  /** Anchor transaction id. Part of the composite dedupe key. */
  transactionId: string;
  direction: AnchorLedgerDirection;
  assetCode: string;
  /** Issuer for non-native assets; omitted for XLM. */
  assetIssuer?: string;
  /** Exact decimal string (max 7 places); omitted while pending. */
  amount?: string;
  /** Advisory anchor status, kept as-is for support. */
  status: string;
  /** On-chain transaction hash, when known. */
  onChainTxHash?: string;
  createdAt: string;
  updatedAt: string;
  /** Explicit user acknowledgement, not anchor-sourced proof. */
  userAcknowledged?: boolean;
}

const RECORD_FIELDS = new Set([
  "anchorId",
  "anchorDomain",
  "transactionId",
  "direction",
  "assetCode",
  "assetIssuer",
  "amount",
  "status",
  "onChainTxHash",
  "createdAt",
  "updatedAt",
  "userAcknowledged",
]);

/** Keys that must never enter a record: credentials, KYC, or free text. */
const FORBIDDEN_FIELD =
  /token|jwt|secret|seed|private|password|passcode|kyc|memo|email|phone|birth|dob|tax|ssn|national|passport|address|name|bank|document|photo|selfie|account_?number/i;

const DECIMAL_AMOUNT = /^\d+(\.\d{1,7})?$/;
const TX_HASH = /^[0-9a-fA-F]{64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoDate(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim() !== "" && Number.isFinite(Date.parse(value))
  );
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Strict runtime guard for the record shape. Unknown fields (including
 * token-, secret-, memo-, and KYC-shaped ones) reject the whole record.
 */
export function isAnchorLedgerRecord(value: unknown): value is AnchorLedgerRecord {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (!RECORD_FIELDS.has(key)) return false;
    if (FORBIDDEN_FIELD.test(key)) return false;
  }
  if (!nonEmptyString(value.anchorId) || !nonEmptyString(value.anchorDomain))
    return false;
  if (!nonEmptyString(value.transactionId)) return false;
  if (value.direction !== "deposit" && value.direction !== "withdraw") return false;
  if (!nonEmptyString(value.assetCode) || !isValidAssetCode(value.assetCode))
    return false;
  if (value.assetIssuer !== undefined) {
    if (typeof value.assetIssuer !== "string" || !isValidAddress(value.assetIssuer))
      return false;
  }
  if (value.amount !== undefined) {
    if (typeof value.amount !== "string" || !DECIMAL_AMOUNT.test(value.amount))
      return false;
  }
  if (value.onChainTxHash !== undefined) {
    if (typeof value.onChainTxHash !== "string" || !TX_HASH.test(value.onChainTxHash))
      return false;
  }
  if (!nonEmptyString(value.status)) return false;
  if (!isIsoDate(value.createdAt) || !isIsoDate(value.updatedAt)) return false;
  if (
    value.userAcknowledged !== undefined &&
    typeof value.userAcknowledged !== "boolean"
  ) {
    return false;
  }
  return true;
}

/** Composite key: the same anchor transaction id can exist at two anchors. */
export function anchorRecordKey(
  record: Pick<AnchorLedgerRecord, "anchorId" | "transactionId">
): string {
  return `${record.anchorId}\u0000${record.transactionId}`;
}

function sameRecord(a: AnchorLedgerRecord, b: AnchorLedgerRecord): boolean {
  const normalize = (record: AnchorLedgerRecord) =>
    JSON.stringify(
      Object.fromEntries(
        Object.entries(record)
          .filter(([, v]) => v !== undefined)
          .sort(([x], [y]) => x.localeCompare(y))
      )
    );
  return normalize(a) === normalize(b);
}

/** De-duplicate by composite key, keeping the most recently updated copy. */
export function dedupeAnchorRecords(records: AnchorLedgerRecord[]): AnchorLedgerRecord[] {
  const byKey = new Map<string, AnchorLedgerRecord>();
  const order: string[] = [];
  for (const record of records) {
    if (!isAnchorLedgerRecord(record)) continue;
    const key = anchorRecordKey(record);
    const existing = byKey.get(key);
    if (!existing) order.push(key);
    if (!existing || Date.parse(record.updatedAt) >= Date.parse(existing.updatedAt)) {
      byKey.set(key, record);
    }
  }
  return order.map((key) => byKey.get(key)!).filter(Boolean);
}

export interface MergeReport {
  added: number;
  duplicates: number;
  conflicting: number;
  rejected: Array<{ index: number; reason: string }>;
}

export interface MergeResult {
  records: AnchorLedgerRecord[];
  report: MergeReport;
}

function emptyReport(): MergeReport {
  return { added: 0, duplicates: 0, conflicting: 0, rejected: [] };
}

/**
 * Merge incoming records into the existing ledger. Never overwrites an
 * existing record silently: identical entries count as duplicates, changed
 * entries are reported as conflicts and the existing record wins.
 */
export function mergeAnchorRecords(
  existing: AnchorLedgerRecord[],
  incoming: unknown[]
): MergeResult {
  const report = emptyReport();
  const base = dedupeAnchorRecords(existing.filter(isAnchorLedgerRecord));
  const byKey = new Map(base.map((record) => [anchorRecordKey(record), record]));
  const order = base.map(anchorRecordKey);

  incoming.forEach((candidate, index) => {
    if (!isAnchorLedgerRecord(candidate)) {
      report.rejected.push({
        index,
        reason:
          "Record has missing, invalid, or unexpected fields (credentials, memo, and KYC fields are never allowed).",
      });
      return;
    }
    const key = anchorRecordKey(candidate);
    const current = byKey.get(key);
    if (!current) {
      byKey.set(key, candidate);
      order.push(key);
      report.added += 1;
      return;
    }
    if (sameRecord(current, candidate)) {
      report.duplicates += 1;
      return;
    }
    report.conflicting += 1;
  });

  return {
    records: order.map((key) => byKey.get(key)!).filter(Boolean),
    report,
  };
}

export interface AnchorLedgerExport {
  kind: typeof ANCHOR_LEDGER_KIND;
  version: number;
  exportedAt: string;
  records: AnchorLedgerRecord[];
}

/** Export as JSON. Exact decimal strings stay strings. */
export function exportAnchorLedgerJson(
  records: AnchorLedgerRecord[],
  now: number = Date.now()
): string {
  const payload: AnchorLedgerExport = {
    kind: ANCHOR_LEDGER_KIND,
    version: ANCHOR_LEDGER_VERSION,
    exportedAt: new Date(now).toISOString(),
    records: dedupeAnchorRecords(records),
  };
  return JSON.stringify(payload, null, 2);
}

/** RFC 4180-style CSV escaping: quote commas, quotes, and line breaks. */
export function csvEscape(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

const CSV_COLUMNS: Array<{
  header: string;
  pick: (record: AnchorLedgerRecord) => string;
}> = [
  { header: "anchor_id", pick: (r) => r.anchorId },
  { header: "anchor_domain", pick: (r) => r.anchorDomain },
  { header: "transaction_id", pick: (r) => r.transactionId },
  { header: "direction", pick: (r) => r.direction },
  { header: "asset_code", pick: (r) => r.assetCode },
  { header: "asset_issuer", pick: (r) => r.assetIssuer ?? "" },
  { header: "amount", pick: (r) => r.amount ?? "" },
  { header: "status", pick: (r) => r.status },
  { header: "created_at", pick: (r) => r.createdAt },
  { header: "updated_at", pick: (r) => r.updatedAt },
  { header: "on_chain_tx_hash", pick: (r) => r.onChainTxHash ?? "" },
  { header: "user_acknowledged", pick: (r) => (r.userAcknowledged ? "true" : "") },
];

/**
 * Export as CSV. A missing amount stays an empty cell — Nyx never
 * fabricates a zero for a pending record.
 */
export function exportAnchorLedgerCsv(records: AnchorLedgerRecord[]): string {
  const rows = [CSV_COLUMNS.map((column) => column.header).join(",")];
  for (const record of dedupeAnchorRecords(records)) {
    rows.push(CSV_COLUMNS.map((column) => csvEscape(column.pick(record))).join(","));
  }
  return rows.join("\n");
}

export interface ImportResult extends MergeResult {
  /** Top-level problem; when set, nothing was merged. */
  error?: string;
}

/**
 * Import Nyx's own JSON export. Invalid records are rejected individually
 * (so one bad row does not lose the file), unknown fields reject their
 * record, and a second import of the same file is idempotent.
 */
export function importAnchorLedgerJson(
  text: string,
  existing: AnchorLedgerRecord[] = []
): ImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      records: dedupeAnchorRecords(existing),
      report: emptyReport(),
      error: "This file is not valid JSON, so nothing was imported.",
    };
  }

  let rawRecords: unknown;
  if (Array.isArray(parsed)) {
    rawRecords = parsed;
  } else if (isPlainObject(parsed) && Array.isArray(parsed.records)) {
    const version = parsed.version;
    if (typeof version === "number" && version > ANCHOR_LEDGER_VERSION) {
      return {
        records: dedupeAnchorRecords(existing),
        report: emptyReport(),
        error:
          "This export comes from a newer version of Nyx and cannot be imported here.",
      };
    }
    rawRecords = parsed.records;
  } else {
    return {
      records: dedupeAnchorRecords(existing),
      report: emptyReport(),
      error: "This file is not a Nyx anchor ledger export (no records list).",
    };
  }

  return mergeAnchorRecords(existing, rawRecords as unknown[]);
}

/** Minimal storage surface (localStorage-shaped), injectable in tests. */
export interface AnchorLedgerStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): AnchorLedgerStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * Parse a stored ledger blob. Corrupt JSON, a wrong shape, or individual bad
 * records fall back to a safe list instead of breaking the page.
 */
export function parseAnchorLedger(raw: string | null): AnchorLedgerRecord[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : isPlainObject(parsed) && Array.isArray(parsed.records)
      ? parsed.records
      : [];
  return dedupeAnchorRecords(list.filter(isAnchorLedgerRecord));
}

/** Load records from local storage. Never throws. */
export function loadAnchorLedger(
  storage: AnchorLedgerStorage | null = defaultStorage()
): AnchorLedgerRecord[] {
  if (!storage) return [];
  try {
    return parseAnchorLedger(storage.getItem(ANCHOR_LEDGER_STORAGE_KEY));
  } catch {
    return [];
  }
}

export interface SaveResult {
  ok: boolean;
  reason?: "quota" | "unavailable";
  error?: string;
}

/**
 * Persist records. On quota exhaustion Nyx reports it, so the UI can prompt
 * an export instead of losing data silently.
 */
export function saveAnchorLedger(
  records: AnchorLedgerRecord[],
  storage: AnchorLedgerStorage | null = defaultStorage()
): SaveResult {
  if (!storage) {
    return {
      ok: false,
      reason: "unavailable",
      error:
        "Browser storage is unavailable, so records stay in memory for this session.",
    };
  }
  try {
    storage.setItem(
      ANCHOR_LEDGER_STORAGE_KEY,
      JSON.stringify({
        kind: ANCHOR_LEDGER_KIND,
        version: ANCHOR_LEDGER_VERSION,
        records: dedupeAnchorRecords(records),
      })
    );
    return { ok: true };
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    const code = (error as { code?: number } | null)?.code;
    const message = error instanceof Error ? error.message : "";
    const quota =
      name === "QuotaExceededError" ||
      name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      code === 22 ||
      code === 1014 ||
      /quota|storage full/i.test(message);
    return quota
      ? {
          ok: false,
          reason: "quota",
          error:
            "Browser storage is full, so the latest change was not saved. Export your records now so nothing is lost.",
        }
      : {
          ok: false,
          reason: "unavailable",
          error:
            "Browser storage could not save the ledger. Export your records now so nothing is lost.",
        };
  }
}

/** Set the explicit user acknowledgement flag on one record. */
export function acknowledgeAnchorRecord(
  records: AnchorLedgerRecord[],
  key: string,
  acknowledged: boolean,
  now: number = Date.now()
): AnchorLedgerRecord[] {
  return records.map((record) =>
    anchorRecordKey(record) === key
      ? {
          ...record,
          userAcknowledged: acknowledged,
          updatedAt: new Date(now).toISOString(),
        }
      : record
  );
}

export type ReconciliationState =
  | "matched"
  | "amount-mismatch"
  | "unmatched-anchor"
  | "pending-on-chain"
  | "acknowledged";

export interface ReconciliationRow {
  record: AnchorLedgerRecord;
  key: string;
  state: ReconciliationState;
  onChain?: HistoryEntry;
  explanation: string;
  /** True only with an on-chain match or explicit user acknowledgement. */
  complete: boolean;
}

export interface ReconciliationResult {
  rows: ReconciliationRow[];
  /** Anchor-sourced on-chain entries with no matching local record. */
  unmatchedOnChain: HistoryEntry[];
  counts: {
    matched: number;
    amountMismatch: number;
    unmatchedAnchor: number;
    pendingOnChain: number;
    acknowledged: number;
    unmatchedOnChain: number;
  };
}

export interface ReconcileOptions {
  /** Hashes the caller knows came from an anchor (e.g. from anchor session data). */
  anchorSourcedHashes?: Iterable<string>;
}

function amountsAgree(
  recordAmount: string | undefined,
  chainAmount: string | undefined
): boolean {
  if (!recordAmount || !chainAmount) return true;
  if (!DECIMAL_AMOUNT.test(recordAmount) || !DECIMAL_AMOUNT.test(chainAmount))
    return true;
  return compareAmounts(recordAmount, chainAmount) === 0;
}

/**
 * Compare local anchor records with Horizon payment history.
 *
 * Settlement is proven only by a matching on-chain tx hash; an anchor's own
 * status is advisory. With no hash, a record stays incomplete unless the
 * user explicitly acknowledged it. Anchor-sourced history entries with no
 * local record are reported separately.
 */
export function reconcileAnchorLedger(
  records: AnchorLedgerRecord[],
  history: HistoryEntry[],
  options: ReconcileOptions = {}
): ReconciliationResult {
  const historyByHash = new Map<string, HistoryEntry[]>();
  for (const entry of history) {
    const hash = entry.hash?.toLowerCase();
    if (!hash) continue;
    const list = historyByHash.get(hash) ?? [];
    list.push(entry);
    historyByHash.set(hash, list);
  }

  const counts = {
    matched: 0,
    amountMismatch: 0,
    unmatchedAnchor: 0,
    pendingOnChain: 0,
    acknowledged: 0,
    unmatchedOnChain: 0,
  };
  const matchedHashes = new Set<string>();

  const rows: ReconciliationRow[] = records.map((record) => {
    const key = anchorRecordKey(record);
    const hash = record.onChainTxHash?.toLowerCase();
    const entries = hash ? historyByHash.get(hash) : undefined;

    if (!hash) {
      if (record.userAcknowledged) {
        counts.acknowledged += 1;
        return {
          record,
          key,
          state: "acknowledged",
          explanation:
            "No on-chain transaction hash is recorded. You marked this record as checked yourself; that is not on-chain proof.",
          complete: true,
        };
      }
      counts.pendingOnChain += 1;
      return {
        record,
        key,
        state: "pending-on-chain",
        explanation:
          "No on-chain transaction hash is recorded yet. The anchor status shown here is advisory; Horizon cannot confirm settlement without a hash.",
        complete: false,
      };
    }

    if (!entries || entries.length === 0) {
      counts.unmatchedAnchor += 1;
      return {
        record,
        key,
        state: "unmatched-anchor",
        explanation: `The anchor recorded transaction hash ${record.onChainTxHash}, but Horizon has no payment with that hash. The anchor may be wrong, or the transaction is not on this network.`,
        complete: false,
      };
    }

    const matchingAmount = entries.find((entry) =>
      amountsAgree(record.amount, entry.amount)
    );
    if (matchingAmount) {
      matchedHashes.add(hash);
      counts.matched += 1;
      return {
        record,
        key,
        state: "matched",
        onChain: matchingAmount,
        explanation: `Matched to Horizon transaction ${matchingAmount.hash}. Horizon is the source of truth for settlement.`,
        complete: true,
      };
    }

    const first = entries[0];
    matchedHashes.add(hash);
    counts.amountMismatch += 1;
    return {
      record,
      key,
      state: "amount-mismatch",
      onChain: first,
      explanation: `The transaction exists on-chain, but the amount differs: the local record says ${record.amount ?? "none"} and Horizon reports ${first.amount}. Check for a fee taken by the anchor.`,
      complete: false,
    };
  });

  const anchorSourcedHashes = new Set(
    Array.from(options.anchorSourcedHashes ?? [], (hash) => hash.toLowerCase())
  );
  const unmatchedOnChain = history.filter((entry) => {
    const hash = entry.hash?.toLowerCase();
    if (!hash || matchedHashes.has(hash)) return false;
    return anchorSourcedHashes.has(hash);
  });
  counts.unmatchedOnChain = unmatchedOnChain.length;

  return { rows, unmatchedOnChain, counts };
}

/** Plain-language summaries for each reconciliation state. */
export const RECONCILIATION_LABELS: Record<ReconciliationState, string> = {
  matched: "Matched on-chain",
  "amount-mismatch": "Amount mismatch",
  "unmatched-anchor": "Anchor record not on-chain",
  "pending-on-chain": "Waiting for on-chain hash",
  acknowledged: "Acknowledged by you (not on-chain proof)",
};
