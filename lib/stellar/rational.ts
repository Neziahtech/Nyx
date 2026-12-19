/**
 * Exact rational arithmetic for prices and rates (issues #48/#49).
 *
 * Stellar prices are rationals (numerator/denominator) and amounts are
 * integer stroops. Converting either to a float can silently change the
 * value a user is shown — a repeating decimal like 1/3 has no exact
 * binary form — so every price/rate computation in Nyx stays in BigInt
 * rationals and only becomes a decimal string at display time, rounded
 * half-up at a documented precision.
 */

/** A reduced rational with a positive denominator. */
export interface Rational {
  numerator: bigint;
  denominator: bigint;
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

/** Build a reduced rational. Throws on a zero denominator. */
export function rational(numerator: bigint, denominator: bigint): Rational {
  if (denominator === 0n) throw new Error("Rational denominator cannot be zero.");
  const sign = denominator < 0n ? -1n : 1n;
  const divisor = gcd(numerator, denominator);
  return {
    numerator: (sign * numerator) / divisor,
    denominator: (sign * denominator) / divisor,
  };
}

/** Parse Horizon's `price_r: { n, d }` (numbers or numeric strings). */
export function rationalFromPriceR(priceR: {
  n: number | string;
  d: number | string;
}): Rational {
  return rational(BigInt(priceR.n), BigInt(priceR.d));
}

export function addRational(a: Rational, b: Rational): Rational {
  return rational(
    a.numerator * b.denominator + b.numerator * a.denominator,
    a.denominator * b.denominator
  );
}

export function subtractRational(a: Rational, b: Rational): Rational {
  return rational(
    a.numerator * b.denominator - b.numerator * a.denominator,
    a.denominator * b.denominator
  );
}

export function multiplyRational(a: Rational, b: Rational): Rational {
  return rational(a.numerator * b.numerator, a.denominator * b.denominator);
}

/** Reciprocal (pair-direction swap). Throws on zero. */
export function invertRational(a: Rational): Rational {
  if (a.numerator === 0n) throw new Error("Cannot invert a zero rational.");
  return rational(a.denominator, a.numerator);
}

/** -1 / 0 / 1 comparison, exact. */
export function compareRational(a: Rational, b: Rational): number {
  const left = a.numerator * b.denominator;
  const right = b.numerator * a.denominator;
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Display precision for prices/rates: 7 decimal places, matching Stellar's
 * stroop precision. Values that repeat in decimal (1/3) are rounded
 * half-up at the 7th place — the exact rational is always retained for
 * math; only the rendered string is rounded, and docs say so.
 */
export const PRICE_DISPLAY_DECIMALS = 7;

/**
 * Render a rational as a decimal string rounded half-up (away from zero
 * for negatives) at `decimals` places, trailing zeros trimmed. Pure
 * BigInt long division — no float ever touches the value.
 */
export function formatRational(
  value: Rational,
  decimals: number = PRICE_DISPLAY_DECIMALS
): string {
  const negative = value.numerator < 0n;
  const numerator = negative ? -value.numerator : value.numerator;
  const scale = 10n ** BigInt(decimals);
  const scaled = numerator * scale;
  let quotient = scaled / value.denominator;
  const remainder = scaled % value.denominator;
  if (remainder * 2n >= value.denominator) quotient += 1n; // half-up
  const whole = quotient / scale;
  const frac = (quotient % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  const body = frac ? `${whole}.${frac}` : `${whole}`;
  return negative && quotient !== 0n ? `-${body}` : body;
}

/**
 * Render a rational ratio as a percentage string (value × 100), rounded
 * half-up at `decimals` places. Used for spread percentage.
 */
export function formatRationalPercent(value: Rational, decimals = 4): string {
  return `${formatRational(multiplyRational(value, rational(100n, 1n)), decimals)}%`;
}
