import { horizon, withTimeout } from "./client";
import { withReadRetry } from "./retry";
import { stroopsToAmount, toStroops } from "./validation";

/**
 * Exact minimum-balance / available-vs-reserved math (issue #52). UI-free.
 *
 * Protocol formula (Stellar docs, "Minimum Balance"):
 *
 *   minimum balance = (2 + subentries − sponsored + sponsoring)
 *                     × base reserve
 *
 * where subentries counts trustlines (including liquidity-pool share
 * trustlines), offers, extra signers, and data entries; `sponsored` is
 * entries whose reserve another account pays, and `sponsoring` is entries
 * this account pays reserve for on behalf of others. Claimable balances
 * are not account subentries of the claimant (the sponsor/creator pays),
 * so they do not add to this account's count — Horizon's
 * `subentry_count` is authoritative and is what we use.
 *
 * Available-to-send:
 * - XLM: total − minimum balance − selling liabilities. Buying
 *   liabilities on the native line are XLM this account is set to
 *   *receive* from offers selling other assets, so subtracting them
 *   would double-count; only selling liabilities (XLM committed to
 *   open offers) reduce what can be sent.
 * - Issued asset: balance − selling liabilities (amount committed to
 *   open offers selling that asset).
 *
 * Reconciliation, to the stroop, before clamping:
 *   availableRaw + reserved (minimum balance) + selling liabilities
 *     = total
 * If liabilities/reserves exceed the balance, available clamps at zero
 * and the shortfall is reported explicitly — never negative spendable.
 *
 * All math is BigInt stroops; no floats. The base reserve comes from
 * Horizon ledger data (`base_reserve_in_stroops`) with the fetch time
 * attached. If that read fails, callers fall back to
 * {@link ESTIMATED_BASE_RESERVE_STROOPS} and MUST label the breakdown
 * estimated — the assumption is never silent.
 */

/** Fallback only, always labelled estimated: 0.5 XLM in stroops. */
export const ESTIMATED_BASE_RESERVE_STROOPS = 5_000_000n;

export interface NetworkReserveParams {
  baseReserveStroops: bigint;
  baseFeeStroops: bigint | null;
  /** Ledger sequence the params were read from; null when estimated. */
  ledgerSequence: number | null;
  fetchedAt: number;
  /** True when Horizon was unreachable and the fallback was used. */
  estimated: boolean;
}

/**
 * Read base reserve + base fee from the latest Horizon ledger. On any
 * failure returns the estimated fallback (labelled), never throws —
 * a reserves display must not take the dashboard down.
 */
export async function fetchNetworkReserveParams(): Promise<NetworkReserveParams> {
  try {
    const page = await withReadRetry(() =>
      withTimeout(horizon.ledgers().order("desc").limit(1).call())
    );
    const latest = page.records[0] as unknown as {
      sequence?: number;
      base_reserve_in_stroops?: number;
      base_fee_in_stroops?: number;
    };
    if (!latest || typeof latest.base_reserve_in_stroops !== "number") {
      throw new Error("Ledger record missing base reserve.");
    }
    return {
      baseReserveStroops: BigInt(latest.base_reserve_in_stroops),
      baseFeeStroops:
        typeof latest.base_fee_in_stroops === "number"
          ? BigInt(latest.base_fee_in_stroops)
          : null,
      ledgerSequence: latest.sequence ?? null,
      fetchedAt: Date.now(),
      estimated: false,
    };
  } catch {
    return {
      baseReserveStroops: ESTIMATED_BASE_RESERVE_STROOPS,
      baseFeeStroops: null,
      ledgerSequence: null,
      fetchedAt: Date.now(),
      estimated: true,
    };
  }
}

/** Raw Horizon balance line fields this module reads. */
export interface RawReserveBalanceLine {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
  selling_liabilities?: string;
  buying_liabilities?: string;
  liquidity_pool_id?: string;
}

/** Raw Horizon account fields this module reads. */
export interface RawReserveAccount {
  subentry_count?: number;
  num_sponsoring?: number;
  num_sponsored?: number;
  signers?: unknown[];
  data?: Record<string, string>;
  balances: RawReserveBalanceLine[];
}

/** Per-asset available breakdown. */
export interface AssetAvailability {
  assetCode: string;
  assetIssuer: string | null;
  totalStroops: bigint;
  total: string;
  sellingLiabilitiesStroops: bigint;
  sellingLiabilities: string;
  buyingLiabilitiesStroops: bigint;
  buyingLiabilities: string;
  /** Reserved against this asset (XLM only; 0 for issued assets). */
  reservedStroops: bigint;
  reserved: string;
  /** Unclamped available; negative means shortfall. */
  availableRawStroops: bigint;
  /** Available-to-send, clamped at zero. */
  availableStroops: bigint;
  available: string;
  /** Amount by which reserves+liabilities exceed total (0 when fine). */
  shortfallStroops: bigint;
  shortfall: string;
}

