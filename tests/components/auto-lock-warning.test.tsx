// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

import UnlockPage from "../../app/unlock/page";
import {
  AutoLockWarning,
  DEFAULT_AUTO_LOCK_WARNING_POLICY,
} from "../../components/AutoLockWarning";
import {
  INACTIVITY_TIMEOUT_MS,
  isUnlocked,
  lockSession,
  startSessionWatchers,
  unlockSession,
} from "../../lib/wallet/session";
import { KEYSTORE_STORAGE_KEY } from "../../lib/wallet/storage";
import { click, createHarness, flush, type Harness } from "./helpers";
import { installFakeStorage, uninstallFakeStorage } from "../fixtures/fake-storage";
import { validKeystoreFixture } from "../fixtures/storage-fixtures";

/**
 * Auto-lock UX component tests (issue #19). Fake timers drive the warning
 * window against the real session timer (read-only): the warning must appear
 * 30s before lock, never extend the session, stay accessible, and the
 * /unlock screen must explain why the wallet locked.
 */

let h: Harness;
let wallet: {
  walletStatus: string;
  lockReason: "idle" | "manual" | "tab-hidden" | null;
  friendlyError: (e: unknown) => string;
};

const replace = vi.fn();
const router = { replace };

vi.mock("next/navigation", () => ({
  usePathname: () => "/unlock",
  useRouter: () => router,
}));

vi.mock("../../components/WalletProvider", () => ({
  useWallet: () => wallet,
}));

const LOCKED_WALLET_ENTRIES = {
  [KEYSTORE_STORAGE_KEY]: JSON.stringify(validKeystoreFixture()),
};

async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  lockSession();
  replace.mockClear();
  wallet = {
    walletStatus: "unlocked",
    lockReason: null,
    friendlyError: (e: unknown) => (e instanceof Error ? e.message : "error"),
  };
  installFakeStorage({});
  h = createHarness();
});

afterEach(async () => {
  await h.unmount();
  lockSession();
  vi.useRealTimers();
  uninstallFakeStorage();
});

