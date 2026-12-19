import { Asset } from "@stellar/stellar-sdk";

import { horizon, withTimeout } from "./client";
import { describeHorizonReadError, withReadRetry } from "./retry";
import { formatRational, rational, type Rational } from "./rational";
import { assetKey, type AssetRef } from "./orderbook";
import { isValidAmount, stroopsToAmount, toStroops } from "./validation";

/**
 * Read-only swap quotes via Horizon path-finding (issue #49). UI-free.
 *
 * Amounts are BigInt stroops and the effective rate is an exact rational
 * (destination stroops / source stroops) — no floats. This module only
 * *quotes*: building, signing, and submitting path payments are
 * maintainer-only (see the ADR in docs/architecture.md), and nothing
 * here constructs a transaction.
 *
 * Hop policy: intermediate assets that are native or credit_alphanum are
 * shown with code + full issuer. Liquidity-pool-share hops cannot be
 * named as a code+issuer asset a user can hold a trustline for in Nyx,
 * so any path containing one is excluded and counted
 * (`excludedPoolSharePaths`) rather than presented as a normal hop.
 * Muxed accounts never appear as path assets in Horizon responses.
 *
 * Quote honesty: a quote is a snapshot of path-finding at fetch time.
 * It expires after {@link QUOTE_TTL_MS}; the UI invalidates it visibly
 * and requotes. Horizon returns the achievable amounts for the exact
 * requested input, so a quote at the liquidity boundary never overstates
 * the destination amount — we display Horizon's amounts verbatim
 * (re-expressed in stroops), never an extrapolation.
 */

/** How long a quote may be displayed as current. */
export const QUOTE_TTL_MS = 15_000;

/** Slippage design parameter bounds, in basis points (ADR, not execution). */
export const MAX_SLIPPAGE_BPS = 5_000;

export type QuoteMode = "strict-send" | "strict-receive";

export interface QuoteRequest {
  mode: QuoteMode;
  source: AssetRef;
  destination: AssetRef;
  /** Exact input amount string (source amount or destination amount). */
  amount: string;
}

/** One quoted path, exact. */
export interface PathQuote {
  source: AssetRef;
  destination: AssetRef;
  sourceAmountStroops: bigint;
  sourceAmount: string;
  destinationAmountStroops: bigint;
  destinationAmount: string;
  /** Intermediate hop assets in order (may be empty = direct). */
  path: AssetRef[];
  /** destination / source, exact rational. */
  effectiveRate: Rational;
  effectiveRateDisplay: string;
  /** Hops through assets the user does not trust (empty when all trusted). */
  untrustedHops: AssetRef[];
  /** Source amount exceeds the user's available source balance. */
  unaffordable: boolean;
}

export type QuoteState =
  "quoted" | "no-path" | "destination-no-trustline" | "untrusted-intermediate-only";

export interface QuoteResult {
  state: QuoteState;
  mode: QuoteMode;
  quotes: PathQuote[];
  /** Paths dropped by the pool-share hop policy. */
  excludedPoolSharePaths: number;
  fetchedAt: number;
  expiresAt: number;
}

interface RawPathAsset {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
}

interface RawPathRecord {
  source_asset_type: string;
  source_asset_code?: string;
  source_asset_issuer?: string;
  source_amount: string;
  destination_asset_type: string;
  destination_asset_code?: string;
  destination_asset_issuer?: string;
  destination_amount: string;
  path: RawPathAsset[];
}

function rawToAsset(raw: RawPathAsset): AssetRef | null {
  if (raw.asset_type === "native") return { code: "XLM", issuer: null };
  if (
    (raw.asset_type === "credit_alphanum4" || raw.asset_type === "credit_alphanum12") &&
    raw.asset_code &&
    raw.asset_issuer
  ) {
    return { code: raw.asset_code, issuer: raw.asset_issuer };
  }
  return null; // liquidity_pool shares and anything unknown
}

export interface QuoteContext {
  /** Asset keys (`native` / `CODE:ISSUER`) the user holds/trusts. */
  trustedAssetKeys: ReadonlySet<string>;
  /** Available source balance in stroops, when known. */
  availableSourceStroops?: bigint;
}

/**
 * Parse Horizon path records into exact quotes. Pure; fixture-tested.
 * Sorting: strict-send best = most destination; strict-receive best =
 * least source. Ties break toward fewer hops, then fewer untrusted hops
 * (same amount, different hop risk is surfaced, not hidden).
 */
