import { describe, expect, it } from "vitest";

import { MIN_PASSWORD_LENGTH } from "../lib/wallet/keystore";
import { estimatePasswordStrength } from "../lib/wallet/password-strength";

describe("estimatePasswordStrength", () => {
  it("returns score 0 and no suggestions for empty input", () => {
    expect(estimatePasswordStrength("")).toEqual({
      score: 0,
      label: "",
      suggestions: [],
    });
  });

  it("is pure and deterministic across repeated calls", () => {
    const input = "Tr0ub4dor&3-custom";
    const first = estimatePasswordStrength(input);
    const second = estimatePasswordStrength(input);
    expect(first).toEqual(second);
  });

  it.each([
    ["short password", "abc123", "Weak"],
    ["common password with suffix", "Password123!", "Weak"],
    ["common denylist password", "password1234", "Weak"],
    ["repeated single character", "aaaaaaaaaaaa", "Weak"],
    ["repeated short pattern", "abababababab", "Weak"],
    ["sequential digits", "123456789012", "Weak"],
    ["sequential letters", "abcdefghijkl", "Weak"],
    ["keyboard walk", "qwertyuiop12", "Weak"],
  ])(
    "rates predictable pattern (%s) low even at 12+ chars",
    (_desc, pw, expectedLabel) => {
      const res = estimatePasswordStrength(pw);
      expect(res.score).toBeLessThanOrEqual(2);
      expect(res.label).toBe(expectedLabel);
      expect(res.suggestions.length).toBeGreaterThanOrEqual(1);
      expect(res.suggestions.length).toBeLessThanOrEqual(3);
    }
  );

  it.each([
    ["4-word passphrase", "correct horse battery staple"],
    ["hyphenated passphrase", "sunflower-velvet-river-lantern"],
    ["mixed long random", "k9#Vm2!qPx7$Lz4@Wn8"],
    ["unicode/emoji passphrase", "caffè-🌙-mountain-river-42"],
  ])("rates strong passphrase/password (%s) high", (_desc, pw) => {
    const res = estimatePasswordStrength(pw);
    expect(res.score).toBeGreaterThanOrEqual(4);
    expect(res.label).toBe("Strong");
    expect(res.suggestions.length).toBeLessThanOrEqual(3);
  });

  it("warns and penalizes when password contains a public key substring", () => {
    const publicKey = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN";
    const pw = `my-${publicKey.slice(0, 12)}-secret!`;
    const res = estimatePasswordStrength(pw, { publicKey });
    expect(res.score).toBeLessThanOrEqual(2);
    expect(res.suggestions).toContain("Do not include your public key in your password");
  });

  it("handles very long inputs without hanging or exceeding suggestion cap", () => {
    const longPw = "velvet-lantern-".repeat(1000);
    const res = estimatePasswordStrength(longPw);
    expect(res.score).toBeGreaterThanOrEqual(1);
    expect(res.score).toBeLessThanOrEqual(5);
    expect(res.suggestions.length).toBeLessThanOrEqual(3);
  });

  it("advises minimum length when below MIN_PASSWORD_LENGTH", () => {
    const res = estimatePasswordStrength("x".repeat(MIN_PASSWORD_LENGTH - 1));
    expect(res.suggestions).toContain(`Use at least ${MIN_PASSWORD_LENGTH} characters`);
  });
});
