import {
  isValidAddress,
  isValidAmount,
  isValidAssetCode,
  isValidIssuer,
  isValidMemo,
  isValidMuxedAddress,
  MAX_MEMO_BYTES,
  toStroops,
} from "../stellar/validation";

/**
 * Payment-instruction review validator for anchor deposit/withdraw
 * directions (issue #124).
 *
 * Anchor-returned payment instructions are untrusted input. A compromised
 * or buggy anchor response must never silently prefill a wrong
 * destination, memo, amount, or asset in Nyx's send flow, so every anchor
 * path (SEP-6, or a SEP-24 completion that hands back instructions) runs
 * the instruction set through this pure validator first and shows the
 * findings in `components/AnchorInstructionReview.tsx`.
 *
 * This module is deliberately boring: no network, no storage, no
 * transaction building, and no signing. Amount comparisons are done in
 * BigInt stroops, never floats. It only answers one question: is this
 * instruction set safe to show the user for review, and what must they
 * be told before anything is handed to the send flow?
 */

export type AnchorInstructionDirection = "deposit" | "withdraw";

/** Memo kinds an anchor can ask for. `return` carries a hash value. */
export type AnchorMemoType = "none" | "text" | "id" | "hash" | "return";

/**
 * One instruction set exactly as the anchor returned it. Fields are typed
 * as the caller hopes they look, but every value is re-checked at runtime
 * because the anchor response is untrusted: a number where a decimal
 * string belongs is a block finding, not a crash and not a float.
 */
export interface AnchorPaymentInstructions {
  direction?: AnchorInstructionDirection;
  /** Destination account the anchor says to pay. Must be a G-address. */
  destination: string;
  /** Memo type as returned (`text`, `id`, `hash`, `return`, `none`). */
  memoType?: string;
  /** Memo value exactly as returned. Shown verbatim, never trimmed. */
  memo?: string;
  /** Decimal-string amount, at most 7 decimal places. Never a float. */
  amount: string;
  assetCode: string;
  /** Issuer for an issued asset. Omit only for native XLM. */
  assetIssuer?: string;
  /** ISO timestamp after which these instructions must not be used. */
  expiresAt?: string;
  /** Anchor's estimated seconds until completion, if it gave one. */
  etaSeconds?: number;
}

/** What the user actually selected, plus the limits to check against. */
export interface AnchorInstructionContext {
  /** The asset the user picked. Instructions must match it exactly. */
  selectedAsset: { code: string; issuer?: string };
  /**
   * Spendable balance for the selected asset as a decimal string (after
   * reserves). When supplied, an amount above it blocks. When omitted
   * the check is reported as not done instead of silently passing.
   */
  spendable?: string;
  /** Advertised minimum for this direction, decimal string. */
  minAmount?: string;
  /** Advertised maximum for this direction, decimal string. */
  maxAmount?: string;
  /** True when this anchor usually requires a memo for the direction. */
  memoExpected?: boolean;
  /** Clock override for tests. Defaults to the current time. */
  now?: Date | string | number;
}

export type InstructionFindingLevel = "block" | "warn" | "info";

export type InstructionField =
  "direction" | "destination" | "memo" | "amount" | "asset" | "expiry" | "eta";

export interface InstructionFinding {
  level: InstructionFindingLevel;
  /** Stable machine code, e.g. `destination_muxed`. */
  code: string;
  /** Plain-language copy key, e.g. `anchors.instructions.destination.muxed`. */
  copyKey: string;
  /** Plain-language message ready to render as text. */
  message: string;
  field: InstructionField;
}

export interface AnchorInstructionReview {
  findings: InstructionFinding[];
  /** True when any block-level finding exists. Handoff is impossible. */
  blocked: boolean;
  /** True when any warning needs explicit acknowledgement. */
  hasWarnings: boolean;
}

/** Fields the user must confirm one by one before any handoff. */
export type ConfirmableField = "destination" | "memo" | "amount" | "asset";

