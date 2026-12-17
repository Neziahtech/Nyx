import { stroopsToAmount, toStroops } from "./validation";

/**
 * Read-only trustline limit / liability derivation (issue #53).
 *
 * UI-free: this module turns raw Horizon balance lines into exact,
 * display-ready rows. All amount math is BigInt stroops (1 asset unit =
 * 10,000,000 stroops); no float ever decides a threshold. The only place a
 * plain `number` appears is `utilisationBarBasisPoints`, a clamped visual
 * width hint derived *from* the exact ratio after classification.
 *
 * Protocol semantics encoded here:
 * - Headroom = limit − balance − buying liabilities. Buying liabilities are
 *   amounts the account is already committed to buy through open offers, so
 *   they consume the limit exactly like balance does.
 * - Selling liabilities do NOT consume headroom; they reduce what can be
 *   sent (`spendable = balance − selling liabilities`).
 * - A limit of exactly max-int64 stroops is Stellar's "unlimited" limit.
 * - A limit of zero means the trustline is effectively closed. That is a
 *   state to display, not an error.
 * - `is_authorized: false` with `is_authorized_to_maintain_liabilities:
 *   true` is maintain-liabilities-only (existing offers may be maintained,
 *   normal transacting is not authorised) and is distinct from a fully
 *   unauthorised / frozen trustline (both false).
 * - Native XLM lines and liquidity-pool share lines have no trustline
 *   limit; they are excluded and counted separately so the UI can say
 *   exactly what was left out and why.
 */

/** Max int64 in stroops: Stellar's unlimited trustline limit. */
export const MAX_INT64_STROOPS = 9_223_372_036_854_775_807n;

/** The unlimited limit expressed as a decimal amount string. */
export const UNLIMITED_LIMIT_AMOUNT = "922337203685.4775807";

/** Utilisation at or above this percent is "near limit". */
export const NEAR_LIMIT_PERCENT = 90n;

/**
 * A trustline whose whole limit is at most this many stroops (0.01 asset
 * units) is "dust": 100% of almost nothing must not raise the same alarm
 * as 100% of a real limit, so near/full notices for dust limits are
 * downgraded to info and always carry the exact amounts as context.
 */
export const DUST_LIMIT_STROOPS = 100_000n;

/**
 * One raw Horizon balance line, as found in `account.balances`.
 * Extra Horizon fields are ignored; only the fields below are read.
 */
export interface RawTrustlineBalanceLine {
  /** "native" | "credit_alphanum4" | "credit_alphanum12" | "liquidity_pool". */
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  /** Decimal amount string, at most 7 decimal places. */
  balance: string;
  /** Decimal amount string; present on issued-asset lines. */
  limit?: string;
  buying_liabilities?: string;
  selling_liabilities?: string;
  is_authorized?: boolean;
  is_authorized_to_maintain_liabilities?: boolean;
  liquidity_pool_id?: string;
}

/** What a raw balance line is, for exclusion accounting. */
export type BalanceLineKind = "trustline" | "native" | "liquidity-pool" | "unsupported";

/** Issuer authorisation state of a trustline. */
export type TrustlineAuthorisation =
  "authorized" | "maintain-liabilities-only" | "unauthorized" | "unknown";

/**
 * Primary display state. Precedence: authorisation problems first (they
 * block use regardless of headroom), then closed, over-limit, full,
 * near-limit, unlimited, healthy. The individual boolean flags on the row
 * always carry the full picture even when another state wins precedence.
 */
export type TrustlineStatus =
  | "unauthorized"
  | "maintain-liabilities-only"
  | "closed"
  | "over-limit"
  | "full"
  | "near-limit"
  | "unlimited"
  | "healthy";

export type TrustlineSeverity = "none" | "info" | "warning" | "critical";

export type TrustlineWarningCode =
  | "unauthorized"
  | "maintain-liabilities-only"
  | "closed"
  | "closed-with-balance"
  | "over-limit"
  | "full"
  | "near-limit"
  | "low-headroom"
  | "selling-liabilities-exceed-balance";

export interface TrustlineWarning {
  code: TrustlineWarningCode;
  severity: Exclude<TrustlineSeverity, "none">;
  /** Plain-language explanation, with exact amounts where relevant. */
  message: string;
  /** Read-only suggested next step (never a builder/signing action). */
  suggestedAction: string;
}

