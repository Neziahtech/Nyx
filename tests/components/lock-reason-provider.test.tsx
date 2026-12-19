// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

import { WalletProvider, useWallet } from "../../components/WalletProvider";
import { lockSession, unlockSession } from "../../lib/wallet/session";
import { KEYSTORE_STORAGE_KEY } from "../../lib/wallet/storage";
import { click, createHarness, flush, type Harness } from "./helpers";
import { installFakeStorage, uninstallFakeStorage } from "../fixtures/fake-storage";
import { validKeystoreFixture } from "../fixtures/storage-fixtures";

/**
 * WalletProvider lock-reason transitions (issue #19): UI-only observation of
 * manual, idle, and background-tab locks. Horizon modules are mocked; no
 * network calls and no session internals change.
 */

vi.mock("../../lib/stellar/account", () => ({
  loadAccount: vi.fn(async () => ({ sequence: "1" })),
  getBalances: vi.fn(() => []),
  getReserveInfo: vi.fn(() => ({
    baseReserveXlm: "1",
    perEntryReserveXlm: "0.5",
    subentryCount: 0,
    totalReserved: "1",
    estimated: false,
    breakdown: { assets: [] },
  })),
  AccountNotFundedError: class AccountNotFundedError extends Error {},
}));

vi.mock("../../lib/stellar/reserves", () => ({
  fetchNetworkReserveParams: vi.fn(async () => ({
    baseReserveStroops: 5_000_000n,
    estimated: false,
  })),
}));

let visibilityState: DocumentVisibilityState = "visible";

function Probe() {
  const { walletStatus, lockReason, lock } = useWallet();
  return (
    <div>
      <output>{`${walletStatus}|${lockReason ?? "none"}`}</output>
      <button onClick={lock}>Lock now</button>
    </div>
  );
}

let h: Harness;

async function renderProvider() {
  await h.render(
    <WalletProvider>
      <Probe />
    </WalletProvider>
  );
  await flush();
}

function statusText(): string {
  return h.container.querySelector("output")?.textContent ?? "";
}

beforeEach(() => {
  lockSession();
  visibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibilityState,
  });
  installFakeStorage({
    [KEYSTORE_STORAGE_KEY]: JSON.stringify(validKeystoreFixture()),
  });
  h = createHarness();
});

afterEach(async () => {
  await h.unmount();
  lockSession();
  Reflect.deleteProperty(document, "visibilityState");
  uninstallFakeStorage();
});

describe("WalletProvider lockReason", () => {
  it("records manual locks from the Lock control", async () => {
    unlockSession(Keypair.random().secret());
    await renderProvider();
    expect(statusText()).toBe("unlocked|none");

    await click(h.button("Lock now"));
    expect(statusText()).toBe("locked|manual");
  });

  it("records idle auto-lock when the tab is visible", async () => {
    unlockSession(Keypair.random().secret());
    await renderProvider();
    expect(statusText()).toBe("unlocked|none");

    await act(async () => {
      lockSession();
    });
    expect(statusText()).toBe("locked|idle");
  });

  it("records background-tab lock when the timeout fires while hidden", async () => {
    unlockSession(Keypair.random().secret());
    await renderProvider();
    visibilityState = "hidden";
    await act(async () => {
      lockSession();
    });
    expect(statusText()).toBe("locked|tab-hidden");
  });

  it("clears the reason on unlock and does not invent one on initial locked load", async () => {
    await renderProvider();
    expect(statusText()).toBe("locked|none");

    await act(async () => {
      unlockSession(Keypair.random().secret());
    });
    expect(statusText()).toBe("unlocked|none");

    await act(async () => {
      lockSession();
    });
    expect(statusText()).toBe("locked|idle");

    await act(async () => {
      unlockSession(Keypair.random().secret());
    });
    expect(statusText()).toBe("unlocked|none");
  });
});
