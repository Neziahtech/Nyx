import { Networks } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EnvValidationError, SUPPORTED_NETWORKS, validateEnv } from "../lib/env";

describe("validateEnv", () => {
  it("accepts the supported networks", () => {
    expect(validateEnv({ NEXT_PUBLIC_STELLAR_NETWORK: "testnet" })).toEqual({
      network: "testnet",
    });
    expect(validateEnv({ NEXT_PUBLIC_STELLAR_NETWORK: "mainnet" })).toEqual({
      network: "mainnet",
    });
  });

  it("is case- and whitespace-tolerant", () => {
    expect(validateEnv({ NEXT_PUBLIC_STELLAR_NETWORK: " TestNet " })).toEqual({
      network: "testnet",
    });
  });

  it("fails with a clear message when the value is missing", () => {
    expect(() => validateEnv({})).toThrow(EnvValidationError);
    expect(() => validateEnv({})).toThrow(
      /Missing environment variable NEXT_PUBLIC_STELLAR_NETWORK/
    );
  });

  it("fails when the value is empty or whitespace", () => {
    expect(() => validateEnv({ NEXT_PUBLIC_STELLAR_NETWORK: "" })).toThrow(
      /Missing environment variable/
    );
    expect(() => validateEnv({ NEXT_PUBLIC_STELLAR_NETWORK: "   " })).toThrow(
      /Missing environment variable/
    );
  });

  it("fails with a clear message for unknown networks", () => {
    expect(() => validateEnv({ NEXT_PUBLIC_STELLAR_NETWORK: "devnet" })).toThrow(
      EnvValidationError
    );
    expect(() => validateEnv({ NEXT_PUBLIC_STELLAR_NETWORK: "devnet" })).toThrow(
      /Supported networks: testnet, mainnet/
    );
  });

  it("lists the supported networks in the error", () => {
    expect(SUPPORTED_NETWORKS).toEqual(["testnet", "mainnet"]);
  });
});

describe("stellarConfig network identity", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("uses testnet endpoints, passphrase, explorer, and Friendbot", async () => {
    vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", "testnet");
    vi.resetModules();
    const { stellarConfig } = await import("../lib/stellar/config");

    expect(stellarConfig).toMatchObject({
      name: "testnet",
      horizonUrl: "https://horizon-testnet.stellar.org",
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: Networks.TESTNET,
      explorerBaseUrl: "https://stellar.expert/explorer/testnet",
      friendbotUrl: "https://friendbot.stellar.org",
    });
  });

  it("uses mainnet endpoints and passphrase without Friendbot", async () => {
    vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", "mainnet");
    vi.resetModules();
    const { stellarConfig } = await import("../lib/stellar/config");

    expect(stellarConfig).toMatchObject({
      name: "mainnet",
      horizonUrl: "https://horizon.stellar.org",
      rpcUrl: "https://soroban.stellar.org",
      networkPassphrase: Networks.PUBLIC,
      explorerBaseUrl: "https://stellar.expert/explorer/public",
      friendbotUrl: null,
    });
  });
});