export const CONFIRMABLE_FIELDS: readonly ConfirmableField[] = [
  "destination",
  "memo",
  "amount",
  "asset",
];

/**
 * The exact values handed to the send flow after review. Nothing is
 * prefilled anywhere until the user confirms every field and asks for
 * the handoff; this type is only ever produced by that explicit action.
 */
export interface ConfirmedAnchorInstructions {
  destination: string;
  memoType: AnchorMemoType;
  memo?: string;
  amount: string;
  assetCode: string;
  assetIssuer?: string;
}

const MEMO_TYPES: readonly AnchorMemoType[] = ["none", "text", "id", "hash", "return"];
const MAX_MEMO_ID = 2n ** 64n - 1n;
const EXPIRY_SOON_MS = 5 * 60 * 1000;
const EXPIRY_FAR_MS = 30 * 24 * 60 * 60 * 1000;
const ETA_LONG_SECONDS = 7 * 24 * 60 * 60;
/** Non-negative decimal string, at most 7 places. Zero is allowed here. */
const LIMIT_PATTERN = /^\d+(\.\d{1,7})?$/;

function finding(
  level: InstructionFindingLevel,
  code: string,
  field: InstructionField,
  message: string
): InstructionFinding {
  return {
    level,
    code,
    copyKey: `anchors.instructions.${field}.${code.replace(/_/g, "-")}`,
    message,
    field,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse a limit/spendable decimal string to stroops, or null if malformed. */
function limitToStroops(value: unknown): bigint | null {
  if (typeof value !== "string" || !LIMIT_PATTERN.test(value)) return null;
  return toStroops(value);
}

function checkDestination(raw: unknown, out: InstructionFinding[]): void {
  if (typeof raw !== "string" || raw === "") {
    out.push(
      finding(
        "block",
        "destination_missing",
        "destination",
        "The anchor did not give a destination account. Do not send anything."
      )
    );
    return;
  }
  if (raw !== raw.trim()) {
    out.push(
      finding(
        "block",
        "destination_whitespace",
        "destination",
        "The destination has extra spaces around it, so it is not exactly an account address. Do not send anything."
      )
    );
    return;
  }
  if (isValidMuxedAddress(raw)) {
    out.push(
      finding(
        "block",
        "destination_muxed",
        "destination",
        "The destination is a muxed (M-) address. Nyx cannot send to muxed addresses yet, and stripping it down to the base account could pay the wrong party."
      )
    );
    return;
  }
  if (!isValidAddress(raw)) {
    out.push(
      finding(
        "block",
        "destination_invalid",
        "destination",
        "The destination is not a valid Stellar account address (G-address). Do not send anything."
      )
    );
    return;
  }
  out.push(
    finding(
      "info",
      "destination_valid",
      "destination",
      "Destination is a valid Stellar account address. Check it matches where you expect to pay."
    )
  );
}

/** Normalise an anchor memo type (`MEMO_TEXT`, `text`, …), or null. */
export function normaliseMemoType(raw: unknown): AnchorMemoType | null {
  if (typeof raw !== "string") return null;
  const lowered = raw
    .trim()
    .toLowerCase()
    .replace(/^memo_/, "");
  return (MEMO_TYPES as readonly string[]).includes(lowered)
    ? (lowered as AnchorMemoType)
    : null;
}

function isValidHashMemo(value: string): boolean {
  // 32 bytes as 64 hex characters, or canonical base64 (44 chars, one pad).
  if (/^[0-9a-fA-F]{64}$/.test(value)) return true;
  return /^[A-Za-z0-9+/]{43}=$/.test(value);
}

function checkMemo(
  rawType: unknown,
  rawValue: unknown,
  memoExpected: boolean,
  out: InstructionFinding[]
): void {
  const hasValue = rawValue !== undefined && rawValue !== null && rawValue !== "";
  const type =
    rawType === undefined || rawType === null ? null : normaliseMemoType(rawType);

  if (rawType !== undefined && rawType !== null && type === null) {
    out.push(
      finding(
        "block",
        "memo_type_unknown",
        "memo",
        "The anchor gave a memo type Nyx does not recognise. Do not send anything until the anchor fixes it."
      )
    );
    return;
  }
  if (type === null || type === "none") {
    if (hasValue) {
      out.push(
        finding(
          "block",
          "memo_type_value_mismatch",
          "memo",
          "The anchor gave a memo value but no memo type to go with it. Nyx will not guess the type, because a wrong guess can lose the payment."
        )
      );
      return;
    }
    if (memoExpected) {
      out.push(
        finding(
          "warn",
          "memo_missing_expected",
          "memo",
          "There is no memo, but this anchor usually requires one. Sending without it may mean the anchor cannot match your payment."
        )
      );
    } else {
      out.push(
        finding("info", "memo_none", "memo", "No memo is included in these instructions.")
      );
    }
    return;
  }
  if (!hasValue || typeof rawValue !== "string") {
    out.push(
      finding(
        "block",
        "memo_type_value_mismatch",
        "memo",
        `The anchor said the memo type is ${type} but gave no memo value. Do not send anything.`
      )
    );
    return;
  }
  const value = rawValue;
  if (type === "text") {
    let blocked = false;
    if (/[\u0000-\u001f\u007f]/.test(value)) {
      out.push(
        finding(
          "block",
          "memo_text_control_chars",
          "memo",
          "The text memo contains hidden control characters. Do not send anything."
        )
      );
      blocked = true;
    }
    // Direction-override and other bidi formatting characters can make
    // the memo read as something other than the bytes that would be
    // sent, so they block even when the memo fits. Plain right-to-left
    // text without formatting characters is fine.
    if (/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value)) {
      out.push(
        finding(
          "block",
          "memo_text_direction_override",
          "memo",
          "The text memo contains hidden direction-override characters that can change how it reads on screen. Do not send anything."
        )
      );
      blocked = true;
    }
    if (!isValidMemo(value)) {
      out.push(
        finding(
          "block",
          "memo_text_too_long",
          "memo",
          `The text memo is longer than ${MAX_MEMO_BYTES} bytes, which Stellar cannot carry. Do not send anything.`
        )
      );
      blocked = true;
    }
    if (!blocked) {
      out.push(
        finding(
          "info",
          "memo_valid",
          "memo",
          "Memo is included. It must be sent exactly as shown."
        )
      );
    }
    return;
  }
  if (type === "id") {
    const canonical = /^(0|[1-9]\d*)$/.test(value);
    if (!canonical || BigInt(value) > MAX_MEMO_ID) {
      out.push(
        finding(
          "block",
          "memo_id_invalid",
          "memo",
          "The memo is meant to be a numeric id, but the value is not a valid Stellar memo id. Do not send anything."
        )
      );
    } else {
      out.push(
        finding(
          "info",
          "memo_valid",
          "memo",
          "Memo is included. It must be sent exactly as shown."
        )
      );
    }
    return;
  }
  // hash / return
  if (!isValidHashMemo(value)) {
    out.push(
      finding(
        "block",
        "memo_hash_invalid",
        "memo",
        `The memo is meant to be a ${type} memo (32 bytes), but the value is not in a valid hash format. Do not send anything.`
      )
    );
  } else {
    out.push(
      finding(
        "info",
        "memo_valid",
        "memo",
        "Memo is included. It must be sent exactly as shown."
      )
    );
  }
}

function checkAmount(
  raw: unknown,
  context: AnchorInstructionContext,
  out: InstructionFinding[]
): void {
  if (typeof raw !== "string" || raw === "") {
    out.push(
      finding(
        "block",
        "amount_missing",
        "amount",
        "The anchor did not give an amount as a decimal string. Do not send anything."
      )
    );
    return;
  }
  if (raw !== raw.trim()) {
    out.push(
      finding(
        "block",
        "amount_whitespace",
        "amount",
        "The amount has extra spaces around it, so it is not exactly a decimal amount. Do not send anything."
      )
    );
    return;
  }
  if (/^\d+\.\d{8,}$/.test(raw)) {
    out.push(
      finding(
        "block",
        "amount_too_many_decimals",
        "amount",
        "The amount has more than 7 decimal places, which Stellar cannot represent exactly. Do not send anything."
      )
    );
    return;
  }
  if (!isValidAmount(raw)) {
    out.push(
      finding(
        "block",
        "amount_invalid",
        "amount",
        "The amount is not a positive Stellar amount with at most 7 decimal places. Do not send anything."
      )
    );
    return;
  }
  const amount = toStroops(raw);
  let blocked = false;

  const min =
    context.minAmount === undefined ? undefined : limitToStroops(context.minAmount);
  const max =
    context.maxAmount === undefined ? undefined : limitToStroops(context.maxAmount);
  if (
    (context.minAmount !== undefined && min === null) ||
    (context.maxAmount !== undefined && max === null) ||
    (min != null && max != null && min > max)
  ) {
    out.push(
      finding(
        "block",
        "amount_limits_invalid",
        "amount",
        "The advertised minimum and maximum for this direction do not make sense, so the amount cannot be checked against them. Do not send anything."
      )
    );
    blocked = true;
  } else {
    if (min != null && amount < min) {
      out.push(
        finding(
          "block",
          "amount_below_min",
          "amount",
          `The amount is below the anchor's advertised minimum of ${context.minAmount}. Do not send anything.`
        )
      );
      blocked = true;
    }
    if (max != null && amount > max) {
      out.push(
        finding(
          "block",
          "amount_above_max",
          "amount",
          `The amount is above the anchor's advertised maximum of ${context.maxAmount}. Do not send anything.`
        )
      );
      blocked = true;
    }
  }

  if (context.spendable === undefined) {
    out.push(
      finding(
        "info",
        "spendable_not_checked",
        "amount",
        "Your spendable balance was not checked here. The send flow checks it again before anything is sent."
      )
    );
  } else {
    const spendable = limitToStroops(context.spendable);
    if (spendable === null) {
      out.push(
        finding(
          "block",
          "spendable_invalid",
          "amount",
          "Your spendable balance could not be read, so this amount cannot be checked against it. Do not send anything."
        )
      );
      blocked = true;
    } else if (amount > spendable) {
      out.push(
        finding(
          "block",
          "amount_over_spendable",
          "amount",
          `The amount is more than your spendable balance of ${context.spendable} for this asset. Do not send anything.`
        )
      );
      blocked = true;
    }
  }

  if (!blocked && context.spendable !== undefined) {
    out.push(
      finding(
        "info",
        "amount_valid",
        "amount",
        "Amount is within the advertised limits and your spendable balance."
      )
    );
  }
}

function checkAsset(
  rawCode: unknown,
  rawIssuer: unknown,
  context: AnchorInstructionContext,
  out: InstructionFinding[]
): void {
  const selected = context.selectedAsset;
  // Only native XLM has no issuer, and XLM must never have one. That
  // holds for the asset the user selected and for the asset the anchor
  // named: a non-XLM code with no issuer is not a native asset, it is
  // an asset anyone could have issued.
  if (
    !isRecord(selected) ||
    typeof selected.code !== "string" ||
    !isValidAssetCode(selected.code) ||
    (selected.code === "XLM" && selected.issuer !== undefined) ||
    (selected.code !== "XLM" && selected.issuer === undefined) ||
    (selected.issuer !== undefined && !isValidIssuer(selected.issuer))
  ) {
    out.push(
      finding(
        "block",
        "selected_asset_invalid",
        "asset",
        "The asset you selected could not be read, so these instructions cannot be checked against it. Only native XLM has no issuer, and XLM never has one. Do not send anything."
      )
    );
    return;
  }
  if (typeof rawCode !== "string" || !isValidAssetCode(rawCode)) {
    out.push(
      finding(
        "block",
        "asset_code_invalid",
        "asset",
        "The anchor did not give a valid asset code. Do not send anything."
      )
    );
    return;
  }
  const hasIssuer = rawIssuer !== undefined && rawIssuer !== null;
  if (rawCode === "XLM" && hasIssuer) {
    out.push(
      finding(
        "block",
        "asset_issuer_mismatch",
        "asset",
        "The anchor named an issuer for XLM, but native XLM has no issuer. That is a different asset. Do not send anything."
      )
    );
    return;
  }
  if (rawCode !== "XLM" && !hasIssuer) {
    out.push(
      finding(
        "block",
        "asset_issuer_missing",
        "asset",
        `The anchor did not name an issuer for ${rawCode}. Anyone can issue an asset with that code, so Nyx will not guess. Do not send anything.`
      )
    );
    return;
  }
  if (rawCode !== selected.code) {
    out.push(
      finding(
        "block",
        "asset_code_mismatch",
        "asset",
        `The anchor's instructions are for ${rawCode}, but you selected ${selected.code}. Do not send anything.`
      )
    );
    return;
  }
  if (hasIssuer) {
    if (typeof rawIssuer !== "string" || !isValidIssuer(rawIssuer)) {
      out.push(
        finding(
          "block",
          "asset_issuer_invalid",
          "asset",
          "The issuer the anchor named is not a valid Stellar account address. Do not send anything."
        )
      );
      return;
    }
    if (rawIssuer !== selected.issuer) {
      out.push(
        finding(
          "block",
          "asset_issuer_mismatch",
          "asset",
          `The anchor's ${selected.code} issuer is not the issuer you selected. Same code, different asset. Do not send anything.`
        )
      );
      return;
    }
  }
  out.push(
    finding(
      "info",
      "asset_matches",
      "asset",
      "Asset code and issuer match the asset you selected."
    )
  );
}

/**
 * Parse a strict ISO 8601 timestamp (RFC 3339 profile): full date and
 * time, seconds included, and an explicit timezone (`Z` or `+HH:MM`).
 * Returns epoch milliseconds, or null for anything else.
 *
 * Bare `Date.parse` is too lenient for untrusted input: it accepts
 * non-ISO strings, reads a timezone-less timestamp in the local
 * timezone (which can extend validity by the UTC offset), and rolls
 * impossible dates over, so 30 February quietly becomes 2 March.
 */
function parseStrictIsoTimestamp(value: string): number | null {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.exec(
      value
    );
  if (!match) return null;
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const y = Number(year);
  const mo = Number(month);
  const d = Number(day);
  const h = Number(hour);
  const mi = Number(minute);
  const sec = Number(second);
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || sec > 59) return null;
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (d < 1 || d > daysInMonth[mo - 1]) return null;
  let offsetMs = 0;
  if (zone !== "Z" && zone !== "z") {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetMinute > 59 || offsetHour > 14 || (offsetHour === 14 && offsetMinute > 0)) {
      return null;
    }
    offsetMs = (offsetHour * 60 + offsetMinute) * 60 * 1000;
    if (zone.startsWith("-")) offsetMs = -offsetMs;
  }
  const ms = fraction ? Number((fraction.slice(1) + "000").slice(0, 3)) : 0;
  const date = new Date(0);
  date.setUTCFullYear(y, mo - 1, d);
  date.setUTCHours(h, mi, sec, ms);
  return date.getTime() - offsetMs;
}

