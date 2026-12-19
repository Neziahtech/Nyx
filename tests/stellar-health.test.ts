import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/stellar/config", () => ({
  stellarConfig: { networkPassphrase: "test-passphrase", name: "testnet", rpcUrl: "https://rpc.example.test" },
}));

import { pollSorobanHealth } from "../lib/stellar/health";

const NOW = Date.parse("2026-12-19T09:00:00.000Z");
function transport(overrides: Record<string, unknown> = {}) {
  return vi.fn(async (method: string) => {
    const defaults: Record<string, unknown> = {
      getHealth: { status: "healthy" },
      getLatestLedger: { sequence: 123, closeTime: new Date(NOW - 30_000).toISOString() },
      getNetwork: { passphrase: "test-passphrase" },
    };
    return overrides[method] ?? defaults[method];
  });
}

describe("pollSorobanHealth", () => {
  it("reports a healthy endpoint with a recent ledger", async () => {
    const result = await pollSorobanHealth(transport(), NOW);
    expect(result.status).toBe("healthy");
    expect(result.ledger).toBe(123);
    expect(result.ledgerCloseTime).toBe(NOW / 1000 - 30);
  });

  it("reports a lagging ledger", async () => {
    const result = await pollSorobanHealth(transport({
      getLatestLedger: { sequence: 122, closeTime: new Date(NOW - 120_000).toISOString() },
    }), NOW);
    expect(result.status).toBe("lagging");
  });

  it("reports a wrong network passphrase", async () => {
    const result = await pollSorobanHealth(transport({
      getNetwork: { passphrase: "mainnet-passphrase" },
    }), NOW);
    expect(result.status).toBe("wrong-network");
  });

  it("reports an unreachable endpoint when a request fails", async () => {
    const failing = vi.fn(async () => { throw new Error("connection refused"); });
    const result = await pollSorobanHealth(failing, NOW);
    expect(result.status).toBe("unreachable");
    expect(result.error).toBe("connection refused");
  });

  it("does not claim healthy when ledger freshness is unavailable", async () => {
    const result = await pollSorobanHealth(transport({
      getLatestLedger: { sequence: 123 },
    }), NOW);
    expect(result.status).toBe("unknown");
  });
});
