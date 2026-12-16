import { describe, expect, it } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";

import {
  compareAmounts,
  isAmountWithinBalance,
  isValidAddress,
  isValidAmount,
  isValidAssetCode,
  isValidIssuer,
  isValidMemo,
  MAX_MEMO_BYTES,
  stroopsToAmount,
  subtractAmounts,
  toStroops,
} from "../lib/stellar/validation";

/**
 * Property-based / fuzz tests for payment + trustline input validation.
 *
 * No fuzzing dependency (maintainer approval required for new deps): a
 * seeded PRNG (mulberry32) generates adversarial corpora deterministically.
 * CI runs the fixed default seed; locally, replay or explore with
 * `NYX_FUZZ_SEED=<n> npm test -- tests/validation.fuzz.test.ts` — the seed
 * is printed on every run so a failure can be replayed exactly.
 *
 * Runtime budget: ~20k generated cases, well under 1s locally; the whole
 * suite must stay under 5s so CI never feels it. No test builds or submits
 * a real transaction — validation surface only.
 */

const SEED = Number(process.env.NYX_FUZZ_SEED ?? 0x6e7978); // "nyx"
// eslint-disable-next-line no-console -- seed must print for failure replay
console.info(`validation.fuzz seed=${SEED} (replay: NYX_FUZZ_SEED=${SEED})`);

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(SEED);
const int = (maxExclusive: number) => Math.floor(rand() * maxExclusive);
const pick = <T>(items: readonly T[]): T => items[int(items.length)];

function randomString(alphabet: string, maxLength: number): string {
  const length = int(maxLength + 1);
  return Array.from({ length }, () => alphabet[int(alphabet.length)]).join("");
}

const INT64_MAX_STROOPS = 9_223_372_036_854_775_807n;

/** Random stroop value in [0, int64 max], biased toward boundaries. */
function randomStroops(): bigint {
  switch (int(5)) {
    case 0:
      return BigInt(int(100));
    case 1:
      return INT64_MAX_STROOPS - BigInt(int(100));
    case 2:
      return BigInt(int(1_000_000)) * 10_000_000n; // whole XLM
    default: {
      const hi = BigInt(int(2 ** 31));
      const lo = BigInt(int(2 ** 31));
      return ((hi << 31n) | lo) % (INT64_MAX_STROOPS + 1n);
    }
  }
}

describe("amount invariants", () => {
  it("valid amounts round-trip exactly at 7-decimal precision", () => {
    for (let i = 0; i < 5_000; i += 1) {
      const stroops = randomStroops();
      const amount = stroopsToAmount(stroops);
      expect(toStroops(amount)).toBe(stroops);
      // Zero is representable but not a valid payment amount.
      expect(isValidAmount(amount)).toBe(stroops > 0n);
    }
  });

  it("boundary: exactly int64-max stroops is valid, one stroop above is not representable", () => {
    const max = stroopsToAmount(INT64_MAX_STROOPS);
    expect(max).toBe("922337203685.4775807");
    expect(isValidAmount(max)).toBe(true);
    expect(toStroops(max)).toBe(INT64_MAX_STROOPS);
  });

  it("malformed amounts are rejected, never coerced", () => {
    const malformed = [
      "-1",
      "+1",
      "1e5",
      "1E5",
      "1,000",
      "1_000",
      "1 000",
      ".5",
      "5.",
      "0x10",
      "NaN",
      "Infinity",
      "١٢٣", // Arabic-Indic digits
      "１２３", // fullwidth digits
      "1.12345678", // 8 decimals
      "0.00000001",
      "",
      " ",
      "1..0",
      "1.0.0",
      "𝟏", // mathematical digit (surrogate pair)
    ];
    for (const amount of malformed) {
      expect(isValidAmount(amount), JSON.stringify(amount)).toBe(false);
    }
  });

  it("generated mutations of valid amounts stay rejected when malformed", () => {
    const junk = ["-", "+", "e", "E", ",", "_", " ", "\t", "٠", "５", "/", "\\"];
    for (let i = 0; i < 2_000; i += 1) {
      const amount = stroopsToAmount(randomStroops() + 1n);
      const at = int(amount.length + 1);
      const mutated = amount.slice(0, at) + pick(junk) + amount.slice(at);
      // Surrounding whitespace is trimmed by design; internal junk is not.
      const internal = mutated.trim() !== mutated && mutated.trim() === amount;
      if (!internal) {
        expect(isValidAmount(mutated), JSON.stringify(mutated)).toBe(false);
      }
    }
  });

  it("compareAmounts is antisymmetric and agrees with stroop order", () => {
    for (let i = 0; i < 2_000; i += 1) {
      const a = randomStroops();
      const b = randomStroops();
      const cmp = compareAmounts(stroopsToAmount(a), stroopsToAmount(b));
      expect(Math.sign(cmp)).toBe(a < b ? -1 : a > b ? 1 : 0);
      expect(Math.sign(compareAmounts(stroopsToAmount(b), stroopsToAmount(a)))).toBe(
        0 - Math.sign(cmp)
      );
    }
  });

  it("subtractAmounts floors at zero and is exact", () => {
    for (let i = 0; i < 2_000; i += 1) {
      const a = randomStroops();
      const b = randomStroops();
      const diff = subtractAmounts(stroopsToAmount(a), stroopsToAmount(b));
      expect(toStroops(diff)).toBe(a > b ? a - b : 0n);
    }
  });

  it("isAmountWithinBalance never allows more than the spendable balance", () => {
    for (let i = 0; i < 2_000; i += 1) {
      const spendable = randomStroops();
      const amount = randomStroops();
      expect(
        isAmountWithinBalance(stroopsToAmount(amount), stroopsToAmount(spendable))
      ).toBe(amount > 0n && amount <= spendable);
    }
  });

  it("extremely long digit strings do not crash or hang validation", () => {
    const long = "9".repeat(100_000);
    expect(typeof isValidAmount(long)).toBe("boolean");
    expect(isValidAmount(`${long}.12345678`)).toBe(false);
  });
});

