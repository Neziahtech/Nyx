import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Real WalletProvider / WalletGate tests (issue #21 review).
 *
 * The pure gate matrix in tests/lock-invariants.test.ts models decisions;
 * these tests render the actual provider and gate components with the
 * session singleton and Horizon account loader mocked, asserting the real
 * components expose no key/balances and fetch nothing before unlock, that
 * refresh() refuses to fetch while locked, and that logout erases tracked
 * submissions. Full lock/unlock/back-button transitions through the real
 * provider in a browser live in e2e/lock-invariants.spec.ts (the repo has
 * no DOM test library, and adding one would be a dependency change).
 */

const mocks = vi.hoisted(() => ({
  unlocked: false,
  stored: true,
  pathname: "/send",
  loadAccount: vi.fn(),
  logoutWallet: vi.fn(),
  lockSession: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => ({ replace: vi.fn() }),
}));

vi.mock("../lib/wallet/session", () => ({
  getPublicKey: () => (mocks.unlocked ? "GTESTACCOUNT" : null),
  isUnlocked: () => mocks.unlocked,
  lockSession: mocks.lockSession,
  signTransactionXdr: vi.fn(),
  startSessionWatchers: () => () => {},
  subscribeSession: () => () => {},
}));

vi.mock("../lib/wallet/wallet", () => ({
  logoutWallet: mocks.logoutWallet,
  walletStored: () => mocks.stored,
}));

vi.mock("../lib/stellar/account", () => ({
  loadAccount: mocks.loadAccount,
  getBalances: () => [{ assetCode: "native", total: "9998.5" }],
  getReserveInfo: () => null,
  AccountNotFundedError: class AccountNotFundedError extends Error {},
}));

vi.mock("../lib/stellar/payments", () => ({
  submitSignedTransaction: vi.fn(),
}));

import { WalletGate } from "../components/WalletGate";
import { WalletProvider, useWallet } from "../components/WalletProvider";
import { TX_STATUS_STORAGE_KEY } from "../lib/history/tx-status";

type WalletValue = ReturnType<typeof useWallet>;
let captured: WalletValue | null = null;

function Probe() {
  // Test probe: capturing the context value is the point of this component.
  // eslint-disable-next-line react-hooks/globals
  captured = useWallet();
  return createElement(
    "div",
    null,
    `status:${captured.walletStatus} key:${captured.publicKey ?? "none"} balances:${captured.balances.length}`
  );
}

function renderProvider(children: React.ReactNode): string {
  return renderToStaticMarkup(createElement(WalletProvider, null, children));
}

beforeEach(() => {
  mocks.unlocked = false;
  mocks.stored = true;
  mocks.pathname = "/send";
  mocks.loadAccount.mockReset();
  mocks.logoutWallet.mockReset();
  captured = null;
});

describe("real WalletProvider + WalletGate", () => {
  it("protected route renders nothing before unlock (checking state)", () => {
    const html = renderProvider(
      createElement(
        WalletGate,
        null,
        createElement("div", null, "SENSITIVE BALANCE 9998.5 XLM")
      )
    );
    expect(html).not.toContain("SENSITIVE");
    expect(mocks.loadAccount).not.toHaveBeenCalled();
  });

  it("provider exposes no public key or balances before unlock", () => {
    const html = renderProvider(createElement(Probe));
    expect(html).toContain("status:checking");
    expect(html).toContain("key:none");
    expect(html).toContain("balances:0");
    expect(captured?.publicKey).toBeNull();
    expect(captured?.balances).toEqual([]);
  });

  it("public route renders through the real gate", () => {
    mocks.pathname = "/unlock";
    const html = renderProvider(
      createElement(WalletGate, null, createElement("div", null, "Unlock form"))
    );
    expect(html).toContain("Unlock form");
  });

  it("refresh() refuses to fetch account data while locked", async () => {
    renderProvider(createElement(Probe));
    mocks.unlocked = false;
    await captured?.refresh("GTESTACCOUNT");
    expect(mocks.loadAccount).not.toHaveBeenCalled();
  });

  it("logout erases tracked submissions and the stored wallet", () => {
    const store = new Map<string, string>([
      [TX_STATUS_STORAGE_KEY, JSON.stringify([{ hash: "a".repeat(64) }])],
    ]);
    const fakeLocalStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    vi.stubGlobal("localStorage", fakeLocalStorage);
    try {
      renderProvider(createElement(Probe));
      // setState on an SSR-rendered tree is a no-op; the side effects
      // (wallet erase + tracked-tx clear) are what is under test.
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      captured?.logout();
      consoleError.mockRestore();
      expect(mocks.logoutWallet).toHaveBeenCalledTimes(1);
      expect(store.has(TX_STATUS_STORAGE_KEY)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