export function parsePathQuotes(
  records: RawPathRecord[],
  request: QuoteRequest,
  context: QuoteContext,
  fetchedAt: number
): QuoteResult {
  let excludedPoolSharePaths = 0;
  const quotes: PathQuote[] = [];
  for (const record of records) {
    const path: AssetRef[] = [];
    let excluded = false;
    for (const hop of record.path ?? []) {
      const asset = rawToAsset(hop);
      if (!asset) {
        excluded = true;
        break;
      }
      path.push(asset);
    }
    if (excluded) {
      excludedPoolSharePaths += 1;
      continue;
    }
    const sourceAmountStroops = toStroops(record.source_amount);
    const destinationAmountStroops = toStroops(record.destination_amount);
    if (sourceAmountStroops === 0n || destinationAmountStroops === 0n) continue;
    const effectiveRate = rational(destinationAmountStroops, sourceAmountStroops);
    quotes.push({
      source: request.source,
      destination: request.destination,
      sourceAmountStroops,
      sourceAmount: stroopsToAmount(sourceAmountStroops),
      destinationAmountStroops,
      destinationAmount: stroopsToAmount(destinationAmountStroops),
      path,
      effectiveRate,
      effectiveRateDisplay: formatRational(effectiveRate),
      untrustedHops: path.filter((hop) => !context.trustedAssetKeys.has(assetKey(hop))),
      unaffordable:
        context.availableSourceStroops !== undefined &&
        sourceAmountStroops > context.availableSourceStroops,
    });
  }
  quotes.sort((a, b) => {
    const primary =
      request.mode === "strict-send"
        ? b.destinationAmountStroops - a.destinationAmountStroops
        : a.sourceAmountStroops - b.sourceAmountStroops;
    if (primary !== 0n) return primary > 0n ? 1 : -1;
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    return a.untrustedHops.length - b.untrustedHops.length;
  });

  const destinationTrusted =
    request.destination.issuer === null ||
    context.trustedAssetKeys.has(assetKey(request.destination));
  let state: QuoteState;
  if (quotes.length === 0) state = "no-path";
  else if (!destinationTrusted) state = "destination-no-trustline";
  else if (quotes.every((q) => q.untrustedHops.length > 0))
    state = "untrusted-intermediate-only";
  else state = "quoted";

  return {
    state,
    mode: request.mode,
    quotes,
    excludedPoolSharePaths,
    fetchedAt,
    expiresAt: fetchedAt + QUOTE_TTL_MS,
  };
}

function toSdkAsset(asset: AssetRef): Asset {
  return asset.issuer ? new Asset(asset.code, asset.issuer) : Asset.native();
}

/**
 * Fetch quotes from Horizon path-finding. Read-only, bounded retry +
 * timeout. Throws plain-language errors; "no path" is a state, not an
 * error.
 */
export async function fetchPathQuotes(
  request: QuoteRequest,
  context: QuoteContext
): Promise<QuoteResult> {
  if (!isValidAmount(request.amount)) {
    throw new Error("Enter a positive amount with at most 7 decimal places.");
  }
  try {
    const page = await withReadRetry(() =>
      withTimeout(
        request.mode === "strict-send"
          ? horizon
              .strictSendPaths(toSdkAsset(request.source), request.amount, [
                toSdkAsset(request.destination),
              ])
              .call()
          : horizon
              .strictReceivePaths(
                [toSdkAsset(request.source)],
                toSdkAsset(request.destination),
                request.amount
              )
              .call()
      )
    );
    return parsePathQuotes(
      page.records as unknown as RawPathRecord[],
      request,
      context,
      Date.now()
    );
  } catch (error) {
    throw new Error(describeHorizonReadError(error));
  }
}

/**
 * Slippage bounds as *design parameters* for the ADR — exact stroop math
 * a maintainer would use when constructing a path payment. Nothing here
 * builds or signs anything.
 *
 * Strict-send: destination-min = floor(quoted destination × (1 − bps)).
 * Strict-receive: source-max = ceil(quoted source × (1 + bps)).
 * Rounding always moves against the user-visible bound (never promises
 * more than the slippage tolerance allows).
 */
export function destinationMinStroops(
  quotedDestinationStroops: bigint,
  slippageBps: number
): bigint {
  assertSlippage(slippageBps);
  return (quotedDestinationStroops * BigInt(10_000 - slippageBps)) / 10_000n;
}

export function sourceMaxStroops(
  quotedSourceStroops: bigint,
  slippageBps: number
): bigint {
  assertSlippage(slippageBps);
  const scaled = quotedSourceStroops * BigInt(10_000 + slippageBps);
  return (scaled + 9_999n) / 10_000n; // ceil
}

function assertSlippage(slippageBps: number): void {
  if (
    !Number.isInteger(slippageBps) ||
    slippageBps < 0 ||
    slippageBps > MAX_SLIPPAGE_BPS
  ) {
    throw new Error(
      `Slippage must be a whole number of basis points between 0 and ${MAX_SLIPPAGE_BPS}.`
    );
  }
}
