import { Asset } from "@stellar/stellar-sdk";

import { horizon, withTimeout } from "./client";
import { describeHorizonReadError, horizonStatus, withReadRetry } from "./retry";
import {
  compareRational,
  formatRational,
  invertRational,
  rational,
  rationalFromPriceR,
  subtractRational,
  type Rational,
} from "./rational";
import { stroopsToAmount, toStroops } from "./validation";

/**
 * Read-only DEX orderbook (issue #48). UI-free.
 *
 * Prices stay exact rationals (`price_r` numerator/denominator) and
 * amounts stay BigInt stroops end to end — aggregation, cumulative depth,
 * spread, and pair-swap inversion never touch a float. Decimal strings
 * are produced only for display, rounded half-up at 7 places (see
 * `rational.ts`); the exact rational is retained alongside.
 *
 * Horizon semantics: for selling=base / buying=counter, a level's price
 * is counter-per-base and its amount is denominated in the base asset
 * (the asset being sold on asks, and the asset bids want to acquire).
 * Bids arrive best-first (highest price), asks best-first (lowest).
 *
 * Level cap policy: at most {@link MAX_ORDERBOOK_LEVELS} levels per side
 * are requested and {@link DISPLAY_ORDERBOOK_LEVELS} rendered, so a book
 * with thousands of levels cannot freeze the UI. Truncation is reported
 * (`truncatedLevels`), never silent; cumulative depth covers exactly the
 * levels returned, and the UI labels it as such.
 *
 * This is indicative data only: testnet books in particular can contain
 * self-trades and wash levels, so nothing here is presented as
 * trustworthy liquidity, and Nyx never places or cancels offers.
 */

/** Levels requested from Horizon per side. */
export const MAX_ORDERBOOK_LEVELS = 200;
/** Levels rendered per side; the rest are counted as truncated. */
export const DISPLAY_ORDERBOOK_LEVELS = 50;

/** An asset identity: native XLM, or code + full issuer. */
export interface AssetRef {
  /** "XLM" for native, otherwise the asset code. */
  code: string;
  /** Full issuer address; null for native XLM. */
  issuer: string | null;
}

export const NATIVE_ASSET: AssetRef = { code: "XLM", issuer: null };

export function assetKey(asset: AssetRef): string {
  return asset.issuer ? `${asset.code}:${asset.issuer}` : "native";
}

export function assetLabel(asset: AssetRef): string {
  return asset.issuer ? `${asset.code} (${asset.issuer})` : "XLM (native)";
}

export function parseAssetKey(key: string): AssetRef | null {
  if (key === "native") return NATIVE_ASSET;
  const sep = key.lastIndexOf(":");
  if (sep <= 0) return null;
  const code = key.slice(0, sep);
  const issuer = key.slice(sep + 1);
  if (!/^[A-Za-z0-9]{1,12}$/.test(code) || issuer.length !== 56) return null;
  return { code, issuer };
}

function toSdkAsset(asset: AssetRef): Asset {
  return asset.issuer ? new Asset(asset.code, asset.issuer) : Asset.native();
}

/** One aggregated price level, exact. */
export interface OrderbookLevel {
  /** Counter-per-base price, exact rational. */
  price: Rational;
  /** Display price, rounded half-up at 7 decimals. */
  priceDisplay: string;
  /** Level size in base-asset stroops. */
  amountStroops: bigint;
  amount: string;
  /** Running sum of base stroops from the best level to this one. */
  cumulativeStroops: bigint;
  cumulative: string;
  /**
   * Depth-bar width hint in basis points of the deepest cumulative level
   * on this side. The only non-exact number here; derived from the exact
   * ratio after all math, purely for rendering width.
   */
  depthBasisPoints: number;
}

export type OrderbookState = "two-sided" | "empty" | "bids-only" | "asks-only";

export interface Orderbook {
  base: AssetRef;
  counter: AssetRef;
  bids: OrderbookLevel[];
  asks: OrderbookLevel[];
  state: OrderbookState;
  bestBid: Rational | null;
  bestAsk: Rational | null;
  /** bestAsk − bestBid, exact; null unless two-sided. May be ≤ 0 crossed. */
  spread: Rational | null;
  spreadDisplay: string | null;
  /** Spread over mid-price ((bid+ask)/2), exact; null unless two-sided. */
  spreadRatioOfMid: Rational | null;
  /** Levels Horizon returned beyond the display cap, both sides. */
  truncatedLevels: number;
  fetchedAt: number;
}

interface RawLevel {
  price_r: { n: number | string; d: number | string };
  amount: string;
}

export interface RawOrderbook {
  bids?: RawLevel[];
  asks?: RawLevel[];
}

function parseLevels(raw: RawLevel[] | undefined): OrderbookLevel[] {
  const levels = (raw ?? []).slice(0, DISPLAY_ORDERBOOK_LEVELS);
  let cumulative = 0n;
  const parsed = levels.map((level) => {
    const price = rationalFromPriceR(level.price_r);
    const amountStroops = toStroops(level.amount);
    cumulative += amountStroops;
    return {
      price,
      priceDisplay: formatRational(price),
      amountStroops,
      amount: stroopsToAmount(amountStroops),
      cumulativeStroops: cumulative,
      cumulative: stroopsToAmount(cumulative),
      depthBasisPoints: 0,
    };
  });
  const deepest = parsed.length ? parsed[parsed.length - 1].cumulativeStroops : 0n;
  for (const level of parsed) {
    level.depthBasisPoints =
      deepest === 0n ? 0 : Number((level.cumulativeStroops * 10_000n) / deepest);
  }
  return parsed;
}

