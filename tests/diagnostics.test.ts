import { describe, expect, it } from "vitest";

import { buildDiagnostics, type DiagnosticsInput } from "../lib/diagnostics";

const baseInput: DiagnosticsInput = {
  buildCommit: "a1b2c3d",
  network: "testnet",
  horizonUrl: "https://horizon-testnet.stellar.org/",
  horizonPing: { status: "not-run" },
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
  viewport: { width: 1280, height: 720 },
  standalone: false,
  online: true,
  walletState: "locked",
};

describe("buildDiagnostics", () => {
  it("builds a redacted environment summary with no public key by default", () => {
    const result = buildDiagnostics({
      ...baseInput,
      publicKey: `G${"A".repeat(55)}`,
    });

    expect(result).toContain("Horizon ping: not run");
    expect(result).toContain("Browser: Chrome 126");
    expect(result).toContain("OS: Windows 10");
    expect(result).toContain("Wallet: locked");
    expect(result).not.toContain("Public key:");
  });

  it("includes the public key only when explicitly opted in", () => {
    const publicKey = `G${"A".repeat(55)}`;
    expect(
      buildDiagnostics({ ...baseInput, publicKey, includePublicKey: true })
    ).toContain(`Public key: ${publicKey}`);
  });

  it("reports ping success and failure with latency but never includes failure payloads", () => {
    expect(
      buildDiagnostics({
        ...baseInput,
        horizonPing: { status: "ok", latencyMs: 42.4 },
      })
    ).toContain("Horizon ping: reached (42 ms)");

    const failure = buildDiagnostics({
      ...baseInput,
      horizonPing: { status: "failed", latencyMs: 15000 },
    });
    expect(failure).toContain("Horizon ping: failed (15000 ms)");
    expect(failure).not.toContain("payload");
  });

  it("does not copy secret-shaped, balance, keystore, or identifying UA/URL input", () => {
    const secret = `S${"A".repeat(55)}`;
    const balance = "987654321.1234567";
    const keystore = JSON.stringify({
      ciphertext: "private-keystore-ciphertext",
      iv: "private-keystore-iv",
    });
    const result = buildDiagnostics({
      ...baseInput,
      buildCommit: secret,
      network: balance,
      horizonUrl: `https://horizon-testnet.stellar.org/${secret}?secret=${secret}`,
      userAgent: `${keystore} ${secret} Chrome/126.123.456.789`,
      publicKey: secret,
      includePublicKey: true,
    });

    expect(result).not.toContain(secret);
    expect(result).not.toContain(balance);
    expect(result).not.toContain("private-keystore");
    expect(result).not.toContain("987654321");
    expect(result).toContain("Build commit: unknown");
    expect(result).toContain("Network: unknown");
    expect(result).toContain("Horizon URL: https://horizon-testnet.stellar.org");
  });
});