/** Exact utilisation ratio: used (balance + buying liabilities) over limit. */
export interface UtilisationRatio {
  usedStroops: bigint;
  limitStroops: bigint;
}

export interface TrustlineLimitRow {
  /** Stable identity: `${assetCode}:${assetIssuer}` (code alone is not identity). */
  key: string;
  assetCode: string;
  assetIssuer: string;
  assetType: string;

  balanceStroops: bigint;
  /** Normalised decimal string (trailing zeros trimmed). */
  balance: string;
  limitStroops: bigint;
  limit: string;
  buyingLiabilitiesStroops: bigint;
  buyingLiabilities: string;
  sellingLiabilitiesStroops: bigint;
  sellingLiabilities: string;

  /** balance + buying liabilities: what counts against the limit. */
  usedStroops: bigint;
  used: string;
  /** limit − balance − buying liabilities. Negative means over the limit. */
  headroomStroops: bigint;
  /** Signed decimal string; negative values keep their minus sign. */
  headroom: string;
  /** balance − selling liabilities: what could be sent right now. */
  spendableStroops: bigint;
  spendable: string;

  /** Null when the limit is zero (division by zero is not 0% or 100%). */
  utilisation: UtilisationRatio | null;
  /**
   * Clamped 0–10000 visual width hint for a bar, floored from the exact
   * ratio. Display only — never use it for threshold decisions.
   */
  utilisationBarBasisPoints: number;

  isUnlimited: boolean;
  isClosed: boolean;
  isDust: boolean;
  isNearLimit: boolean;
  isFull: boolean;
  isOverLimit: boolean;

  authorisation: TrustlineAuthorisation;
  status: TrustlineStatus;
  /** Highest warning severity, or "none". */
  severity: TrustlineSeverity;
  /** True when any warning is warning/critical (dust info notices excluded). */
  hasWarning: boolean;
  warnings: TrustlineWarning[];
}

export interface DeriveTrustlineLimitsOptions {
  /**
   * Optional user-relevant headroom floor: warn when headroom is at least
   * zero but below this amount (and utilisation is below the near-limit
   * threshold, which already warns). A string is a decimal amount
   * ("5" = 5 asset units); a bigint is stroops. Unset by default because
   * no single amount is meaningful for every asset.
   */
  lowHeadroomThreshold?: string | bigint;
}

export interface TrustlineLimitsResult {
  rows: TrustlineLimitRow[];
  /** Native XLM lines excluded (no trustline limit exists for XLM). */
  excludedNativeCount: number;
  /** Liquidity-pool share lines excluded (handled distinctly, not limits). */
  excludedLiquidityPoolCount: number;
  /** Lines of an unrecognised asset_type, excluded rather than guessed at. */
  excludedUnsupportedCount: number;
}

export interface TrustlineLimitsSummary {
  total: number;
  withWarnings: number;
  nearLimit: number;
  full: number;
  overLimit: number;
  unauthorized: number;
  maintainLiabilitiesOnly: number;
  closed: number;
  unlimited: number;
}

const AMOUNT_PATTERN = /^\d+(\.\d{1,7})?$/;

/** Format signed stroops as a decimal string, keeping any minus sign. */
export function formatStroopsAmount(stroops: bigint): string {
  return stroops < 0n ? `-${stroopsToAmount(-stroops)}` : stroopsToAmount(stroops);
}

function parseAmountStroops(
  value: string | undefined,
  field: string,
  assetLabel: string
): bigint {
  if (typeof value !== "string" || !AMOUNT_PATTERN.test(value.trim())) {
    throw new TypeError(
      `Invalid ${field} for ${assetLabel}: expected a non-negative decimal ` +
        "string with at most 7 decimal places."
    );
  }
  const stroops = toStroops(value.trim());
  if (stroops > MAX_INT64_STROOPS) {
    throw new RangeError(
      `Invalid ${field} for ${assetLabel}: exceeds the maximum int64 amount ` +
        `(${UNLIMITED_LIMIT_AMOUNT}).`
    );
  }
  return stroops;
}

