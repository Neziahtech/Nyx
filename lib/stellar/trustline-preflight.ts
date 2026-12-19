import { BASE_FEE } from "@stellar/stellar-sdk";

import { type Balance, type ReserveInfo } from "./account";
import { ESTIMATED_BASE_RESERVE_STROOPS } from "./reserves";
import {
  isValidAssetCode,
  isValidIssuer,
  stroopsToAmount,
  toStroops,
} from "./validation";

/**
 * Read-only preflight simulator for adding a Stellar trustline.
 *
 * Operates purely on already-loaded account data (balances, reserve info,
 * public key) with exact BigInt stroop arithmetic and zero network calls.
 * Does not check whether the issuer account exists on-chain.
 */

/** Documented fallback base fee in stroops (0.00001 XLM) when fee estimate is unavailable. */
export const FALLBACK_BASE_FEE_STROOPS = String(BASE_FEE || "100");

/** Reserve delta for one new trustline sub-entry, as a decimal XLM string. */
export const TRUSTLINE_RESERVE_XLM = stroopsToAmount(ESTIMATED_BASE_RESERVE_STROOPS);

/** Age in milliseconds after which loaded account data is labelled stale. */
export const STALE_ACCOUNT_MS = 60_000;

/** One-sentence explanation of the reserve refund rule on removal. */
export const RESERVE_REFUND_COPY =
  "Removing a trustline refunds its 0.5 XLM reserve once its balance is zero.";

/**
 * Verdict kind for a proposed trustline addition.
 * - `incomplete`: code or issuer is empty or syntactically invalid (no preflight verdict yet)
 * - `unfunded`: account does not exist on-chain yet; show fund-first guidance instead of reserve math
 * - `duplicate`: account already trusts this exact (case-sensitive code, issuer) pair
 * - `self-issuer`: proposed issuer is the connected account itself
 * - `insufficient`: spendable XLM is strictly less than 0.5 XLM reserve + fee
 * - `ok`: all local checks pass
 */
export type PreflightVerdictKind =
  "incomplete" | "unfunded" | "duplicate" | "self-issuer" | "insufficient" | "ok";

/** Severity controls submit gating: only `"block"` prevents submission. */
export type PreflightSeverity = "none" | "ok" | "warning" | "block";

export type PreflightWarningCode =
  "unfunded-account" | "zero-balance-trustline" | "fee-estimated" | "stale-account-data";

export interface PreflightWarning {
  code: PreflightWarningCode;
  message: string;
}

export interface TrustlinePreflightInput {
  /** Connected account public key (G-address). */
  ownPublicKey: string;
  /** Loaded balances from `getBalances(account)`. */
  balances: readonly Balance[];
  /** Loaded reserve info from `getReserveInfo(account)`, or null when unfunded/unloaded. */
  reserve: ReserveInfo | null;
  /** True when Horizon reported 404 (account not funded yet). */
  notFunded?: boolean;
  /** Proposed asset code from user input. */
  assetCode: string;
  /** Proposed issuer G-address from user input. */
  assetIssuer: string;
  /**
   * Estimated network base fee in stroops (e.g. `"100"`).
   * When omitted, null, empty, or invalid, `FALLBACK_BASE_FEE_STROOPS` is used
   * and `feeEstimated` is set to `true`.
   */
  baseFeeStroops?: string | null;
  /** Timestamp (ms since epoch) when account data was last fetched, or null if unknown/failed. */
  fetchedAt?: number | null;
  /** Clock override for staleness checks (defaults to `Date.now()`). */
  nowMs?: number;
}

export interface ReserveMath {
  /** Current spendable XLM before adding the trustline (total XLM minus current reserves, floored at 0). */
  spendableBeforeXlm: string;
  /** Additional reserve locked by the new trustline (0.5 XLM). */
  reserveDeltaXlm: string;
  /** Transaction fee in XLM. */
  feeXlm: string;
  /** Total XLM required (reserveDelta + fee). */
  totalRequiredXlm: string;
  /** Spendable XLM remaining after adding the trustline, or null if insufficient. */
  spendableAfterXlm: string | null;
  /** Shortfall in XLM when spendable < required, or null if sufficient. */
  shortfallXlm: string | null;
  /** True when the fallback base fee was used because no live fee estimate was provided. */
  feeEstimated: boolean;
}

