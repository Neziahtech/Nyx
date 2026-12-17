import type { Horizon } from "@stellar/stellar-sdk";

import { horizon, withTimeout } from "./client";
import { describeHorizonReadError, horizonStatus, withReadRetry } from "./retry";

/**
 * Fetch and normalise open DEX offers for a connected account.
 *
 * Reads are safe to repeat, so every call goes through the standard
 * timeout + read-retry posture from client.ts and retry.ts.
 *
 * No write path exists here: Nyx is a read-only offers viewer.
 */

/** How many offers to fetch per page (Horizon max is 200). */
export const OFFERS_PAGE_LIMIT = 100;

/** Reserve cost of a single open offer sub-entry, in XLM. */
export const OFFER_RESERVE_XLM = "0.5";

/** An asset on one side of an offer. */
export interface OfferAsset {
  /** "native" for XLM; the asset code otherwise (e.g. "USDC"). */
  code: string;
  /** Issuer address for issued assets; undefined for XLM. */
  issuer?: string;
}

/**
 * A price expressed as an exact rational (n/d) with no floating-point
 * conversion. Horizon returns numerator and denominator separately, so
 * we keep them as strings and format for display only at render time.
 */
export interface RationalPrice {
  /** Numerator (top), as a decimal integer string. */
  n: string;
  /** Denominator (bottom), as a decimal integer string. */
  d: string;
}

/** A normalised open offer ready for display. */
export interface OpenOffer {
  /** Horizon offer ID (string to avoid BigInt in JSON). */
  id: string;
  /** Asset being sold (the account's side). */
  selling: OfferAsset;
  /** Asset being bought. */
  buying: OfferAsset;
  /** Amount of `selling` asset remaining in the offer (decimal string, 7dp). */
  amount: string;
  /** Price as an exact rational; use formatRationalPrice for display. */
  price: RationalPrice;
}

/** Result of a single fetch: the normalised offers and a pagination cursor. */
export interface OffersPage {
  offers: OpenOffer[];
  /**
   * Paging token for the next page, or null when this is the last page.
   * Pass to fetchOffersPage as `cursor` to load older offers.
   */
  nextCursor: string | null;
  /** Whether Horizon returned a full page, meaning there may be more. */
  hasMore: boolean;
}

/**
 * Raw Horizon offer record shape. The SDK type union is wide; we read the
 * on-wire fields directly for stability across SDK versions.
 */
interface RawOffer {
  id: string | number;
  selling: { asset_type: string; asset_code?: string; asset_issuer?: string };
  buying: { asset_type: string; asset_code?: string; asset_issuer?: string };
  amount: string;
  price_r: { n: number; d: number };
  paging_token: string;
}

function normaliseAsset(raw: RawOffer["selling"]): OfferAsset {
  if (raw.asset_type === "native") return { code: "native" };
  return {
    code: raw.asset_code ?? "?",
    issuer: raw.asset_issuer,
  };
}

function normaliseOffer(raw: RawOffer): OpenOffer {
  return {
    id: String(raw.id),
    selling: normaliseAsset(raw.selling),
    buying: normaliseAsset(raw.buying),
    amount: raw.amount,
    price: {
      n: String(raw.price_r.n),
      d: String(raw.price_r.d),
    },
  };
}

/**
 * Format a rational price for display.
 *
 * When the denominator is 1 the fraction is exact (e.g. "10 / 1" → "10").
 * When it is not 1 we show n/d so the user sees the exact ratio with no
 * floating-point rounding (e.g. n=1, d=3 → "1/3", not "0.3333333…").
 */
export function formatRationalPrice(price: RationalPrice): string {
  if (price.d === "1") return price.n;
  return `${price.n}/${price.d}`;
}

/**
 * Fetch open offers for `publicKey` from Horizon.
 *
 * Respects the app-wide timeout and read-retry posture; throws a
 * descriptive error (from describeHorizonReadError) on failure so callers
 * can surface it directly to the user.
 *
 * @param publicKey  The G-address of the connected account.
 * @param cursor     Paging token from a previous OffersPage.nextCursor; omit
 *                   for the first page.
 * @throws {AccountNotFundedError} propagated from a 404 so callers can reuse
 *   existing not-funded messaging.
 * @throws {Error} with a plain-language message on timeout / network failure.
 */
export async function fetchOffersPage(
  publicKey: string,
  cursor?: string
): Promise<OffersPage> {
  try {
    let builder = horizon
      .offers()
      .forAccount(publicKey)
      .limit(OFFERS_PAGE_LIMIT)
      .order("asc");

    if (cursor) {
      builder = builder.cursor(cursor);
    }

    const response = (await withReadRetry(() => withTimeout(builder.call()))) as {
      records: RawOffer[];
      _links?: { next?: { href?: string } };
    };

    const records: RawOffer[] = response.records ?? [];
    const offers = records.map(normaliseOffer);

    // Determine the next cursor from _links first (the Horizon REST shape),
    // then fall back to the last paging token (SDK collection shape), matching
    // the pattern used by fetchHistoryPage in payments.ts.
    let nextCursor: string | null = null;
    const nextHref = response._links?.next?.href;
    if (nextHref) {
      try {
        const url = new URL(nextHref);
        const c = url.searchParams.get("cursor");
        if (c) nextCursor = c;
      } catch {
        // Malformed href: fall through to paging_token fallback.
      }
    }
    if (!nextCursor && records.length > 0) {
      const last = records[records.length - 1];
      if (last.paging_token) nextCursor = last.paging_token;
    }

    const hasMore = records.length === OFFERS_PAGE_LIMIT;
    // Clear nextCursor when this is not a full page — there is nothing more.
    if (!hasMore) nextCursor = null;

    return { offers, nextCursor, hasMore };
  } catch (error) {
    if (horizonStatus(error) === 404) {
      // Re-throw as AccountNotFundedError so the UI can reuse the existing
      // not-funded message instead of showing an empty offers list.
      const { AccountNotFundedError } = await import("./account");
      throw new AccountNotFundedError(publicKey);
    }
    throw new Error(describeHorizonReadError(error));
  }
}
