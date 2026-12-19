import { horizon, withTimeout } from "./client";
import { withReadRetry } from "./retry";

/**
 * Read-only Horizon client, predicate decoder, and pure readiness evaluator
 * for Stellar claimable balances.
 *
 * Claiming itself requires building and signing a transaction and is
 * intentionally out of scope here.
 */

/** Maximum predicate nesting depth before capping to prevent pathological trees. */
export const MAX_PREDICATE_DEPTH = 8;

/** Maximum records fetched in a single claimable-balances request. */
export const CLAIMABLE_BALANCES_LIMIT = 50;

const STROOPS_SCALE = 10_000_000n;
const STROOPS_DECIMALS = 7;

/** Normalised Stellar asset carried by a claimable balance. */
export interface ClaimableAsset {
  /** "native" for XLM, otherwise the 1-12 char asset code. */
  code: string;
  /** Issuer G-address for issued assets, or null for native XLM. */
  issuer: string | null;
  isNative: boolean;
}

/**
 * Typed, depth-capped representation of a Horizon claimant predicate tree.
 *
 * Stellar predicates are evaluated at ledger close time:
 * - `abs_before` is satisfied iff `closeTime < epochMs` (strictly before).
 * - `not(abs_before)` is therefore satisfied iff `closeTime >= epochMs`.
 * - `rel_before` is relative to the creation ledger's close time, which
 *   Horizon's claimable balance record does not expose reliably; it is
 *   preserved here so the evaluator can mark it indeterminate honestly.
 */
export type ClaimPredicate =
  | { kind: "unconditional" }
  | { kind: "abs_before"; epochMs: number; iso: string }
  | { kind: "rel_before"; seconds: bigint }
  | { kind: "and"; left: ClaimPredicate; right: ClaimPredicate }
  | { kind: "or"; left: ClaimPredicate; right: ClaimPredicate }
  | { kind: "not"; inner: ClaimPredicate }
  | { kind: "depth_exceeded" }
  | { kind: "unknown" };

/** Normalised claimable balance record for a specific claimant account. */
export interface ClaimableBalance {
  id: string;
  asset: ClaimableAsset;
  /** Exact amount in stroops (1 XLM = 10_000_000 stroops). */
  amountStroops: bigint;
  /** Exact decimal string derived from `amountStroops`. */
  amount: string;
  sponsor: string | null;
  lastModifiedLedger: number;
  lastModifiedTime: string | null;
  predicate: ClaimPredicate;
}

/** Result of evaluating a predicate at a specific instant. */
export type PredicateReadiness =
  | {
      status: "claimable-now";
      /** Earliest known expiry timestamp (ms), if bounded. */
      expiresAtMs: number | null;
    }
  | {
      status: "not-yet";
      /** Earliest timestamp (ms) when the predicate may become claimable, if derivable. */
      earliestAtMs: number | null;
    }
  | { status: "expired" }
  | {
      status: "indeterminate";
      reason: "relative-time" | "depth-exceeded" | "complex" | "unknown";
    };

/** Minimal shape of a Horizon predicate JSON object. */
export interface RawHorizonPredicate {
  unconditional?: boolean;
  abs_before?: string;
  abs_before_epoch?: string;
  rel_before?: string;
  and?: RawHorizonPredicate[];
  or?: RawHorizonPredicate[];
  not?: RawHorizonPredicate;
}

/** Minimal shape of a Horizon claimable balance record. */
export interface RawHorizonClaimableBalance {
  id: string;
  paging_token?: string;
  asset: string;
  amount: string;
  sponsor?: string;
  last_modified_ledger: number;
  last_modified_time?: string;
  claimants: Array<{
    destination: string;
    predicate: RawHorizonPredicate;
  }>;
}

/** One page of claimable balances with an optional cursor for the next page. */
export interface ClaimableBalancesPage {
  items: ClaimableBalance[];
  nextCursor: string | null;
}

/**
 * Parse a Stellar decimal amount string (up to 7 decimal places) into exact
 * BigInt stroops without floating-point arithmetic.
 */
