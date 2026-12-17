import { describe, expect, it } from "vitest";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

import { parseScanPayload } from "../lib/qr/scan-payload";

const VALID_PUBLIC = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));
const VALID_SECRET = Keypair.random().secret();
const VALID_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(2));
const VALID_MUXED = StrKey.encodeMed25519PublicKey(new Uint8Array(40).fill(3));
const CORRUPT_PUBLIC =
  VALID_PUBLIC.slice(0, -1) + (VALID_PUBLIC.slice(-1) === "A" ? "B" : "A");

describe("parseScanPayload", () => {
  it("accepts a bare valid Stellar G... public key", () => {
    expect(parseScanPayload(VALID_PUBLIC)).toEqual({
      ok: true,
      address: VALID_PUBLIC,
    });
  });

  it("trims surrounding whitespace and newlines around a valid G... public key", () => {
    expect(parseScanPayload(`  \n\t${VALID_PUBLIC}\r\n  `)).toEqual({
      ok: true,
      address: VALID_PUBLIC,
    });
  });

  it("rejects empty and whitespace-only payloads", () => {
    expect(parseScanPayload("")).toMatchObject({ ok: false, reason: "empty" });
    expect(parseScanPayload("   \n\t  ")).toMatchObject({ ok: false, reason: "empty" });
  });

  it("rejects secret keys (S...) and never echoes them back", () => {
    const result = parseScanPayload(VALID_SECRET);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("secret-key");
      expect(result.message).not.toContain(VALID_SECRET);
      expect(result.message).not.toContain(VALID_SECRET.slice(0, 10));
    }

    const lowerSecret = VALID_SECRET.toLowerCase();
    const lowerResult = parseScanPayload(lowerSecret);
    expect(lowerResult.ok).toBe(false);
    if (!lowerResult.ok) {
      expect(lowerResult.reason).toBe("secret-key");
      expect(lowerResult.message).not.toContain(lowerSecret);
    }
  });

  it("rejects SEP-0007 payment-request payloads and never echoes them back", () => {
    const payload = `web+stellar:pay?destination=${VALID_PUBLIC}&amount=12.5&memo=hi`;
    const result = parseScanPayload(payload);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("payment-request");
      expect(result.message).not.toContain(VALID_PUBLIC);
      expect(result.message).not.toContain("amount=12.5");
    }
  });

  it("rejects HTTP/HTTPS and other URL schemes without echoing them", () => {
    const urls = [
      "https://evil.example/claim?token=secret123",
      "http://localhost:3000/send",
      `stellar:${VALID_PUBLIC}`,
      "javascript:alert(1)",
    ];
    for (const url of urls) {
      const result = parseScanPayload(url);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("url");
        expect(result.message).not.toContain(url);
        expect(result.message).not.toContain("evil.example");
      }
    }
  });

  it("rejects muxed (M...) and contract (C...) addresses with specific explanations", () => {
    const muxed = parseScanPayload(VALID_MUXED);
    expect(muxed).toMatchObject({ ok: false, reason: "muxed-address" });

    const contract = parseScanPayload(VALID_CONTRACT);
    expect(contract).toMatchObject({ ok: false, reason: "contract-address" });
  });

  it("rejects lowercase g... addresses, bad checksums, and arbitrary text", () => {
    expect(parseScanPayload(VALID_PUBLIC.toLowerCase())).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(parseScanPayload(CORRUPT_PUBLIC)).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(parseScanPayload("alice*example.org")).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(parseScanPayload("not a stellar address")).toMatchObject({
      ok: false,
      reason: "invalid",
    });
  });
});
