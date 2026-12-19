import { Asset } from "@stellar/stellar-sdk";

import { horizon, withTimeout } from "./client";
import { describeHorizonReadError, horizonStatus, withReadRetry } from "./retry";
import { NATIVE_ASSET, assetKey, type AssetRef } from "./orderbook";
import { formatRational, invertRational, rational, type Rational } from "./rational";
import { stroopsToAmount, toStroops } from "./validation";

/**
 * Recent DEX trades for an asset pair (issue #116). Read-only, UI-free.
 *
 * Amounts are BigInt stroops parsed straight from Horizon's decimal
 * strings and prices are exact rationals (`price: { n, d }`), so nothing
 * passes through a float. A price is only turned into a decimal string for
 * display, rounded half-up at 7 places (see `rational.ts`); `priceExact`
 * says whether that string is the exact value.
 *
 * Orientation: every trade is normalised to the requested pair. Price is
 * always COUNTER per BASE and amounts are in the requested base/counter,
 * even if Horizon reports a record with the assets the other way round
 * (then amounts swap, the price inverts, and the offer side flips).
 *
 * Offer side comes from Horizon's `base_is_seller` ("which party of the
 * trade made the sell offer") and is reported as-is; it is `not-reported`
 * when Horizon omits it (some liquidity-pool trades).
 */

/** Trades requested per page. */
export const TRADES_PAGE_SIZE = 50;

export type TradeType = "orderbook" | "liquidity_pool" | "unknown";
/** Which side the resting offer was on, relative to the requested base asset. */
export type OfferSide = "sold-base" | "bought-base" | "not-reported";

export interface Trade {
  /** Horizon trade id; unique, used to de-duplicate across pages and refreshes. */
  id: string;
  pagingToken: string;
  /** Ledger close time, ISO 8601 as reported by Horizon. */
  closedAt: string;
  closedAtMs: number;
  type: TradeType;
  baseAmountStroops: bigint;
  baseAmount: string;
  counterAmountStroops: bigint;
  counterAmount: string;
  /** Counter per base, exact. */
  price: Rational;
  /** Price rounded half-up at 7 decimals. */
  priceDisplay: string;
  /** True when `priceDisplay` is exactly the price (no rounding applied). */
  priceExact: boolean;
  offerSide: OfferSide;
}

const AMOUNT_PATTERN = /^\d+(\.\d{1,7})?$/;

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function assetFromRecord(
  raw: Record<string, unknown>,
  side: "base" | "counter"
): AssetRef | null {
  const type = raw[`${side}_asset_type`];
  if (type === "native") return NATIVE_ASSET;
  const code = text(raw[`${side}_asset_code`]);
  const issuer = text(raw[`${side}_asset_issuer`]);
  return code && issuer ? { code, issuer } : null;
}

function parsePrice(raw: unknown): Rational | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { n, d } = raw as { n?: unknown; d?: unknown };
  try {
    if (
      (typeof n !== "string" && typeof n !== "number") ||
      (typeof d !== "string" && typeof d !== "number")
    ) {
      return null;
    }
    const num = BigInt(n);
    const den = BigInt(d);
    if (num <= 0n || den <= 0n) return null;
    return rational(num, den);
  } catch {
    return null;
  }
}

function toOfferSide(baseIsSeller: unknown): OfferSide {
  return baseIsSeller === true
    ? "sold-base"
    : baseIsSeller === false
      ? "bought-base"
      : "not-reported";
}

/**
 * Normalise one raw Horizon trade record to the requested pair. Returns
 * null for records that are malformed or belong to a different pair, so one
 * bad record never blanks the list. Pure.
 */
export function parseTrade(
  raw: unknown,
  base: AssetRef,
  counter: AssetRef
): Trade | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const id = text(r.id);
  const pagingToken = text(r.paging_token);
  const closedAt = text(r.ledger_close_time);
  if (!id || !pagingToken || !closedAt) return null;
  const closedAtMs = Date.parse(closedAt);
  if (Number.isNaN(closedAtMs)) return null;

  const recBase = assetFromRecord(r, "base");
  const recCounter = assetFromRecord(r, "counter");
  if (!recBase || !recCounter) return null;
  const sameOrientation =
    assetKey(recBase) === assetKey(base) && assetKey(recCounter) === assetKey(counter);
  const flipped =
    assetKey(recBase) === assetKey(counter) && assetKey(recCounter) === assetKey(base);
  if (!sameOrientation && !flipped) return null;

  const baseText = text(r.base_amount);
  const counterText = text(r.counter_amount);
  if (!baseText || !counterText) return null;
  if (!AMOUNT_PATTERN.test(baseText) || !AMOUNT_PATTERN.test(counterText)) return null;
  const recBaseStroops = toStroops(baseText);
  const recCounterStroops = toStroops(counterText);
  if (recBaseStroops <= 0n || recCounterStroops <= 0n) return null;

  // Record-orientation price (record counter per record base).
  const recPrice = parsePrice(r.price) ?? rational(recCounterStroops, recBaseStroops);

  const price = flipped ? invertRational(recPrice) : recPrice;
  const baseAmountStroops = flipped ? recCounterStroops : recBaseStroops;
  const counterAmountStroops = flipped ? recBaseStroops : recCounterStroops;
  const recSide = toOfferSide(r.base_is_seller);
  const offerSide: OfferSide = flipped
    ? recSide === "sold-base"
      ? "bought-base"
      : recSide === "bought-base"
        ? "sold-base"
        : "not-reported"
    : recSide;

  const tradeType = r.trade_type;
  return {
    id,
    pagingToken,
    closedAt,
    closedAtMs,
    type:
      tradeType === "orderbook" || tradeType === "liquidity_pool" ? tradeType : "unknown",
    baseAmountStroops,
    baseAmount: stroopsToAmount(baseAmountStroops),
    counterAmountStroops,
    counterAmount: stroopsToAmount(counterAmountStroops),
    price,
    priceDisplay: formatRational(price),
    // Exact at 7 dp iff 10^7 · n / d is a whole number.
    priceExact: (10_000_000n * price.numerator) % price.denominator === 0n,
    offerSide,
  };
}