export interface TrustlinePreflightResult {
  verdict: PreflightVerdictKind;
  severity: PreflightSeverity;
  /** True when the form should allow submission (only hard verdicts block). */
  canSubmit: boolean;
  /** Short headline describing the verdict. */
  title: string;
  /** Plain-language explanation of the verdict. */
  message: string;
  /** Reserve math breakdown; null when unfunded or incomplete. */
  math: ReserveMath | null;
  /** Non-blocking warnings (e.g. zero-balance existing trustlines, estimated fee, stale data). */
  warnings: PreflightWarning[];
  /** True when `fetchedAt` is missing or older than `STALE_ACCOUNT_MS`. */
  isStale: boolean;
  /** One-sentence reserve refund guidance. */
  refundCopy: string;
}

/** Parse a stroop string (positive integer) or fall back to `FALLBACK_BASE_FEE_STROOPS`. */
function resolveFeeStroops(baseFeeStroops?: string | null): {
  stroops: bigint;
  estimated: boolean;
} {
  if (typeof baseFeeStroops === "string" && /^\d+$/.test(baseFeeStroops.trim())) {
    const parsed = BigInt(baseFeeStroops.trim());
    if (parsed > 0n) {
      return { stroops: parsed, estimated: false };
    }
  }
  return { stroops: BigInt(FALLBACK_BASE_FEE_STROOPS), estimated: true };
}

/** Check whether a balance string represents zero using exact stroop conversion. */
function isZeroBalance(total: string): boolean {
  try {
    return toStroops(total) === 0n;
  } catch {
    return total === "0" || Number(total) === 0;
  }
}

/** Determine whether loaded account data is stale. */
export function isAccountDataStale(
  fetchedAt?: number | null,
  nowMs: number = Date.now()
): boolean {
  if (fetchedAt == null || !Number.isFinite(fetchedAt)) return true;
  return nowMs - fetchedAt > STALE_ACCOUNT_MS;
}

/**
 * Simulate adding a trustline against already-loaded account state.
 * Pure function: performs no network calls and never throws on valid inputs.
 */