export function parseAmountToStroops(amount: string): bigint {
  const trimmed = amount.trim();
  if (!/^\d+(\.\d{1,7})?$/.test(trimmed)) {
    throw new Error(`Invalid Stellar amount: "${amount}"`);
  }
  const [whole, frac = ""] = trimmed.split(".");
  const paddedFrac = (frac + "0".repeat(STROOPS_DECIMALS)).slice(0, STROOPS_DECIMALS);
  return BigInt(whole) * STROOPS_SCALE + BigInt(paddedFrac);
}

/**
 * Format exact BigInt stroops into a clean decimal string (trimming trailing
 * fractional zeros while preserving full 7-decimal precision when needed).
 */
export function formatStroops(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / STROOPS_SCALE;
  const frac = (abs % STROOPS_SCALE).toString().padStart(STROOPS_DECIMALS, "0");
  const trimmedFrac = frac.replace(/0+$/, "");
  const sign = negative ? "-" : "";
  return trimmedFrac.length > 0 ? `${sign}${whole}.${trimmedFrac}` : `${sign}${whole}`;
}

/** Parse Horizon's `"native"` or `"CODE:ISSUER"` asset string. */
export function parseClaimableAsset(raw: string): ClaimableAsset {
  if (raw === "native") {
    return { code: "native", issuer: null, isNative: true };
  }
  const sep = raw.indexOf(":");
  if (sep <= 0 || sep === raw.length - 1) {
    return { code: raw, issuer: null, isNative: false };
  }
  return {
    code: raw.slice(0, sep),
    issuer: raw.slice(sep + 1),
    isNative: false,
  };
}

/**
 * Decode a raw Horizon predicate JSON object into a typed, depth-capped
 * {@link ClaimPredicate}.
 */
export function decodePredicate(
  raw: RawHorizonPredicate | null | undefined,
  depth = 0,
  maxDepth = MAX_PREDICATE_DEPTH
): ClaimPredicate {
  if (!raw || typeof raw !== "object") {
    return { kind: "unknown" };
  }
  if (depth > maxDepth) {
    return { kind: "depth_exceeded" };
  }

  if (raw.unconditional === true) {
    return { kind: "unconditional" };
  }

  if (typeof raw.abs_before_epoch === "string" && /^-?\d+$/.test(raw.abs_before_epoch)) {
    const epochSec = Number(raw.abs_before_epoch);
    if (Number.isSafeInteger(epochSec)) {
      const epochMs = epochSec * 1000;
      const iso =
        typeof raw.abs_before === "string" && raw.abs_before.length > 0
          ? raw.abs_before
          : new Date(epochMs).toISOString();
      return { kind: "abs_before", epochMs, iso };
    }
  }

  if (typeof raw.abs_before === "string" && raw.abs_before.length > 0) {
    const parsed = Date.parse(raw.abs_before);
    if (!Number.isNaN(parsed)) {
      return { kind: "abs_before", epochMs: parsed, iso: raw.abs_before };
    }
    return { kind: "unknown" };
  }

  if (typeof raw.rel_before === "string" && /^\d+$/.test(raw.rel_before)) {
    return { kind: "rel_before", seconds: BigInt(raw.rel_before) };
  }

  if (Array.isArray(raw.and) && raw.and.length === 2) {
    return {
      kind: "and",
      left: decodePredicate(raw.and[0], depth + 1, maxDepth),
      right: decodePredicate(raw.and[1], depth + 1, maxDepth),
    };
  }

  if (Array.isArray(raw.or) && raw.or.length === 2) {
    return {
      kind: "or",
      left: decodePredicate(raw.or[0], depth + 1, maxDepth),
      right: decodePredicate(raw.or[1], depth + 1, maxDepth),
    };
  }

  if (raw.not && typeof raw.not === "object") {
    return {
      kind: "not",
      inner: decodePredicate(raw.not, depth + 1, maxDepth),
    };
  }

  return { kind: "unknown" };
}

/**
 * Internal interval representation for exact boolean algebra over time.
 *
 * A time-only predicate defines a union of half-open intervals `[start, end)`
 * over `(-Infinity, +Infinity)`:
 * - `unconditional`  => `[[-Inf, +Inf)]`
 * - `abs_before(T)`  => `[[-Inf, T)]`
 * - `not(A)`         => complement of `A`
 * - `and(A, B)`      => intersection of `A` and `B`
 * - `or(A, B)`       => union of `A` and `B`
 *
 * When a subtree is indeterminate (e.g. `rel_before`, `depth_exceeded`,
 * `unknown`), we propagate it conservatively and only short-circuit when
 * boolean logic guarantees the outcome (`false AND ? === false`,
 * `true OR ? === true`).
 */
