import type { StellarNetwork } from "../env";
import { getNonSecretStorage, type NonSecretStorage } from "../wallet/storage";
import { horizon, withTimeout } from "./client";
import type { HistoryEntry } from "./payments";
import { withReadRetry } from "./retry";
import { stroopsToAmount } from "./validation";

/**
 * Durable, read-only tracker for submitted transactions (issue #44).
 *
 * Records only public, non-secret data: transaction hash, network, source
 * account, destination, asset, amount in stroops, submission time, and poll
 * state. Never stores signed XDR, secret keys, session material, or builder
 * output. Polling is read-only Horizon lookups by hash; it never resubmits.
 *
 * Stop conditions and policy:
 * - Final success or authoritative failure stops polling.
 * - A hash still not found when `TRACKING_WINDOW_MS` has elapsed becomes
 *   `unknown` ("check explorer") — never assumed failed.
 * - Network errors while polling never turn an entry into a failure; they
 *   keep it pending until the same window expires, then `unknown`.
 * - Non-pending entries retire after `TRACKER_RETENTION_MS`, and the whole
 *   list is capped at `TRACKER_MAX_ENTRIES` (oldest finalized entries go
 *   first), so entries never accumulate without bound.
 * - A successful entry is retired once its hash appears in fetched history
 *   (`retireReconciledTransactions`).
 */

export const TX_TRACKER_STORAGE_KEY = "nyx.tx_tracker.v1";
export const TX_TRACKER_SCHEMA_VERSION = 1;

/** Maximum time to keep polling a pending hash before marking it unknown. */
export const TRACKING_WINDOW_MS = 10 * 60 * 1000;

/** First poll delay after a not-found / transient result; doubles per attempt. */
export const POLL_BASE_DELAY_MS = 1_000;
/** Cap for the poll backoff delay. */
export const POLL_MAX_DELAY_MS = 15_000;

/** Retention for finalized/failed/unknown entries before automatic retirement. */
export const TRACKER_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Hard cap on stored tracker entries across all networks/accounts. */
export const TRACKER_MAX_ENTRIES = 50;

export type TrackedTxStatus = "pending" | "success" | "failed" | "unknown";

export interface TxResultCodes {
  transaction?: string;
  operations: string[];
}

export interface TrackedTransaction {
  version: number;
  /** 64-char lowercase hex transaction hash. */
  hash: string;
  network: StellarNetwork;
  /** Source (sender) account that submitted the transaction. */
  account: string;
  destination: string;
  assetCode: string;
  assetIssuer?: string;
  /** Amount in stroops, decimal integer string (no floats). */
  amountStroops: string;
  /** Epoch ms when the transaction was submitted. */
  submittedAt: number;
  status: TrackedTxStatus;
  resultCodes?: TxResultCodes;
  /** Poll attempts made so far. */
  attempts: number;
  lastCheckedAt?: number;
  /** Epoch ms when the entry reached success/failed/unknown. */
  finalizedAt?: number;
  /** Epoch ms when the entry first became unknown (window expired). */
  unknownAt?: number;
  /** Epoch ms when the entry was retired/marked dismissed. */
  retiredAt?: number;
}

export interface SubmittedTxInput {
  hash: string;
  network: StellarNetwork;
  account: string;
  destination: string;
  assetCode: string;
  assetIssuer?: string;
  amountStroops: string;
}

export type HorizonTxFetchResult =
  | { state: "success"; hash: string }
  | { state: "failed"; resultCodes: TxResultCodes }
  | { state: "not-found" }
  | { state: "error"; transient: boolean };

export interface PollDeps {
  /** Read-only Horizon lookup by hash. */
  fetchTx: (hash: string) => Promise<HorizonTxFetchResult>;
  nowMs?: number;
}

export interface PollResult {
  entry: TrackedTransaction;
  outcome: "success" | "failed" | "unknown" | "pending";
  /** Delay before the next poll when still pending, else null. */
  nextDelayMs: number | null;
}

const HASH_PATTERN = /^[0-9a-f]{64}$/;
const STROOPS_PATTERN = /^\d+$/;

function isNetwork(value: unknown): value is StellarNetwork {
  return value === "testnet" || value === "mainnet";
}