describe("AutoLockWarning timing", () => {
  it("appears 30 seconds before lock and the session locks on schedule", async () => {
    const stopWatchers = startSessionWatchers();
    unlockSession(Keypair.random().secret());
    await h.render(<AutoLockWarning />);

    await advance(INACTIVITY_TIMEOUT_MS - 30_000 - 1);
    expect(h.text()).not.toContain("Automatic lock");

    await advance(1);
    expect(h.text()).toContain("Automatic lock in 30s");
    expect(
      h
        .byRole("status")
        .some((el) => el.textContent?.includes("Automatic lock in 30 seconds"))
    ).toBe(true);
    // Does not steal focus: no focusable elements in the default warning.
    expect(
      h.container.querySelectorAll("button, a, input, select, textarea")
    ).toHaveLength(0);
    expect(isUnlocked()).toBe(true);

    await advance(29_000);
    expect(h.text()).toContain("Automatic lock in 1s");
    expect(isUnlocked()).toBe(true);

    await advance(1_000);
    expect(isUnlocked()).toBe(false);
    stopWatchers();
  });

  it("never extends the session and writes nothing to storage", async () => {
    const storage = installFakeStorage({});
    const before = storage.snapshot();
    const stopWatchers = startSessionWatchers();
    unlockSession(Keypair.random().secret());
    await h.render(<AutoLockWarning />);

    await advance(INACTIVITY_TIMEOUT_MS - 30_000);
    expect(h.text()).toContain("Automatic lock in 30s");
    expect(DEFAULT_AUTO_LOCK_WARNING_POLICY.allowExtend).toBe(false);
    expect(h.text()).not.toContain("Stay signed in");

    // Sitting through the warning does not touch the session.
    await advance(30_000);
    expect(isUnlocked()).toBe(false);
    expect(storage.snapshot()).toEqual(before);
    stopWatchers();
  });

  it("renders an extend control only when policy explicitly allows it", async () => {
    const onExtend = vi.fn();
    const stopWatchers = startSessionWatchers();
    unlockSession(Keypair.random().secret());
    await h.render(<AutoLockWarning policy={{ allowExtend: true, onExtend }} />);

    await advance(INACTIVITY_TIMEOUT_MS - 30_000);
    const button = h.button("Stay signed in");
    await click(button);
    expect(onExtend).toHaveBeenCalledTimes(1);
    expect(onExtend.mock.calls[0]).toEqual([]);
    await advance(30_000);
    expect(isUnlocked()).toBe(false);
    stopWatchers();
  });

  it("resets the warning on keyboard and pointer activity, matching the session", async () => {
    const stopWatchers = startSessionWatchers();
    unlockSession(Keypair.random().secret());
    await h.render(<AutoLockWarning />);

    // Keyboard activity at 4:00 resets both session and warning timers.
    await advance(4 * 60_000);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    });
    await advance(INACTIVITY_TIMEOUT_MS - 30_000 - 1);
    expect(h.text()).not.toContain("Automatic lock");
    expect(isUnlocked()).toBe(true);

    // Pointer activity resets again; warning reappears 30s before the new lock.
    await advance(1);
    await act(async () => {
      window.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    await advance(INACTIVITY_TIMEOUT_MS - 30_000 - 1);
    expect(h.text()).not.toContain("Automatic lock");
    await advance(1);
    expect(h.text()).toContain("Automatic lock in 30s");
    expect(isUnlocked()).toBe(true);

    await advance(30_000);
    expect(isUnlocked()).toBe(false);
    stopWatchers();
  });

  it("is unaffected by a system clock jump during the idle window", async () => {
    const stopWatchers = startSessionWatchers();
    unlockSession(Keypair.random().secret());
    await h.render(<AutoLockWarning />);

    await advance(2 * 60_000);
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    await advance(INACTIVITY_TIMEOUT_MS - 30_000 - 2 * 60_000);
    expect(h.text()).toContain("Automatic lock in 30s");
    await advance(30_000);
    expect(isUnlocked()).toBe(false);
    stopWatchers();
  });

  it("renders nothing while the wallet is locked", async () => {
    wallet = { ...wallet, walletStatus: "locked" };
    await h.render(<AutoLockWarning />);
    await advance(INACTIVITY_TIMEOUT_MS + 1_000);
    expect(h.text().trim()).toBe("");
  });
});

describe("Unlock page locked-reason copy", () => {
  async function renderUnlock(reason: "idle" | "manual" | "tab-hidden" | null) {
    installFakeStorage(LOCKED_WALLET_ENTRIES);
    wallet = { ...wallet, walletStatus: "locked", lockReason: reason };
    await h.render(<UnlockPage />);
    await flush();
  }

  it("explains a manual lock", async () => {
    await renderUnlock("manual");
    expect(h.text()).toContain("You locked this wallet");
    expect(h.text()).toContain("stored wallet is still in this browser");
    expect(h.text()).not.toContain("without activity");
  });

  it("explains an idle auto-lock", async () => {
    await renderUnlock("idle");
    expect(h.text()).toContain("Locked after 5 minutes without activity");
    expect(h.text()).toContain("Nothing was sent");
    expect(h.text()).toContain("not saved");
    expect(h.text()).not.toContain("background tab");
  });

  it("explains a background-tab lock and that background time counts", async () => {
    await renderUnlock("tab-hidden");
    expect(h.text()).toContain("Locked after inactivity in a background tab");
    expect(h.text()).toContain("Background time counts toward auto-lock");
  });

  it("shows no invented reason after a fresh reload", async () => {
    await renderUnlock(null);
    expect(h.text()).toContain("Unlock your wallet");
    expect(h.text()).not.toContain("You locked this wallet");
    expect(h.text()).not.toContain("Locked after");
  });
});