/** Classify one raw balance line without deriving anything from it. */
export function classifyBalanceLine(line: RawTrustlineBalanceLine): BalanceLineKind {
  if (line.asset_type === "native") return "native";
  if (line.asset_type === "liquidity_pool") return "liquidity-pool";
  if (line.asset_type === "credit_alphanum4" || line.asset_type === "credit_alphanum12") {
    return "trustline";
  }
  // Tolerate a missing asset_type when the line is unambiguously an issued
  // asset; anything else is unsupported rather than guessed at.
  if (
    (line.asset_type === undefined || line.asset_type === "") &&
    line.asset_code &&
    line.asset_issuer
  ) {
    return "trustline";
  }
  return "unsupported";
}

function authorisationOf(line: RawTrustlineBalanceLine): TrustlineAuthorisation {
  if (line.is_authorized === true) return "authorized";
  if (line.is_authorized === false) {
    return line.is_authorized_to_maintain_liabilities === true
      ? "maintain-liabilities-only"
      : "unauthorized";
  }
  // Horizon reports both flags on credit lines; absence (older fixtures,
  // partial data) is unknown, not a false alarm.
  return "unknown";
}

/**
 * Exact threshold test: is used/limit at or above `percent`?
 * Cross-multiplied BigInt comparison — no floats, no rounding.
 */
export function isAtLeastUtilisationPercent(
  utilisation: UtilisationRatio | null,
  percent: bigint
): boolean {
  if (!utilisation || utilisation.limitStroops <= 0n) return false;
  return utilisation.usedStroops * 100n >= utilisation.limitStroops * percent;
}

/**
 * Format utilisation as a percent string from the exact ratio.
 * Rounding (half-up) never crosses a truth boundary: a ratio below 100%
 * never displays as "100.00%" ("<100.00%" instead), above 100% never as
 * "100.00%", and a positive ratio never as "0.00%".
 */
export function formatUtilisationPercent(
  input: TrustlineLimitRow | UtilisationRatio | null,
  decimals = 2
): string {
  const utilisation =
    input === null ? null : "utilisation" in input ? input.utilisation : input;
  if (!utilisation || utilisation.limitStroops <= 0n) return "—";
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 7) {
    throw new RangeError("decimals must be an integer between 0 and 7.");
  }
  const { usedStroops: used, limitStroops: limit } = utilisation;
  if (used === 0n) return decimals === 0 ? "0%" : `0.${"0".repeat(decimals)}%`;

  const scale = 10n ** BigInt(decimals);
  const scaledPercent = used * 100n * scale;
  // Half-up rounding of scaledPercent / limit, exactly.
  const rounded = (2n * scaledPercent + limit) / (2n * limit);
  const hundred = 100n * scale;

  const render = (value: bigint): string => {
    if (decimals === 0) return `${value}%`;
    const whole = value / scale;
    const frac = (value % scale).toString().padStart(decimals, "0");
    return `${whole}.${frac}%`;
  };

  if (rounded === 0n) return `<${render(1n)}`;
  if (used < limit && rounded >= hundred) return `<${render(hundred)}`;
  if (used > limit && rounded <= hundred) return `>${render(hundred)}`;
  return render(rounded);
}

/** Display form of the limit: "Unlimited" instead of the max-int64 number. */
export function formatTrustlineLimit(row: TrustlineLimitRow): string {
  return row.isUnlimited ? "Unlimited" : row.limit;
}

/**
 * Display form of headroom. For an unlimited trustline the exact headroom
 * is an astronomically large number, so it reads "Unlimited" — unless the
 * trustline is genuinely near/full/over that limit, when the exact
 * remaining amount is the whole point and is shown.
 */
export function formatTrustlineHeadroom(row: TrustlineLimitRow): string {
  if (row.isUnlimited && !row.isNearLimit && !row.isFull && !row.isOverLimit) {
    return "Unlimited";
  }
  return row.headroom;
}

function lowHeadroomThresholdStroops(
  options: DeriveTrustlineLimitsOptions
): bigint | null {
  const threshold = options.lowHeadroomThreshold;
  if (threshold === undefined) return null;
  if (typeof threshold === "bigint") {
    if (threshold < 0n) {
      throw new RangeError("lowHeadroomThreshold must not be negative.");
    }
    return threshold;
  }
  return parseAmountStroops(threshold, "lowHeadroomThreshold", "options");
}