function isValidHash(value: unknown): value is string {
  return typeof value === "string" && HASH_PATTERN.test(value);
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function normalizeResultCodes(value: unknown): TxResultCodes {
  const record = (value ?? {}) as { transaction?: unknown; operations?: unknown };
  const operations = Array.isArray(record.operations)
    ? record.operations.filter((op): op is string => typeof op === "string")
    : [];
  return {
    transaction:
      typeof record.transaction === "string" && /^[a-z0-9_]+$/.test(record.transaction)
        ? record.transaction
        : undefined,
    operations,
  };
}

/** Extract Horizon result codes from either nested response data or a flat record. */
export function extractResultCodes(source: unknown): TxResultCodes {
  const err = source as {
    response?: { data?: { extras?: { result_codes?: unknown } } };
    extras?: { result_codes?: unknown };
    result_codes?: unknown;
  } | null;
  const codes =
    err?.response?.data?.extras?.result_codes ??
    err?.extras?.result_codes ??
    err?.result_codes;
  return normalizeResultCodes(codes);
}

/** Classify a Horizon transaction record into a poll outcome. */
export function classifyHorizonTransaction(
  hash: string,
  record: unknown
): HorizonTxFetchResult {
  const rec = (record ?? {}) as {
    successful?: unknown;
    result_codes?: unknown;
    resultCodes?: unknown;
  };
  if (rec.successful === true) return { state: "success", hash };
  if (rec.successful === false) {
    return {
      state: "failed",
      resultCodes: extractResultCodes({
        result_codes: rec.result_codes ?? rec.resultCodes,
      }),
    };
  }
  return { state: "error", transient: true };
}

function isNotFoundError(error: unknown): boolean {
  const status = (error as { response?: { status?: unknown } })?.response?.status;
  return status === 404;
}

/**
 * Default production lookup: read-only Horizon transaction GET by hash, with
 * the app's timeout and bounded read retry. Never resubmits.
 */
export async function fetchHorizonTransaction(
  hash: string
): Promise<HorizonTxFetchResult> {
  try {
    const record = await withReadRetry(() =>
      withTimeout(horizon.transactions().transaction(hash).call())
    );
    return classifyHorizonTransaction(hash, record);
  } catch (error) {
    if (isNotFoundError(error)) return { state: "not-found" };
    return { state: "error", transient: true };
  }
}

/** Exponential poll backoff, capped at `POLL_MAX_DELAY_MS`. */
export function nextPollDelayMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.min(30, Math.floor(attempt)));
  return Math.min(POLL_BASE_DELAY_MS * 2 ** (safeAttempt - 1), POLL_MAX_DELAY_MS);
}

/** Elapsed tracking time, safe against a clock moved backwards. */
function safeElapsed(nowMs: number, submittedAt: number): number {
  return Math.max(0, nowMs - submittedAt);
}

export function isTrackableHash(hash: string): boolean {
  return isValidHash(hash);
}

