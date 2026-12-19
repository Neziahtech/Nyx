import { formatRational, rational, type Rational } from "../stellar/rational";
import { stroopsToAmount } from "../stellar/validation";

/**
 * Anchor fee and limit normalisation + exact fee math (issue #123).
 * Pure and anchor-agnostic: no network, no fetching.
 *
 * Input is the JSON an anchor serves at SEP-6 or SEP-24 `/info`:
 * `deposit` / `withdraw` maps keyed by asset code, each with `enabled`,
 * `fee_fixed`, `fee_percent`, `min_amount`, `max_amount`. (`fee_minimum`
 * from SEP-24 and per-type SEP-6 data are not modelled.)
 *
 * Honesty rules:
 * - A field the anchor did not send is "not advertised", never 0. A real
 *   advertised `0` stays 0, and the two are different states.
 * - A field that is present but unusable (garbage, negative, >100 %) is
 *   "invalid", kept distinct from missing so nothing is silently dropped.
 * - A total fee is only EXACT when both `fee_fixed` and `fee_percent` are
 *   advertised. With one missing it is "partial" (a lower bound), and with
 *   neither it is "unknown". Partial and unknown are never ranked cheapest.
 *
 * Math: amounts and fees are exact BigInt/rational values; `fee_percent`
 * is in percentage points ("1.5" = 1.5 %) and is applied as a rational,
 * never a float. The total fee is ROUNDED UP to the next whole stroop, so
 * the number shown is never below the true fee; `exact` says whether
 * rounding changed it.
 *
 * These figures are what the anchor advertised, not a quote. Final fees
 * are set by the anchor at transaction time.
 */

export type FeeDirection = "deposit" | "withdraw";
export type FeeSep = 6 | 24;

/** An asset with a known issuer. `issuer: null` is native XLM. */
export interface FeeAssetRef {
  code: string;
  issuer: string | null;
}

/** Stable identity: same code from a different issuer is a different asset. */
export function feeAssetKey(asset: FeeAssetRef): string {
  return asset.issuer ? `${asset.code}:${asset.issuer}` : "native";
}

/** A single /info field: usable, missing, or present but unusable. */
export type FieldValue<T> =
  | { kind: "value"; value: T }
  | { kind: "not-advertised" }
  | { kind: "invalid"; reason: string };

/** Everything one anchor advertises for one asset in one direction. */
export interface AnchorAssetFee {
  anchorId: string;
  anchorName: string;
  sep: FeeSep;
  asset: FeeAssetRef;
  direction: FeeDirection;
  /** The anchor's data timestamp (ms since epoch), for freshness labelling. */
  fetchedAt: number;
  enabled: FieldValue<boolean>;
  /** Fixed fee in units of the asset. */
  feeFixed: FieldValue<Rational>;
  /** Percentage fee in percentage points (1.5 means 1.5 %). */
  feePercent: FieldValue<Rational>;
  minAmount: FieldValue<Rational>;
  maxAmount: FieldValue<Rational>;
}

/** What the data source hands over for one anchor: the raw /info plus context. */
export interface AnchorInfoSnapshot {
  anchorId: string;
  anchorName: string;
  sep: FeeSep;
  fetchedAt: number;
  /** Raw parsed `/info` JSON. Untrusted. */
  info: unknown;
  /**
   * Issuer per asset code (`null` = native XLM). /info is keyed by code
   * only, so the issuer comes from the reviewed registry. Codes without an
   * entry are reported as unresolved instead of being guessed.
   */
  issuers: Readonly<Record<string, string | null>>;
}

export interface NormalizedAnchorInfo {
  entries: AnchorAssetFee[];
  /** Asset codes (with direction) skipped because no issuer was provided. */
  unresolved: { code: string; direction: FeeDirection }[];
  /** Plain-language notes about entries that were skipped as malformed. */
  warnings: string[];
}

const MAX_DECIMAL_CHARS = 40;
const MAX_EXPONENT = 30;
const CODE_PATTERN = /^[A-Za-z0-9]{1,12}$/;
const STRING_DECIMAL = /^(\d+)(?:\.(\d+))?$/;
const NUMBER_DECIMAL = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

/**
 * Parse a non-negative decimal into an exact rational. Accepts the shapes
 * anchors use: a decimal string ("0.5"), or a JSON number (0.5, which is
 * read from its shortest decimal form, exponent notation included).
 * Anything else (negative, NaN, empty, "1,5", "abc", booleans, objects)
 * returns null.
 */
