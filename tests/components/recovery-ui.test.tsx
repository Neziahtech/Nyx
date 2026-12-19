// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CreateWalletPage from "../../app/create/page";
import UnlockPage from "../../app/unlock/page";
import { WalletProvider, useWallet } from "../../components/WalletProvider";
import { click, createHarness, flush, type Harness } from "./helpers";
import {
  FakeStorage,
  installFakeStorage,
  uninstallFakeStorage,
} from "../fixtures/fake-storage";
import {
  CORRUPTION_FIXTURES,
  FIXTURE_KEYS,
  fixtureContainsSecret,
  type StorageFixture,
} from "../fixtures/storage-fixtures";

/**
 * Recovery UI for issue #33: every corruption fixture renders a defined,
 * non-blank screen; no wallet / locked / damaged / unavailable are distinct;
 * damaged data is never replaced without an explicit informed confirmation;
 * and mounting any recovery screen never mutates the stored blob.
 */

const replace = vi.fn();
const router = { replace };

vi.mock("next/navigation", () => ({
  usePathname: () => "/unlock",
  useRouter: () => router,
}));

let h: Harness;
let backend: FakeStorage;

function Probe() {
  const { walletStatus } = useWallet();
  return <output data-testid="wallet-status">{walletStatus}</output>;
}

async function renderPage(element: React.ReactElement) {
  await h.render(<WalletProvider>{element}</WalletProvider>);
  await flush();
}

async function renderStatus() {
  await h.render(
    <WalletProvider>
      <Probe />
    </WalletProvider>
  );
  await flush();
  return h.container.querySelector("output")?.textContent;
}

function checkbox(): HTMLInputElement {
  const box = h.container.querySelector('input[type="checkbox"]');
  if (!box) throw new Error("checkbox not found");
  return box as HTMLInputElement;
}

beforeEach(() => {
  replace.mockClear();
  h = createHarness();
  backend = installFakeStorage();
});

afterEach(async () => {
  await h.unmount();
  uninstallFakeStorage();
});

describe("WalletProvider wallet status per fixture", () => {
  it.each(CORRUPTION_FIXTURES.map((fixture) => [fixture.id, fixture] as const))(
    "%s maps to a defined status without crashing",
    async (_id, fixture) => {
      backend = installFakeStorage(fixture.entries);
      const status = await renderStatus();
      await h.unmount();
      h = createHarness();

      if (fixture.expected.state === "missing") expect(status).toBe("none");
      else if (fixture.expected.state === "valid") expect(status).toBe("locked");
      else expect(status).toBe("damaged");
    }
  );

  it("storage blocked (private mode) maps to unavailable, not none or damaged", async () => {
    backend.failGetWith = new Error("Access is denied for this document.");
    const status = await renderStatus();
    expect(status).toBe("unavailable");
  });
});