function isTrackedEntryShape(value: unknown): value is TrackedTransaction {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  if (e.version !== TX_TRACKER_SCHEMA_VERSION) return false;
  if (!isValidHash(e.hash)) return false;
  if (!isNetwork(e.network)) return false;
  if (typeof e.account !== "string" || !e.account.startsWith("G")) return false;
  if (typeof e.destination !== "string") return false;
  if (typeof e.assetCode !== "string" || e.assetCode.length === 0) return false;
  if (e.assetIssuer !== undefined && typeof e.assetIssuer !== "string") return false;
  if (typeof e.amountStroops !== "string" || !STROOPS_PATTERN.test(e.amountStroops)) {
    return false;
  }
  if (!isFiniteTimestamp(e.submittedAt)) return false;
  if (!["pending", "success", "failed", "unknown"].includes(String(e.status))) {
    return false;
  }
  if (typeof e.attempts !== "number" || !Number.isInteger(e.attempts) || e.attempts < 0) {
    return false;
  }
  if (e.lastCheckedAt !== undefined && !isFiniteTimestamp(e.lastCheckedAt)) return false;
  if (e.finalizedAt !== undefined && !isFiniteTimestamp(e.finalizedAt)) return false;
  if (e.unknownAt !== undefined && !isFiniteTimestamp(e.unknownAt)) return false;
  if (e.retiredAt !== undefined && !isFiniteTimestamp(e.retiredAt)) return false;
  if (e.resultCodes !== undefined) {
    const codes = e.resultCodes as { transaction?: unknown; operations?: unknown };
    if (codes.transaction !== undefined && typeof codes.transaction !== "string") {
      return false;
    }
    if (
      codes.operations !== undefined &&
      (!Array.isArray(codes.operations) ||
        !codes.operations.every((op) => typeof op === "string"))
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Parse the stored tracker payload. Corrupt data or a different schema version
 * yields an empty list (with `discarded` true) rather than throwing.
 */
export function parseTrackerState(raw: string): {
  entries: TrackedTransaction[];
  discarded: boolean;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { entries: [], discarded: true };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { entries: [], discarded: true };
  }
  const state = parsed as { version?: unknown; entries?: unknown };
  if (state.version !== TX_TRACKER_SCHEMA_VERSION || !Array.isArray(state.entries)) {
    return { entries: [], discarded: true };
  }
  const valid = state.entries.filter(isTrackedEntryShape).map((entry) => ({ ...entry }));
  return { entries: valid, discarded: valid.length !== state.entries.length };
}

export function serializeTrackerState(entries: TrackedTransaction[]): string {
  return JSON.stringify({ version: TX_TRACKER_SCHEMA_VERSION, entries });
}

function readAllEntries(backend: NonSecretStorage): TrackedTransaction[] {
  let raw: string | null;
  try {
    raw = backend.getItem(TX_TRACKER_STORAGE_KEY);
  } catch {
    return [];
  }
  if (raw === null) return [];
  return parseTrackerState(raw).entries;
}

function writeAllEntries(backend: NonSecretStorage, entries: TrackedTransaction[]): void {
  try {
    backend.setItem(TX_TRACKER_STORAGE_KEY, serializeTrackerState(entries));
  } catch {
    // Restricted or full storage: tracking degrades without crashing the UI.
  }
}

/**
 * Apply time-based transitions and retention:
 * - pending entries past the tracking window become explicit `unknown`.
 * - finalized/failed/unknown entries past retention are removed.
 * - entries beyond the cap are removed oldest-finalized first.
 */
export function applyTrackerMaintenance(
  entries: TrackedTransaction[],
  nowMs: number = Date.now()
): { entries: TrackedTransaction[]; changed: boolean } {
  let changed = false;
  const next: TrackedTransaction[] = [];
  for (const entry of entries) {
    if (entry.status === "pending") {
      if (safeElapsed(nowMs, entry.submittedAt) > TRACKING_WINDOW_MS) {
        next.push({
          ...entry,
          status: "unknown",
          unknownAt: entry.unknownAt ?? nowMs,
          finalizedAt: entry.finalizedAt ?? nowMs,
        });
        changed = true;
      } else {
        next.push(entry);
      }
      continue;
    }
    const retiredAt = entry.retiredAt ?? entry.finalizedAt ?? entry.submittedAt;
    if (nowMs - retiredAt > TRACKER_RETENTION_MS) {
      changed = true;
      continue;
    }
    next.push(entry);
  }

  if (next.length > TRACKER_MAX_ENTRIES) {
    changed = true;
    const byAge = [...next].sort((a, b) => {
      const aDone = a.status === "pending" ? 1 : 0;
      const bDone = b.status === "pending" ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;
      return a.submittedAt - b.submittedAt;
    });
    const keep = new Set(byAge.slice(byAge.length - TRACKER_MAX_ENTRIES));
    return { entries: next.filter((entry) => keep.has(entry)), changed };
  }

  return { entries: next, changed };
}

/**
 * Load tracked transactions, applying expiry/retention first and persisting
 * any maintenance changes. Filters by network/account without deleting entries
 * that belong to another network or account.
 */
export function loadTrackedTransactions(
  options: {
    network?: StellarNetwork;
    account?: string;
    storage?: NonSecretStorage | null;
    nowMs?: number;
  } = {}
): TrackedTransaction[] {
  const backend = options.storage === undefined ? getNonSecretStorage() : options.storage;
  if (!backend) return [];
  const all = readAllEntries(backend);
  const { entries, changed } = applyTrackerMaintenance(all, options.nowMs ?? Date.now());
  if (changed) writeAllEntries(backend, entries);
  return entries.filter(
    (entry) =>
      (options.network === undefined || entry.network === options.network) &&
      (options.account === undefined || entry.account === options.account)
  );
}

/**
 * Record a submitted transaction. Duplicate records for the same hash merge
 * into one entry: the earliest submission time and any finalized state win,
 * and missing intent fields are filled in.
 */
export function recordSubmittedTransaction(
  input: SubmittedTxInput,
  options: { storage?: NonSecretStorage | null; nowMs?: number } = {}
): TrackedTransaction | null {
  if (!isValidHash(input.hash)) return null;
  if (!isNetwork(input.network)) return null;
  if (!STROOPS_PATTERN.test(input.amountStroops)) return null;
  const backend = options.storage === undefined ? getNonSecretStorage() : options.storage;
  if (!backend) return null;

  const nowMs = options.nowMs ?? Date.now();
  const entries = readAllEntries(backend);
  const hash = input.hash.toLowerCase();
  const existing = entries.find((entry) => entry.hash === hash);

  let merged: TrackedTransaction;
  if (existing) {
    merged = {
      ...existing,
      network: existing.network,
      account: existing.account || input.account,
      destination: existing.destination || input.destination,
      assetCode: existing.assetCode || input.assetCode,
      assetIssuer: existing.assetIssuer ?? input.assetIssuer,
      amountStroops:
        existing.amountStroops && existing.amountStroops !== "0"
          ? existing.amountStroops
          : input.amountStroops,
      submittedAt: Math.min(existing.submittedAt, nowMs),
    };
    writeAllEntries(
      backend,
      entries.map((entry) => (entry.hash === hash ? merged : entry))
    );
  } else {
    merged = {
      version: TX_TRACKER_SCHEMA_VERSION,
      hash,
      network: input.network,
      account: input.account,
      destination: input.destination,
      assetCode: input.assetCode,
      ...(input.assetIssuer ? { assetIssuer: input.assetIssuer } : {}),
      amountStroops: input.amountStroops,
      submittedAt: Math.floor(nowMs),
      status: "pending",
      attempts: 0,
    };
    entries.push(merged);
    const { entries: maintained } = applyTrackerMaintenance(entries, nowMs);
    writeAllEntries(backend, maintained);
  }
  return merged;
}

/** Insert or replace one tracked entry (keyed by hash). */
export function saveTrackedTransaction(
  entry: TrackedTransaction,
  options: { storage?: NonSecretStorage | null } = {}
): void {
  if (!isTrackedEntryShape(entry)) return;
  const backend = options.storage === undefined ? getNonSecretStorage() : options.storage;
  if (!backend) return;
  const entries = readAllEntries(backend);
  const idx = entries.findIndex((item) => item.hash === entry.hash);
  if (idx >= 0) entries[idx] = entry;
  else entries.push(entry);
  const { entries: maintained } = applyTrackerMaintenance(entries);
  writeAllEntries(backend, maintained);
}

/** Remove one tracked entry (dismiss / retire). */
export function retireTrackedTransaction(
  hash: string,
  options: { storage?: NonSecretStorage | null } = {}
): boolean {
  const backend = options.storage === undefined ? getNonSecretStorage() : options.storage;
  if (!backend) return false;
  const normalized = hash.toLowerCase();
  const entries = readAllEntries(backend);
  const next = entries.filter((entry) => entry.hash !== normalized);
  if (next.length === entries.length) return false;
  writeAllEntries(backend, next);
  return true;
}

/**
 * Retire successful tracker entries whose hashes now appear in history, so a
 * reconciled payment is shown once from history and its tracker entry retires.
 */
export function retireReconciledTransactions(
  historyHashes: readonly string[],
  options: {
    network?: StellarNetwork;
    account?: string;
    storage?: NonSecretStorage | null;
  } = {}
): string[] {
  const backend = options.storage === undefined ? getNonSecretStorage() : options.storage;
  if (!backend) return [];
  const hashes = new Set(historyHashes.map((h) => h.toLowerCase()));
  const entries = readAllEntries(backend);
  const retired: string[] = [];
  const next = entries.filter((entry) => {
    const matches =
      entry.status === "success" &&
      hashes.has(entry.hash) &&
      (options.network === undefined || entry.network === options.network) &&
      (options.account === undefined || entry.account === options.account);
    if (matches) retired.push(entry.hash);
    return !matches;
  });
  if (retired.length > 0) writeAllEntries(backend, next);
  return retired;
}

/**
 * Perform one read-only poll step and return the updated entry plus the delay
 * before the next poll (when still pending).
 */
export async function pollTrackedTransaction(
  entry: TrackedTransaction,
  deps: PollDeps
): Promise<PollResult> {
  const nowMs = deps.nowMs ?? Date.now();
  if (entry.status !== "pending") {
    return {
      entry,
      outcome: entry.status === "success" ? "success" : "failed",
      nextDelayMs: null,
    };
  }

  const elapsed = safeElapsed(nowMs, entry.submittedAt);
  if (elapsed > TRACKING_WINDOW_MS) {
    const unknown: TrackedTransaction = {
      ...entry,
      status: "unknown",
      unknownAt: nowMs,
      finalizedAt: nowMs,
      lastCheckedAt: nowMs,
    };
    return { entry: unknown, outcome: "unknown", nextDelayMs: null };
  }

  let outcome: HorizonTxFetchResult;
  try {
    outcome = await deps.fetchTx(entry.hash);
  } catch {
    outcome = { state: "error", transient: true };
  }

  const attempts = entry.attempts + 1;
  if (outcome.state === "success") {
    return {
      entry: {
        ...entry,
        status: "success",
        attempts,
        lastCheckedAt: nowMs,
        finalizedAt: nowMs,
      },
      outcome: "success",
      nextDelayMs: null,
    };
  }
  if (outcome.state === "failed") {
    return {
      entry: {
        ...entry,
        status: "failed",
        attempts,
        lastCheckedAt: nowMs,
        finalizedAt: nowMs,
        resultCodes: outcome.resultCodes,
      },
      outcome: "failed",
      nextDelayMs: null,
    };
  }

  // Not found yet, or transient error: keep polling until the window ends.
  const afterPollElapsed = safeElapsed(nowMs, entry.submittedAt);
  if (afterPollElapsed > TRACKING_WINDOW_MS) {
    return {
      entry: {
        ...entry,
        status: "unknown",
        attempts,
        lastCheckedAt: nowMs,
        unknownAt: nowMs,
        finalizedAt: nowMs,
      },
      outcome: "unknown",
      nextDelayMs: null,
    };
  }
  const delayMs = nextPollDelayMs(attempts);
  return {
    entry: { ...entry, attempts, lastCheckedAt: nowMs },
    outcome: "pending",
    nextDelayMs: delayMs,
  };
}

/**
 * Poll an entry until it reaches a final state, used by tests and callers
 * that do not need per-step timers. `sleep` is injectable.
 */
export async function trackTransactionUntilFinal(
  entry: TrackedTransaction,
  options: {
    fetchTx: (hash: string) => Promise<HorizonTxFetchResult>;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    maxSteps?: number;
  }
): Promise<TrackedTransaction> {
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  let current = entry;
  const maxSteps = options.maxSteps ?? 500;
  for (let step = 0; step < maxSteps; step += 1) {
    const result = await pollTrackedTransaction(current, {
      fetchTx: options.fetchTx,
      nowMs: now(),
    });
    current = result.entry;
    if (result.outcome !== "pending" || result.nextDelayMs === null) break;
    await sleep(result.nextDelayMs);
  }
  return current;
}

export interface FailureExplanation {
  /** Plain-language summary, safe to show directly. */
  summary: string;
  /** One actionable next step for the user. */
  nextStep: string;
  /** The result codes that produced this explanation (safe identifiers). */
  codes: string[];
}

/**
 * Translate Horizon result codes into plain language with a suggested next
 * step. Never includes raw XDR or payload details.
 */
export function translateTxFailure(resultCodes: TxResultCodes): FailureExplanation {
  const tx = resultCodes.transaction;
  const ops = resultCodes.operations ?? [];
  const codes = [tx, ...ops].filter((code): code is string => Boolean(code));

  const has = (code: string) => tx === code || ops.includes(code);

  if (has("tx_bad_seq")) {
    return {
      summary:
        "This transaction had a bad sequence number — another transaction from this account went through first.",
      nextStep: "Refresh your balances, rebuild the payment, and send again.",
      codes,
    };
  }
  if (has("tx_insufficient_balance")) {
    return {
      summary:
        "The account did not have enough XLM to cover the payment, fee, and minimum reserve.",
      nextStep: "Add XLM or lower the amount, then try again.",
      codes,
    };
  }
  if (has("op_underfunded")) {
    return {
      summary: "The account did not have enough of this asset for the payment.",
      nextStep: "Check your available balance and send a smaller amount.",
      codes,
    };
  }
  if (has("op_no_trust_line")) {
    return {
      summary: "The recipient does not have a trustline for this asset.",
      nextStep: "Ask the recipient to add a trustline for this asset, then send again.",
      codes,
    };
  }
  if (has("op_no_trust") || has("op_line_not_authorized")) {
    return {
      summary: "The recipient is not authorized to hold this asset.",
      nextStep: "Ask the issuer to authorize the recipient's trustline, then try again.",
      codes,
    };
  }
  if (has("op_account_not_found") || has("op_no_destination")) {
    return {
      summary: "The destination account does not exist on this network.",
      nextStep:
        "Check the destination address. A new account must be funded before it can receive assets.",
      codes,
    };
  }
  if (has("op_low_reserve")) {
    return {
      summary: "This payment would drop the account below the minimum XLM reserve.",
      nextStep: "Leave at least 1 XLM plus 0.5 XLM per trustline in the account.",
      codes,
    };
  }
  if (has("op_line_full")) {
    return {
      summary: "The recipient's trustline limit for this asset is already full.",
      nextStep: "Ask the recipient to raise their trustline limit, then try again.",
      codes,
    };
  }
  if (has("tx_insufficient_fee")) {
    return {
      summary: "The network fee was too low when the transaction reached the network.",
      nextStep: "Review the updated fee and send the payment again.",
      codes,
    };
  }
  if (has("tx_too_late")) {
    return {
      summary: "The transaction expired before the network accepted it.",
      nextStep: "Prepare the payment again and confirm it promptly.",
      codes,
    };
  }
  if (has("tx_no_source_account")) {
    return {
      summary: "The sending account does not exist on this network.",
      nextStep: "Check the network and fund the sending account first.",
      codes,
    };
  }
  if (has("tx_bad_auth")) {
    return {
      summary: "The network rejected the transaction signature.",
      nextStep:
        "Make sure the wallet is unlocked on the right network, then send the payment again.",
      codes,
    };
  }
  if (has("op_no_issuer")) {
    return {
      summary: "The asset issuer does not exist on this network.",
      nextStep: "Check the asset issuer address, then try again.",
      codes,
    };
  }

  return {
    summary: "The network rejected this transaction.",
    nextStep:
      "Check the details in the explorer, review your balance, and send again if needed.",
    codes,
  };
}

/**
 * Merge successful tracked payments into history exactly once. Rows already
 * present in history (matched by hash) are kept as-is; tracked successes that
 * history has not caught up with yet are prepended so they never read missing.
 */
export function mergeTrackedIntoHistory(
  history: readonly HistoryEntry[],
  tracked: readonly TrackedTransaction[],
  account: string
): HistoryEntry[] {
  const seen = new Set(history.map((entry) => entry.hash.toLowerCase()));
  const synthetic: HistoryEntry[] = [];
  const ordered = [...tracked]
    .filter((entry) => entry.status === "success" && entry.account === account)
    .sort((a, b) => b.submittedAt - a.submittedAt);
  for (const entry of ordered) {
    if (seen.has(entry.hash)) continue;
    seen.add(entry.hash);
    let amount: string;
    try {
      amount = stroopsToAmount(BigInt(entry.amountStroops));
    } catch {
      continue;
    }
    synthetic.push({
      id: `tracked-${entry.hash}`,
      hash: entry.hash,
      direction: "sent",
      assetCode: entry.assetCode,
      assetIssuer: entry.assetIssuer,
      amount,
      counterparty: entry.destination,
      createdAt: new Date(entry.submittedAt).toISOString(),
      successful: true,
    });
  }
  const merged: HistoryEntry[] = [];
  const dedupe = new Set<string>();
  for (const entry of [...synthetic, ...history]) {
    const key = entry.hash.toLowerCase();
    if (dedupe.has(key)) continue;
    dedupe.add(key);
    merged.push(entry);
  }
  return merged;
}
