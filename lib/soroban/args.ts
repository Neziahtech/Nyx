import { nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";

import { isValidAddress, isValidContractId } from "../stellar/validation";

/**
 * Typed contract-call arguments for the simulation-only invocation UI.
 *
 * The form collects every argument as a `{ type, value }` pair of strings;
 * this module is the single place that validates those strings and encodes
 * them into `ScVal`s. Validation lives here (not only in the component) so
 * the simulation builder can re-check before touching the network, matching
 * the rule in `lib/stellar/validation.ts`.
 *
 * Supported types are the common ones a read/simulate form needs. Anything
 * else is an explicit "unsupported type" field error, never a silent guess.
 * `vec` and `map` values are JSON so nesting stays typed:
 *   vec:  [{"type":"symbol","value":"balance"},{"type":"i128","value":"5"}]
 *   map:  [{"key":{"type":"symbol","value":"admin"},
 *           "value":{"type":"address","value":"G..."}}]
 */

export const ARG_TYPES = [
  "address",
  "i128",
  "u128",
  "bool",
  "string",
  "symbol",
  "bytes",
  "vec",
  "map",
] as const;

export type ArgType = (typeof ARG_TYPES)[number];

/** One argument as collected by the form. `type` stays a plain string so an
 * unsupported type can be reported instead of crashing the form. */
export interface ContractArgInput {
  type: string;
  value: string;
}

/** Plain-language label + input hint per supported type, for the form. */
export const ARG_TYPE_INFO: Record<ArgType, { label: string; hint: string }> = {
  address: { label: "Address", hint: "Account (G…) or contract (C…) address" },
  i128: { label: "i128 (signed integer)", hint: "Whole number, may be negative" },
  u128: { label: "u128 (unsigned integer)", hint: "Whole number, zero or more" },
  bool: { label: "Boolean", hint: "true or false" },
  string: { label: "String", hint: "Free text" },
  symbol: { label: "Symbol", hint: "1–32 letters, digits, or underscores" },
  bytes: { label: "Bytes (hex)", hint: "Hex, e.g. 0xdeadbeef" },
  vec: {
    label: "Vec (JSON list)",
    hint: 'JSON list of typed values, e.g. [{"type":"symbol","value":"hi"}]',
  },
  map: {
    label: "Map (JSON entries)",
    hint: 'JSON list of {"key":{…},"value":{…}} typed pairs',
  },
};

/** Bounds that keep a pasted argument from becoming a memory/DoS problem. */
export const MAX_ARGS = 32;
export const MAX_NESTING_DEPTH = 4;
export const MAX_COLLECTION_ENTRIES = 64;
export const MAX_STRING_LENGTH = 1024;
export const MAX_BYTES_LENGTH = 1024;

const I128_MIN = -(2n ** 127n);
const I128_MAX = 2n ** 127n - 1n;
const U128_MAX = 2n ** 128n - 1n;
const SYMBOL_PATTERN = /^[A-Za-z0-9_]{1,32}$/;
const INTEGER_PATTERN = /^-?\d+$/;

/**
 * Check a contract function name. Function names are Soroban symbols:
 * 1–32 characters of letters, digits, and underscores.
 */
export function isValidFunctionName(name: string): boolean {
  return SYMBOL_PATTERN.test(name.trim());
}

function isSupportedType(type: string): type is ArgType {
  return (ARG_TYPES as readonly string[]).includes(type);
}

/** Coerce a JSON leaf value to the string form the validators expect. */
function leafToString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  return null;
}

/** Parse one nested `{type, value}` JSON node, or return an error message. */
function parseNestedArg(
  node: unknown,
  depth: number
): { arg: ContractArgInput } | { error: string } {
  if (typeof node !== "object" || node === null || Array.isArray(node)) {
    return { error: 'Each entry must be an object like {"type":"i128","value":"5"}.' };
  }
  const record = node as Record<string, unknown>;
  if (typeof record.type !== "string") {
    return { error: 'Each entry needs a "type", e.g. {"type":"i128","value":"5"}.' };
  }
  // vec/map carry their JSON in `value` too, as a string or raw JSON value.
  const value =
    typeof record.value === "string"
      ? record.value
      : record.value !== undefined
        ? JSON.stringify(record.value)
        : leafToString(record.value);
  if (value === null || value === undefined) {
    return { error: 'Each entry needs a "value".' };
  }
  const arg = { type: record.type, value };
  const error = validateArg(arg, depth);
  return error ? { error } : { arg };
}

