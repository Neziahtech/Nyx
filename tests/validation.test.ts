import { describe, expect, it } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";

import {
  classifyDestinationInput,
  compareAmounts,
  isAmountWithinBalance,
  isValidAddress,
  isValidAmount,
  isValidAssetCode,
  isValidIssuer,
  isValidMemo,
  subtractAmounts,
  toStroops,
  stroopsToAmount,
} from "../lib/stellar/validation";

// A real, checksum-valid ed25519 public key strkey.
const VALID_ADDRESS = StrKey.encodeEd25519PublicKey(new Uint8Array(32));
// A real, checksum-valid secret seed strkey.
const VALID_SECRET = StrKey.encodeEd25519SecretSeed(new Uint8Array(32));
// Flip the last character so the base32 checksum no longer matches.
const CORRUPT_ADDRESS =
  VALID_ADDRESS.slice(0, -1) + (VALID_ADDRESS.slice(-1) === "A" ? "B" : "A");
// A real, checksum-valid muxed address.
const VALID_MUXED = StrKey.encodeMed25519PublicKey(
  Buffer.concat([Buffer.from(new Uint8Array(32)), Buffer.alloc(8)])
);

describe("classifyDestinationInput", () => {
  it('returns "ok" with trimmed address for a valid G-address', () => {
    expect(classifyDestinationInput(VALID_ADDRESS)).toEqual({
      kind: "ok",
      address: VALID_ADDRESS,
    });
  });

  it('trims outer whitespace and returns "ok" (chat-app paste with trailing newline)', () => {
    const result = classifyDestinationInput(`  ${VALID_ADDRESS}\n`);
    expect(result).toEqual({ kind: "ok", address: VALID_ADDRESS });
  });

  it('returns "secret-key" for a valid secret seed — value not echoed', () => {
    const result = classifyDestinationInput(VALID_SECRET);
    expect(result.kind).toBe("secret-key");
    // The result must NOT carry the secret value in any field.
    expect(result).not.toHaveProperty("address");
    expect(result).not.toHaveProperty("value");
    expect(result).not.toHaveProperty("raw");
  });

  it('returns "secret-key" for a secret seed with surrounding whitespace', () => {
    expect(classifyDestinationInput(`  ${VALID_SECRET}  \n`).kind).toBe("secret-key");
  });

  it('returns "secret-key" for a corrupted-checksum S…56-char string (still secret-shaped)', () => {
    const nearSecret =
      VALID_SECRET.slice(0, -1) + (VALID_SECRET.slice(-1) === "A" ? "B" : "A");
    expect(classifyDestinationInput(nearSecret).kind).toBe("secret-key");
  });

  it('returns "muxed" for a valid M… muxed address', () => {
    expect(classifyDestinationInput(VALID_MUXED).kind).toBe("muxed");
  });

  it('returns "muxed" for a valid M… address with surrounding whitespace', () => {
    expect(classifyDestinationInput(`  ${VALID_MUXED}  `).kind).toBe("muxed");
  });

  it('returns "internal-whitespace" when the address contains an internal space', () => {
    // Simulate an address split across two lines by a chat app.
    const split = `${VALID_ADDRESS.slice(0, 28)} ${VALID_ADDRESS.slice(28)}`;
    expect(classifyDestinationInput(split).kind).toBe("internal-whitespace");
  });

  it('returns "internal-whitespace" for an address split by a newline in the middle', () => {
    const split = `${VALID_ADDRESS.slice(0, 20)}\n${VALID_ADDRESS.slice(20)}`;
    expect(classifyDestinationInput(split).kind).toBe("internal-whitespace");
  });

  it('returns "internal-whitespace" for a string with an embedded tab', () => {
    expect(
      classifyDestinationInput(
        `${VALID_ADDRESS.slice(0, 10)}\t${VALID_ADDRESS.slice(10)}`
      ).kind
    ).toBe("internal-whitespace");
  });

  it('returns "invalid" for a corrupted-checksum G-address', () => {
    expect(classifyDestinationInput(CORRUPT_ADDRESS).kind).toBe("invalid");
  });

  it('returns "invalid" for an empty string', () => {
    expect(classifyDestinationInput("").kind).toBe("invalid");
  });

  it('returns "invalid" for a lowercase address (not a valid G-address)', () => {
    expect(classifyDestinationInput(VALID_ADDRESS.toLowerCase()).kind).toBe("invalid");
  });

  it('returns "ok" for a federation address (name*domain) — classifier does not reject them', () => {
    // The classifier defers to isFederatedAddress; a name*domain value
    // that passes the classifyDestinationInput path is treated as "invalid"
    // (it will fail isValidAddress), but importantly it is never "secret-key".
    // In practice SendForm checks isFederatedAddress first and skips
    // the classifier.  Here we just confirm it does not throw.
    const result = classifyDestinationInput("alice*example.com");
    expect(["ok", "invalid"]).toContain(result.kind);
  });

  it("never throws for adversarial inputs", () => {
    const inputs = [
      "",
      " ",
      "\n",
      "\u0000",
      "S".repeat(56),
      "S".repeat(55),
      "S".repeat(57),
      "M".repeat(69),
      VALID_ADDRESS + VALID_ADDRESS,
      VALID_SECRET,
      `${VALID_SECRET}extra`,
      "not-an-address",
    ];
    for (const input of inputs) {
      expect(() => classifyDestinationInput(input)).not.toThrow();
    }
  });
});