/**
 * Derive one trustline row from a raw balance line.
 * Returns null for native / liquidity-pool / unsupported lines.
 *
 * @throws {TypeError} On a credit line with missing identity or malformed
 *   amounts — silently guessing at money figures would be worse.
 */
export function deriveTrustlineLimit(
  line: RawTrustlineBalanceLine,
  options: DeriveTrustlineLimitsOptions = {}
): TrustlineLimitRow | null {
  if (classifyBalanceLine(line) !== "trustline") return null;

  const assetCode = line.asset_code?.trim();
  const assetIssuer = line.asset_issuer?.trim();
  if (!assetCode || !assetIssuer) {
    throw new TypeError(
      "Invalid trustline balance line: asset_code and asset_issuer are required."
    );
  }
  const label = `${assetCode} (${assetIssuer.slice(0, 8)}…)`;
  if (line.limit === undefined) {
    throw new TypeError(`Invalid trustline balance line for ${label}: missing limit.`);
  }

  const balanceStroops = parseAmountStroops(line.balance, "balance", label);
  const limitStroops = parseAmountStroops(line.limit, "limit", label);
  const buyingLiabilitiesStroops =
    line.buying_liabilities === undefined
      ? 0n
      : parseAmountStroops(line.buying_liabilities, "buying_liabilities", label);
  const sellingLiabilitiesStroops =
    line.selling_liabilities === undefined
      ? 0n
      : parseAmountStroops(line.selling_liabilities, "selling_liabilities", label);

  const usedStroops = balanceStroops + buyingLiabilitiesStroops;
  const headroomStroops = limitStroops - usedStroops;
  const spendableStroops = balanceStroops - sellingLiabilitiesStroops;

  const isUnlimited = limitStroops === MAX_INT64_STROOPS;
  const isClosed = limitStroops === 0n;
  const isDust = limitStroops > 0n && limitStroops <= DUST_LIMIT_STROOPS;
  const utilisation: UtilisationRatio | null = isClosed
    ? null
    : { usedStroops, limitStroops };
  const isOverLimit = headroomStroops < 0n;
  const isFull = !isClosed && headroomStroops === 0n;
  const isNearLimit =
    !isClosed &&
    !isFull &&
    !isOverLimit &&
    isAtLeastUtilisationPercent(utilisation, NEAR_LIMIT_PERCENT);

  // Validate options up front so a malformed threshold fails loudly even
  // when this row's state means the low-headroom check never runs.
  const lowHeadroomThreshold = lowHeadroomThresholdStroops(options);

  const authorisation = authorisationOf(line);
  const amount = formatStroopsAmount;
  const dustContext = isDust
    ? ` This is a dust-sized limit (${amount(limitStroops)} ${assetCode} in total), ` +
      "so the percentage looks dramatic while the amounts involved are tiny."
    : "";
  const usedBreakdown =
    buyingLiabilitiesStroops > 0n
      ? ` (balance ${amount(balanceStroops)} + buying liabilities ` +
        `${amount(buyingLiabilitiesStroops)})`
      : "";

  const warnings: TrustlineWarning[] = [];

  if (authorisation === "unauthorized") {
    warnings.push({
      code: "unauthorized",
      severity: "critical",
      message:
        `The issuer has not authorised this ${assetCode} trustline, so it is ` +
        "frozen for normal use: receiving and sending may be blocked until " +
        "the issuer authorises it. This is separate from the limit — raising " +
        "the limit would not fix it.",
      suggestedAction:
        "Contact the issuer about authorisation, or review this trustline " +
        "on the Trustlines page.",
    });
  } else if (authorisation === "maintain-liabilities-only") {
    warnings.push({
      code: "maintain-liabilities-only",
      severity: "warning",
      message:
        `This ${assetCode} trustline is authorised only to maintain existing ` +
        "liabilities: open offers can be maintained, but normal receiving " +
        "and sending are not authorised.",
      suggestedAction:
        "Contact the issuer if you need full authorisation, or review this " +
        "trustline on the Trustlines page.",
    });
  }

  if (isClosed) {
    if (usedStroops === 0n && sellingLiabilitiesStroops === 0n) {
      warnings.push({
        code: "closed",
        severity: "info",
        message:
          `The ${assetCode} limit is zero, so this trustline is effectively ` +
          "closed and cannot receive this asset. That is a normal state, " +
          "not an error.",
        suggestedAction:
          "If you no longer need it, it can be removed from the Trustlines page.",
      });
    } else {
      warnings.push({
        code: "closed-with-balance",
        severity: "warning",
        message:
          `The ${assetCode} limit is zero (effectively closed) but ` +
          `${amount(usedStroops)} ${assetCode} is still counted against it` +
          `${usedBreakdown}, so headroom is ${amount(headroomStroops)}. ` +
          "No more of this asset can be received on this trustline.",
        suggestedAction:
          "Review this trustline on the Trustlines page before trying to " +
          "receive more of this asset.",
      });
    }
  } else if (isOverLimit) {
    warnings.push({
      code: "over-limit",
      severity: "critical",
      message:
        `${amount(usedStroops)} ${assetCode} is counted against a limit of ` +
        `${amount(limitStroops)}${usedBreakdown} — over the limit by ` +
        `${amount(-headroomStroops)}. This can happen if the limit was ` +
        "lowered after the balance grew. No more can be received until " +
        `usage falls.${dustContext}`,
      suggestedAction:
        "Review this trustline on the Trustlines page; receiving more will " +
        "fail until there is headroom again.",
    });
  } else if (isFull) {
    warnings.push({
      code: "full",
      severity: isDust ? "info" : "warning",
      message:
        `This ${assetCode} trustline is full: ${amount(usedStroops)} of ` +
        `${amount(limitStroops)} is used${usedBreakdown}, leaving no ` +
        `headroom. The next payment in would fail.${dustContext}`,
      suggestedAction:
        "Review this trustline on the Trustlines page before receiving more.",
    });
  } else if (isNearLimit) {
    warnings.push({
      code: "near-limit",
      severity: isDust ? "info" : "warning",
      message:
        `This ${assetCode} trustline is near its limit: ` +
        `${amount(usedStroops)} of ${amount(limitStroops)} is used` +
        `${usedBreakdown}, leaving ${amount(headroomStroops)} of headroom.` +
        dustContext,
      suggestedAction:
        "Review this trustline on the Trustlines page before receiving a " +
        "large payment.",
    });
  } else {
    if (
      lowHeadroomThreshold !== null &&
      lowHeadroomThreshold > 0n &&
      headroomStroops >= 0n &&
      headroomStroops < lowHeadroomThreshold
    ) {
      warnings.push({
        code: "low-headroom",
        severity: isDust ? "info" : "warning",
        message:
          `Only ${amount(headroomStroops)} ${assetCode} of headroom is left, ` +
          `below your ${amount(lowHeadroomThreshold)} ${assetCode} floor.${dustContext}`,
        suggestedAction:
          "Review this trustline on the Trustlines page before receiving more.",
      });
    }
  }

  if (sellingLiabilitiesStroops > balanceStroops) {
    warnings.push({
      code: "selling-liabilities-exceed-balance",
      severity: "warning",
      message:
        `Selling liabilities (${amount(sellingLiabilitiesStroops)} ${assetCode}) ` +
        `exceed the balance (${amount(balanceStroops)} ${assetCode}), so the ` +
        "amount available to send calculates as negative. Refresh the data; " +
        "if it persists, open offers may need review.",
      suggestedAction: "Refresh and review this trustline on the Trustlines page.",
    });
  }

  const severity: TrustlineSeverity = warnings.some((w) => w.severity === "critical")
    ? "critical"
    : warnings.some((w) => w.severity === "warning")
      ? "warning"
      : warnings.length > 0
        ? "info"
        : "none";

  const status: TrustlineStatus =
    authorisation === "unauthorized"
      ? "unauthorized"
      : authorisation === "maintain-liabilities-only"
        ? "maintain-liabilities-only"
        : isClosed
          ? "closed"
          : isOverLimit
            ? "over-limit"
            : isFull
              ? "full"
              : isNearLimit
                ? "near-limit"
                : isUnlimited
                  ? "unlimited"
                  : "healthy";

  const utilisationBarBasisPoints =
    utilisation === null
      ? 0
      : Number(
          usedStroops >= limitStroops ? 10_000n : (usedStroops * 10_000n) / limitStroops
        );

  return {
    key: `${assetCode}:${assetIssuer}`,
    assetCode,
    assetIssuer,
    assetType: line.asset_type,
    balanceStroops,
    balance: amount(balanceStroops),
    limitStroops,
    limit: amount(limitStroops),
    buyingLiabilitiesStroops,
    buyingLiabilities: amount(buyingLiabilitiesStroops),
    sellingLiabilitiesStroops,
    sellingLiabilities: amount(sellingLiabilitiesStroops),
    usedStroops,
    used: amount(usedStroops),
    headroomStroops,
    headroom: amount(headroomStroops),
    spendableStroops,
    spendable: amount(spendableStroops),
    utilisation,
    utilisationBarBasisPoints,
    isUnlimited,
    isClosed,
    isDust,
    isNearLimit,
    isFull,
    isOverLimit,
    authorisation,
    status,
    severity,
    hasWarning: severity === "warning" || severity === "critical",
    warnings,
  };
}

