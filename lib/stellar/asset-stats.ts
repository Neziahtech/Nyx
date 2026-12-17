import { horizon, withTimeout } from "./client";
import { describeHorizonReadError, horizonStatus, withReadRetry } from "./retry";

/** Horizon's exact decimal strings, with null for fields it did not report. */
export interface AssetStats {
  amount: string;
  numAccounts: number;
  balances: {
    authorized: string | null;
    authorizedToMaintainLiabilities: string | null;
    unauthorized: string | null;
    claimable: string | null;
    pool: string | null;
  };
}

export type AssetStatsResult =
  { kind: "found"; stats: AssetStats } | { kind: "not-found" };

/** A malformed Horizon response or a mapped Horizon request failure. */
export class AssetStatsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssetStatsError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactAmount(value: unknown, field: string, optional = false): string | null {
  if (value === undefined || value === null) {
    if (optional) return null;
    throw new AssetStatsError(`Horizon did not return ${field}.`);
  }
  if (typeof value !== "string" || !/^-?\d+(?:\.\d+)?$/.test(value)) {
    throw new AssetStatsError(`Horizon returned an invalid ${field} amount.`);
  }
  return value;
}

/**
 * Validate and map the Horizon asset record without converting any amount
 * through a JavaScript number.
 */
export function normalizeAssetStats(record: unknown): AssetStats {
  if (!isRecord(record))
    throw new AssetStatsError("Horizon returned invalid asset data.");
  const accounts = record.num_accounts;
  if (typeof accounts !== "number" || !Number.isSafeInteger(accounts) || accounts < 0) {
    throw new AssetStatsError("Horizon returned an invalid account count.");
  }
  if (!isRecord(record.balances)) {
    throw new AssetStatsError("Horizon did not return an asset balance breakdown.");
  }

  const breakdown = record.balances;
  return {
    amount: exactAmount(record.amount, "total supply")!,
    numAccounts: accounts,
    balances: {
      authorized: exactAmount(breakdown.authorized, "authorised", true),
      authorizedToMaintainLiabilities: exactAmount(
        breakdown.authorized_to_maintain_liabilities,
        "authorised-to-maintain-liabilities",
        true
      ),
      unauthorized: exactAmount(breakdown.unauthorized, "unauthorized", true),
      claimable: exactAmount(breakdown.claimable, "claimable", true),
      pool: exactAmount(breakdown.liquidity_pools ?? breakdown.pool, "pool", true),
    },
  };
}

/**
 * Fetch statistics for one exact code+issuer pair. Horizon may return an
 * empty collection when the asset has no trustlines anywhere.
 */
export async function loadAssetStats(
  assetCode: string,
  assetIssuer: string
): Promise<AssetStatsResult> {
  try {
    const page = await withReadRetry(() =>
      withTimeout(horizon.assets().forCode(assetCode).forIssuer(assetIssuer).call())
    );
    const records = (page as { records?: unknown }).records;
    if (!Array.isArray(records)) {
      throw new AssetStatsError("Horizon returned invalid asset data.");
    }
    if (records.length === 0) {
      return { kind: "not-found" };
    }
    return { kind: "found", stats: normalizeAssetStats(records[0]) };
  } catch (error) {
    if (horizonStatus(error) === 404) return { kind: "not-found" };
    if (error instanceof AssetStatsError) throw error;
    throw new AssetStatsError(describeHorizonReadError(error));
  }
}

/** Add grouping separators without changing any decimal digits or precision. */
export function formatExactAmount(value: string): string {
  const [whole, fraction] = value.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}