export interface TradesPage {
  trades: Trade[];
  /** Cursor for the next (older) page; null when there is nothing further. */
  nextCursor: string | null;
  /** False once history is exhausted (a short page, or a cursor that did not advance). */
  hasMore: boolean;
  /** Records Horizon returned that could not be parsed or did not match the pair. */
  skipped: number;
  fetchedAt: number;
}

/**
 * Parse a Horizon `/trades` page (newest first). The cursor comes from the
 * last RAW record so paging continues even if that record was skipped. A
 * page shorter than `limit` is the end of history; a full page may still be
 * the last one, which the next (empty) fetch resolves cleanly. Pure.
 */
export function parseTradesPage(
  records: unknown,
  base: AssetRef,
  counter: AssetRef,
  options: { limit?: number; requestCursor?: string | null; fetchedAt: number }
): TradesPage {
  const limit = options.limit ?? TRADES_PAGE_SIZE;
  const list = Array.isArray(records) ? records : [];
  const trades: Trade[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const record of list) {
    const trade = parseTrade(record, base, counter);
    if (!trade) {
      skipped++;
    } else if (!seen.has(trade.id)) {
      seen.add(trade.id);
      trades.push(trade);
    }
  }
  const last = list[list.length - 1] as { paging_token?: unknown } | undefined;
  const lastToken = text(last?.paging_token);
  const advanced = lastToken !== null && lastToken !== (options.requestCursor ?? null);
  const hasMore = list.length >= limit && advanced;
  return {
    trades,
    nextCursor: hasMore ? lastToken : null,
    hasMore,
    skipped,
    fetchedAt: options.fetchedAt,
  };
}

/** Append an older page, dropping any trade already loaded (by id). */
export function appendTrades(
  existing: readonly Trade[],
  incoming: readonly Trade[]
): Trade[] {
  const ids = new Set(existing.map((t) => t.id));
  return [...existing, ...incoming.filter((t) => !ids.has(t.id))];
}

/**
 * Fold a freshly fetched FIRST page into the trades already on screen.
 * New trades are prepended and duplicates dropped. If a full page shares no
 * trade with what is loaded, more trades arrived than one page holds and a
 * gap would open; then `reset` is true and the page replaces the list.
 */
export function applyRefresh(
  existing: readonly Trade[],
  firstPage: TradesPage
): { trades: Trade[]; reset: boolean } {
  if (existing.length === 0) return { trades: firstPage.trades, reset: true };
  const ids = new Set(existing.map((t) => t.id));
  const overlaps = firstPage.trades.some((t) => ids.has(t.id));
  if (!overlaps && firstPage.hasMore) return { trades: firstPage.trades, reset: true };
  const fresh = firstPage.trades.filter((t) => !ids.has(t.id));
  return { trades: [...fresh, ...existing], reset: false };
}

/** Horizon has no trade data for this pair (e.g. an unknown asset or issuer). */
export class TradesUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TradesUnavailableError";
  }
}

function toSdkAsset(asset: AssetRef): Asset {
  return asset.issuer ? new Asset(asset.code, asset.issuer) : Asset.native();
}

/**
 * Fetch one page of recent trades for base/counter from Horizon, newest
 * first. Read-only; bounded retry/backoff for 429/5xx and the app-wide
 * timeout. Pass the previous page's `nextCursor` to continue into history.
 */
export async function fetchTradesPage(
  base: AssetRef,
  counter: AssetRef,
  options: { cursor?: string | null; limit?: number } = {}
): Promise<TradesPage> {
  const limit = options.limit ?? TRADES_PAGE_SIZE;
  try {
    let builder = horizon
      .trades()
      .forAssetPair(toSdkAsset(base), toSdkAsset(counter))
      .order("desc")
      .limit(limit);
    if (options.cursor) builder = builder.cursor(options.cursor);
    const response = await withReadRetry(() => withTimeout(builder.call()));
    return parseTradesPage((response as { records?: unknown }).records, base, counter, {
      limit,
      requestCursor: options.cursor ?? null,
      fetchedAt: Date.now(),
    });
  } catch (error) {
    if (horizonStatus(error) === 404) {
      throw new TradesUnavailableError(
        "Horizon has no trade data for this pair. An issuer account may not exist on this network."
      );
    }
    throw new Error(describeHorizonReadError(error));
  }
}
