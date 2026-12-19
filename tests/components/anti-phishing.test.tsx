// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CreateWalletPage from "../../app/create/page";
import StatusPage from "../../app/status/page";
import UnlockPage from "../../app/unlock/page";
import { Header } from "../../components/Header";
import { NetworkBanner } from "../../components/NetworkBanner";
import { VerifySiteHelp, VerifySiteNotice } from "../../components/VerifySite";
import { WalletProvider } from "../../components/WalletProvider";
import { click, createHarness, flush, type Harness } from "./helpers";
import { installFakeStorage, uninstallFakeStorage } from "../fixtures/fake-storage";
import { FIXTURE_PUBLIC_KEY, validKeystoreFixture } from "../fixtures/storage-fixtures";
import { KEYSTORE_STORAGE_KEY } from "../../lib/wallet/storage";

/**
 * Anti-phishing cues (issue #23): origin awareness, unlock/create guidance,
 * password-prompt copy review, and the public /status help section.
 * Cues must not claim an in-page element proves authenticity, and locked
 * screens must not reveal new account information.
 */

let pathname = "/";
const replace = vi.fn();
const router = { replace };

vi.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useRouter: () => router,
}));

const LOCKED_WALLET_ENTRIES = {
  [KEYSTORE_STORAGE_KEY]: JSON.stringify(validKeystoreFixture()),
};

let h: Harness;

async function render(page: React.ReactElement) {
  await h.render(<WalletProvider>{page}</WalletProvider>);
  await flush();
}

function assertNoFalseAuthenticityClaim(text: string) {
  expect(text).not.toMatch(/badge proves|badge (shows|means) (this )?site is genuine/i);
  expect(text).not.toMatch(/verified by Nyx|official Nyx (site|wallet)/i);
  expect(text).not.toMatch(/this site is (verified|official)|guaranteed safe/i);
}

beforeEach(() => {
  pathname = "/";
  replace.mockClear();
  uninstallFakeStorage();
  h = createHarness();
});

afterEach(async () => {
  await h.unmount();
  uninstallFakeStorage();
});

describe("Site origin and network context", () => {
  it("NetworkBanner shows the current origin and testnet warning, not a safety claim", async () => {
    installFakeStorage({});
    await h.render(<NetworkBanner />);
    await flush();
    expect(h.text()).toContain("testnet");
    expect(h.text()).toContain("Site:");
    expect(h.text()).toContain(window.location.origin);
    expect(h.text()).toContain("Funds here have no value");
    assertNoFalseAuthenticityClaim(h.text());
  });

  it("Header links to verification guidance and shows no account data while locked", async () => {
    installFakeStorage(LOCKED_WALLET_ENTRIES);
    pathname = "/";
    await render(<Header />);
    expect(h.text()).toContain("Verify site");
    const link = h.container.querySelector('a[href="/status#verify"]');
    expect(link).not.toBeNull();
    expect(h.text()).not.toContain(FIXTURE_PUBLIC_KEY);
  });
});

describe("VerifySiteNotice copy", () => {
  it("unlock guidance covers origin, bookmarks, password managers, and password purpose", async () => {
    installFakeStorage({});
    await h.render(<VerifySiteNotice variant="unlock" />);
    await flush();
    const text = h.text();
    expect(text).toContain(window.location.origin);
    expect(text).toContain("bookmark");
    expect(text).toContain("address bar");
    expect(text).toContain("password manager");
    expect(text).toContain("password only on this unlock screen");
    expect(text).toContain("never ask for your password");
    expect(text).toContain("secret key");
    expect(text).toContain("How to verify Nyx");
    assertNoFalseAuthenticityClaim(text);
  });

  it("create guidance covers secret-key import purpose and never-ask promise", async () => {
    installFakeStorage({});
    await h.render(<VerifySiteNotice variant="create" />);
    await flush();
    const text = h.text();
    expect(text).toContain("only if you choose import");
    expect(text).toContain("never ask for your password or secret key");
    expect(text).toContain("bookmark");
    expect(text).toContain("password manager");
    assertNoFalseAuthenticityClaim(text);
  });
});