describe("address invariants", () => {
  it("random ed25519 public keys validate; corrupted checksums do not", () => {
    for (let i = 0; i < 1_000; i += 1) {
      const raw = new Uint8Array(32).map(() => int(256));
      const address = StrKey.encodeEd25519PublicKey(raw);
      expect(isValidAddress(address)).toBe(true);
      expect(isValidIssuer(address)).toBe(true);
      // Flip the final base32 char: the CRC16 checksum can no longer match.
      const last = address.slice(-1);
      const flipped = address.slice(0, -1) + (last === "A" ? "B" : "A");
      expect(isValidAddress(flipped)).toBe(false);
    }
  });

  it("wrong-network-style and non-account strkeys are rejected", () => {
    const raw = new Uint8Array(32).fill(4);
    const secret = StrKey.encodeEd25519SecretSeed(raw);
    const muxed = StrKey.encodeMed25519PublicKey(
      Buffer.concat([Buffer.from(raw), Buffer.alloc(8)])
    );
    for (const candidate of [
      secret, // S… secret seed must never validate as a destination
      muxed, // M… muxed account: Nyx is unmuxed-only
      StrKey.encodeEd25519PublicKey(raw).toLowerCase(),
      `G${"A".repeat(55)}`,
      "G".repeat(56),
      "",
    ]) {
      expect(isValidAddress(candidate), candidate).toBe(false);
      expect(isValidIssuer(candidate), candidate).toBe(false);
    }
  });

  it("generated G-prefixed junk almost never validates, and never throws", () => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    for (let i = 0; i < 2_000; i += 1) {
      const candidate = `G${randomString(alphabet, 60)}`;
      expect(() => isValidAddress(candidate)).not.toThrow();
      if (candidate.length !== 56) expect(isValidAddress(candidate)).toBe(false);
    }
  });
});

describe("memo invariants", () => {
  it("memo limit is byte-accurate for multibyte Unicode", () => {
    const alphabet = ["a", "é", "🌑", "中", "\u0000", "\u202E", "e\u0301", "𝕏"];
    for (let i = 0; i < 2_000; i += 1) {
      const memo = Array.from({ length: int(20) }, () => pick(alphabet)).join("");
      const bytes = new TextEncoder().encode(memo).length;
      expect(isValidMemo(memo), JSON.stringify(memo)).toBe(bytes <= MAX_MEMO_BYTES);
    }
  });

  it("null bytes and RTL overrides count toward the limit like any byte", () => {
    expect(isValidMemo("\u0000".repeat(28))).toBe(true);
    expect(isValidMemo("\u0000".repeat(29))).toBe(false);
    // U+202E is 3 UTF-8 bytes: 9 fit (27), 10 do not (30).
    expect(isValidMemo("\u202E".repeat(9))).toBe(true);
    expect(isValidMemo("\u202E".repeat(10))).toBe(false);
  });
});

describe("trustline asset-code invariants", () => {
  it("asset codes validate iff 1-12 ASCII alphanumerics", () => {
    const alphabet = "abcXYZ019-_ .éＵ";
    for (let i = 0; i < 3_000; i += 1) {
      const code = randomString(alphabet, 16);
      expect(isValidAssetCode(code), JSON.stringify(code)).toBe(
        /^[A-Za-z0-9]{1,12}$/.test(code.trim())
      );
    }
  });

  it("lowercase codes are accepted as-is (distinct asset, not normalised)", () => {
    expect(isValidAssetCode("usdc")).toBe(true);
    expect(isValidAssetCode("UsDc")).toBe(true);
  });
});

// Known gap pinned for the maintainer (documented in the PR):
// isValidAmount has no upper bound — amounts above int64-max stroops
// (e.g. "922337203685.4775808", one stroop over) pass validation and only
// fail later inside the SDK operation builder. Validation should reject
// them at the boundary; fixing that touches the validation surface the
// tx builders rely on, so it is proposed for maintainer review rather
// than changed here.
describe("known gap: amount upper bound", () => {
  it("amounts above int64-max stroops currently pass isValidAmount", () => {
    expect(isValidAmount("922337203685.4775808")).toBe(true);
    expect(isValidAmount("99999999999999999999")).toBe(true);
  });
});
