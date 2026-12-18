import { Address, ScInt, StrKey, scValToBigInt, xdr } from "@stellar/stellar-sdk";

/**
 * Exact display helpers for Soroban `ScVal` values.
 *
 * No network and no production behaviour beyond formatting: components use
 * these to show integers without float truncation, addresses in a stable
 * truncated form, and decoded values with strict validation. Malformed
 * input throws a typed {@link ScValDisplayError} instead of returning a
 * partially coerced value.
 */

export const I128_MIN = -(2n ** 127n);
export const I128_MAX = 2n ** 127n - 1n;
export const U128_MAX = 2n ** 128n - 1n;

export type ScValDisplayErrorCode =
  | "invalid-integer"
  | "out-of-range"
  | "invalid-address"
  | "muxed-address"
  | "invalid-utf8"
  | "duplicate-map-key"
  | "unsupported-type";

export class ScValDisplayError extends Error {
  readonly code: ScValDisplayErrorCode;
  constructor(code: ScValDisplayErrorCode, message: string) {
    super(message);
    this.name = "ScValDisplayError";
    this.code = code;
  }
}

const DECIMAL_INTEGER = /^-?\d+$/;

function parseDecimal(raw: string): bigint {
  const text = raw.trim();
  if (!DECIMAL_INTEGER.test(text)) {
    throw new ScValDisplayError(
      "invalid-integer",
      `Expected a whole decimal number, got "${raw}".`
    );
  }
  return BigInt(text);
}

/** Parse a base-10 i128 string, rejecting values outside [min, max]. */
export function parseI128(raw: string): bigint {
  const value = parseDecimal(raw);
  if (value < I128_MIN || value > I128_MAX) {
    throw new ScValDisplayError(
      "out-of-range",
      `i128 value is out of range (${I128_MIN.toString()} to ${I128_MAX.toString()}).`
    );
  }
  return value;
}

/** Parse a base-10 u128 string, rejecting negatives and values above max. */
export function parseU128(raw: string): bigint {
  const value = parseDecimal(raw);
  if (value < 0n || value > U128_MAX) {
    throw new ScValDisplayError(
      "out-of-range",
      `u128 value is out of range (0 to ${U128_MAX.toString()}).`
    );
  }
  return value;
}

/** Exact base-10 rendering of an i128, with range validation. */
export function formatI128(value: bigint | string): string {
  const parsed = typeof value === "string" ? parseI128(value) : value;
  if (parsed < I128_MIN || parsed > I128_MAX) {
    throw new ScValDisplayError("out-of-range", "i128 value is out of range.");
  }
  return parsed.toString();
}

/** Exact base-10 rendering of a u128, with range validation. */
export function formatU128(value: bigint | string): string {
  const parsed = typeof value === "string" ? parseU128(value) : value;
  if (parsed < 0n || parsed > U128_MAX) {
    throw new ScValDisplayError("out-of-range", "u128 value is out of range.");
  }
  return parsed.toString();
}

/**
 * Short display form for an account (G…) or contract (C…) address:
 * first 6 and last 6 characters joined by an ellipsis. Muxed addresses
 * (M… / W…) and malformed strings are rejected with a typed error.
 */
export function formatAddress(address: string): string {
  const value = address.trim();
  if (!value) {
    throw new ScValDisplayError("invalid-address", "Address is empty.");
  }
  if (value.startsWith("M") || value.startsWith("W")) {
    throw new ScValDisplayError(
      "muxed-address",
      "Muxed addresses are not supported; use the base account address."
    );
  }
  const isAccount =
    typeof StrKey.isValidEd25519PublicKey === "function" &&
    StrKey.isValidEd25519PublicKey(value);
  const isContract =
    typeof StrKey.isValidContract === "function" && StrKey.isValidContract(value);
  if (!isAccount && !isContract) {
    throw new ScValDisplayError(
      "invalid-address",
      "Address is not a valid Stellar account or contract address."
    );
  }
  return value.length <= 13 ? value : `${value.slice(0, 6)}…${value.slice(-6)}`;
}

function xdrHex(scVal: xdr.ScVal): string {
  const bytes = scVal.toXDR();
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function strictUtf8(value: { toStringStrict(): string }, type: string): string {
  try {
    return value.toStringStrict();
  } catch {
    throw new ScValDisplayError(
      "invalid-utf8",
      `ScVal ${type} contains bytes that are not valid UTF-8.`
    );
  }
}

/**
 * Validate and format an `ScVal` for display.
 *
 * Supports bool, void, u32/i32/u64/i64/u128/i128, string, symbol, bytes,
 * account/contract address, vec, and map. Unsupported or malformed values
 * throw {@link ScValDisplayError} — never a partial or coerced value.
 */
export function formatScVal(scVal: xdr.ScVal): string {
  switch (scVal.type) {
    case "scvBool":
      return scVal.b ? "true" : "false";
    case "scvVoid":
      return "void";
    case "scvU32":
    case "scvI32":
    case "scvU64":
    case "scvI64":
    case "scvU128":
    case "scvI128":
      return scValToBigInt(scVal).toString();
    case "scvString":
      return strictUtf8(scVal.str, "string");
    case "scvSymbol":
      return strictUtf8(scVal.sym, "symbol");
    case "scvBytes":
      return (
        "0x" +
        Array.from(scVal.bytes.value, (b) => b.toString(16).padStart(2, "0")).join("")
      );
    case "scvAddress": {
      const addr = scVal.address;
      if (
        addr.type === "scAddressTypeMuxedAccount" ||
        addr.type === "scAddressTypeMuxedContract"
      ) {
        throw new ScValDisplayError(
          "muxed-address",
          "Muxed addresses are not supported; use the base account address."
        );
      }
      if (addr.type !== "scAddressTypeAccount" && addr.type !== "scAddressTypeContract") {
        throw new ScValDisplayError(
          "unsupported-type",
          `Unsupported address type: ${addr.type}`
        );
      }
      return formatAddress(Address.fromScAddress(addr).toString());
    }
    case "scvVec": {
      const items = scVal.vec ?? [];
      return `[${items.map((item) => formatScVal(item)).join(", ")}]`;
    }
    case "scvMap": {
      const entries = scVal.map ?? [];
      const seen = new Set<string>();
      const parts: string[] = [];
      for (const entry of entries) {
        const keyId = xdrHex(entry.key);
        if (seen.has(keyId)) {
          throw new ScValDisplayError(
            "duplicate-map-key",
            "ScVal map has duplicate keys."
          );
        }
        seen.add(keyId);
        parts.push(`${formatScVal(entry.key)}: ${formatScVal(entry.val)}`);
      }
      return `{${parts.join(", ")}}`;
    }
    default:
      throw new ScValDisplayError(
        "unsupported-type",
        `Unsupported ScVal type: ${scVal.type}`
      );
  }
}

/** Small helper for tests and fixtures that parse typed 128-bit values. */
export function scIntToScVal(value: bigint, type: "i128" | "u128"): xdr.ScVal {
  const scInt = new ScInt(value);
  return type === "i128" ? scInt.toI128() : scInt.toU128();
}