/**
 * Derive rows for every trustline in a raw balance list, counting the
 * native / liquidity-pool / unsupported lines that were excluded.
 * Input order is preserved; use the sort helpers for display order.
 */
export function deriveTrustlineLimits(
  lines: readonly RawTrustlineBalanceLine[],
  options: DeriveTrustlineLimitsOptions = {}
): TrustlineLimitsResult {
  const result: TrustlineLimitsResult = {
    rows: [],
    excludedNativeCount: 0,
    excludedLiquidityPoolCount: 0,
    excludedUnsupportedCount: 0,
  };
  for (const line of lines) {
    switch (classifyBalanceLine(line)) {
      case "native":
        result.excludedNativeCount += 1;
        break;
      case "liquidity-pool":
        result.excludedLiquidityPoolCount += 1;
        break;
      case "unsupported":
        result.excludedUnsupportedCount += 1;
        break;
      case "trustline": {
        const row = deriveTrustlineLimit(line, options);
        if (row) result.rows.push(row);
        break;
      }
    }
  }
  return result;
}

/** Count rows by state, for dashboard summary chips. */
export function summarizeTrustlineLimits(
  rows: readonly TrustlineLimitRow[]
): TrustlineLimitsSummary {
  return {
    total: rows.length,
    withWarnings: rows.filter((r) => r.hasWarning).length,
    nearLimit: rows.filter((r) => r.isNearLimit).length,
    full: rows.filter((r) => r.isFull).length,
    overLimit: rows.filter((r) => r.isOverLimit).length,
    unauthorized: rows.filter((r) => r.authorisation === "unauthorized").length,
    maintainLiabilitiesOnly: rows.filter(
      (r) => r.authorisation === "maintain-liabilities-only"
    ).length,
    closed: rows.filter((r) => r.isClosed).length,
    unlimited: rows.filter((r) => r.isUnlimited).length,
  };
}

