import type { HistoryEntry } from "../stellar/payments";
import { stroopsToAmount, toStroops } from "../stellar/validation";

/**
 * Monthly activity summary over the history entries that are loaded in the
 * UI. Totals are exact: every amount is converted to stroops (BigInt) with
 * the `lib/stellar/validation.ts` helpers and never touches a float.
 *
 * Rules:
 * - Rows are bucketed by local calendar month (same timezone handling as
 *   `lib/history/grouping.ts`, so a row's month matches its day heading).
 * - Assets are keyed by code + issuer. Native XLM is its own key and never
 *   merges with an issued asset that happens to be called "XLM".
 * - Failed entries are counted but never added to received/sent/net.
 * - Self-payments (counterparty is the account itself) are counted and
 *   totalled separately, never in received/sent, so they can't inflate
 *   either side.
 * - Duplicate rows (same id, e.g. overlapping pages) are counted once.
 * - This is the summary of loaded rows only; it says nothing about history
 *   that has not been fetched, and implies no price or fiat value.
 */

const AMOUNT_PATTERN = /^\d+(\.\d{1,7})?$/;

export interface AssetMonthSummary {
  /** Stable key: "native" or "CODE:ISSUER". */
  key: string;
  /** "native" for XLM, otherwise the asset code. */
  assetCode: string;
  assetIssuer?: string;
  /** Total received in stroops (successful, non-self rows only). */
  receivedStroops: bigint;
  /** Total sent in stroops (successful, non-self rows only). */
  sentStroops: bigint;
  /** received - sent, in stroops; may be negative. */
  netStroops: bigint;
  /** Successful, non-self rows that contributed to received/sent. */
  entryCount: number;
  /** Successful self-payments; not part of received/sent/net. */
  selfPaymentCount: number;
  /** Total moved in successful self-payments, in stroops. */
  selfPaymentStroops: bigint;
  /** Failed rows for this asset; never part of any total. */
  failedCount: number;
}

export interface MonthSummary {
  /** "YYYY-MM" in the summary's timezone. */
  key: string;
  /** e.g. "December 2026". */
  label: string;
  assets: AssetMonthSummary[];
  /** Successful, non-self rows across all assets this month. */
  entryCount: number;
  selfPaymentCount: number;
  failedCount: number;
}

export interface HistorySummary {
  /** Newest month first. */
  months: MonthSummary[];
  /** Unique loaded rows considered (including failed/self/unreadable). */
  totalEntries: number;
  /** Rows skipped because their date or amount could not be read exactly. */
  skippedCount: number;
}

export interface SummariseOptions {
  /** The wallet's own address; enables self-payment detection. */
  accountId?: string;
  /** IANA timezone for month boundaries; defaults to the device zone. */
  timeZone?: string;
}

function monthKey(value: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(value);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}`;
}

/** "2026-12" → "December 2026" (locale aware, timezone independent). */
export function formatMonthLabel(key: string): string {
  const [year, month] = key.split("-").map(Number);
  return new Intl.DateTimeFormat(undefined, {
    timeZone: "UTC",
    month: "long",
    year: "numeric",
  }).format(new Date(Date.UTC(year, month - 1, 15, 12)));
}

/** Asset key: native XLM is always "native", issued assets are "CODE:ISSUER". */
export function assetKey(entry: Pick<HistoryEntry, "assetCode" | "assetIssuer">): string {
  if (entry.assetCode === "native" && !entry.assetIssuer) return "native";
  return `${entry.assetCode}:${entry.assetIssuer ?? ""}`;
}

/** Display label for an asset key; issued lookalikes always show their issuer. */
export function formatAssetLabel(
  asset: Pick<AssetMonthSummary, "assetCode" | "assetIssuer" | "key">
): string {
  if (asset.key === "native") return "XLM (native)";
  const issuer = asset.assetIssuer;
  if (!issuer) return asset.assetCode;
  return `${asset.assetCode} · ${issuer.slice(0, 4)}…${issuer.slice(-4)}`;
}

/** Format a signed stroop amount exactly, e.g. -15000000n → "-1.5". */
export function formatStroops(stroops: bigint): string {
  if (stroops < 0n) return `-${stroopsToAmount(-stroops)}`;
  return stroopsToAmount(stroops);
}

function parseStroops(amount: string): bigint | null {
  const trimmed = amount.trim();
  if (!AMOUNT_PATTERN.test(trimmed)) return null;
  return toStroops(trimmed);
}

function compareAssets(a: AssetMonthSummary, b: AssetMonthSummary): number {
  if (a.key === "native") return b.key === "native" ? 0 : -1;
  if (b.key === "native") return 1;
  if (a.assetCode !== b.assetCode) return a.assetCode < b.assetCode ? -1 : 1;
  const ai = a.assetIssuer ?? "";
  const bi = b.assetIssuer ?? "";
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}

/**
 * Summarise loaded history rows by local calendar month and asset.
 * Pure and order independent: appending a page and re-running gives the
 * same result as summarising all rows at once.
 */
export function summariseHistory(
  entries: readonly HistoryEntry[],
  options: SummariseOptions = {}
): HistorySummary {
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const accountId = options.accountId;
  const seen = new Set<string>();
  const months = new Map<string, Map<string, AssetMonthSummary>>();
  const monthCounts = new Map<
    string,
    { entryCount: number; selfPaymentCount: number; failedCount: number }
  >();
  let totalEntries = 0;
  let skippedCount = 0;

  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    totalEntries += 1;

    const date = new Date(entry.createdAt);
    const stroops = parseStroops(entry.amount);
    if (Number.isNaN(date.getTime()) || stroops === null) {
      skippedCount += 1;
      continue;
    }

    const mKey = monthKey(date, timeZone);
    let assets = months.get(mKey);
    let counts = monthCounts.get(mKey);
    if (!assets || !counts) {
      assets = new Map();
      counts = { entryCount: 0, selfPaymentCount: 0, failedCount: 0 };
      months.set(mKey, assets);
      monthCounts.set(mKey, counts);
    }

    const aKey = assetKey(entry);
    let asset = assets.get(aKey);
    if (!asset) {
      asset = {
        key: aKey,
        assetCode: entry.assetCode,
        assetIssuer: aKey === "native" ? undefined : entry.assetIssuer,
        receivedStroops: 0n,
        sentStroops: 0n,
        netStroops: 0n,
        entryCount: 0,
        selfPaymentCount: 0,
        selfPaymentStroops: 0n,
        failedCount: 0,
      };
      assets.set(aKey, asset);
    }

    if (!entry.successful) {
      asset.failedCount += 1;
      counts.failedCount += 1;
      continue;
    }

    if (accountId && entry.counterparty === accountId) {
      asset.selfPaymentCount += 1;
      asset.selfPaymentStroops += stroops;
      counts.selfPaymentCount += 1;
      continue;
    }

    if (entry.direction === "received") asset.receivedStroops += stroops;
    else asset.sentStroops += stroops;
    asset.netStroops = asset.receivedStroops - asset.sentStroops;
    asset.entryCount += 1;
    counts.entryCount += 1;
  }

  const result: MonthSummary[] = Array.from(months.keys())
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
    .map((key) => {
      const counts = monthCounts.get(key)!;
      return {
        key,
        label: formatMonthLabel(key),
        assets: Array.from(months.get(key)!.values()).sort(compareAssets),
        ...counts,
      };
    });

  return { months: result, totalEntries, skippedCount };
}