function checkExpiryAndEta(
  rawExpiresAt: unknown,
  rawEta: unknown,
  nowMs: number,
  out: InstructionFinding[]
): void {
  let expiresMs: number | null = null;
  const parsedExpiry =
    typeof rawExpiresAt === "string" ? parseStrictIsoTimestamp(rawExpiresAt) : null;
  if (rawExpiresAt === undefined || rawExpiresAt === null || rawExpiresAt === "") {
    out.push(
      finding(
        "warn",
        "expiry_missing",
        "expiry",
        "The anchor gave no expiry for these instructions. Old instructions can point at a destination or memo that is no longer right."
      )
    );
  } else if (parsedExpiry === null) {
    out.push(
      finding(
        "block",
        "expiry_invalid",
        "expiry",
        "The expiry the anchor gave is not a strict ISO timestamp with a timezone, so Nyx cannot tell if these instructions are still current. Do not send anything."
      )
    );
  } else {
    expiresMs = parsedExpiry;
    if (expiresMs <= nowMs) {
      out.push(
        finding(
          "block",
          "instructions_expired",
          "expiry",
          "These instructions have expired. Ask the anchor for fresh instructions instead of sending."
        )
      );
    } else if (expiresMs - nowMs <= EXPIRY_SOON_MS) {
      out.push(
        finding(
          "warn",
          "expiry_soon",
          "expiry",
          "These instructions expire in a few minutes. If you do not finish in time, ask the anchor for fresh ones."
        )
      );
    } else if (expiresMs - nowMs > EXPIRY_FAR_MS) {
      out.push(
        finding(
          "warn",
          "expiry_far_future",
          "expiry",
          "These instructions claim to stay valid for a very long time, which is unusual. Double-check them with the anchor."
        )
      );
    } else {
      out.push(
        finding("info", "expiry_valid", "expiry", "These instructions have not expired.")
      );
    }
  }

  if (rawEta === undefined || rawEta === null) return;
  if (
    typeof rawEta !== "number" ||
    !Number.isFinite(rawEta) ||
    !Number.isInteger(rawEta) ||
    rawEta < 0
  ) {
    out.push(
      finding(
        "block",
        "eta_invalid",
        "eta",
        "The anchor's time estimate is not a sensible number of seconds. Do not send anything."
      )
    );
    return;
  }
  if (rawEta > ETA_LONG_SECONDS) {
    out.push(
      finding(
        "warn",
        "eta_very_long",
        "eta",
        "The anchor estimates this will take over a week. Check that is what you expect before sending."
      )
    );
  }
  if (expiresMs !== null && nowMs + rawEta * 1000 > expiresMs && expiresMs > nowMs) {
    out.push(
      finding(
        "warn",
        "eta_after_expiry",
        "eta",
        "The anchor's own time estimate runs past the expiry of these instructions. Ask the anchor to confirm before sending."
      )
    );
  }
}

