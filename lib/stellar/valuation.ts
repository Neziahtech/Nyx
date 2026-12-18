/**
 * Portfolio valuation: exact BigInt rational conversion of balances to a
 * display currency, with explicit unpriced/stale/unavailable states.
 *
 * Rules (also documented in the ADR in docs/architecture.md):
 * - No floating point at any stage. Prices are parsed from decimal/exponent
 *   strings into reduced rational numerator/denominator; balances are stroops
 *   (1 unit = 10,000,000 stroops); display values are rounded HALF-UP to a
 *   fixed number of decimals.
 * - Per-asset rows are rounded first, and the total is the exact sum of the
 *   rounded row values. The displayed total therefore always equals the sum
 *   of the displayed rows (no off-by-one-cent surprise).
 * - An asset with no quote, or an invalid/zero/negative quote, is UNPRICED:
 *   listed with no value, excluded from the total, and the total is marked
 *   partial. It is never silently shown as zero.
 * - A failed refresh keeps the last successful snapshot and marks it stale;
 *   prices are never presented as live after a failure or past the staleness
 *   window. Refreshes respect page visibility and a minimum interval.
 * - Switching network clears the snapshot from the previous network, and an
 *   in-flight response for the old network is discarded.
 */

import { toStroops } from "./validation";

/** Default display precision (decimal places) for a currency amount. */
export const DEFAULT_DISPLAY_PRECISION = 2;
/** Minimum time between price refresh attempts (rate limit). */
export const MIN_PRICE_REFRESH_INTERVAL_MS = 30_000;
/** A snapshot older than this is labelled stale. */
export const DEFAULT_STALE_AFTER_MS = 60_000;
/** Exponent guard so a hostile price string cannot spin BigInt forever. */
export const MAX_PRICE_EXPONENT = 1_000;
/** Digit guard for the same reason. */
export const MAX_PRICE_DIGITS = 1_000;

export interface Rational {
  numerator: bigint;
  denominator: bigint;
}

/** Raised for a price string that is malformed, zero, or negative. */
export class PriceParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PriceParseError";
  }
}

export interface PriceAsset {
  assetCode: string;
  assetIssuer?: string;
}

