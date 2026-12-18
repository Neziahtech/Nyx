import { xdr } from "@stellar/stellar-sdk";

import { horizon, withTimeout } from "../stellar/client";
import { horizonStatus, withReadRetry } from "../stellar/retry";

/**
 * Submitted-transaction status tracking (issue #74).
 *
 * After Nyx submits a signed transaction, the hash is tracked locally —
 * hash, submitted-at, type, amount/asset, counterparty, and nothing secret —
 * through pending → confirmed / failed / unknown, reconciled with history.
 *
 * Hard rules: this module never resubmits, rebuilds, or re-signs anything;
 * tx-building/signing stay maintainer-only. Polling is bounded with backoff
 * (via the read-retry policy in `lib/stellar/retry.ts` for each read), stops
 * at a terminal state, and stops when the wallet locks. A Horizon 404 for a
 * just-submitted hash is "pending" inside a bounded window, then "unknown"
 * with an explorer link — never success.
 */

/** localStorage key for tracked submissions (non-secret data only). */
export const TX_STATUS_STORAGE_KEY = "nyx.tx-status.v1";

/** Maximum tracked submissions kept; oldest resolved entries drop first. */
export const MAX_TRACKED_TRANSACTIONS = 20;

/** Resolved entries older than this are pruned. */
export const RESOLVED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** How long a 404 stays "pending" before the outcome becomes "unknown". */
export const DEFAULT_PENDING_WINDOW_MS = 2 * 60 * 1000;

export type TrackedTxStatus = "pending" | "confirmed" | "failed" | "unknown";

export type TrackedTxType = "payment" | "trustline-add" | "trustline-remove";

export interface TrackedTransaction {
  hash: string;
  /**
   * Account that submitted it. Entries are only shown/polled for that
   * account and are cleared on logout (issue #74 review), so one wallet
   * never sees another's submission history on a shared browser.
   */
  account?: string;
  /** Epoch milliseconds when Nyx submitted it. */
  submittedAt: number;
  type: TrackedTxType;
  amount?: string;
  assetCode?: string;
  counterparty?: string;
  status: TrackedTxStatus;
  /** Horizon result code (e.g. `tx_bad_seq`, `op_underfunded`) when failed. */
  resultCode?: string;
  /** Plain-language explanation / next step for failed or unknown. */
  detail?: string;
  resolvedAt?: number;
}

/** The slice of Web Storage this module needs; tests inject a fake. */
export interface TxStatusStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): TxStatusStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // storage disabled / blocked
  }
}

function isTracked(value: unknown): value is TrackedTransaction {
  if (typeof value !== "object" || value === null) return false;
  const t = value as Record<string, unknown>;
  return (
    (t.account === undefined || typeof t.account === "string") &&
    typeof t.hash === "string" &&
    /^[0-9a-f]{64}$/i.test(t.hash) &&
    typeof t.submittedAt === "number" &&
    (t.type === "payment" ||
      t.type === "trustline-add" ||
      t.type === "trustline-remove") &&
    (t.status === "pending" ||
      t.status === "confirmed" ||
      t.status === "failed" ||
      t.status === "unknown")
  );
}

/**
 * Drop resolved entries past retention and enforce the storage cap.
 * Pending entries are kept longest; the cap then drops oldest overall.
 */
export function pruneTracked(
  entries: TrackedTransaction[],
  now: number = Date.now()
): TrackedTransaction[] {
  const fresh = entries.filter(
    (entry) =>
      entry.status === "pending" ||
      now - (entry.resolvedAt ?? entry.submittedAt) <= RESOLVED_RETENTION_MS
  );
  const sorted = [...fresh].sort((a, b) => b.submittedAt - a.submittedAt);
  if (sorted.length <= MAX_TRACKED_TRANSACTIONS) return sorted;
  const pending = sorted.filter((e) => e.status === "pending");
  const resolved = sorted.filter((e) => e.status !== "pending");
  return [...pending, ...resolved]
    .slice(0, MAX_TRACKED_TRANSACTIONS)
    .sort((a, b) => b.submittedAt - a.submittedAt);
}

