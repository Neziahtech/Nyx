import { describe, expect, it } from "vitest";
import { Address, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";

import {
  ScValDisplayError,
  formatAddress,
  formatI128,
  formatScVal,
  formatU128,
  parseI128,
  parseU128,
  I128_MAX,
  I128_MIN,
  U128_MAX,
} from "../lib/soroban/scval-display";
import roundTrip from "./fixtures/scval/roundtrip.json";
import malformed from "./fixtures/scval/malformed.json";

/**
 * ScVal encode/decode fixture suite.
 *
 * Pinned SDK behaviour: @stellar/stellar-sdk 17.4.0 (see package.json).
 * These fixtures lock the ScVal conversions Nyx UI relies on. An SDK
 * upgrade that changes UTF-8, map-key, integer, or address behaviour must
 * update this suite on purpose, not silently.
 */

const ACCOUNT = Address.account(new Uint8Array(32).fill(1)).toString();
const CONTRACT = Address.contract(new Uint8Array(32).fill(7)).toString();
const MUXED = StrKey.encodeMed25519PublicKey(new Uint8Array(32).fill(2));

interface RoundTripCase {
  name: string;
  xdrHex: string;
  type: string;
  value: boolean | number | string | null;
  display: string;
}

interface MalformedCase {
  name: string;
  kind: "decode" | "format";
  xdrHex: string;
  expectedError?: string;
}

describe("ScVal fixture suite pins stellar-sdk 17.4.0 behaviour", () => {
  it("matches the pinned SDK version in package.json", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies["@stellar/stellar-sdk"]).toBe("17.4.0");
    expect(roundTrip.sdkVersion).toBe("17.4.0");
  });
});

describe("ScVal round-trip fixtures", () => {
  for (const c of roundTrip.cases as RoundTripCase[]) {
    it(`round-trips ${c.name} exactly`, () => {
      const bytes = Buffer.from(c.xdrHex, "hex");
      const decoded = xdr.ScVal.fromXDR(bytes);

      expect(decoded.type).toBe(c.type);
      // Byte-for-byte XDR round-trip: no silent truncation or reordering.
      expect(Buffer.from(decoded.toXDR()).equals(bytes)).toBe(true);

      // Display form is exact (128-bit decimals, truncated addresses, etc.).
      expect(formatScVal(decoded)).toBe(c.display);

      const native = scValToNative(decoded);
      switch (c.type) {
        case "scvBool":
          expect(native).toBe(c.value);
          break;
        case "scvU32":
        case "scvI32":
          expect(native).toBe(c.value);
          break;
        case "scvU64":
        case "scvI64":
        case "scvU128":
        case "scvI128":
          expect(typeof native).toBe("bigint");
          expect(native.toString()).toBe(c.value);
          break;
        case "scvString":
        case "scvSymbol":
          expect(native).toBe(c.value);
          break;
        case "scvBytes": {
          expect(native).toBeInstanceOf(Uint8Array);
          const hex = Buffer.from(native as Uint8Array).toString("hex");
          expect(hex).toBe(c.value);
          break;
        }
        case "scvAddress":
          expect(native).toBe(c.value);
          break;
        case "scvVoid":
          expect(native).toBeNull();
          break;
        default:
          // vec/map: re-encode the native value through the fixture's own
          // canonical display check above; exact shape is asserted there.
          break;
      }
    });
  }

  it("covers every listed type and nested vec/map", () => {
    const types = new Set(roundTrip.cases.map((c) => c.type));
    for (const type of [
      "scvBool",
      "scvVoid",
      "scvU32",
      "scvI32",
      "scvU64",
      "scvI64",
      "scvU128",
      "scvI128",
      "scvString",
      "scvSymbol",
      "scvBytes",
      "scvAddress",
      "scvVec",
      "scvMap",
    ]) {
      expect(types.has(type)).toBe(true);
    }
  });
});