/**
 * Parse a Horizon orderbook payload into exact levels + spread.
 * Pure; the fixture-tested core. `fetchedAt` is injected for freshness.
 */
export function parseOrderbook(
  raw: RawOrderbook,
  base: AssetRef,
  counter: AssetRef,
  fetchedAt: number
): Orderbook {
  const bids = parseLevels(raw.bids);
  const asks = parseLevels(raw.asks);
  const truncatedLevels =
    Math.max(0, (raw.bids?.length ?? 0) - DISPLAY_ORDERBOOK_LEVELS) +
    Math.max(0, (raw.asks?.length ?? 0) - DISPLAY_ORDERBOOK_LEVELS);
  const bestBid = bids[0]?.price ?? null;
  const bestAsk = asks[0]?.price ?? null;
  const state: OrderbookState =
    bids.length && asks.length
      ? "two-sided"
      : bids.length
        ? "bids-only"
        : asks.length
          ? "asks-only"
          : "empty";
  let spread: Rational | null = null;
  let spreadRatioOfMid: Rational | null = null;
  if (bestBid && bestAsk) {
    spread = subtractRational(bestAsk, bestBid);
    // mid = (bid + ask) / 2; ratio = spread / mid = 2·spread / (bid + ask)
    const sumNum =
      bestBid.numerator * bestAsk.denominator + bestAsk.numerator * bestBid.denominator;
    const sumDen = bestBid.denominator * bestAsk.denominator;
    if (sumNum !== 0n) {
      spreadRatioOfMid = rational(
        2n * spread.numerator * sumDen,
        spread.denominator * sumNum
      );
    }
  }
  return {
    base,
    counter,
    bids,
    asks,
    state,
    bestBid,
    bestAsk,
    spread,
    spreadDisplay: spread ? formatRational(spread) : null,
    spreadRatioOfMid,
    truncatedLevels,
    fetchedAt,
  };
}

/**
 * Invert a book for the swapped pair direction: prices become exact
 * reciprocals, bids/asks swap sides, and amounts re-denominate from the
 * old base into the old counter (amount × price, floored to stroops —
 * the floor is documented; the original book remains the source of
 * truth and the UI refetches on swap rather than relying on this).
 * Pure; used to prove reciprocal correctness in tests.
 */
export function invertOrderbook(book: Orderbook): Orderbook {
  const invertSide = (levels: OrderbookLevel[]): OrderbookLevel[] => {
    let cumulative = 0n;
    const inverted = levels.map((level) => {
      const price = invertRational(level.price);
      // counter stroops = base stroops × price (counter per base)
      const amountStroops =
        (level.amountStroops * level.price.numerator) / level.price.denominator;
      cumulative += amountStroops;
      return {
        price,
        priceDisplay: formatRational(price),
        amountStroops,
        amount: stroopsToAmount(amountStroops),
        cumulativeStroops: cumulative,
        cumulative: stroopsToAmount(cumulative),
        depthBasisPoints: 0,
      };
    });
    // After inversion the best level is the former best of the other
    // side; ordering by price keeps best-first for the new direction.
    inverted.sort((a, b) => compareRational(a.price, b.price));
    let running = 0n;
    for (const level of inverted) {
      running += level.amountStroops;
      level.cumulativeStroops = running;
      level.cumulative = stroopsToAmount(running);
    }
    const deepest = inverted.length
      ? inverted[inverted.length - 1].cumulativeStroops
      : 0n;
    for (const level of inverted) {
      level.depthBasisPoints =
        deepest === 0n ? 0 : Number((level.cumulativeStroops * 10_000n) / deepest);
    }
    return inverted;
  };
  const bids = invertSide(book.asks);
  // Bids are best-first = highest price first.
  bids.sort((a, b) => compareRational(b.price, a.price));
  let running = 0n;
  for (const level of bids) {
    running += level.amountStroops;
    level.cumulativeStroops = running;
    level.cumulative = stroopsToAmount(running);
  }
  const asks = invertSide(book.bids);
  const raw: RawOrderbook = {
    bids: bids.map((l) => ({
      price_r: { n: l.price.numerator.toString(), d: l.price.denominator.toString() },
      amount: l.amount,
    })),
    asks: asks.map((l) => ({
      price_r: { n: l.price.numerator.toString(), d: l.price.denominator.toString() },
      amount: l.amount,
    })),
  };
  return parseOrderbook(raw, book.counter, book.base, book.fetchedAt);
}

/** The pair cannot be quoted (e.g. an issuer account no longer exists). */
export class OrderbookUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrderbookUnavailableError";
  }
}

/**
 * Fetch the live orderbook for base/counter from Horizon. Read-only;
 * bounded retry + timeout per app policy. A 404 (unknown asset/issuer)
 * becomes an explicit unavailable state, not an empty book.
 */
export async function fetchOrderbook(
  base: AssetRef,
  counter: AssetRef
): Promise<Orderbook> {
  try {
    const raw = await withReadRetry(() =>
      withTimeout(
        horizon
          .orderbook(toSdkAsset(base), toSdkAsset(counter))
          .limit(MAX_ORDERBOOK_LEVELS)
          .call()
      )
    );
    return parseOrderbook(raw as RawOrderbook, base, counter, Date.now());
  } catch (error) {
    if (horizonStatus(error) === 404) {
      throw new OrderbookUnavailableError(
        "Horizon has no orderbook for this pair. An issuer account may no longer exist, or the asset is unknown on this network."
      );
    }
    throw new Error(describeHorizonReadError(error));
  }
}