/** Load tracked submissions; corrupted/full/disabled storage reads as empty. */
export function loadTrackedTransactions(
  storage: TxStatusStorage | null = defaultStorage(),
  now: number = Date.now()
): TrackedTransaction[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(TX_STATUS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return pruneTracked(parsed.filter(isTracked), now);
  } catch {
    return [];
  }
}

/** Persist tracked submissions; storage failures are swallowed (best effort). */
export function saveTrackedTransactions(
  entries: TrackedTransaction[],
  storage: TxStatusStorage | null = defaultStorage(),
  now: number = Date.now()
): TrackedTransaction[] {
  const pruned = pruneTracked(entries, now);
  if (storage) {
    try {
      storage.setItem(TX_STATUS_STORAGE_KEY, JSON.stringify(pruned));
    } catch {
      // Storage full/disabled: tracking degrades to in-memory for the caller.
    }
  }
  return pruned;
}

/**
 * Record a just-submitted transaction as pending. Tracking the same hash
 * twice is a no-op that returns the existing entry (no duplicates).
 */
export function trackSubmittedTransaction(
  input: Omit<TrackedTransaction, "status" | "resolvedAt">,
  storage: TxStatusStorage | null = defaultStorage()
): TrackedTransaction[] {
  const existing = loadTrackedTransactions(storage, input.submittedAt);
  if (existing.some((e) => e.hash === input.hash)) return existing;
  return saveTrackedTransactions(
    [{ ...input, status: "pending" }, ...existing],
    storage,
    input.submittedAt
  );
}

/** Replace one tracked entry (by hash) and persist. */
export function updateTrackedTransaction(
  updated: TrackedTransaction,
  storage: TxStatusStorage | null = defaultStorage(),
  now: number = Date.now()
): TrackedTransaction[] {
  const entries = loadTrackedTransactions(storage, now).map((entry) =>
    entry.hash === updated.hash ? updated : entry
  );
  return saveTrackedTransactions(entries, storage, now);
}

/** Only the given account's tracked submissions (untied legacy entries excluded). */
export function trackedForAccount(
  entries: TrackedTransaction[],
  account: string | null | undefined
): TrackedTransaction[] {
  if (!account) return [];
  return entries.filter((entry) => entry.account === account);
}

/** Erase all tracked submissions (logout: nothing account-linked remains). */
export function clearTrackedTransactions(
  storage: TxStatusStorage | null = defaultStorage()
): void {
  try {
    storage?.removeItem(TX_STATUS_STORAGE_KEY);
  } catch {
    // Storage blocked: nothing readable was stored through it either.
  }
}

const RESULT_CODE_MESSAGES: Record<string, string> = {
  tx_bad_seq:
    "The account sequence had already moved on, so this submission was not applied. Refresh and review before sending again — do not assume it went through.",
  tx_insufficient_fee:
    "The network fee was too low when this reached the network, so it was not applied. Review the current fee before trying again.",
  tx_too_late:
    "This transaction expired before it was included, so it was not applied. Prepare a fresh one if you still want to send.",
  tx_insufficient_balance:
    "The account did not have enough XLM for the payment, fee, and reserve. Top up or reduce the amount.",
  tx_no_source_account:
    "The sending account does not exist on this network yet. Fund it first.",
  tx_bad_auth:
    "The network rejected the signature. This transaction is not valid for this account and network.",
  op_underfunded:
    "The account did not have enough of this asset after reserves, so the payment was not applied.",
  op_no_trust_line:
    "The recipient has no trustline for this asset, so the payment was not applied. Ask them to add a trustline first.",
  op_no_destination:
    "The destination account does not exist yet, so the payment was not applied. It must be funded first.",
  op_low_reserve:
    "This would have dropped the account below its minimum XLM reserve, so it was not applied.",
  op_line_full:
    "The recipient's trustline limit for this asset is already full, so the payment was not applied.",
  op_invalid_limit:
    "The network rejected that trustline limit. Clear the balance and any open offers before removing a trustline.",
};