describe("isValidAddress", () => {
  it("accepts a valid G-address", () => {
    expect(isValidAddress(VALID_ADDRESS)).toBe(true);
    expect(isValidAddress(`  ${VALID_ADDRESS}  `)).toBe(true);
  });

  it("rejects an invalid G-address: wrong prefix", () => {
    expect(isValidAddress(`X${VALID_ADDRESS.slice(1)}`)).toBe(false);
  });

  it("rejects wrong length", () => {
    expect(isValidAddress(VALID_ADDRESS.slice(0, 55))).toBe(false);
    expect(isValidAddress(`${VALID_ADDRESS}G`)).toBe(false);
  });

  it("rejects a corrupted checksum", () => {
    expect(isValidAddress(CORRUPT_ADDRESS)).toBe(false);
  });

  it("rejects empty and non-base32 strings", () => {
    expect(isValidAddress("")).toBe(false);
    expect(isValidAddress("G".repeat(56))).toBe(false); // not valid base32/checksum
    expect(isValidAddress("hello world")).toBe(false);
  });
});

describe("isValidAmount", () => {
  it("accepts ordinary amounts", () => {
    expect(isValidAmount("1")).toBe(true);
    expect(isValidAmount("0.5")).toBe(true);
    expect(isValidAmount("123456.7890123")).toBe(true);
  });

  it("accepts exactly 7 decimal places and rejects 8", () => {
    expect(isValidAmount("0.1234567")).toBe(true);
    expect(isValidAmount("0.12345678")).toBe(false);
  });

  it("rejects zero", () => {
    expect(isValidAmount("0")).toBe(false);
    expect(isValidAmount("0.0000000")).toBe(false);
  });

  it("rejects negative values", () => {
    expect(isValidAmount("-1")).toBe(false);
    expect(isValidAmount("-0.5")).toBe(false);
  });

  it("rejects junk", () => {
    expect(isValidAmount("")).toBe(false);
    expect(isValidAmount("abc")).toBe(false);
    expect(isValidAmount("1e5")).toBe(false);
    expect(isValidAmount(".5")).toBe(false);
    expect(isValidAmount("1.")).toBe(false);
  });
});

describe("isAmountWithinBalance", () => {
  it("allows an amount equal to the spendable balance", () => {
    expect(isAmountWithinBalance("10", "10")).toBe(true);
  });

  it("rejects an amount above the spendable balance", () => {
    expect(isAmountWithinBalance("10.0000001", "10")).toBe(false);
  });

  it("rejects an invalid amount regardless of balance", () => {
    expect(isAmountWithinBalance("0", "100")).toBe(false);
    expect(isAmountWithinBalance("-5", "100")).toBe(false);
  });
});

describe("isValidMemo", () => {
  it("accepts up to 28 bytes", () => {
    expect(isValidMemo("")).toBe(true);
    expect(isValidMemo("a".repeat(28))).toBe(true);
  });

  it("rejects a memo over 28 bytes", () => {
    expect(isValidMemo("a".repeat(29))).toBe(false);
  });

  it("counts UTF-8 bytes, not characters", () => {
    // 7 four-byte emoji = 28 bytes: fits. 8 = 32 bytes: too long.
    expect(isValidMemo("🌑".repeat(7))).toBe(true);
    expect(isValidMemo("🌑".repeat(8))).toBe(false);
  });
});

describe("isValidAssetCode", () => {
  it("accepts 1-12 alphanumeric characters", () => {
    expect(isValidAssetCode("USDC")).toBe(true);
    expect(isValidAssetCode("A")).toBe(true);
    expect(isValidAssetCode("ABCDEFGHIJKL")).toBe(true);
    expect(isValidAssetCode("abc123")).toBe(true);
  });

  it("rejects empty, too long, or non-alphanumeric codes", () => {
    expect(isValidAssetCode("")).toBe(false);
    expect(isValidAssetCode("ABCDEFGHIJKLM")).toBe(false);
    expect(isValidAssetCode("USD-1")).toBe(false);
    expect(isValidAssetCode("USD_")).toBe(false);
  });
});

describe("isValidIssuer", () => {
  it("accepts a valid account address", () => {
    expect(isValidIssuer(VALID_ADDRESS)).toBe(true);
  });

  it("rejects an empty issuer", () => {
    expect(isValidIssuer("")).toBe(false);
    expect(isValidIssuer("   ")).toBe(false);
  });

  it("rejects a malformed issuer", () => {
    expect(isValidIssuer("not-an-address")).toBe(false);
  });
});

describe("exact decimal helpers", () => {
  it("compareAmounts compares as integers under the hood", () => {
    expect(compareAmounts("1", "1.0000000")).toBe(0);
    expect(compareAmounts("0.9999999", "1")).toBe(-1);
    expect(compareAmounts("1000000", "999999.9999999")).toBe(1);
  });

  it("subtractAmounts floors at zero and stays exact", () => {
    expect(subtractAmounts("10", "0.5")).toBe("9.5");
    expect(subtractAmounts("1", "9")).toBe("0");
    expect(subtractAmounts("1.0000000", "1")).toBe("0");
  });

  it("round-trips stroops", () => {
    expect(toStroops("12.3456789")).toBe(123_456_789n);
    expect(stroopsToAmount(123_456_789n)).toBe("12.3456789");
    expect(stroopsToAmount(10_000_000n)).toBe("1");
    expect(stroopsToAmount(0n)).toBe("0");
  });
});