export interface ReserveBreakdown {
  baseReserveStroops: bigint;
  baseReserve: string;
  estimated: boolean;
  subentryCount: number;
  /** Best-effort composition of subentries from account data. */
  composition: {
    trustlines: number;
    poolShareTrustlines: number;
    extraSigners: number;
    dataEntries: number;
    /** Remainder attributed to offers; null if data is inconsistent. */
    offers: number | null;
  };
  numSponsoring: number;
  numSponsored: number;
  /** (2 + subentries − sponsored + sponsoring) × base reserve. */
  minimumBalanceStroops: bigint;
  minimumBalance: string;
  /** The "2 × base reserve" account component. */
  accountComponentStroops: bigint;
  subentryComponentStroops: bigint;
  sponsorshipComponentStroops: bigint;
  assets: AssetAvailability[];
  /** XLM row convenience (null when no native line). */
  xlm: AssetAvailability | null;
  /** Sponsorship present — breakdown shows it explicitly. */
  hasSponsorship: boolean;
}

/**
 * Compute the full breakdown for an account. Pure given params;
 * fixture-tested. A base-reserve change in params flows through with
 * no code change.
 */
export function computeReserveBreakdown(
  account: RawReserveAccount,
  params: Pick<NetworkReserveParams, "baseReserveStroops" | "estimated">
): ReserveBreakdown {
  const baseReserve = params.baseReserveStroops;
  const subentryCount = Math.max(0, Math.trunc(account.subentry_count ?? 0));
  const numSponsoring = Math.max(0, Math.trunc(account.num_sponsoring ?? 0));
  const numSponsored = Math.max(0, Math.trunc(account.num_sponsored ?? 0));

  const lines = account.balances ?? [];
  const trustlines = lines.filter(
    (l) => l.asset_type === "credit_alphanum4" || l.asset_type === "credit_alphanum12"
  ).length;
  const poolShareTrustlines = lines.filter(
    (l) => l.asset_type === "liquidity_pool"
  ).length;
  const extraSigners = Math.max(0, (account.signers?.length ?? 1) - 1);
  const dataEntries = account.data ? Object.keys(account.data).length : 0;
  const accounted = trustlines + poolShareTrustlines + extraSigners + dataEntries;
  const offers = subentryCount >= accounted ? subentryCount - accounted : null;

  const accountComponent = 2n * baseReserve;
  const subentryComponent = BigInt(subentryCount) * baseReserve;
  const sponsorshipComponent = BigInt(numSponsoring - numSponsored) * baseReserve;
  const minimumBalance = accountComponent + subentryComponent + sponsorshipComponent;

  const assets: AssetAvailability[] = lines.map((line) => {
    const isNative = line.asset_type === "native";
    const totalStroops = toStroops(line.balance);
    const selling = toStroops(line.selling_liabilities ?? "0");
    const buying = toStroops(line.buying_liabilities ?? "0");
    const reservedStroops = isNative ? minimumBalance : 0n;
    const availableRaw = totalStroops - reservedStroops - selling;
    const available = availableRaw > 0n ? availableRaw : 0n;
    const shortfall = availableRaw < 0n ? -availableRaw : 0n;
    return {
      assetCode: isNative ? "native" : (line.asset_code ?? "?"),
      assetIssuer: isNative ? null : (line.asset_issuer ?? null),
      totalStroops,
      total: stroopsToAmount(totalStroops),
      sellingLiabilitiesStroops: selling,
      sellingLiabilities: stroopsToAmount(selling),
      buyingLiabilitiesStroops: buying,
      buyingLiabilities: stroopsToAmount(buying),
      reservedStroops,
      reserved: stroopsToAmount(reservedStroops),
      availableRawStroops: availableRaw,
      availableStroops: available,
      available: stroopsToAmount(available),
      shortfallStroops: shortfall,
      shortfall: stroopsToAmount(shortfall),
    };
  });

  return {
    baseReserveStroops: baseReserve,
    baseReserve: stroopsToAmount(baseReserve),
    estimated: params.estimated,
    subentryCount,
    composition: {
      trustlines,
      poolShareTrustlines,
      extraSigners,
      dataEntries,
      offers,
    },
    numSponsoring,
    numSponsored,
    minimumBalanceStroops: minimumBalance,
    minimumBalance: stroopsToAmount(minimumBalance),
    accountComponentStroops: accountComponent,
    subentryComponentStroops: subentryComponent,
    sponsorshipComponentStroops: sponsorshipComponent,
    assets,
    xlm: assets.find((a) => a.assetCode === "native") ?? null,
    hasSponsorship: numSponsoring > 0 || numSponsored > 0,
  };
}