function parseJsonCollection(value: string): { items: unknown[] } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { error: "Enter valid JSON (a list in square brackets)." };
  }
  if (!Array.isArray(parsed)) {
    return { error: "Enter a JSON list in square brackets." };
  }
  if (parsed.length > MAX_COLLECTION_ENTRIES) {
    return { error: `At most ${MAX_COLLECTION_ENTRIES} entries are supported.` };
  }
  return { items: parsed };
}

/**
 * Validate one argument.
 *
 * @returns A plain-language field error, or null when the argument is valid.
 */
export function validateArg(arg: ContractArgInput, depth = 0): string | null {
  if (depth > MAX_NESTING_DEPTH) {
    return `Arguments nested more than ${MAX_NESTING_DEPTH} levels deep are not supported.`;
  }
  if (!isSupportedType(arg.type)) {
    return (
      `Unsupported argument type "${arg.type}". ` +
      `Supported types: ${ARG_TYPES.join(", ")}.`
    );
  }
  const value = arg.value.trim();
  switch (arg.type) {
    case "address":
      return isValidAddress(value) || isValidContractId(value)
        ? null
        : "Enter a valid account (G…) or contract (C…) address.";
    case "i128":
    case "u128": {
      if (!INTEGER_PATTERN.test(value)) {
        return "Enter a whole number (digits only, no decimal point).";
      }
      const parsed = BigInt(value);
      if (arg.type === "i128" && (parsed < I128_MIN || parsed > I128_MAX)) {
        return "That number is outside the i128 range.";
      }
      if (arg.type === "u128" && (parsed < 0n || parsed > U128_MAX)) {
        return "That number is outside the u128 range (zero or more).";
      }
      return null;
    }
    case "bool":
      return value === "true" || value === "false" ? null : "Choose true or false.";
    case "string":
      return value.length <= MAX_STRING_LENGTH
        ? null
        : `Keep strings to ${MAX_STRING_LENGTH} characters or fewer.`;
    case "symbol":
      return SYMBOL_PATTERN.test(value)
        ? null
        : "Symbols are 1–32 letters, digits, or underscores.";
    case "bytes": {
      const hex =
        value.startsWith("0x") || value.startsWith("0X") ? value.slice(2) : value;
      if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
        return "Enter bytes as even-length hex, e.g. 0xdeadbeef.";
      }
      return hex.length / 2 <= MAX_BYTES_LENGTH
        ? null
        : `Keep bytes to ${MAX_BYTES_LENGTH} bytes or fewer.`;
    }
    case "vec": {
      const parsed = parseJsonCollection(value);
      if ("error" in parsed) return parsed.error;
      for (const [index, item] of parsed.items.entries()) {
        const nested = parseNestedArg(item, depth + 1);
        if ("error" in nested) return `Entry ${index + 1}: ${nested.error}`;
      }
      return null;
    }
    case "map": {
      const parsed = parseJsonCollection(value);
      if ("error" in parsed) return parsed.error;
      for (const [index, item] of parsed.items.entries()) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          return `Entry ${index + 1}: each map entry needs a "key" and a "value".`;
        }
        const record = item as Record<string, unknown>;
        const key = parseNestedArg(record.key, depth + 1);
        if ("error" in key) return `Entry ${index + 1} key: ${key.error}`;
        const val = parseNestedArg(record.value, depth + 1);
        if ("error" in val) return `Entry ${index + 1} value: ${val.error}`;
      }
      return null;
    }
  }
}

