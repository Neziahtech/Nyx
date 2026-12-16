import { describe, expect, it } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";

import {
  friendlyErrorMessage,
  MAX_ERROR_MESSAGE_LENGTH,
  redactSensitive,
} from "../lib/errors";

// Hostile fixtures: values that must never reach the DOM or the console.
const SECRET = StrKey.encodeEd25519SecretSeed(new Uint8Array(32).fill(7));
const PUBLIC_KEY = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(7));
const TX_HASH = "a966692ba84bf1321a72158c1c0556eb3b740389f95b5ffacb854268fad30bab";
// Signed-XDR-shaped: long base64 with +/= characters.
const SIGNED_XDR =
  "AAAAAgAAAACk+9vL2xAMPLEsignedXDRblobWithBase64Chars0123456789+/".repeat(4) + "==";

describe("redactSensitive", () => {
  it("masks a Stellar secret key anywhere in the text", () => {
    const out = redactSensitive(`import failed for key ${SECRET} on testnet`);
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(SECRET.slice(0, 20));
    expect(out).toContain("[redacted]");
    expect(out).toContain("on testnet");
  });

  it("masks a truncated secret-key leak", () => {
    const truncated = SECRET.slice(0, 32);
    expect(redactSensitive(`partial: ${truncated}`)).not.toContain(truncated);
  });

  it("masks signed-XDR-shaped base64 blobs", () => {
    const out = redactSensitive(`submit failed, envelope=${SIGNED_XDR}`);
    expect(out).not.toContain(SIGNED_XDR.slice(0, 40));
  });

  it("masks password-like key=value and JSON pairs", () => {
    const cases = [
      "unlock failed password=hunter2hunter2",
      'payload {"password":"hunter2hunter2","publicKey":"GABC"}',
      "seed phrase: correct horse battery staple",
      "Authorization: Bearer abc.def.ghi",
      "api_key=sk-live-1234567890",
    ];
    for (const input of cases) {
      const out = redactSensitive(input);
      expect(out).not.toContain("hunter2hunter2");
      expect(out).not.toContain("abc.def.ghi");
      expect(out).not.toContain("sk-live-1234567890");
    }
    expect(redactSensitive("password=hunter2hunter2")).toContain("password=");
  });

  it("masks every word of a multi-word labelled secret", () => {
    const cases: Array<[string, string[]]> = [
      [
        "seed phrase: correct horse battery staple",
        ["correct", "horse", "battery", "staple"],
      ],
      [
        "seed_phrase=correct horse battery staple",
        ["correct", "horse", "battery", "staple"],
      ],
      [
        "mnemonic: abandon ability able about above absent",
        ["abandon", "ability", "able", "about", "above", "absent"],
      ],
      [
        "password: my very secret passphrase words",
        ["my", "very", "passphrase", "words"],
      ],
      [
        "passphrase = correct horse battery staple",
        ["correct", "horse", "battery", "staple"],
      ],
      ["private key: alpha bravo charlie delta", ["alpha", "bravo", "charlie", "delta"]],
      [
        'payload {"seed phrase":"correct horse battery staple"}',
        ["correct", "horse", "battery", "staple"],
      ],
    ];
    for (const [input, words] of cases) {
      const out = redactSensitive(input);
      for (const word of words) {
        expect(out, `${input} leaked "${word}"`).not.toContain(word);
      }
      expect(out).toContain("[redacted]");
    }
    // The label itself stays, so the message is still diagnosable.
    expect(redactSensitive("seed phrase: correct horse battery staple")).toBe(
      "seed phrase: [redacted]"
    );
  });

  it("keeps public keys, tx hashes, and amounts readable for support", () => {
    const text = `sent 25.5000000 XLM from ${PUBLIC_KEY}, tx ${TX_HASH}`;
    expect(redactSensitive(text)).toBe(text);
  });

  it("leaves ordinary sentences untouched", () => {
    const text = "The recipient does not have a trustline for this asset.";
    expect(redactSensitive(text)).toBe(text);
  });
});