export type TrustlineSortKey =
  | "warnings-first"
  | "utilisation-desc"
  | "utilisation-asc"
  | "headroom-asc"
  | "headroom-desc"
  | "asset-asc";

export const TRUSTLINE_SORT_KEYS: readonly TrustlineSortKey[] = [
  "warnings-first",
  "utilisation-desc",
  "utilisation-asc",
  "headroom-asc",
  "headroom-desc",
  "asset-asc",
];

export type TrustlineFilter =
  | "all"
  | "warnings"
  | "near-or-full"
  | "full-or-over"
  | "unauthorized"
  | "closed"
  | "unlimited"
  | "no-warnings";

export const TRUSTLINE_FILTERS: readonly TrustlineFilter[] = [
  "all",
  "warnings",
  "near-or-full",
  "full-or-over",
  "unauthorized",
  "closed",
  "unlimited",
  "no-warnings",
];

function compareAsset(a: TrustlineLimitRow, b: TrustlineLimitRow): number {
  if (a.assetCode !== b.assetCode) return a.assetCode < b.assetCode ? -1 : 1;
  if (a.assetIssuer !== b.assetIssuer) return a.assetIssuer < b.assetIssuer ? -1 : 1;
  return 0;
}

/**
 * Exact utilisation comparison by cross-multiplication.
 * Rows with no ratio (zero limit) always sort last, in both directions:
 * "undefined" is not 0% and not 100%.
 */
