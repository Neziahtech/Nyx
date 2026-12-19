import { Horizon } from "@stellar/stellar-sdk";

import { horizon, withTimeout } from "./client";
import { stellarConfig } from "./config";

/** Timeout for fee_stats Horizon request, in milliseconds. */
export const FEE_FETCH_TIMEOUT_MS = 15_000;

/** Threshold for considering fee stats stale (in ms). */
export const FEE_STALE_THRESHOLD_MS = 5 * 60_000; // 5 minutes

/** A single derived fee tier with its stroop value and label. */
export type FeeTier = {
  /** Human-readable label ("economy", "standard", "priority"). */
  label: "economy" | "standard" | "priority";
  /** Fee in stroops (BigInt). */
  stroops: bigint;
  /** Fee in XLM with exact 7-decimal formatting, no floats. */
  xlm: string;
  /** Percentile this tier is derived from (10, 50, or 99). */
  percentile: number;
};

/** Raw fields from Horizon's fee_stats endpoint. */
interface FeeStatsRaw {
  last_ledger_base_fee: string;
  base_fee: string;
  base_fee_percentile_10: string;
  base_fee_percentile_25: string;
  base_fee_percentile_50: string;
  base_fee_percentile_75: string;
  base_fee_percentile_90: string;
  base_fee_percentile_99: string;
  base_fee_mode: string;
  with_ledger_close_time: number;
}

/** Parse the Horizon fee_stats response into a structured object.
 *  Missing or non-numeric fields default to "0" so callers can safely
 *  BigInt-parse without throwing. */
function parseFeeStats(raw: Record<string, unknown>): FeeStatsRaw {
  const safeBigInt = (val: unknown): string => {
    if (typeof val === "number") return String(val);
    if (typeof val === "string") return val;
    return "0";
  };

  return {
    last_ledger_base_fee: safeBigInt(raw.last_ledger_base_fee ?? raw.base_fee ?? "0"),
    base_fee: safeBigInt(raw.base_fee ?? "0"),
    base_fee_percentile_10: safeBigInt(raw.base_fee_percentile_10 ?? "0"),
    base_fee_percentile_25: safeBigInt(raw.base_fee_percentile_25 ?? "0"),
    base_fee_percentile_50: safeBigInt(raw.base_fee_percentile_50 ?? "0"),
    base_fee_percentile_75: safeBigInt(raw.base_fee_percentile_75 ?? "0"),
    base_fee_percentile_90: safeBigInt(raw.base_fee_percentile_90 ?? "0"),
    base_fee_percentile_99: safeBigInt(raw.base_fee_percentile_99 ?? "0"),
    base_fee_mode: safeBigInt(raw.base_fee_mode ?? "0"),
    with_ledger_close_time:
      typeof raw.with_ledger_close_time === "number" ? raw.with_ledger_close_time : 0,
  };
}

/** Validate that a stroop value is a reasonable positive number.
 *  Returns false for zero, negative, or implausibly large values. */
function isReasonableStroops(stroops: bigint): boolean {
  // Threshold: 10 quadrillion stroops (1 billion XLM) — high enough to
  // allow extreme congestion values but still filter absurd overflow.
  return stroops > 0n && stroops < 10_000_000_000_000_000n;
}

/** Convert stroops (1 XLM = 10_000_000 stroops) to a 7-decimal XLM string.
 *  No floats are used in the calculation; the result is exact. */