export function assetKey(asset: PriceAsset): string {
  return asset.assetCode === "native"
    ? "native"
    : `${asset.assetCode}:${asset.assetIssuer ?? ""}`;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function reduce(r: Rational): Rational {
  const divisor = gcd(r.numerator, r.denominator);
  return { numerator: r.numerator / divisor, denominator: r.denominator / divisor };
}

/** Round a non-negative rational `n / d` half-up to an integer BigInt. */
export function roundHalfUpDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError("Denominator must be positive.");
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const quotient = abs / denominator;
  const remainder = abs % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

const PRICE_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Parse a positive price decimal string into an exact reduced rational.
 *
 * Accepted: plain decimals (`"1.5"`, `"0.000000000000000001"`) and exponent
 * notation (`"1.25e-3"`, `"2E2"`). Rejected: empty, whitespace inside, signs
 * (`+`/`-`), negative, zero, thousand separators, NaN/Infinity, exponents
 * outside ±1000, or inputs over 1000 digits.
 *
 * @throws {PriceParseError}
 */
export function parsePriceRational(input: string): Rational {
  const text = input.trim();
  if (text === "") throw new PriceParseError("Price is empty.");
  if (!PRICE_PATTERN.test(text)) {
    throw new PriceParseError(`Invalid price "${input.slice(0, 32)}".`);
  }
  const [mantissa, exponentText] = text.split(/[eE]/);
  let exponent = 0;
  if (exponentText !== undefined) {
    if (!/^[+-]?\d+$/.test(exponentText)) {
      throw new PriceParseError(`Invalid price exponent in "${input.slice(0, 32)}".`);
    }
    // Bound before Number() so a huge exponent cannot overflow Infinity.
    const digits = exponentText.replace(/^[+-]/, "");
    if (digits.length > 4) {
      throw new PriceParseError("Price exponent is out of range.");
    }
    exponent = Number(exponentText);
    if (!Number.isInteger(exponent) || Math.abs(exponent) > MAX_PRICE_EXPONENT) {
      throw new PriceParseError("Price exponent is out of range.");
    }
  }

  const [wholePart, fracPart = ""] = mantissa.split(".");
  const digits = `${wholePart}${fracPart}`.replace(/^0+/, "");
  if (digits === "" || /^0+$/.test(digits)) {
    throw new PriceParseError("Price must be greater than zero.");
  }
  if (digits.length > MAX_PRICE_DIGITS) {
    throw new PriceParseError("Price has too many digits.");
  }
  const numeratorRaw = BigInt(digits);
  const decimalPlaces = fracPart.length;
  const power = exponent - decimalPlaces;
  const rational: Rational =
    power >= 0
      ? { numerator: numeratorRaw * 10n ** BigInt(power), denominator: 1n }
      : { numerator: numeratorRaw, denominator: 10n ** BigInt(-power) };
  return reduce(rational);
}

/** Render a rational as a plain decimal string (up to `maxPlaces`, half-up). */
export function rationalToDecimalString(rational: Rational, maxPlaces = 20): string {
  const scale = 10n ** BigInt(maxPlaces);
  const scaled = roundHalfUpDiv(rational.numerator * scale, rational.denominator);
  const whole = scaled / scale;
  const frac = (scaled % scale).toString().padStart(maxPlaces, "0").replace(/0+$/, "");
  return frac ? `${whole.toString()}.${frac}` : whole.toString();
}

/** Format an integer amount in minor units as a plain decimal string. */
export function formatAtomicAmount(
  atomic: bigint,
  precision = DEFAULT_DISPLAY_PRECISION
): string {
  if (!Number.isInteger(precision) || precision < 0 || precision > 18) {
    throw new RangeError("Display precision must be an integer between 0 and 18.");
  }
  const negative = atomic < 0n;
  const abs = negative ? -atomic : atomic;
  const scale = 10n ** BigInt(precision);
  const whole = abs / scale;
  const frac =
    precision === 0 ? "" : `.${(abs % scale).toString().padStart(precision, "0")}`;
  return `${negative ? "-" : ""}${whole.toString()}${frac}`;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
};

/**
 * Format an exact minor-unit amount with the currency symbol/code and
 * thousands separators, without converting stroops or the atomic amount to a
 * floating-point Number (so large balances and tiny values stay exact).
 * Formatting is deterministic (comma grouping, `.` decimal), not locale-
 * dependent; the currency display stays stable across environments.
 */
export function formatDisplayValue(
  atomic: bigint,
  options: { currency: string; precision?: number }
): string {
  const precision = options.precision ?? DEFAULT_DISPLAY_PRECISION;
  const plain = formatAtomicAmount(atomic, precision);
  const negative = plain.startsWith("-");
  const unsigned = negative ? plain.slice(1) : plain;
  const [whole, frac] = unsigned.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const body = frac !== undefined ? `${grouped}.${frac}` : grouped;
  const symbol = CURRENCY_SYMBOLS[options.currency.toUpperCase()];
  const withSign = `${negative ? "-" : ""}${body}`;
  return symbol
    ? `${negative ? "-" : ""}${symbol}${body}`
    : `${withSign} ${options.currency}`;
}

export interface QuoteInput {
  price: string;
  /** Exact rational price carried through from the source, when available. */
  priceRational?: Rational;
  asOf?: string;
}

export interface PriceSnapshot {
  network: string;
  source: string;
  fetchedAt: number;
  quotes: Record<string, QuoteInput | null>;
}

export interface PriceFetchResult {
  source: string;
  fetchedAt?: number;
  quotes: Record<string, QuoteInput | null>;
}

/** Injectable price transport; production uses Horizon DEX orderbook. */
export interface PriceTransport {
  fetchPrices(params: {
    assets: PriceAsset[];
    network: string;
    signal?: AbortSignal;
  }): Promise<PriceFetchResult>;
}

export type AssetValuationStatus = "priced" | "unpriced" | "invalid-price";

export interface AssetValuation {
  key: string;
  assetCode: string;
  assetIssuer?: string;
  balance: string;
  status: AssetValuationStatus;
  /** Exact rounded value in display-currency minor units, or null. */
  valueAtomic: bigint | null;
  /** Plain decimal value with `precision` places, or null when unpriced. */
  value: string | null;
  /** Original price string when one was supplied. */
  price?: string;
}

export interface PortfolioValuation {
  currency: string;
  precision: number;
  rows: AssetValuation[];
  /** Sum of rounded row values (minor units). */
  totalAtomic: bigint;
  /** Plain decimal total; equals the sum of the displayed rows. */
  total: string;
  /** True when at least one asset is unpriced/invalid and excluded. */
  partial: boolean;
  /** True when at least one row had a usable price. */
  totalAvailable: boolean;
  unpricedKeys: string[];
}

export interface BalanceLike {
  assetCode: string;
  assetIssuer?: string;
  total: string;
}

/**
 * Value balances against a quote map. Rounding is half-up per asset row, and
 * the total is the exact sum of those rounded rows.
 */
export function valuatePortfolio(params: {
  balances: BalanceLike[];
  quotes: Record<string, QuoteInput | null> | null;
  currency: string;
  precision?: number;
}): PortfolioValuation {
  const precision = params.precision ?? DEFAULT_DISPLAY_PRECISION;
  if (!Number.isInteger(precision) || precision < 0 || precision > 18) {
    throw new RangeError("Display precision must be an integer between 0 and 18.");
  }
  const scale = 10n ** BigInt(precision);
  const stroopsPerUnit = 10_000_000n;
  const rows: AssetValuation[] = [];
  let totalAtomic = 0n;
  let pricedCount = 0;

  for (const balance of params.balances) {
    const key = assetKey(balance);
    const quote = params.quotes ? params.quotes[key] : null;
    const base = {
      key,
      assetCode: balance.assetCode,
      assetIssuer: balance.assetIssuer,
      balance: balance.total,
    };

    if (!quote) {
      rows.push({ ...base, status: "unpriced", valueAtomic: null, value: null });
      continue;
    }

    let rational: Rational;
    try {
      rational = quote.priceRational ?? parsePriceRational(quote.price);
    } catch {
      rows.push({
        ...base,
        status: "invalid-price",
        valueAtomic: null,
        value: null,
        price: quote.price,
      });
      continue;
    }

    let balanceStroops: bigint;
    try {
      balanceStroops = toStroops(balance.total);
    } catch {
      rows.push({
        ...base,
        status: "invalid-price",
        valueAtomic: null,
        value: null,
        price: quote.price,
      });
      continue;
    }
    if (balanceStroops < 0n) balanceStroops = 0n;

    // value = stroops/10^7 * numerator/denominator, rounded half-up to
    // `precision` decimals: round(stroops * num * 10^precision / (den * 10^7)).
    const numerator = balanceStroops * rational.numerator * scale;
    const denominator = rational.denominator * stroopsPerUnit;
    const valueAtomic = roundHalfUpDiv(numerator, denominator);
    totalAtomic += valueAtomic;
    pricedCount += 1;
    rows.push({
      ...base,
      status: "priced",
      valueAtomic,
      value: formatAtomicAmount(valueAtomic, precision),
      price: quote.price,
    });
  }

  const unpricedKeys = rows
    .filter((row) => row.valueAtomic === null)
    .map((row) => row.key);

  return {
    currency: params.currency,
    precision,
    rows,
    totalAtomic,
    total: formatAtomicAmount(totalAtomic, precision),
    partial: unpricedKeys.length > 0,
    totalAvailable: pricedCount > 0,
    unpricedKeys,
  };
}

/** Last-known snapshot plus stale/error state from a ValuationStore. */
export interface ValuationView {
  snapshot: PriceSnapshot | null;
  stale: boolean;
  error: string | null;
}

export interface ValuationStoreOptions {
  transport: PriceTransport;
  network: string;
  refreshIntervalMs?: number;
  staleAfterMs?: number;
  now?: () => number;
}

/**
 * UI-free price cache and refresh policy. One store belongs to one network
 * at a time; call `setNetwork` on a config switch to drop the previous
 * network's prices. Hidden pages make no request; refreshes are rate-limited;
 * failures keep the last snapshot but mark it stale.
 */
export class ValuationStore {
  private readonly transport: PriceTransport;
  private readonly refreshIntervalMs: number;
  private readonly staleAfterMs: number;
  private readonly now: () => number;
  private network: string;
  private snapshot: PriceSnapshot | null = null;
  private error: string | null = null;
  private failed = false;
  private lastAttemptAt: number | null = null;

  constructor(options: ValuationStoreOptions) {
    this.transport = options.transport;
    this.network = options.network;
    this.refreshIntervalMs = options.refreshIntervalMs ?? MIN_PRICE_REFRESH_INTERVAL_MS;
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.now = options.now ?? (() => Date.now());
  }

  getNetwork(): string {
    return this.network;
  }

  /** Switch networks: the previous network's prices are cleared. */
  setNetwork(network: string): void {
    if (network === this.network) return;
    this.network = network;
    this.snapshot = null;
    this.error = null;
    this.failed = false;
    this.lastAttemptAt = null;
  }

  getView(): ValuationView {
    const stale =
      this.snapshot !== null &&
      (this.failed || this.now() - this.snapshot.fetchedAt > this.staleAfterMs);
    return { snapshot: this.snapshot, stale, error: this.error };
  }

  /**
   * Refresh prices when the page is visible and the rate-limit interval has
   * elapsed. `force` is for explicit user action (still never runs hidden).
   */
  async refresh(
    assets: PriceAsset[],
    options: { visible?: boolean; force?: boolean; signal?: AbortSignal } = {}
  ): Promise<ValuationView> {
    if (options.visible === false) return this.getView();
    const now = this.now();
    if (
      !options.force &&
      this.lastAttemptAt !== null &&
      now - this.lastAttemptAt < this.refreshIntervalMs
    ) {
      return this.getView();
    }
    const requestNetwork = this.network;
    this.lastAttemptAt = now;
    try {
      const result = await this.transport.fetchPrices({
        assets,
        network: requestNetwork,
        signal: options.signal,
      });
      if (this.network !== requestNetwork) return this.getView();
      this.snapshot = {
        network: requestNetwork,
        source: result.source,
        fetchedAt: result.fetchedAt ?? now,
        quotes: result.quotes,
      };
      this.error = null;
      this.failed = false;
    } catch (error) {
      if (this.network !== requestNetwork) return this.getView();
      this.failed = true;
      this.error =
        error instanceof Error && error.message
          ? error.message
          : "Could not load prices.";
    }
    return this.getView();
  }
}

// ---------------------------------------------------------------------------
// Production transport: Horizon DEX orderbook mid-price.
// ---------------------------------------------------------------------------

export interface HorizonOrderbookTransportOptions {
  horizonUrl: string;
  /** Asset the display valuation is quoted in; defaults to native XLM. */
  quoteAsset?: PriceAsset;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

function horizonAssetParams(prefix: "selling" | "buying", asset: PriceAsset): string {
  if (asset.assetCode === "native") return `${prefix}_asset_type=native`;
  if (!asset.assetIssuer) {
    throw new Error(`Asset ${asset.assetCode} is missing an issuer.`);
  }
  const type = asset.assetCode.length <= 4 ? "credit_alphanum4" : "credit_alphanum12";
  return [
    `${prefix}_asset_type=${type}`,
    `${prefix}_asset_code=${encodeURIComponent(asset.assetCode)}`,
    `${prefix}_asset_issuer=${encodeURIComponent(asset.assetIssuer)}`,
  ].join("&");
}

function bestPriceRational(entry: unknown): Rational | null {
  if (entry === null || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  const priceR = record.price_r;
  if (priceR !== null && typeof priceR === "object") {
    const { n, d } = priceR as { n?: unknown; d?: unknown };
    const nText = typeof n === "number" || typeof n === "string" ? String(n) : "";
    const dText = typeof d === "number" || typeof d === "string" ? String(d) : "";
    if (/^\d+$/.test(nText) && /^\d+$/.test(dText)) {
      const numerator = BigInt(nText);
      const denominator = BigInt(dText);
      if (numerator > 0n && denominator > 0n) {
        return reduce({ numerator, denominator });
      }
    }
  }
  if (typeof record.price === "string") {
    try {
      return parsePriceRational(record.price);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Mid-price (quote per base asset) from a Horizon orderbook reply, or null
 * when either side is empty. Carried as an exact reduced rational so tiny
 * and repeating prices are never rounded away before valuation.
 */
export function midPriceFromOrderBook(body: unknown): Rational | null {
  if (body === null || typeof body !== "object") return null;
  const { bids, asks } = body as { bids?: unknown; asks?: unknown };
  if (
    !Array.isArray(bids) ||
    !Array.isArray(asks) ||
    bids.length === 0 ||
    asks.length === 0
  ) {
    return null;
  }
  const bid = bestPriceRational(bids[0]);
  const ask = bestPriceRational(asks[0]);
  if (!bid || !ask) return null;
  const mid: Rational = {
    numerator: bid.numerator * ask.denominator + ask.numerator * bid.denominator,
    denominator: 2n * bid.denominator * ask.denominator,
  };
  return reduce(mid);
}

/**
 * Production price transport for testnet: Horizon DEX orderbook mid-price of
 * each asset against `quoteAsset` (native XLM by default). No external API is
 * contacted, so the Horizon operator already trusted for account reads learns
 * nothing new; thin testnet books are why the UI labels values indicative.
 */
export function createHorizonOrderbookTransport(
  options: HorizonOrderbookTransportOptions
): PriceTransport {
  const base = options.horizonUrl.replace(/\/+$/, "");
  const fetchFn = options.fetchFn ?? fetch;
  const quoteAsset = options.quoteAsset ?? { assetCode: "native" };
  const timeoutMs = options.timeoutMs ?? 15_000;
  const now = options.now ?? (() => Date.now());

  return {
    async fetchPrices({ assets, network, signal }) {
      const fetchedAt = now();
      const asOf = new Date(fetchedAt).toISOString();
      const quoteKey = assetKey(quoteAsset);

      async function fetchOrderBook(asset: PriceAsset): Promise<Rational | null> {
        const query = [
          horizonAssetParams("selling", asset),
          horizonAssetParams("buying", quoteAsset),
        ].join("&");
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        if (signal) {
          if (signal.aborted) controller.abort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const response = await fetchFn(`${base}/order_book?${query}`, {
            headers: { Accept: "application/json" },
            signal: controller.signal,
          });
          if (!response.ok) {
            throw new Error(`Horizon order book answered HTTP ${response.status}.`);
          }
          return midPriceFromOrderBook((await response.json()) as unknown);
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        }
      }

      const quotes: Record<string, QuoteInput | null> = {};
      await Promise.all(
        assets.map(async (asset) => {
          const key = assetKey(asset);
          if (key === quoteKey) {
            quotes[key] = { price: "1", asOf };
            return;
          }
          try {
            const mid = await fetchOrderBook(asset);
            quotes[key] =
              mid === null
                ? null
                : {
                    price: rationalToDecimalString(mid),
                    priceRational: mid,
                    asOf,
                  };
          } catch {
            // Isolate per-asset failures: one bad order book must not fail the
            // whole refresh; that asset simply becomes unpriced.
            quotes[key] = null;
          }
        })
      );

      return {
        source: `Horizon DEX orderbook mid-price (${network}, quoted in ${quoteAsset.assetCode === "native" ? "XLM" : quoteAsset.assetCode})`,
        fetchedAt,
        quotes,
      };
    },
  };
}