type Interval = readonly [start: number, end: number];

type IntervalEval =
  | { exact: true; intervals: Interval[] }
  | {
      exact: false;
      reason: "relative-time" | "depth-exceeded" | "complex" | "unknown";
      /** Guaranteed-true intervals (from `or` with an exact branch). */
      guaranteedTrue?: Interval[];
    };

function normalizeIntervals(intervals: Interval[]): Interval[] {
  const valid = intervals.filter(([s, e]) => s < e);
  if (valid.length <= 1) return valid;
  valid.sort((a, b) => a[0] - b[0]);
  const merged: Interval[] = [valid[0]];
  for (let i = 1; i < valid.length; i += 1) {
    const [s, e] = valid[i];
    const last = merged[merged.length - 1];
    if (s <= last[1]) {
      merged[merged.length - 1] = [last[0], Math.max(last[1], e)];
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

function complementIntervals(intervals: Interval[]): Interval[] {
  const norm = normalizeIntervals(intervals);
  if (norm.length === 0) return [[-Infinity, Infinity]];
  const result: Interval[] = [];
  let cursor = -Infinity;
  for (const [s, e] of norm) {
    if (cursor < s) result.push([cursor, s]);
    cursor = e;
  }
  if (cursor < Infinity) result.push([cursor, Infinity]);
  return result;
}

function intersectIntervals(a: Interval[], b: Interval[]): Interval[] {
  const result: Interval[] = [];
  for (const [s1, e1] of a) {
    for (const [s2, e2] of b) {
      const s = Math.max(s1, s2);
      const e = Math.min(e1, e2);
      if (s < e) result.push([s, e]);
    }
  }
  return normalizeIntervals(result);
}

function unionIntervals(a: Interval[], b: Interval[]): Interval[] {
  return normalizeIntervals([...a, ...b]);
}

function evalToIntervals(predicate: ClaimPredicate): IntervalEval {
  switch (predicate.kind) {
    case "unconditional":
      return { exact: true, intervals: [[-Infinity, Infinity]] };

    case "abs_before":
      return { exact: true, intervals: [[-Infinity, predicate.epochMs]] };

    case "rel_before":
      return { exact: false, reason: "relative-time" };

    case "depth_exceeded":
      return { exact: false, reason: "depth-exceeded" };

    case "unknown":
      return { exact: false, reason: "unknown" };

    case "not": {
      const inner = evalToIntervals(predicate.inner);
      if (inner.exact) {
        return { exact: true, intervals: complementIntervals(inner.intervals) };
      }
      return { exact: false, reason: inner.reason };
    }

    case "and": {
      const left = evalToIntervals(predicate.left);
      const right = evalToIntervals(predicate.right);
      if (left.exact && right.exact) {
        return {
          exact: true,
          intervals: intersectIntervals(left.intervals, right.intervals),
        };
      }
      // If either side is identically empty (never true), AND is identically empty.
      if (left.exact && left.intervals.length === 0) {
        return { exact: true, intervals: [] };
      }
      if (right.exact && right.intervals.length === 0) {
        return { exact: true, intervals: [] };
      }
      const reason = !left.exact ? left.reason : !right.exact ? right.reason : "complex";
      return { exact: false, reason };
    }

    case "or": {
      const left = evalToIntervals(predicate.left);
      const right = evalToIntervals(predicate.right);
      if (left.exact && right.exact) {
        return {
          exact: true,
          intervals: unionIntervals(left.intervals, right.intervals),
        };
      }
      // If either side is always true, OR is always true.
      if (
        left.exact &&
        left.intervals.length === 1 &&
        left.intervals[0][0] === -Infinity &&
        left.intervals[0][1] === Infinity
      ) {
        return { exact: true, intervals: [[-Infinity, Infinity]] };
      }
      if (
        right.exact &&
        right.intervals.length === 1 &&
        right.intervals[0][0] === -Infinity &&
        right.intervals[0][1] === Infinity
      ) {
        return { exact: true, intervals: [[-Infinity, Infinity]] };
      }
      // Preserve any exact branch as guaranteed-true so `or(claimable-now, indeterminate)`
      // can still evaluate to `claimable-now`.
      const guaranteedTrue = unionIntervals(
        left.exact ? left.intervals : (left.guaranteedTrue ?? []),
        right.exact ? right.intervals : (right.guaranteedTrue ?? [])
      );
      const reason = !left.exact ? left.reason : !right.exact ? right.reason : "complex";
      return {
        exact: false,
        reason,
        guaranteedTrue: guaranteedTrue.length > 0 ? guaranteedTrue : undefined,
      };
    }
  }
}

/**
 * Pure readiness evaluator for a decoded {@link ClaimPredicate} at `nowMs`.
 *
 * - Never guesses on indeterminate predicates (relative time, depth-capped,
 *   or unknown).
 * - Handles exact boundary instants (`abs_before(T)` is expired at `nowMs === T`,
 *   `not(abs_before(T))` is claimable at `nowMs === T`).
 * - Short-circuits `and(expired, indeterminate)` to `expired` and
 *   `or(claimable-now, indeterminate)` to `claimable-now`.
 */
export function evaluatePredicate(
  predicate: ClaimPredicate,
  nowMs: number
): PredicateReadiness {
  const evaluated = evalToIntervals(predicate);

  if (evaluated.exact) {
    // Check if `nowMs` falls inside any `[start, end)` interval.
    for (const [start, end] of evaluated.intervals) {
      if (nowMs >= start && nowMs < end) {
        return {
          status: "claimable-now",
          expiresAtMs: Number.isFinite(end) ? end : null,
        };
      }
    }
    // Otherwise check if any interval starts strictly in the future.
    const next = evaluated.intervals.find(([start]) => start > nowMs);
    if (next) {
      return {
        status: "not-yet",
        earliestAtMs: Number.isFinite(next[0]) ? next[0] : null,
      };
    }
    return { status: "expired" };
  }

  // Indeterminate: check whether an exact branch in an `or` already guarantees
  // claimability right now.
  if (evaluated.guaranteedTrue) {
    for (const [start, end] of evaluated.guaranteedTrue) {
      if (nowMs >= start && nowMs < end) {
        return {
          status: "claimable-now",
          // The indeterminate branch could keep it claimable longer, so we do
          // not claim a hard expiry unless bounded.
          expiresAtMs: null,
        };
      }
    }
  }

  // For `and(exact, indeterminate)`, if the exact branch is already permanently
  // expired at `nowMs`, the entire `and` is expired.
  if (predicate.kind === "and") {
    const leftRes = evaluatePredicate(predicate.left, nowMs);
    if (leftRes.status === "expired") return { status: "expired" };
    const rightRes = evaluatePredicate(predicate.right, nowMs);
    if (rightRes.status === "expired") return { status: "expired" };
  }

  return { status: "indeterminate", reason: evaluated.reason };
}

/** Format an epoch timestamp (ms) into a concise UTC string like `2027-01-01 00:00 UTC`. */
export function formatUtcTimestamp(epochMs: number): string {
  const d = new Date(epochMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  if (hh === "00" && min === "00" && d.getUTCSeconds() === 0) {
    return `${yyyy}-${mm}-${dd}`;
  }
  return `${yyyy}-${mm}-${dd} ${hh}:${min} UTC`;
}

/** Format a relative duration in seconds into a human-readable string. */
function formatRelativeSeconds(seconds: bigint): string {
  if (seconds < 60n) return `${seconds}s`;
  const mins = seconds / 60n;
  if (mins < 60n) return `${mins}m`;
  const hours = mins / 60n;
  if (hours < 24n) return `${hours}h`;
  const days = hours / 24n;
  return `${days}d`;
}

/**
 * Turn a decoded {@link ClaimPredicate} into a plain-language condition string
 * suitable for the UI.
 */
export function describePredicate(predicate: ClaimPredicate): string {
  switch (predicate.kind) {
    case "unconditional":
      return "Unconditional — claimable anytime";

    case "abs_before":
      return `Expires ${formatUtcTimestamp(predicate.epochMs)}`;

    case "rel_before":
      return `Relative time (${formatRelativeSeconds(predicate.seconds)} from creation — cannot be resolved client-side)`;

    case "depth_exceeded":
      return "Complex condition (nesting depth exceeded)";

    case "unknown":
      return "Unrecognised condition";

    case "not": {
      if (predicate.inner.kind === "abs_before") {
        return `Claimable after ${formatUtcTimestamp(predicate.inner.epochMs)}`;
      }
      if (predicate.inner.kind === "rel_before") {
        return `Claimable after ${formatRelativeSeconds(predicate.inner.seconds)} from creation (cannot be resolved client-side)`;
      }
      if (predicate.inner.kind === "unconditional") {
        return "Never claimable";
      }
      if (predicate.inner.kind === "depth_exceeded") {
        return "Complex condition (nesting depth exceeded)";
      }
      return `Not (${describePredicate(predicate.inner)})`;
    }

    case "and": {
      // Common Stellar escrow/vesting pattern: not(abs_before(T1)) AND abs_before(T2)
      if (
        predicate.left.kind === "not" &&
        predicate.left.inner.kind === "abs_before" &&
        predicate.right.kind === "abs_before"
      ) {
        return `Claimable after ${formatUtcTimestamp(predicate.left.inner.epochMs)}, expires ${formatUtcTimestamp(predicate.right.epochMs)}`;
      }
      if (
        predicate.left.kind === "abs_before" &&
        predicate.right.kind === "not" &&
        predicate.right.inner.kind === "abs_before"
      ) {
        return `Claimable after ${formatUtcTimestamp(predicate.right.inner.epochMs)}, expires ${formatUtcTimestamp(predicate.left.epochMs)}`;
      }
      return `${describePredicate(predicate.left)} AND ${describePredicate(predicate.right)}`;
    }

    case "or":
      return `${describePredicate(predicate.left)} OR ${describePredicate(predicate.right)}`;
  }
}

/**
 * Format a positive countdown between `nowMs` and `targetMs`, or null if
 * `targetMs <= nowMs`.
 */
export function formatCountdown(targetMs: number, nowMs: number): string | null {
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0 || !Number.isFinite(diffMs)) return null;

  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 1) return "< 1m";

  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return `${minutes}m`;
}

/**
 * Normalise a raw Horizon claimable balance record for a specific claimant.
 * Returns null if `accountId` is not listed among the record's claimants.
 */
export function normalizeClaimableBalance(
  raw: RawHorizonClaimableBalance,
  accountId: string
): ClaimableBalance | null {
  const claimant = raw.claimants.find((c) => c.destination === accountId);
  if (!claimant) return null;

  const amountStroops = parseAmountToStroops(raw.amount);
  return {
    id: raw.id,
    asset: parseClaimableAsset(raw.asset),
    amountStroops,
    amount: formatStroops(amountStroops),
    sponsor: raw.sponsor ?? null,
    lastModifiedLedger: raw.last_modified_ledger,
    lastModifiedTime: raw.last_modified_time ?? null,
    predicate: decodePredicate(claimant.predicate),
  };
}

/**
 * Fetch one page of claimable balances where `accountId` is a claimant from
 * Horizon, with cursor-based pagination. Uses the shared timeout and
 * read-retry policies.
 */
export async function fetchClaimableBalancesPage(
  accountId: string,
  cursor?: string,
  limit: number = CLAIMABLE_BALANCES_LIMIT
): Promise<ClaimableBalancesPage> {
  const page = await withReadRetry(() => {
    let builder = horizon.claimableBalances().claimant(accountId).limit(limit);
    if (cursor) {
      builder = builder.cursor(cursor);
    }
    return withTimeout(builder.call());
  });

  const records = (page.records ?? []) as unknown as RawHorizonClaimableBalance[];
  const items: ClaimableBalance[] = [];
  for (const record of records) {
    const item = normalizeClaimableBalance(record, accountId);
    if (item) items.push(item);
  }
  const lastRecord = records[records.length - 1];
  const nextCursor =
    records.length >= limit && lastRecord?.paging_token ? lastRecord.paging_token : null;

  return { items, nextCursor };
}

/**
 * Fetch the first page of claimable balances where `accountId` is a claimant.
 */
export async function fetchClaimableBalances(
  accountId: string,
  limit: number = CLAIMABLE_BALANCES_LIMIT
): Promise<ClaimableBalance[]> {
  const page = await fetchClaimableBalancesPage(accountId, undefined, limit);
  return page.items;
}