function compareUtilisation(
  a: TrustlineLimitRow,
  b: TrustlineLimitRow,
  direction: 1 | -1
): number {
  if (a.utilisation === null && b.utilisation === null) return compareAsset(a, b);
  if (a.utilisation === null) return 1;
  if (b.utilisation === null) return -1;
  const left = a.utilisation.usedStroops * b.utilisation.limitStroops;
  const right = b.utilisation.usedStroops * a.utilisation.limitStroops;
  if (left === right) return compareAsset(a, b);
  return (left < right ? -1 : 1) * direction;
}

const SEVERITY_RANK: Record<TrustlineSeverity, number> = {
  critical: 3,
  warning: 2,
  info: 1,
  none: 0,
};

/** Sort a copy of `rows`; the input array is never mutated. */
export function sortTrustlineLimits(
  rows: readonly TrustlineLimitRow[],
  sortKey: TrustlineSortKey
): TrustlineLimitRow[] {
  const sorted = [...rows];
  switch (sortKey) {
    case "utilisation-desc":
      sorted.sort((a, b) => compareUtilisation(a, b, -1));
      break;
    case "utilisation-asc":
      sorted.sort((a, b) => compareUtilisation(a, b, 1));
      break;
    case "headroom-asc":
      sorted.sort((a, b) =>
        a.headroomStroops === b.headroomStroops
          ? compareAsset(a, b)
          : a.headroomStroops < b.headroomStroops
            ? -1
            : 1
      );
      break;
    case "headroom-desc":
      sorted.sort((a, b) =>
        a.headroomStroops === b.headroomStroops
          ? compareAsset(a, b)
          : a.headroomStroops > b.headroomStroops
            ? -1
            : 1
      );
      break;
    case "asset-asc":
      sorted.sort(compareAsset);
      break;
    case "warnings-first":
      sorted.sort((a, b) => {
        const bySeverity = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
        return bySeverity !== 0 ? bySeverity : compareUtilisation(a, b, -1);
      });
      break;
  }
  return sorted;
}

/** Filter rows by warning/state. "warnings" excludes dust info notices. */
export function filterTrustlineLimits(
  rows: readonly TrustlineLimitRow[],
  filter: TrustlineFilter
): TrustlineLimitRow[] {
  switch (filter) {
    case "all":
      return [...rows];
    case "warnings":
      return rows.filter((r) => r.hasWarning);
    case "near-or-full":
      return rows.filter((r) => r.isNearLimit || r.isFull || r.isOverLimit);
    case "full-or-over":
      return rows.filter((r) => r.isFull || r.isOverLimit);
    case "unauthorized":
      return rows.filter(
        (r) =>
          r.authorisation === "unauthorized" ||
          r.authorisation === "maintain-liabilities-only"
      );
    case "closed":
      return rows.filter((r) => r.isClosed);
    case "unlimited":
      return rows.filter((r) => r.isUnlimited);
    case "no-warnings":
      return rows.filter((r) => !r.hasWarning);
  }
}

/** Anything the caller might have recorded as a fetch time. */
export type FetchedAtInput = Date | string | number | null | undefined;

/** Parse a fetch-time input; null when absent or unparseable. */
export function parseFetchedAt(input: FetchedAtInput): Date | null {
  if (input === null || input === undefined) return null;
  const date = input instanceof Date ? input : new Date(input);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Human freshness label for fetched account data. Unknown fetch times are
 * labelled as unknown rather than silently presented as current.
 */
export function formatFreshnessLabel(
  fetchedAt: FetchedAtInput,
  now: Date = new Date()
): string {
  const fetched = parseFetchedAt(fetchedAt);
  if (!fetched) return "Freshness unknown — no fetch time was provided.";
  const diffMs = now.getTime() - fetched.getTime();
  if (diffMs < 0) {
    return "Fetch time is in the future — check this device's clock.";
  }
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 45) return "Updated just now.";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 2) return "Updated 1 minute ago.";
  if (minutes < 60) return `Updated ${minutes} minutes ago.`;
  const hours = Math.floor(minutes / 60);
  if (hours < 2) return "Updated 1 hour ago.";
  if (hours < 24) return `Updated ${hours} hours ago.`;
  const days = Math.floor(hours / 24);
  if (days < 2) return "Updated 1 day ago.";
  if (days < 7) return `Updated ${days} days ago.`;
  return `Updated on ${fetched.toISOString().slice(0, 10)}.`;
}