export function parseDecimal(input: unknown): Rational | null {
  let source: string;
  let pattern: RegExp;
  if (typeof input === "string") {
    source = input.trim();
    pattern = STRING_DECIMAL;
  } else if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) return null;
    source = String(input);
    pattern = NUMBER_DECIMAL;
  } else {
    return null;
  }
  if (source.length === 0 || source.length > MAX_DECIMAL_CHARS) return null;
  const match = pattern.exec(source);
  if (!match) return null;
  const whole = match[1];
  const fraction = match[2] ?? "";
  const exponent = match[3] === undefined ? 0 : Number(match[3]);
  if (Math.abs(exponent) > MAX_EXPONENT) return null;
  const digits = BigInt(whole + fraction);
  const scale = fraction.length - exponent;
  return scale >= 0
    ? rational(digits, 10n ** BigInt(scale))
    : rational(digits * 10n ** BigInt(-scale), 1n);
}

function notAdvertised<T>(): FieldValue<T> {
  return { kind: "not-advertised" };
}

function readAmount(
  record: Record<string, unknown>,
  key: string,
  upperBound?: bigint
): FieldValue<Rational> {
  const raw = record[key];
  if (raw === undefined || raw === null) return notAdvertised();
  const value = parseDecimal(raw);
  if (!value)
    return { kind: "invalid", reason: `${key} is not a valid non-negative number` };
  if (upperBound !== undefined && value.numerator > upperBound * value.denominator) {
    return { kind: "invalid", reason: `${key} is above ${upperBound}` };
  }
  return { kind: "value", value };
}

