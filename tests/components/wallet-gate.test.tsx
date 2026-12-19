// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WalletGate } from "../../components/WalletGate";
import { createHarness, type Harness } from "./helpers";

/**
 * WalletGate states (issue #86): locked/checking/none must render no
 * protected content (no balances, history, or secrets) and transitions
 * must not flash it. Auto-lock is modelled by flipping walletStatus,
 * exactly what the session watcher does.
 */

let walletStatus = "checking";
let pathname = "/";
const replace = vi.fn();

vi.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useRouter: () => ({ replace }),
}));

vi.mock("../../components/WalletProvider", () => ({
  useWallet: () => ({ walletStatus }),
}));

const PROTECTED = "PROTECTED-BALANCE-AND-HISTORY";

let h: Harness;
beforeEach(() => {
  walletStatus = "checking";
  pathname = "/";
  replace.mockClear();
  h = createHarness();
});
afterEach(async () => {
  await h.unmount();
});

async function renderGate() {
  await h.render(
    <WalletGate>
      <p>{PROTECTED}</p>
    </WalletGate>
  );
}

describe("WalletGate", () => {
  it("checking renders nothing protected and does not redirect yet", async () => {
    await renderGate();
    expect(h.text()).not.toContain(PROTECTED);
    expect(replace).not.toHaveBeenCalled();
  });

  it("locked renders nothing protected and routes to /unlock", async () => {
    walletStatus = "locked";
    await renderGate();
    expect(h.text()).not.toContain(PROTECTED);
    expect(replace).toHaveBeenCalledWith("/unlock");
  });

  it("no wallet renders nothing protected and routes to /create", async () => {
    walletStatus = "none";
    await renderGate();
    expect(h.text()).not.toContain(PROTECTED);
    expect(replace).toHaveBeenCalledWith("/create");
  });

  it("damaged wallet renders nothing protected and routes to recovery on /unlock", async () => {
    walletStatus = "damaged";
    await renderGate();
    expect(h.text()).not.toContain(PROTECTED);
    expect(replace).toHaveBeenCalledWith("/unlock");
  });

  it("unavailable storage renders nothing protected and routes to /unlock", async () => {
    walletStatus = "unavailable";
    await renderGate();
    expect(h.text()).not.toContain(PROTECTED);
    expect(replace).toHaveBeenCalledWith("/unlock");
  });

  it("unlocked renders children; auto-lock removes them without flash", async () => {
    walletStatus = "unlocked";
    await renderGate();
    expect(h.text()).toContain(PROTECTED);

    // Auto-lock transition: protected content disappears in the same
    // render that reports locked — there is no intermediate paint.
    walletStatus = "locked";
    await renderGate();
    expect(h.text()).not.toContain(PROTECTED);
    expect(replace).toHaveBeenCalledWith("/unlock");

    walletStatus = "checking";
    await renderGate();
    expect(h.text()).not.toContain(PROTECTED);
  });

  it("public paths render while locked (create/unlock screens)", async () => {
    walletStatus = "locked";
    pathname = "/unlock";
    await renderGate();
    expect(h.text()).toContain(PROTECTED);
    expect(replace).not.toHaveBeenCalled();
  });

  it("status/help stays public while locked for anti-phishing guidance", async () => {
    walletStatus = "locked";
    pathname = "/status";
    await renderGate();
    expect(h.text()).toContain(PROTECTED);
    expect(replace).not.toHaveBeenCalled();
  });
});