/**
 * Validate one anchor instruction set against what the user selected.
 * Pure and synchronous: same inputs, same findings, no I/O.
 */
export function validateAnchorInstructions(
  instructions: AnchorPaymentInstructions,
  context: AnchorInstructionContext
): AnchorInstructionReview {
  const findings: InstructionFinding[] = [];
  const raw: Record<string, unknown> = isRecord(instructions) ? instructions : {};

  if (
    raw.direction !== undefined &&
    raw.direction !== "deposit" &&
    raw.direction !== "withdraw"
  ) {
    findings.push(
      finding(
        "block",
        "direction_invalid",
        "direction",
        "The anchor did not say clearly whether this is a deposit or a withdraw. Do not send anything."
      )
    );
  }

  checkDestination(raw.destination, findings);
  checkMemo(raw.memoType, raw.memo, context.memoExpected === true, findings);
  checkAmount(raw.amount, context, findings);
  checkAsset(raw.assetCode, raw.assetIssuer, context, findings);

  const nowMs =
    context.now === undefined
      ? Date.now()
      : context.now instanceof Date
        ? context.now.getTime()
        : typeof context.now === "number"
          ? context.now
          : Date.parse(context.now);
  if (!Number.isFinite(nowMs)) {
    findings.push(
      finding(
        "block",
        "clock_invalid",
        "expiry",
        "The current time could not be read, so Nyx cannot tell if these instructions are still current. Do not send anything."
      )
    );
  }
  checkExpiryAndEta(raw.expiresAt, raw.etaSeconds, nowMs, findings);

  return {
    findings,
    blocked: findings.some((f) => f.level === "block"),
    hasWarnings: findings.some((f) => f.level === "warn"),
  };
}