function readEnabled(record: Record<string, unknown>): FieldValue<boolean> {
  const raw = record.enabled;
  if (raw === undefined || raw === null) return notAdvertised();
  if (typeof raw === "boolean") return { kind: "value", value: raw };
  return { kind: "invalid", reason: "enabled is not true or false" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalise one anchor's SEP-6 or SEP-24 `/info` into one typed entry per
 * asset and direction. Malformed sections are skipped with a warning, never
 * thrown, so one bad asset cannot blank the comparison.
 */
export function normalizeAnchorInfo(snapshot: AnchorInfoSnapshot): NormalizedAnchorInfo {
  const result: NormalizedAnchorInfo = { entries: [], unresolved: [], warnings: [] };
  if (!isRecord(snapshot.info)) {
    result.warnings.push("The anchor's /info response was not a JSON object.");
    return result;
  }
  for (const direction of ["deposit", "withdraw"] as const) {
    const section = snapshot.info[direction];
    if (section === undefined || section === null) continue;
    if (!isRecord(section)) {
      result.warnings.push(
        `The "${direction}" section was not an object and was skipped.`
      );
      continue;
    }
    for (const [code, value] of Object.entries(section)) {
      if (!CODE_PATTERN.test(code)) {
        result.warnings.push(`Skipped ${direction} asset with an invalid code.`);
        continue;
      }
      if (!isRecord(value)) {
        result.warnings.push(
          `Skipped ${direction} ${code}: its entry was not an object.`
        );
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(snapshot.issuers, code)) {
        result.unresolved.push({ code, direction });
        continue;
      }
      result.entries.push({
        anchorId: snapshot.anchorId,
        anchorName: snapshot.anchorName,
        sep: snapshot.sep,
        asset: { code, issuer: snapshot.issuers[code] },
        direction,
        fetchedAt: snapshot.fetchedAt,
        enabled: readEnabled(value),
        feeFixed: readAmount(value, "fee_fixed"),
        feePercent: readAmount(value, "fee_percent", 100n),
        minAmount: readAmount(value, "min_amount"),
        maxAmount: readAmount(value, "max_amount"),
      });
    }
  }
  return result;
}

/** Ceiling division for non-negative operands. */
function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

export type FeeResult =
  | {
      kind: "exact";
      /** Total fee in stroops, rounded up. */
      feeStroops: bigint;
      fee: string;
      /** False when rounding up to a whole stroop changed the value. */
      exact: boolean;
    }
  | {
      /** One of fee_fixed / fee_percent is not advertised: a lower bound only. */
      kind: "partial";
      knownStroops: bigint;
      known: string;
      missing: "fee_fixed" | "fee_percent";
    }
  | { kind: "unknown"; reason: "not-advertised" | "invalid" }
  | { kind: "disabled" };

/**
 * Total fee the anchor's advertised fields imply for `amountStroops`
 * (the amount in units of the asset, in stroops):
 * `fee_fixed + amount × fee_percent / 100`, rounded up to a whole stroop.
 */
export function computeFee(entry: AnchorAssetFee, amountStroops: bigint): FeeResult {
  if (entry.enabled.kind === "value" && !entry.enabled.value) return { kind: "disabled" };
  if (entry.feeFixed.kind === "invalid" || entry.feePercent.kind === "invalid") {
    return { kind: "unknown", reason: "invalid" };
  }
  const fixed = entry.feeFixed.kind === "value" ? entry.feeFixed.value : null;
  const percent = entry.feePercent.kind === "value" ? entry.feePercent.value : null;
  if (!fixed && !percent) return { kind: "unknown", reason: "not-advertised" };

  // Work over one common denominator so the sum stays exact.
  // fixed (units) → stroops: × 10^7. percent part: amountStroops × p / (100 · d).
  const STROOP = 10_000_000n;
  const fixedNum = fixed ? fixed.numerator * STROOP : 0n;
  const fixedDen = fixed ? fixed.denominator : 1n;
  const percentNum = percent ? amountStroops * percent.numerator : 0n;
  const percentDen = percent ? 100n * percent.denominator : 1n;
  const totalNum = fixedNum * percentDen + percentNum * fixedDen;
  const totalDen = fixedDen * percentDen;
  const feeStroops = ceilDiv(totalNum, totalDen);

  if (fixed && percent) {
    return {
      kind: "exact",
      feeStroops,
      fee: stroopsToAmount(feeStroops),
      exact: totalNum % totalDen === 0n,
    };
  }
  return {
    kind: "partial",
    knownStroops: feeStroops,
    known: stroopsToAmount(feeStroops),
    missing: fixed ? "fee_percent" : "fee_fixed",
  };
}

export type LimitStatus =
  | { kind: "ok" }
  | { kind: "below-min"; min: string }
  | { kind: "above-max"; max: string }
  /** Neither limit is advertised, so nothing can be checked. */
  | { kind: "not-advertised" };

/** Compare an amount (stroops) to the advertised min/max, exactly. */
export function checkLimits(entry: AnchorAssetFee, amountStroops: bigint): LimitStatus {
  const STROOP = 10_000_000n;
  const min = entry.minAmount.kind === "value" ? entry.minAmount.value : null;
  const max = entry.maxAmount.kind === "value" ? entry.maxAmount.value : null;
  if (!min && !max) return { kind: "not-advertised" };
  // amountStroops / 10^7 < min.n / min.d  ⇔  amountStroops · min.d < min.n · 10^7
  if (min && amountStroops * min.denominator < min.numerator * STROOP) {
    return { kind: "below-min", min: formatRational(min, 7) };
  }
  if (max && amountStroops * max.denominator > max.numerator * STROOP) {
    return { kind: "above-max", max: formatRational(max, 7) };
  }
  return { kind: "ok" };
}

export interface FeeRow {
  entry: AnchorAssetFee;
  fee: FeeResult | null;
  limits: LimitStatus | null;
}

function rank(fee: FeeResult | null): number {
  if (fee?.kind === "exact") return 0;
  if (fee?.kind === "disabled") return 2;
  return 1; // partial, unknown, or no amount entered yet
}

/**
 * Rows for the comparison table. Without an amount, fees cannot be
 * computed and the input order is kept. With one, rows sort by computed
 * total ascending (exact fees only); partial/unknown rows follow in their
 * original order and anchors that disabled the direction come last, so an
 * unknown can never rank as the cheapest. The sort is stable.
 */
export function buildFeeRows(
  entries: readonly AnchorAssetFee[],
  amountStroops: bigint | null
): FeeRow[] {
  const rows = entries.map((entry, index) => ({
    index,
    entry,
    fee: amountStroops === null ? null : computeFee(entry, amountStroops),
    limits: amountStroops === null ? null : checkLimits(entry, amountStroops),
  }));
  if (amountStroops !== null) {
    rows.sort((a, b) => {
      const byRank = rank(a.fee) - rank(b.fee);
      if (byRank !== 0) return byRank;
      if (a.fee?.kind === "exact" && b.fee?.kind === "exact") {
        if (a.fee.feeStroops !== b.fee.feeStroops) {
          return a.fee.feeStroops < b.fee.feeStroops ? -1 : 1;
        }
      }
      return a.index - b.index;
    });
  }
  return rows.map(({ entry, fee, limits }) => ({ entry, fee, limits }));
}

/** Display string for an advertised amount field, or null if not usable. */
export function formatFieldAmount(field: FieldValue<Rational>): string | null {
  return field.kind === "value" ? formatRational(field.value, 7) : null;
}
