import { isValidContractId } from "../stellar/validation";
import { isValidFunctionName } from "./args";

/**
 * Recent contract calls + deep links for the simulation UI.
 *
 * Storage is local-only and deliberately minimal: contract id and function
 * name, never argument values (arguments can contain sensitive material).
 * Everything read back — from localStorage or from a deep link — is
 * re-validated, so a tampered store or a malicious link can at most pre-fill
 * the form; simulation still requires an explicit user action.
 */

export const RECENT_CALLS_STORAGE_KEY = "nyx.contracts.recent.v1";
export const MAX_RECENT_CALLS = 8;

export interface RecentCall {
  contractId: string;
  functionName: string;
  /** Epoch milliseconds of the last simulation of this call. */
  lastUsedAt: number;
}

/** The slice of the Web Storage API this module needs (injectable in tests). */
export interface RecentCallsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): RecentCallsStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function isRecentCall(value: unknown): value is RecentCall {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.contractId === "string" &&
    isValidContractId(record.contractId) &&
    typeof record.functionName === "string" &&
    isValidFunctionName(record.functionName) &&
    typeof record.lastUsedAt === "number" &&
    Number.isFinite(record.lastUsedAt)
  );
}

/**
 * Parse a stored recent-calls blob. Invalid entries are dropped, duplicates
 * collapse to the most recent, and the list is capped — a corrupted or
 * hand-edited store can never break the page.
 */
export function parseRecentCalls(raw: string | null): RecentCall[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const calls: RecentCall[] = [];
  for (const entry of parsed) {
    if (!isRecentCall(entry)) continue;
    const key = `${entry.contractId}:${entry.functionName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    calls.push({
      contractId: entry.contractId.trim(),
      functionName: entry.functionName.trim(),
      lastUsedAt: entry.lastUsedAt,
    });
    if (calls.length >= MAX_RECENT_CALLS) break;
  }
  return calls;
}

/** Load recent calls; returns [] when storage is unavailable. Never throws. */
export function loadRecentCalls(
  storage: RecentCallsStorage | null = defaultStorage()
): RecentCall[] {
  if (!storage) return [];
  try {
    return parseRecentCalls(storage.getItem(RECENT_CALLS_STORAGE_KEY));
  } catch {
    return [];
  }
}

/**
 * Record a simulated call at the front of the list and persist it.
 * Only the contract id and function name are stored — never arguments.
 * Returns the updated list; storage failures are swallowed.
 */
export function recordRecentCall(
  call: { contractId: string; functionName: string },
  storage: RecentCallsStorage | null = defaultStorage(),
  now: number = Date.now()
): RecentCall[] {
  const contractId = call.contractId.trim();
  const functionName = call.functionName.trim();
  if (!isValidContractId(contractId) || !isValidFunctionName(functionName)) {
    return loadRecentCalls(storage);
  }
  const rest = loadRecentCalls(storage).filter(
    (entry) => entry.contractId !== contractId || entry.functionName !== functionName
  );
  const next = [{ contractId, functionName, lastUsedAt: now }, ...rest].slice(
    0,
    MAX_RECENT_CALLS
  );
  try {
    storage?.setItem(RECENT_CALLS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Private mode / quota: recent calls are a convenience, not a requirement.
  }
  return next;
}

/** Forget every recent call. Never throws. */
export function clearRecentCalls(
  storage: RecentCallsStorage | null = defaultStorage()
): void {
  try {
    storage?.removeItem(RECENT_CALLS_STORAGE_KEY);
  } catch {
    // Nothing sensible to do; the list simply stays.
  }
}

export interface ContractDeepLink {
  contractId?: string;
  functionName?: string;
  /** Query params that were present but failed validation (for a notice). */
  invalidParams: string[];
}

/**
 * Parse `?contract=…&fn=…` deep-link params. Valid values pre-fill the form;
 * invalid ones are reported by name and ignored. Nothing here triggers a
 * simulation — that always needs an explicit click.
 */
export function parseContractDeepLink(
  params: URLSearchParams | Record<string, string | string[] | undefined>
): ContractDeepLink {
  const get = (name: string): string | undefined => {
    const value = params instanceof URLSearchParams ? params.get(name) : params[name];
    return Array.isArray(value) ? value[0] : (value ?? undefined);
  };
  const result: ContractDeepLink = { invalidParams: [] };
  const contract = get("contract");
  if (contract !== undefined && contract !== "") {
    if (isValidContractId(contract)) result.contractId = contract.trim();
    else result.invalidParams.push("contract");
  }
  const fn = get("fn");
  if (fn !== undefined && fn !== "") {
    if (isValidFunctionName(fn)) result.functionName = fn.trim();
    else result.invalidParams.push("fn");
  }
  return result;
}

/** Build the shareable deep link for a contract call (no arguments in it). */
export function buildContractDeepLink(contractId: string, functionName: string): string {
  const params = new URLSearchParams();
  if (isValidContractId(contractId)) params.set("contract", contractId.trim());
  if (isValidFunctionName(functionName)) params.set("fn", functionName.trim());
  const query = params.toString();
  return query ? `/contracts?${query}` : "/contracts";
}