describe("friendlyErrorMessage", () => {
  it("passes app-thrown plain-language messages through, redacted", () => {
    expect(friendlyErrorMessage(new Error("Amount exceeds your balance."))).toBe(
      "Amount exceeds your balance."
    );
    const out = friendlyErrorMessage(new Error(`bad key ${SECRET}`));
    expect(out).not.toContain(SECRET);
  });

  it("maps Horizon rate-limit and 5xx shapes to plain language", () => {
    expect(
      friendlyErrorMessage({ response: { status: 429 }, message: "Too Many" })
    ).toMatch(/rate-limiting/);
    expect(
      friendlyErrorMessage({ response: { status: 503 }, message: SIGNED_XDR })
    ).toMatch(/having trouble/);
  });

  it("maps raw submission result codes without leaking the payload", () => {
    const out = friendlyErrorMessage({
      message: `Transaction failed ${SECRET}`,
      extras: {
        result_codes: { transaction: "tx_failed", operations: ["op_low_reserve"] },
        envelope_xdr: SIGNED_XDR,
      },
    });
    expect(out).toContain("op_low_reserve");
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(SIGNED_XDR.slice(0, 40));
  });

  it("redacts and caps a hostile Horizon timeout message", () => {
    const hostile = friendlyErrorMessage({
      name: "HorizonTimeoutError",
      message: `timed out for key ${SECRET} envelope=${SIGNED_XDR} ${"detail ".repeat(200)}`,
    });
    expect(hostile).not.toContain(SECRET);
    expect(hostile).not.toContain(SECRET.slice(0, 20));
    expect(hostile).not.toContain(SIGNED_XDR.slice(0, 40));
    expect(hostile.length).toBeLessThanOrEqual(MAX_ERROR_MESSAGE_LENGTH);

    const seedLeak = friendlyErrorMessage({
      name: "HorizonTimeoutError",
      message: "timed out, seed phrase: correct horse battery staple",
    });
    for (const word of ["correct", "horse", "battery", "staple"]) {
      expect(seedLeak).not.toContain(word);
    }

    // Our own app-authored timeout message still passes through readable.
    expect(
      friendlyErrorMessage({
        name: "HorizonTimeoutError",
        message:
          "The Stellar network took too long to respond (over 15s). Check your connection and try again.",
      })
    ).toMatch(/took too long/);
  });

  it("finds a Horizon shape nested in the cause chain", () => {
    const wrapped = new Error("refresh failed", {
      cause: { response: { status: 429 } },
    });
    expect(friendlyErrorMessage(wrapped)).toMatch(/rate-limiting/);
  });

  it("survives cyclic causes", () => {
    const cyclic = new Error("loop") as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    expect(friendlyErrorMessage(cyclic)).toBe("loop");
  });

  it("degrades non-Error throws to a generic message, never a stack", () => {
    for (const thrown of [null, undefined, 42, { weird: SECRET }, [SECRET]]) {
      const out = friendlyErrorMessage(thrown);
      expect(out).toBe("Something went wrong. Please try again.");
      expect(out).not.toContain(SECRET);
    }
    expect(friendlyErrorMessage(new Error(""))).toMatch(/Something went wrong/);
    expect(friendlyErrorMessage(null, "Could not reach Horizon.")).toBe(
      "Could not reach Horizon."
    );
  });

  it("caps very long payloads", () => {
    const out = friendlyErrorMessage(new Error("x ".repeat(5_000)));
    expect(out.length).toBeLessThanOrEqual(MAX_ERROR_MESSAGE_LENGTH);
  });

  it("never includes a stack trace", () => {
    const error = new Error("plain message");
    expect(friendlyErrorMessage(error)).not.toContain("at ");
    expect(friendlyErrorMessage(error)).not.toContain(error.stack ?? "no-stack");
  });
});
