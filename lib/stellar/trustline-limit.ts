import { toStroops, stroopsToAmount } from "./validation";

/**
 * Custom trustline limit helpers (issue #114).
 *
 * Pure, UI-free: parse a user-entered limit (decimal string, at most 7
 * decimal places) into stroop-scale BigInt, reject invalid values with
 * specific messages, distinguish the "unlimited" sentinel (int64-max
 * stroops) from an explicitly huge limit, and compare a proposed limit
 * against a current balance so lowering below the balance warns instead
 * of silently proceeding.
 *
 * No float arithmetic is used anywhere in this module.
 */

/** Stellar's maximum trustline limit in stroops (int64 max). */
export const MAX_INT64_STROOPS = 9_223_372_036_854_775_807n;

/** The unlimited limit expressed as a decimal amount string. */
export const UNLIMITED_LIMIT = "922337203685.4775807";

const LIMIT_PATTERN = /^\d+(\.\d{1,7})?$/;

function stroopsFor(value: string): bigint {
  // toStroops is exact (BigInt). Guard against absurdly long input first so
  // a huge digit string can never make the parser do excessive work.
  if (value.length > 40) {
    throw new Error(
      "Trustline limit cannot exceed 922337203685.4775807 (int64 max stroops)."
    );
  }
  return toStroops(value);
}

/**
 * Parse a user-entered trustline limit into stroop-scale BigInt.
 *
 * - Empty / "unlimited" (case-insensitive) -> the unlimited sentinel.
 * - Otherwise a positive decimal with at most 7 decimal places.
 * - Rejects 0, negatives, 8+ decimal places, and values above int64 max.
 *
 * Throws an Error with a specific message on invalid input.
 */
export function parseTrustlineLimit(input: string): bigint {
  const value = String(input ?? "").trim();
  if (value === "") return MAX_INT64_STROOPS;
  if (/^unlimited$/i.test(value) || /^max$/i.test(value)) {
    return MAX_INT64_STROOPS;
  }
  if (value.startsWith("-")) {
    throw new Error("Trustline limit cannot be negative.");
  }
  if (!LIMIT_PATTERN.test(value)) {
    if (/\.\d{8,}/.test(value)) {
      throw new Error("Trustline limit must have at most 7 decimal places.");
    }
    throw new Error(
      "Trustline limit must be a positive decimal with at most 7 decimal places."
    );
  }
  let stroops: bigint;
  try {
    stroops = stroopsFor(value);
  } catch {
    throw new Error(
      "Trustline limit cannot exceed 922337203685.4775807 (int64 max stroops)."
    );
  }
  if (stroops === 0n) {
    throw new Error("Trustline limit must be greater than zero.");
  }
  if (stroops > MAX_INT64_STROOPS) {
    throw new Error(
      "Trustline limit cannot exceed 922337203685.4775807 (int64 max stroops)."
    );
  }
  return stroops;
}

/**
 * Validate a user-entered trustline limit.
 *
 * @returns null when valid (empty means Unlimited), otherwise an error message.
 */
export function validateTrustlineLimit(input: string): string | null {
  const value = String(input ?? "").trim();
  if (value === "") return null;
  if (/^unlimited$/i.test(value) || /^max$/i.test(value)) return null;
  try {
    parseTrustlineLimit(value);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * Boolean validity check for a user-entered trustline limit.
 */
export function isValidTrustlineLimit(input: string): boolean {
  return validateTrustlineLimit(input) === null;
}

/**
 * Is this limit the "unlimited" sentinel (int64-max stroops)?
 */
export function isUnlimitedTrustlineLimit(
  input: string | bigint | null | undefined
): boolean {
  if (input === null || input === undefined) return true;
  if (typeof input === "bigint") return input === MAX_INT64_STROOPS;
  const value = String(input).trim();
  if (value === "") return true;
  if (/^unlimited$/i.test(value) || /^max$/i.test(value)) return true;
  try {
    return parseTrustlineLimit(value) === MAX_INT64_STROOPS;
  } catch {
    return false;
  }
}

/**
 * Compare a proposed trustline limit against a current balance.
 *
 * @returns -1 if limit < balance, 0 if equal, 1 if limit > balance
 *          (unlimited always counts as greater).
 */
export function compareTrustlineLimitToBalance(
  limit: string | bigint,
  balance: string
): number {
  const limitStroops =
    typeof limit === "bigint" ? limit : parseTrustlineLimit(String(limit));
  const balanceStroops = toStroops(balance === "" ? "0" : balance.trim());
  if (limitStroops === MAX_INT64_STROOPS) return 1;
  if (limitStroops < balanceStroops) return -1;
  if (limitStroops > balanceStroops) return 1;
  return 0;
}

/**
 * Warn when a proposed (explicit) limit is below the current balance.
 *
 * Returns null when there is no warning (unlimited, or limit >= balance).
 */
export function trustlineLimitBalanceWarning(
  limit: string | bigint,
  balance: string
): string | null {
  if (isUnlimitedTrustlineLimit(limit)) return null;
  const cmp = compareTrustlineLimitToBalance(limit, balance);
  if (cmp >= 0) return null;
  const limitText =
    typeof limit === "bigint" ? stroopsToAmount(limit) : String(limit).trim();
  const balanceText = balance.trim() === "" ? "0" : balance.trim();
  return (
    `Warning: the new limit (${limitText}) is below the current balance ` +
    `(${balanceText}). Lowering a trustline below its balance may be ` +
    `rejected by the network. Buying liabilities are not considered here.`
  );
}

/**
 * Review copy for a proposed trustline limit.
 */
export function trustlineLimitReviewCopy(
  limit: string | bigint | null | undefined,
  balance?: string
): string {
  if (isUnlimitedTrustlineLimit(limit)) {
    return "Limit: Unlimited. Raising it later costs a transaction fee but no extra reserve.";
  }
  const limitText =
    typeof limit === "bigint" ? stroopsToAmount(limit) : String(limit ?? "").trim();
  if (balance !== undefined && balance !== null && balance !== "") {
    const cmp = compareTrustlineLimitToBalance(limit as string | bigint, balance);
    if (cmp === 0) {
      return `Limit: ${limitText} (equal to current balance). Raising it later costs a transaction fee but no extra reserve.`;
    }
    if (cmp < 0) {
      return `Limit: ${limitText} (below current balance). Raising it later costs a transaction fee but no extra reserve.`;
    }
  }
  return `Limit: ${limitText}. Raising it later costs a transaction fee but no extra reserve.`;
}