describe("Unlock screen locked-state cues", () => {
  it("shows origin guidance and password-purpose hint without extra account info", async () => {
    installFakeStorage(LOCKED_WALLET_ENTRIES);
    pathname = "/unlock";
    await render(<UnlockPage />);

    const text = h.text();
    expect(text).toContain("Unlock your wallet");
    expect(text).toContain("Check the site before you enter anything");
    expect(text).toContain("bookmark");
    expect(text).toContain("password manager");
    expect(text).toContain(
      "Nyx asks for your password only here, to decrypt the wallet stored in this browser."
    );
    expect(text).toContain("Nyx support will never ask for your password or secret key.");
    // Existing locked behaviour shows only the short stored address.
    expect(text).toContain("Stored account:");
    expect(text).not.toContain(FIXTURE_PUBLIC_KEY);
    assertNoFalseAuthenticityClaim(text);
  });

  it("remains non-blocking: the unlock flow still renders its inputs and button", async () => {
    installFakeStorage(LOCKED_WALLET_ENTRIES);
    pathname = "/unlock";
    await render(<UnlockPage />);
    expect(h.byLabel("Password")).toBeTruthy();
    expect(h.button("Unlock")).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });
});

describe("Create screen cues and password-prompt copy", () => {
  it("clean create screen shows origin guidance without blocking create/import", async () => {
    installFakeStorage({});
    pathname = "/create";
    await render(<CreateWalletPage />);
    expect(h.text()).toContain("Check the site before you enter anything");
    expect(h.text()).toContain("address bar");
    expect(h.button("Create a new wallet").disabled).toBe(false);
    expect(h.button("Import an existing secret key").disabled).toBe(false);
  });

  it("import flow explains why secrets are asked and that support never asks", async () => {
    installFakeStorage({});
    pathname = "/create";
    await render(<CreateWalletPage />);
    await click(h.button("Import an existing secret key"));
    await flush();

    const text = h.text();
    expect(text).toContain("Import and protect your key");
    expect(text).toContain("Nyx asks for it only here when you choose import");
    expect(text).toContain("Support will never ask for it.");
    expect(text).toContain("Nyx asks for this password to encrypt your wallet");
    expect(text).toContain("Support will never ask for it or your secret key.");
    expect(text).toContain(
      "Type it again to catch typos. Nyx support will never ask for your password or secret key."
    );
    assertNoFalseAuthenticityClaim(text);
  });
});

describe("Help section on /status", () => {
  it("covers verification habits, post-compromise migration, and clone reporting", async () => {
    installFakeStorage({});
    await h.render(<VerifySiteHelp />);
    const text = h.text();
    expect(text).toContain("Verify you are on the real Nyx");
    expect(text).toContain("cannot prove this site is genuine");
    expect(text).toContain("Address bar and bookmarks");
    expect(text).toContain("shortened or redirected URL");
    expect(text).toContain("Password manager");
    expect(text).toContain("exact origin");
    expect(text).toContain("Installed app (PWA)");
    expect(text).toContain("entered your password or secret key on a suspect site");
    expect(text).toContain("Move all assets from the old account to the new account");
    expect(text).toContain("Changing the password does not rotate the key");
    expect(text).toContain("GitHub private vulnerability reporting");
    expect(text).toContain("Testnet note");
    expect(text).toContain("does not imply any mainnet safety guarantee");
    assertNoFalseAuthenticityClaim(text);
  });

  it("status page stays readable while locked and reveals no account data", async () => {
    installFakeStorage(LOCKED_WALLET_ENTRIES);
    pathname = "/status";
    await render(<StatusPage />);
    expect(h.text()).toContain("Verify you are on the real Nyx");
    expect(h.text()).toContain("GitHub private vulnerability reporting");
    expect(h.text()).not.toContain(FIXTURE_PUBLIC_KEY);
    expect(h.button("Download account summary").disabled).toBe(true);
  });
});