describe("128-bit integer display and parse helpers", () => {
  it("round-trips i128 min/max and u128 max exactly as decimal strings", () => {
    expect(parseI128(I128_MIN.toString())).toBe(I128_MIN);
    expect(parseI128(I128_MAX.toString())).toBe(I128_MAX);
    expect(parseU128(U128_MAX.toString())).toBe(U128_MAX);
    expect(formatI128(I128_MIN)).toBe("-170141183460469231731687303715884105728");
    expect(formatI128(I128_MAX)).toBe("170141183460469231731687303715884105727");
    expect(formatU128(U128_MAX)).toBe("340282366920938463463374607431768211455");

    // Exact beyond float53 (2^53 + 1 cannot be represented as a JS number).
    expect(parseI128("9007199254740993")).toBe(9007199254740993n);
    expect(formatU128("9007199254740993")).toBe("9007199254740993");
  });

  it("rejects max+1, min-1, negatives for u128, and non-decimal input", () => {
    const check = (fn: () => unknown, code: string) => {
      try {
        fn();
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ScValDisplayError);
        expect((e as ScValDisplayError).code).toBe(code);
      }
    };
    check(() => parseI128((I128_MAX + 1n).toString()), "out-of-range");
    check(() => parseI128((I128_MIN - 1n).toString()), "out-of-range");
    check(() => parseU128((U128_MAX + 1n).toString()), "out-of-range");
    check(() => parseU128("-1"), "out-of-range");
    check(() => formatI128(I128_MAX + 1n), "out-of-range");
    check(() => formatU128(U128_MAX + 1n), "out-of-range");
    check(() => parseI128("1.5"), "invalid-integer");
    check(() => parseU128(""), "invalid-integer");
    check(() => parseI128("1e10"), "invalid-integer");
  });
});

describe("address display helpers", () => {
  it("truncates account and contract addresses to first 6 + last 6", () => {
    expect(formatAddress(ACCOUNT)).toBe(`${ACCOUNT.slice(0, 6)}…${ACCOUNT.slice(-6)}`);
    expect(formatAddress(CONTRACT)).toBe(`${CONTRACT.slice(0, 6)}…${CONTRACT.slice(-6)}`);
    expect(StrKey.isValidEd25519PublicKey(ACCOUNT)).toBe(true);
    expect(StrKey.isValidContract(CONTRACT)).toBe(true);
  });

  it("rejects muxed and malformed addresses with a typed error", () => {
    expect(() => formatAddress(MUXED)).toThrowError(ScValDisplayError);
    try {
      formatAddress(MUXED);
    } catch (e) {
      expect((e as ScValDisplayError).code).toBe("muxed-address");
    }
    // The SDK itself also refuses to treat a muxed strkey as an Address.
    expect(() => Address.fromString(MUXED)).toThrow();
    for (const bad of ["", "G123", CONTRACT.slice(0, -1) + "A", "not-an-address"]) {
      try {
        formatAddress(bad);
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ScValDisplayError);
        expect((e as ScValDisplayError).code).toBe("invalid-address");
      }
    }
  });
});

describe("malformed ScVal fixtures", () => {
  const decodeCases = (malformed as MalformedCase[]).filter((c) => c.kind === "decode");
  const formatCases = (malformed as MalformedCase[]).filter((c) => c.kind === "format");

  for (const c of decodeCases) {
    it(`rejects ${c.name} at XDR decode with no partial value`, () => {
      const bytes = Buffer.from(c.xdrHex, "hex");
      let value: unknown;
      expect(() => {
        value = xdr.ScVal.fromXDR(bytes);
      }).toThrow();
      expect(value).toBeUndefined();
    });
  }

  for (const c of formatCases) {
    it(`rejects ${c.name} with a typed error, never a coerced value`, () => {
      const decoded = xdr.ScVal.fromXDR(Buffer.from(c.xdrHex, "hex"));
      let display: unknown;
      try {
        display = formatScVal(decoded);
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ScValDisplayError);
        expect((e as ScValDisplayError).code).toBe(c.expectedError);
      }
      expect(display).toBeUndefined();
    });
  }

  it("covers truncated, wrong tag, oversized, invalid UTF-8, duplicate-key, muxed", () => {
    const names = (malformed as MalformedCase[]).map((c) => c.name).join(" ");
    expect(names).toMatch(/truncated/);
    expect(names).toMatch(/wrong type tag/);
    expect(names).toMatch(/oversized/);
    expect(names).toMatch(/invalid utf8 string/);
    expect(names).toMatch(/invalid utf8 symbol/);
    expect(names).toMatch(/duplicate map keys/);
    expect(names).toMatch(/muxed/);
  });

  it("never silently coerces duplicate map keys through scValToNative", () => {
    const dup = formatCases.find((c) => c.name === "duplicate map keys")!;
    const decoded = xdr.ScVal.fromXDR(Buffer.from(dup.xdrHex, "hex"));
    expect(decoded.type).toBe("scvMap");
    expect(() => scValToNative(decoded)).toThrow();
    expect(() => formatScVal(decoded)).toThrowError(/duplicate keys/);
  });
});
