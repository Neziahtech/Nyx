// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BottomNav } from "../components/BottomNav";

let pathname = "/";
let walletStatus = "unlocked";

vi.mock("next/navigation", () => ({
  usePathname: () => pathname,
}));

vi.mock("../components/WalletProvider", () => ({
  useWallet: () => ({ walletStatus }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function render() {
  await act(async () => {
    root.render(<BottomNav />);
  });
}

beforeEach(() => {
  pathname = "/";
  walletStatus = "unlocked";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe("BottomNav (issue #144)", () => {
  it("shows the four destinations with aria-current on the active one", async () => {
    pathname = "/send";
    await render();
    const nav = container.querySelector('nav[aria-label="Quick navigation"]');
    expect(nav).not.toBeNull();
    expect(nav?.className).toContain("sm:hidden");
    const links = Array.from(container.querySelectorAll("a"));
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "/",
      "/send",
      "/receive",
      "/trustlines",
    ]);
    const active = links.find((a) => a.getAttribute("aria-current") === "page");
    expect(active?.getAttribute("href")).toBe("/send");
    expect(active?.className).toContain("font-semibold");
    for (const link of links) {
      expect(link.className).toContain("min-h-[44px]");
    }
  });

  it("never renders while locked or on create/unlock", async () => {
    walletStatus = "locked";
    await render();
    expect(container.querySelector("nav")).toBeNull();

    walletStatus = "unlocked";
    pathname = "/create";
    await render();
    expect(container.querySelector("nav")).toBeNull();

    pathname = "/unlock";
    await render();
    expect(container.querySelector("nav")).toBeNull();
  });

  it("yields while a form field is focused (software keyboard)", async () => {
    await render();
    expect(container.querySelector("nav")).not.toBeNull();
    const input = document.createElement("input");
    document.body.appendChild(input);
    await act(async () => {
      input.focus();
    });
    expect(container.querySelector("nav")).toBeNull();
    await act(async () => {
      input.blur();
    });
    expect(container.querySelector("nav")).not.toBeNull();
    input.remove();
  });
});
