import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockedNetwork = vi.hoisted(() => ({
  name: "testnet",
  horizonUrl: "https://horizon-testnet.stellar.org",
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
  explorerBaseUrl: "https://stellar.expert/explorer/testnet",
  friendbotUrl: "https://friendbot.stellar.org" as string | null,
}));

vi.mock("../lib/stellar/config", () => ({
  stellarConfig: mockedNetwork,
  explorerAccountUrl: (address: string) =>
    `${mockedNetwork.explorerBaseUrl}/account/${address}`,
  explorerTxUrl: (hash: string) => `${mockedNetwork.explorerBaseUrl}/tx/${hash}`,
}));

vi.mock("../components/WalletProvider", () => ({
  useWallet: () => ({
    publicKey: "GTESTADDRESS",
    walletStatus: "unlocked",
    account: null,
    balances: [],
    reserve: null,
    notFunded: true,
    status: "ready",
    signAndSubmit: async () => "hash",
    friendlyError: () => "error",
    refresh: async () => {},
    lock: () => {},
    logout: () => {},
  }),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ replace: () => {} }),
}));

import { Header } from "../components/Header";
import { NetworkBanner } from "../components/NetworkBanner";
import { ReceiveCard } from "../components/ReceiveCard";
import { SendForm } from "../components/SendForm";
import { BalanceList } from "../components/BalanceList";
import StatusPage from "../app/status/page";

const NETWORKS = {
  testnet: {
    name: "testnet",
    horizonUrl: "https://horizon-testnet.stellar.org",
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
    explorerBaseUrl: "https://stellar.expert/explorer/testnet",
    friendbotUrl: "https://friendbot.stellar.org",
  },
  mainnet: {
    name: "mainnet",
    horizonUrl: "https://horizon.stellar.org",
    rpcUrl: "https://soroban.stellar.org",
    networkPassphrase: "Public Global Stellar Network ; September 2015",
    explorerBaseUrl: "https://stellar.expert/explorer/public",
    friendbotUrl: null,
  },
} as const;

function markup(element: ReactElement): string {
  return renderToStaticMarkup(element);
}

describe("network identity surfaces", () => {
  beforeEach(() => {
    Object.assign(mockedNetwork, NETWORKS.testnet);
  });

  it.each(["testnet", "mainnet"] as const)(
    "names %s on the banner, header, send, and receive screens",
    (network) => {
      Object.assign(mockedNetwork, NETWORKS[network]);

      expect(markup(createElement(NetworkBanner))).toContain(network);
      expect(markup(createElement(Header))).toContain(network);
      expect(markup(createElement(SendForm))).toContain(`Send on ${network}`);
      expect(markup(createElement(ReceiveCard))).toContain(`Receive on ${network}`);
    }
  );

  it.each(["testnet", "mainnet"] as const)(
    "shows status fields from the active %s config",
    (network) => {
      const config = NETWORKS[network];
      Object.assign(mockedNetwork, config);
      const status = markup(createElement(StatusPage));

      expect(status).toContain(config.name);
      expect(status).toContain(config.horizonUrl);
      expect(status).toContain(config.networkPassphrase);
      expect(status).toContain(config.explorerBaseUrl);
      expect(status).not.toContain("testnet problem");
    }
  );

  it("renders Friendbot only when the active config provides it", () => {
    Object.assign(mockedNetwork, NETWORKS.testnet);
    expect(markup(createElement(NetworkBanner))).toContain("Friendbot");
    expect(markup(createElement(BalanceList))).toContain("Friendbot");

    Object.assign(mockedNetwork, NETWORKS.mainnet);
    expect(markup(createElement(NetworkBanner))).not.toContain("Friendbot");
    expect(markup(createElement(BalanceList))).not.toContain("Friendbot");
  });
});