export interface HandoffGateState {
  /** The user explicitly acknowledged every warning shown. */
  warningsAcknowledged: boolean;
  /** Per-field confirmations, keyed by {@link ConfirmableField}. */
  confirmedFields: Partial<Record<ConfirmableField, boolean>>;
}

/**
 * The single gate between review and the send flow. A block finding can
 * never be acknowledged away, warnings need explicit acknowledgement,
 * and every field must be confirmed on its own. Anything less and the
 * send flow gets nothing: no prefill, no partial handoff.
 */
export function isAnchorInstructionHandoffAllowed(
  review: AnchorInstructionReview,
  gate: HandoffGateState
): boolean {
  if (review.blocked) return false;
  if (review.hasWarnings && !gate.warningsAcknowledged) return false;
  return CONFIRMABLE_FIELDS.every((field) => gate.confirmedFields[field] === true);
}

/**
 * Build the confirmed values for the send flow. Callers must check
 * {@link isAnchorInstructionHandoffAllowed} first; this only reshapes
 * the reviewed instructions, it does not build or sign anything.
 */
export function confirmedInstructions(
  instructions: AnchorPaymentInstructions
): ConfirmedAnchorInstructions {
  const memoType = normaliseMemoType(instructions.memoType) ?? "none";
  return {
    destination: instructions.destination,
    memoType,
    memo: memoType === "none" ? undefined : instructions.memo,
    amount: instructions.amount,
    assetCode: instructions.assetCode,
    assetIssuer: instructions.assetIssuer,
  };
}