export function simulateTrustlinePreflight(
  input: TrustlinePreflightInput
): TrustlinePreflightResult {
  const {
    ownPublicKey,
    balances,
    reserve,
    notFunded = false,
    assetCode,
    assetIssuer,
    baseFeeStroops,
    fetchedAt,
    nowMs = Date.now(),
  } = input;

  const trimmedCode = assetCode.trim();
  const trimmedIssuer = assetIssuer.trim();
  const warnings: PreflightWarning[] = [];

  // Unfunded account: show fund-first guidance instead of reserve math.
  if (notFunded || !reserve) {
    warnings.push({
      code: "unfunded-account",
      message:
        "Fund this account with XLM first before adding trustlines. On testnet, you can use Friendbot.",
    });
    return {
      verdict: "unfunded",
      severity: "warning",
      canSubmit: true,
      title: "Account not funded yet",
      message:
        "This account does not exist on the network yet. Fund it with XLM first before adding a trustline.",
      math: null,
      warnings,
      isStale: false,
      refundCopy: RESERVE_REFUND_COPY,
    };
  }

  const stale = isAccountDataStale(fetchedAt, nowMs);
  if (stale) {
    warnings.push({
      code: "stale-account-data",
      message:
        "Account balances may be stale. Refresh your account to confirm current reserves.",
    });
  }

  const zeroBalanceTrustlines = balances.filter(
    (b) => b.assetCode !== "native" && isZeroBalance(b.total)
  );
  if (zeroBalanceTrustlines.length > 0) {
    const count = zeroBalanceTrustlines.length;
    warnings.push({
      code: "zero-balance-trustline",
      message:
        count === 1
          ? `You have 1 existing trustline with a zero balance (${zeroBalanceTrustlines[0].assetCode}) that can be removed to free 0.5 XLM.`
          : `You have ${count} existing trustlines with a zero balance that can be removed to free 0.5 XLM each.`,
    });
  }

  // If code or issuer is not yet syntactically valid, stay quiet on asset-specific checks.
  if (!isValidAssetCode(trimmedCode) || !isValidIssuer(trimmedIssuer)) {
    return {
      verdict: "incomplete",
      severity: "none",
      canSubmit: true,
      title: "Enter an asset code and issuer",
      message:
        "Enter a valid asset code (1–12 characters) and issuer address to preview reserve impact.",
      math: null,
      warnings,
      isStale: stale,
      refundCopy: RESERVE_REFUND_COPY,
    };
  }

  // Exact BigInt stroop reserve math using loaded ReserveInfo (which already
  // includes offers, signers, and existing trustlines in subentryCount).
  const nativeBalance = balances.find((b) => b.assetCode === "native");
  const nativeStroops = nativeBalance ? toStroops(nativeBalance.total) : 0n;
  const reservedStroops = toStroops(reserve.totalReserved);
  const spendableBeforeStroops =
    nativeStroops > reservedStroops ? nativeStroops - reservedStroops : 0n;

  const reserveDeltaStroops = toStroops(reserve.perEntryReserveXlm);
  const { stroops: feeStroops, estimated: feeEstimated } =
    resolveFeeStroops(baseFeeStroops);

  if (feeEstimated) {
    warnings.push({
      code: "fee-estimated",
      message: `Network fee estimate unavailable; using estimated base fee (${stroopsToAmount(feeStroops)} XLM).`,
    });
  }

  const totalRequiredStroops = reserveDeltaStroops + feeStroops;
  const sufficient = spendableBeforeStroops >= totalRequiredStroops;
  const spendableAfterStroops = sufficient
    ? spendableBeforeStroops - totalRequiredStroops
    : null;
  const shortfallStroops = sufficient
    ? null
    : totalRequiredStroops - spendableBeforeStroops;

  const math: ReserveMath = {
    spendableBeforeXlm: stroopsToAmount(spendableBeforeStroops),
    reserveDeltaXlm: stroopsToAmount(reserveDeltaStroops),
    feeXlm: stroopsToAmount(feeStroops),
    totalRequiredXlm: stroopsToAmount(totalRequiredStroops),
    spendableAfterXlm:
      spendableAfterStroops !== null ? stroopsToAmount(spendableAfterStroops) : null,
    shortfallXlm: shortfallStroops !== null ? stroopsToAmount(shortfallStroops) : null,
    feeEstimated,
  };

  // 1. Self-issuer check: Stellar rejects trusting your own issued asset (op_self_not_allowed).
  if (trimmedIssuer === ownPublicKey.trim()) {
    return {
      verdict: "self-issuer",
      severity: "block",
      canSubmit: false,
      title: "Issuer is your own account",
      message:
        "You cannot add a trustline for an asset issued by your own account. Issuers hold their own assets without a trustline.",
      math,
      warnings,
      isStale: stale,
      refundCopy: RESERVE_REFUND_COPY,
    };
  }

  // 2. Duplicate check: case-sensitive on asset code and exact on issuer.
  const duplicate = balances.find(
    (b) =>
      b.assetCode !== "native" &&
      b.assetCode === trimmedCode &&
      b.assetIssuer === trimmedIssuer
  );
  if (duplicate) {
    return {
      verdict: "duplicate",
      severity: "block",
      canSubmit: false,
      title: "Already trusted",
      message: `Your account already has a trustline for ${trimmedCode} from this issuer (balance: ${duplicate.total}).`,
      math,
      warnings,
      isStale: stale,
      refundCopy: RESERVE_REFUND_COPY,
    };
  }

  // 3. Insufficient spendable XLM for 0.5 XLM reserve + fee (exact stroop boundary).
  if (!sufficient) {
    return {
      verdict: "insufficient",
      severity: "block",
      canSubmit: false,
      title: "Insufficient spendable XLM",
      message: `Adding this trustline requires ${math.totalRequiredXlm} XLM (${math.reserveDeltaXlm} XLM reserve + ${math.feeXlm} XLM${feeEstimated ? " estimated" : ""} fee), but only ${math.spendableBeforeXlm} XLM is spendable (short by ${math.shortfallXlm} XLM).`,
      math,
      warnings,
      isStale: stale,
      refundCopy: RESERVE_REFUND_COPY,
    };
  }

  // 4. All local checks pass. Note: we intentionally do not claim the issuer exists on-chain.
  return {
    verdict: "ok",
    severity: "ok",
    canSubmit: true,
    title: "Ready to add trustline",
    message: `Locks ${math.reserveDeltaXlm} XLM reserve plus ${math.feeXlm} XLM${feeEstimated ? " estimated" : ""} fee. Spendable balance after: ${math.spendableAfterXlm} XLM.`,
    math,
    warnings,
    isStale: stale,
    refundCopy: RESERVE_REFUND_COPY,
  };
}