/** Plain-language explanation + next step for a Horizon result code. */
export function describeResultCode(code: string | undefined): string {
  if (!code) {
    return "The network recorded this transaction as failed. Check the explorer for details before trying again.";
  }
  return (
    RESULT_CODE_MESSAGES[code] ??
    `The network recorded this transaction as failed (${code}). Check the explorer for details before trying again — do not resend blindly.`
  );
}

/** Outcome of one status read against Horizon (or a test double). */
export type TxStatusRead =
  | { state: "confirmed" }
  | { state: "failed"; resultCode?: string }
  | { state: "not-found" };

export type TxStatusFetcher = (hash: string) => Promise<TxStatusRead>;

/** Extract the first operation/transaction result code from result XDR. */
export function resultCodeFromResultXdr(resultXdr: string): string | undefined {
  try {
    const result = xdr.TransactionResult.fromXdr(resultXdr, "base64");
    const inner = result.result;
    if (inner.type === "txFailed" || inner.type === "txSuccess") {
      for (const op of inner.results) {
        const opRecord = op as unknown as {
          code?: string;
          tr?: { value?: { type?: string } };
        };
        const code = opRecord.tr?.value?.type ?? opRecord.code;
        if (typeof code === "string" && code !== "opInner") return code;
      }
      return inner.type === "txFailed" ? "tx_failed" : undefined;
    }
    return inner.type;
  } catch {
    return undefined;
  }
}

/**
 * Production status reader: one Horizon transaction lookup per call, under
 * the app timeout and read-retry policy. 404 maps to `not-found`; other
 * failures throw so the poller can back off.
 */
export const fetchTxStatusFromHorizon: TxStatusFetcher = async (hash) => {
  try {
    const record = await withReadRetry(() =>
      withTimeout(horizon.transactions().transaction(hash).call())
    );
    if (record.successful) return { state: "confirmed" };
    return {
      state: "failed",
      resultCode:
        typeof record.result_xdr === "string"
          ? resultCodeFromResultXdr(record.result_xdr)
          : undefined,
    };
  } catch (error) {
    if (horizonStatus(error) === 404) return { state: "not-found" };
    throw error;
  }
};

export interface PollOptions {
  /** Total reads before giving up (bounded). */
  maxAttempts?: number;
  /** First backoff delay; doubles per attempt up to `maxDelayMs`. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** 404s stay pending until this long after submission, then unknown. */
  pendingWindowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Return true to stop polling (e.g. wallet locked / component unmounted). */
  shouldStop?: () => boolean;
  onUpdate?: (entry: TrackedTransaction) => void;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Poll one tracked transaction to a terminal state (confirmed / failed /
 * unknown), with exponential backoff. Read errors (rate limit, network)
 * back off like 404s; nothing is ever resubmitted. Stops early, returning
 * the still-pending entry, when `shouldStop` reports the wallet locked or
 * the caller went away — only the non-secret hash status remains stored.
 */
export async function pollTrackedTransaction(
  entry: TrackedTransaction,
  fetchStatus: TxStatusFetcher,
  options: PollOptions = {}
): Promise<TrackedTransaction> {
  if (entry.status !== "pending") return entry;
  const maxAttempts = options.maxAttempts ?? 12;
  const baseDelayMs = options.baseDelayMs ?? 2_000;
  const maxDelayMs = options.maxDelayMs ?? 30_000;
  const pendingWindowMs = options.pendingWindowMs ?? DEFAULT_PENDING_WINDOW_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;

  let current = entry;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (options.shouldStop?.()) return current;

    let read: TxStatusRead;
    try {
      read = await fetchStatus(current.hash);
    } catch {
      // Transient read failure (429/5xx/network): treat like not-yet-visible
      // and back off; the pending window still bounds the total wait.
      read = { state: "not-found" };
    }
    if (options.shouldStop?.()) return current;

    if (read.state === "confirmed") {
      current = { ...current, status: "confirmed", resolvedAt: now() };
      options.onUpdate?.(current);
      return current;
    }
    if (read.state === "failed") {
      current = {
        ...current,
        status: "failed",
        resultCode: read.resultCode,
        detail: describeResultCode(read.resultCode),
        resolvedAt: now(),
      };
      options.onUpdate?.(current);
      return current;
    }

    // not-found: pending inside the window (Horizon lag / testnet reset /
    // pagination), unknown once the window or attempt budget is spent.
    const elapsed = now() - current.submittedAt;
    if (elapsed >= pendingWindowMs || attempt === maxAttempts - 1) {
      current = {
        ...current,
        status: "unknown",
        detail:
          "Nyx could not confirm this transaction on Horizon. It may still land, or the testnet may have reset. Check the explorer link before sending again — never assume it failed and resend blindly.",
        resolvedAt: now(),
      };
      options.onUpdate?.(current);
      return current;
    }

    await sleep(Math.min(baseDelayMs * 2 ** attempt, maxDelayMs));
  }
  return current;
}