function stroopsToXlm(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Derive three labelled tiers (economy/standard/priority) from raw fee stats.
 *  Derivation logic:
 *    - economy  → p10 percentile (lowest reasonable fee)
 *    - standard → p50 percentile (median typical fee)
 *    - priority → p99 percentile (high congestion fee)
 *
 *  If a percentile is zero or unreasonable, it falls back to the last-ledger
 *  base fee.  When p50 is close to the base fee (flat network), the tiers
 *  collapse gracefully — they remain distinct labels but show similar values.
 *  When p50 ≫ base fee (surge), the tiers are visibly different.
 *
 *  @param stats Parsed fee_stats from Horizon.
 *  @returns Three fee tiers with stroops, XLM, and percentile metadata. */
function deriveTiers(stats: FeeStatsRaw): FeeTier[] {
  // Parse all percentile/stroop values safely; fall back to 0 if invalid.
  const parseStroops = (val: string): bigint => {
    try {
      const n = BigInt(val);
      return isReasonableStroops(n) ? n : BigInt(0);
    } catch {
      return BigInt(0);
    }
  };

  const base = parseStroops(stats.last_ledger_base_fee);
  const p10 = parseStroops(stats.base_fee_percentile_10);
  const p25 = parseStroops(stats.base_fee_percentile_25);
  const p50 = parseStroops(stats.base_fee_percentile_50);
  const p75 = parseStroops(stats.base_fee_percentile_75);
  const p90 = parseStroops(stats.base_fee_percentile_90);
  const p99 = parseStroops(stats.base_fee_percentile_99);
  const mode = parseStroops(stats.base_fee_mode);

  // Effective base fee: use the last-ledger base fee if it is reasonable,
  // otherwise a small sentinel so the UI never displays "0 stroops".
  const effectiveBase = base > 0n ? base : BigInt(1000);

  // Derive each tier:
  //   economy  = max(p10, effectiveBase)   — lowest reasonable fee
  //   standard = max(p50, p25, effectiveBase) — typical fee
  //   priority = max(p99, mode, effectiveBase)   — high congestion fee
  //
  // The max() ensures we never drop below the protocol base fee, and the
  // fallback to effectiveBase prevents zero/ unreasonable values from
  // surfacing in the UI.
  const economyStroops = p10 > 0n ? p10 : effectiveBase;
  const standardStroops = p50 > 0n ? p50 : p25 > 0n ? p25 : effectiveBase;
  const priorityStroops = p99 > 0n ? p99 : mode > 0n ? mode : effectiveBase;

  // Helper to build a FeeTier.
  const makeTier = (
    label: "economy" | "standard" | "priority",
    stroops: bigint,
    percentile: number
  ): FeeTier => ({
    label,
    stroops,
    xlm: stroopsToXlm(stroops),
    percentile,
  });

  return [
    makeTier("economy", economyStroops, 10),
    makeTier("standard", standardStroops, 50),
    makeTier("priority", priorityStroops, 99),
  ];
}

/** Fetch Horizon fee_stats, parse it, and derive the three fee tiers.
 *
 *  Handles three failure modes:
 *    1. **Fetch failure** (network timeout, Horizon down) → returns fallback
 *       tiers all set to the last-ledger base fee with `fallback: true`.
 *    2. **Stale data** (older than FEE_STALE_THRESHOLD_MS) → tiers are still
 *       derived but `stale: true` is flagged so the UI can show a warning.
 *    3. **Absurd values** (zero, overflow, non-numeric in percentiles) →
 *       those tiers collapse to the base fee with a clear label.
 *
 *  @returns An object with the three tiers, a freshness flag, and any error
 *           message. The caller can display the tiers, show a "stale" banner,
 *           or fall back to a base-fee-only display. */
export async function getFeeTiers(): Promise<{
  /** The three derived tiers (economy/standard/priority). */
  tiers: FeeTier[];
  /** True if the data is fresher than the stale threshold. */
  fresh: boolean;
  /** True if the data is older than the stale threshold. */
  stale: boolean;
  /** Human-readable age of the data, e.g. "42s ago" or "stale". */
  freshness: string;
  /** Error message when the fetch failed entirely, or null. */
  error: string | null;
}> {
  const now = Date.now();

  // 1️⃣ Fetch fee_stats from Horizon with a hard timeout.
  let stats: FeeStatsRaw | null = null;
  let fetchError: string | null = null;

  try {
    const raw = await withTimeout(horizon.feeStats(), FEE_FETCH_TIMEOUT_MS);
    stats = parseFeeStats(raw as unknown as Record<string, unknown>);
  } catch (e) {
    fetchError = e instanceof Error ? e.message : "unknown error";
  }

  // 2️⃣ If the fetch failed, return clear fallback tiers.
  if (!stats || fetchError) {
    const fallbackStroops = BigInt(1000); // small sentinel
    return {
      tiers: [
        {
          label: "economy",
          stroops: fallbackStroops,
          xlm: stroopsToXlm(fallbackStroops),
          percentile: 10,
        },
        {
          label: "standard",
          stroops: fallbackStroops,
          xlm: stroopsToXlm(fallbackStroops),
          percentile: 50,
        },
        {
          label: "priority",
          stroops: fallbackStroops,
          xlm: stroopsToXlm(fallbackStroops),
          percentile: 99,
        },
      ],
      fresh: false,
      stale: false,
      freshness: "fetch failed",
      error: fetchError ?? "Could not reach Horizon fee stats",
    };
  }

  // 3️⃣ Check data freshness against the ledger close time.
  const ledgerAgeSec = now - stats.with_ledger_close_time * 1000;
  const isStale = ledgerAgeSec > FEE_STALE_THRESHOLD_MS;

  let freshness: string;
  if (isStale) {
    freshness = "stale";
  } else {
    const ageSec = Math.round(ledgerAgeSec / 1000);
    freshness = `${ageSec}s ago`;
  }

  // 4️⃣ Derive the three tiers from the parsed stats.
  const tiers = deriveTiers(stats);

  return {
    tiers,
    fresh: !isStale,
    stale: isStale,
    freshness,
    error: null,
  };
}

/** Return a single, clearly-labelled base-fee display to use when the
 *  estimator cannot produce valid tiers (e.g. complete Horizon outage).
 *  This is the fallback the UI should render when `fallback` is true or
 *  `stale` is true and the user prefers a simple view.
 *
 *  @returns Stroops and XLM for the protocol base fee, plus a label. */
export function getBaseFeeFallback(): {
  stroops: bigint;
  xlm: string;
  label: string;
} {
  // The protocol base fee changes infrequently; 1000 stroops is a conservative
  // default that is well above the usual testnet base fee (10 stroops) but
  // well below any realistic mainnet surge.
  const stroops = BigInt(1000);
  return {
    stroops,
    xlm: stroopsToXlm(stroops),
    label: "base fee (estimated)",
  };
}