describe("UnlockPage recovery states", () => {
  it("missing key redirects cleanly to /create (no wallet)", async () => {
    installFakeStorage({});
    await renderPage(<UnlockPage />);
    expect(replace).toHaveBeenCalledWith("/create");
    expect(h.text()).not.toContain("damaged");
  });

  it("valid keystore shows the locked unlock screen with a short address", async () => {
    const fixture = CORRUPTION_FIXTURES.find((f) => f.id === "valid-keystore")!;
    installFakeStorage(fixture.entries);
    await renderPage(<UnlockPage />);
    expect(h.text()).toContain("Unlock your wallet");
    expect(h.text()).toContain("Stored account:");
    expect(h.text()).not.toContain("damaged");
    expect(h.byLabel("Password")).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });

  it.each(
    CORRUPTION_FIXTURES.filter((f) => f.expected.state === "damaged").map(
      (fixture) => [fixture.id, fixture] as const
    )
  )(
    "damaged fixture %s shows recovery guidance, never a blank screen or silent replace",
    async (_id, fixture) => {
      const local = installFakeStorage(fixture.entries);
      const before = local.snapshot();
      await renderPage(<UnlockPage />);

      expect(h.text().trim().length).toBeGreaterThan(20);
      expect(h.text()).toContain("Wallet data is damaged");
      expect(h.text()).toContain("secret key");
      expect(h.text()).toContain("recovery");
      // No password prompt for an unreadable blob, and no automatic /create.
      expect(h.container.querySelector('input[type="password"]')).toBeNull();
      expect(replace).not.toHaveBeenCalled();

      const button = h.button("Replace damaged data and set up a wallet");
      expect(button.disabled).toBe(true);
      expect(local.snapshot()).toEqual(before);
    }
  );

  it("newer schema copy tells the user to open the newer build, not to erase", async () => {
    const fixture = CORRUPTION_FIXTURES.find((f) => f.id === "version-newer")!;
    installFakeStorage(fixture.entries);
    await renderPage(<UnlockPage />);
    expect(h.text()).toContain("newer version of Nyx");
    expect(h.text()).toContain("do not erase this browser profile");
  });

  it("replacing damaged data requires the informed checkbox first", async () => {
    const fixture = CORRUPTION_FIXTURES.find((f) => f.id === "truncated-json")!;
    const local = installFakeStorage(fixture.entries);
    const before = local.snapshot();
    await renderPage(<UnlockPage />);

    const button = h.button("Replace damaged data and set up a wallet");
    await click(button);
    expect(replace).not.toHaveBeenCalled();

    const box = checkbox();
    await click(box);
    expect(button.disabled).toBe(false);
    await click(button);
    expect(replace).toHaveBeenCalledWith("/create");
    // Navigating to /create alone does not delete or overwrite anything.
    expect(local.snapshot()).toEqual(before);
  });

  it("storage unavailable is shown distinctly, not as no wallet or damaged", async () => {
    backend.failGetWith = new Error("Access is denied for this document.");
    await renderPage(<UnlockPage />);
    expect(h.text()).toContain("Wallet storage is unavailable");
    expect(h.text()).not.toContain("Unlock your wallet");
    expect(h.text()).not.toContain("Wallet data is damaged");
    expect(replace).not.toHaveBeenCalled();
  });

  it("private-browsing storage that vanished becomes clean /create", async () => {
    const fixture = CORRUPTION_FIXTURES.find((f) => f.id === "valid-keystore")!;
    installFakeStorage(fixture.entries);
    await renderPage(<UnlockPage />);
    await h.unmount();
    h = createHarness();
    installFakeStorage({});
    await renderPage(<UnlockPage />);
    expect(replace).toHaveBeenCalledWith("/create");
  });
});

describe("CreateWalletPage overwrite confirmation", () => {
  it("blocks create/import when a locked wallet exists until acknowledged", async () => {
    const fixture: StorageFixture = CORRUPTION_FIXTURES.find(
      (f) => f.id === "valid-keystore"
    )!;
    installFakeStorage(fixture.entries);
    await renderPage(<CreateWalletPage />);

    expect(h.text()).toContain("already holds a wallet");
    expect(h.button("Create a new wallet").disabled).toBe(true);
    expect(h.button("Import an existing secret key").disabled).toBe(true);

    await click(checkbox());
    expect(h.button("Create a new wallet").disabled).toBe(false);
    expect(h.button("Import an existing secret key").disabled).toBe(false);
  });

  it("blocks create/import when damaged data exists and offers recovery navigation", async () => {
    const fixture: StorageFixture = CORRUPTION_FIXTURES.find(
      (f) => f.id === "version-newer"
    )!;
    const local = installFakeStorage(fixture.entries);
    const before = local.snapshot();
    await renderPage(<CreateWalletPage />);

    expect(h.text()).toContain("damaged wallet data");
    expect(h.button("Create a new wallet").disabled).toBe(true);
    expect(h.text()).toContain("Go to recovery");

    await click(h.button("Go to recovery →"));
    expect(replace).toHaveBeenCalledWith("/unlock");
    expect(local.snapshot()).toEqual(before);
  });

  it("allows create/import directly on a clean profile with no confirmation wall", async () => {
    installFakeStorage({});
    await renderPage(<CreateWalletPage />);
    expect(h.text()).not.toContain("replaces");
    expect(h.button("Create a new wallet").disabled).toBe(false);
    expect(h.button("Import an existing secret key").disabled).toBe(false);
  });

  it("stores no fixture secret material in the DOM", async () => {
    const fixture = CORRUPTION_FIXTURES.find((f) => f.id === "valid-keystore")!;
    installFakeStorage(fixture.entries);
    await renderPage(<CreateWalletPage />);
    expect(fixtureContainsSecret(fixture)).toBe(false);
    expect(h.text()).not.toMatch(/\bS[A-Z2-7]{20,}\b/);
    expect(FIXTURE_KEYS.keystore).not.toBe("");
  });
});