/**
 * Reconcile tracked entries with history rows: a hash present in history is
 * confirmed (or failed, if history says so) even if polling has not caught
 * up or history pagination reached it first.
 */
export function reconcileWithHistory(
  entries: TrackedTransaction[],
  history: { hash: string; successful: boolean }[],
  now: number = Date.now()
): TrackedTransaction[] {
  const byHash = new Map(history.map((h) => [h.hash, h.successful]));
  return entries.map((entry) => {
    if (entry.status === "confirmed" || entry.status === "failed") return entry;
    const successful = byHash.get(entry.hash);
    if (successful === undefined) return entry;
    return successful
      ? { ...entry, status: "confirmed" as const, resolvedAt: now }
      : {
          ...entry,
          status: "failed" as const,
          detail: describeResultCode(entry.resultCode),
          resolvedAt: now,
        };
  });
}

/**
 * Owns in-flight polls, one per hash (issue #74 review — polling death
 * race). The previous hook stopped the running poll in its effect cleanup
 * on every entries change while the hash stayed registered as "polling",
 * so the replacement effect skipped it and, once the stopped poll unwound
 * and unregistered, nothing ever restarted it: pending forever.
 *
 * Here `start` is idempotent — re-renders/entries changes that call it
 * again neither stop nor duplicate the running poll. Polling ends only on
 * a terminal state, `stopAll` (lock, logout, account switch, unmount), or
 * the caller's `shouldStop`. After `stopAll`, a later `start` (unlock /
 * remount) polls again from the still-pending entry.
 */
export class TrackedTxPollRegistry {
  private active = new Map<string, { stopped: boolean }>();

  isPolling(hash: string): boolean {
    return this.active.has(hash);
  }

  /** Start polling unless already polling this hash. Returns true if started. */
  start(
    entry: TrackedTransaction,
    fetchStatus: TxStatusFetcher,
    options: PollOptions = {}
  ): boolean {
    if (entry.status !== "pending" || this.active.has(entry.hash)) return false;
    const token = { stopped: false };
    this.active.set(entry.hash, token);
    void pollTrackedTransaction(entry, fetchStatus, {
      ...options,
      shouldStop: () => token.stopped || (options.shouldStop?.() ?? false),
    }).finally(() => {
      // Only unregister our own token: a stopAll+restart may already have
      // registered a newer poll for the same hash.
      if (this.active.get(entry.hash) === token) this.active.delete(entry.hash);
    });
    return true;
  }

  /** Stop every in-flight poll and forget them, so a later start re-polls. */
  stopAll(): void {
    for (const token of this.active.values()) token.stopped = true;
    this.active.clear();
  }
}

/**
 * Badge for a history row that matches a tracked submission (#74 review):
 * a failed transaction must never carry a "confirmed" badge, whichever of
 * history or the tracker reported the failure first.
 */
export function trackedHistoryBadge(
  historySuccessful: boolean,
  trackedStatus: TrackedTxStatus | undefined
): { tone: "success" | "danger"; label: string } | null {
  if (trackedStatus === undefined) return null;
  if (historySuccessful && trackedStatus !== "failed") {
    return { tone: "success", label: "tracked · confirmed in history" };
  }
  return { tone: "danger", label: "tracked · failed in history" };
}
