import { isSafeAnchorUrl } from "./auth";
import {
  AnchorError,
  safeAnchorText,
  validateAnchorConfig,
  type AnchorAsset,
  type AnchorConfig,
  type AnchorDirection,
} from "./sep24";
import { isValidAmount } from "../stellar/validation";

/**
 * SEP-38 indicative quotes (issue #61).
 *
 * SEP-38 is a draft standard, so every quote here is explicitly indicative:
 * the UI must label it as a draft and the user must confirm the real figures
 * with the anchor. No quote is ever treated as guaranteed, and no quote id
 * is persisted as a promise. The quote server comes only from the reviewed
 * allowlist entry, never from user input.
 */

/** UI label for every quote, required by the SEP-38 draft guardrail. */
export const SEP38_DRAFT_LABEL = "Indicative quote (SEP-38 draft)";

export interface Sep38Quote {
  /** Optional anchor quote id; advisory only. */
  id?: string;
  /** Price as an exact decimal string. */
  price: string;
  /** Amount of the sell asset, exact decimal string. */
  sellAmount: string;
  /** Amount of the buy asset, exact decimal string. */
  buyAmount: string;
  /** ISO timestamp after which the anchor no longer honours the quote. */
  expiresAt?: string;
}

export interface Sep38QuoteRequest {
  direction: AnchorDirection;
  asset: AnchorAsset;
  /** Amount the user entered for the on-chain asset; must be valid. */
  amount: string;
}

export interface Sep38Deps {
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  now?: () => number;
}

/** SEP-38 asset identifier for an allowlisted anchor asset. */
export function anchorAssetId(asset: AnchorAsset): string {
  return asset.issuer ? `stellar:${asset.code}:${asset.issuer}` : `stellar:${asset.code}`;
}

/** Off-chain asset identifier for quotes; defaults to USD. */
export function offChainAssetId(anchor: AnchorConfig): string {
  const configured = anchor.offChainAsset?.trim();
  return configured && /^[a-z0-9]+:[A-Za-z0-9._-]+$/.test(configured)
    ? configured
    : "iso4217:USD";
}

function quoteUrl(anchor: AnchorConfig): URL {
  validateAnchorConfig(anchor);
  if (!anchor.quoteServer) {
    throw new AnchorError(
      "sep38_unavailable",
      "This anchor does not offer SEP-38 quotes in Nyx. Continue without a quote and check the figures on the anchor site."
    );
  }
  let url: URL;
  try {
    url = new URL(anchor.quoteServer);
  } catch {
    throw new AnchorError(
      "invalid_config",
      "The anchor quote server is not a valid URL."
    );
  }
  if (!isSafeAnchorUrl(url) || url.username || url.password) {
    throw new AnchorError(
      "invalid_config",
      "The anchor quote server must be an https URL without embedded credentials."
    );
  }
  return new URL(`${url.toString().replace(/\/+$/, "")}/quote`);
}

function parseDecimal(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return String(value);
  }
  if (typeof value === "string" && isValidAmount(value.trim())) return value.trim();
  return undefined;
}

/**
 * Fetch one indicative SEP-38 quote for an allowlisted anchor. The request
 * is a POST to the allowlisted quote server only, refuses redirects, and the
 * response is shape-checked; failures surface as safe, plain-language text.
 */
export async function getIndicativeQuote(
  anchor: AnchorConfig,
  req: Sep38QuoteRequest,
  deps: Sep38Deps = {}
): Promise<Sep38Quote> {
  const url = quoteUrl(anchor);
  if (!req.asset || !req.asset.code) {
    throw new AnchorError("invalid_request", "Choose an asset first.");
  }
  const amount = req.amount.trim();
  if (!isValidAmount(amount)) {
    throw new AnchorError(
      "invalid_request",
      "Enter a positive amount with at most 7 decimal places first."
    );
  }

  const onChain = anchorAssetId(req.asset);
  const offChain = offChainAssetId(anchor);
  const body: Record<string, string> =
    req.direction === "deposit"
      ? {
          sell_asset: offChain,
          buy_asset: onChain,
          buy_amount: amount,
          context: "sep24",
        }
      : {
          sell_asset: onChain,
          buy_asset: offChain,
          sell_amount: amount,
          context: "sep24",
        };

  const fetchFn = deps.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(url.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: deps.signal,
    });
  } catch {
    throw new AnchorError(
      "network",
      "Nyx could not reach the anchor's quote service. You can retry or continue and check the figures on the anchor site."
    );
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new AnchorError(
      "invalid_response",
      "The anchor's quote service returned a response Nyx could not read."
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AnchorError(
      "invalid_response",
      "The anchor's quote service returned a response Nyx could not read."
    );
  }
  const raw = parsed as Record<string, unknown>;
  if (!response.ok) {
    const message = typeof raw.error === "string" ? safeAnchorText(raw.error) : "";
    throw new AnchorError(
      "anchor_error",
      message || "The anchor could not provide an indicative quote."
    );
  }

  const price = parseDecimal(raw.price);
  const sellAmount = parseDecimal(raw.sell_amount);
  const buyAmount = parseDecimal(raw.buy_amount);
  if (!price || !sellAmount || !buyAmount) {
    throw new AnchorError(
      "invalid_response",
      "The anchor's quote was missing amounts Nyx could verify."
    );
  }

  let expiresAt: string | undefined;
  if (typeof raw.expires_at === "string") {
    const parsedExpiry = Date.parse(raw.expires_at);
    if (!Number.isNaN(parsedExpiry)) expiresAt = new Date(parsedExpiry).toISOString();
  }
  const id =
    typeof raw.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(raw.id)
      ? raw.id
      : undefined;

  return { id, price, sellAmount, buyAmount, expiresAt };
}

/** Whether a quote's expiry timestamp is in the past at `nowMs`. */
export function isQuoteExpired(quote: Sep38Quote, nowMs: number = Date.now()): boolean {
  if (!quote.expiresAt) return false;
  const expires = Date.parse(quote.expiresAt);
  return !Number.isNaN(expires) && expires <= nowMs;
}