/** Warning codes in a review, in finding order. */
export function warningCodes(review: AnchorInstructionReview): string[] {
  return review.findings.filter((f) => f.level === "warn").map((f) => f.code);
}

export interface HandoffAttemptGateState {
  /**
   * Warning codes the user actually acknowledged, or null when they
   * have not acknowledged any. The acknowledgement only counts when
   * the fresh review carries exactly those warnings: a warning that
   * appears later (expiry drawing close, a limit change) was never
   * shown to the user, so it cannot inherit an old acknowledgement.
   */
  acknowledgedWarningCodes: readonly string[] | null;
  /** Per-field confirmations, keyed by {@link ConfirmableField}. */
  confirmedFields: Partial<Record<ConfirmableField, boolean>>;
}

export interface HandoffAttempt {
  /** Fresh review from re-validating at click time. */
  review: AnchorInstructionReview;
  /** True only when the fresh review passes the whole gate. */
  allowed: boolean;
  /** Values for the send flow. Present only when `allowed`. */
  confirmed?: ConfirmedAnchorInstructions;
}

/**
 * Re-check the instructions at the moment the user asks for the
 * handoff, instead of trusting the review from when the checklist
 * rendered. Time passes and balances change between render and click:
 * instructions acknowledged under an "expiring soon" warning must not
 * be handed off after they have actually expired, and an amount that
 * was within the spendable balance at render must block if the
 * balance has since dropped. Unless the context pins a clock, the
 * fresh check uses the current time.
 */
export function attemptAnchorInstructionHandoff(
  instructions: AnchorPaymentInstructions,
  context: AnchorInstructionContext,
  gate: HandoffAttemptGateState
): HandoffAttempt {
  const freshContext =
    context.now === undefined ? { ...context, now: new Date() } : context;
  const review = validateAnchorInstructions(instructions, freshContext);
  const freshWarnings = warningCodes(review);
  const acknowledged = gate.acknowledgedWarningCodes;
  const warningsAcknowledged =
    acknowledged !== null &&
    acknowledged.length === freshWarnings.length &&
    acknowledged.every((code, index) => code === freshWarnings[index]);
  const allowed = isAnchorInstructionHandoffAllowed(review, {
    warningsAcknowledged,
    confirmedFields: gate.confirmedFields,
  });
  return {
    review,
    allowed,
    confirmed: allowed ? confirmedInstructions(instructions) : undefined,
  };
}