/** Validate every argument; returns one error (or null) per argument. */
export function validateArgs(args: ContractArgInput[]): (string | null)[] {
  if (args.length > MAX_ARGS) {
    return args.map((_, i) =>
      i === MAX_ARGS ? `At most ${MAX_ARGS} arguments are supported.` : null
    );
  }
  return args.map((arg) => validateArg(arg));
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Encode one validated argument as an `ScVal`.
 *
 * @throws {Error} With the same plain-language message `validateArg` returns
 *   when the argument is invalid or of an unsupported type.
 */
export function encodeArg(arg: ContractArgInput, depth = 0): xdr.ScVal {
  const error = validateArg(arg, depth);
  if (error) throw new Error(error);
  const value = arg.value.trim();
  switch (arg.type as ArgType) {
    case "address":
      return nativeToScVal(value, { type: "address" });
    case "i128":
      return nativeToScVal(BigInt(value), { type: "i128" });
    case "u128":
      return nativeToScVal(BigInt(value), { type: "u128" });
    case "bool":
      return nativeToScVal(value === "true", { type: "bool" });
    case "string":
      return nativeToScVal(value, { type: "string" });
    case "symbol":
      return nativeToScVal(value, { type: "symbol" });
    case "bytes":
      return nativeToScVal(hexToBytes(value), { type: "bytes" });
    case "vec": {
      const parsed = parseJsonCollection(value);
      if ("error" in parsed) throw new Error(parsed.error);
      return xdr.ScVal.scvVec(
        parsed.items.map((item) => {
          const nested = parseNestedArg(item, depth + 1);
          if ("error" in nested) throw new Error(nested.error);
          return encodeArg(nested.arg, depth + 1);
        })
      );
    }
    case "map": {
      const parsed = parseJsonCollection(value);
      if ("error" in parsed) throw new Error(parsed.error);
      return xdr.ScVal.scvMap(
        parsed.items.map((item) => {
          const record = item as Record<string, unknown>;
          const key = parseNestedArg(record.key, depth + 1);
          const val = parseNestedArg(record.value, depth + 1);
          if ("error" in key) throw new Error(key.error);
          if ("error" in val) throw new Error(val.error);
          return new xdr.ScMapEntry({
            key: encodeArg(key.arg, depth + 1),
            val: encodeArg(val.arg, depth + 1),
          });
        })
      );
    }
  }
}

/** Encode every argument, in order. Throws on the first invalid one. */
export function encodeArgs(args: ContractArgInput[]): xdr.ScVal[] {
  if (args.length > MAX_ARGS) {
    throw new Error(`At most ${MAX_ARGS} arguments are supported.`);
  }
  return args.map((arg) => encodeArg(arg));
}

/** Human-readable type label for a decoded `ScVal` (e.g. `scvI128` → `i128`). */
export function scValTypeLabel(scVal: xdr.ScVal): string {
  const labels: Record<string, string> = {
    scvBool: "bool",
    scvVoid: "void",
    scvU32: "u32",
    scvI32: "i32",
    scvU64: "u64",
    scvI64: "i64",
    scvU128: "u128",
    scvI128: "i128",
    scvU256: "u256",
    scvI256: "i256",
    scvBytes: "bytes",
    scvString: "string",
    scvSymbol: "symbol",
    scvVec: "vec",
    scvMap: "map",
    scvAddress: "address",
    scvError: "error",
    scvLedgerKeyContractInstance: "contract instance",
    scvLedgerKeyNonce: "nonce",
  };
  return labels[scVal.type] ?? scVal.type.replace(/^scv/, "").toLowerCase();
}

/** Format a decoded native value for display; never throws. */
export function formatNativeValue(value: unknown): string {
  if (value === null || value === undefined) return "void (no value)";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) {
    return (
      "0x" + Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("")
    );
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatNativeValue(item)).join(", ")}]`;
  }
  if (value instanceof Map) {
    const entries = Array.from(value.entries()).map(
      ([k, v]) => `${formatNativeValue(k)}: ${formatNativeValue(v)}`
    );
    return `{${entries.join(", ")}}`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([k, v]) => `${k}: ${formatNativeValue(v)}`
    );
    return `{${entries.join(", ")}}`;
  }
  return String(value);
}

/**
 * Decode an `ScVal` into a type label plus a display string. Values whose
 * shape this UI does not understand degrade to their type label rather than
 * throwing — a simulation preview must never crash on a return value.
 */
export function decodeScVal(scVal: xdr.ScVal): { typeLabel: string; display: string } {
  const typeLabel = scValTypeLabel(scVal);
  if (scVal.type === "scvLedgerKeyContractInstance") {
    return { typeLabel, display: "contract instance" };
  }
  try {
    return { typeLabel, display: formatNativeValue(scValToNative(scVal)) };
  } catch {
    return { typeLabel, display: `(could not decode this ${typeLabel} value)` };
  }
}
