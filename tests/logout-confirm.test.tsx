// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Header } from "../components/Header";

const logout = vi.fn();
const lock = vi.fn();
const replace = vi.fn();
let walletStatus = "unlocked";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ replace }),
}));

vi.mock("../components/WalletProvider", () => ({
  useWallet: () => ({
    publicKey: "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUV",
    walletStatus,
    lock,
    logout,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function buttonByText(text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find(
    (el) => el.textContent?.trim() === text
  );
  if (!button) throw new Error(`button not found: ${text}`);
  return button as HTMLButtonElement;
}

async function render() {
  await act(async () => {
    root.render(<Header />);
  });
}

async function openDialog() {
  const trigger = buttonByText("Log out");
  trigger.focus();
  await act(async () => {
    trigger.click();
  });
  return trigger;
}

beforeEach(() => {
  logout.mockClear();
  lock.mockClear();
  replace.mockClear();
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

describe("log-out confirmation", () => {
  it("names the account and separates lock from log out, with no logout call on open", async () => {
    await render();
    await openDialog();

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(container.textContent).toContain("GABCDE");
    expect(container.textContent).toContain("funds stay on-chain");
    expect(container.textContent).toContain("only your secret-key backup");
    expect(container.textContent).toContain("Lock is different");
    expect(logout).not.toHaveBeenCalled();
    expect(buttonByText("Delete wallet and log out").disabled).toBe(true);
  });

  it("cancel leaves the wallet untouched and returns focus to Log out", async () => {
    await render();
    const trigger = await openDialog();

    await act(async () => {
      buttonByText("Cancel").click();
    });

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(logout).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  it("Esc and backdrop cancel without logging out", async () => {
    await render();
    await openDialog();
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      );
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(logout).not.toHaveBeenCalled();

    await openDialog();
    const backdrop = container.querySelector('[role="dialog"]')
      ?.parentElement as HTMLElement;
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(logout).not.toHaveBeenCalled();
  });

  it("traps Tab inside the dialog", async () => {
    await render();
    await openDialog();
    const checkbox = container.querySelector(
      'input[type="checkbox"]'
    ) as HTMLInputElement;
    await act(async () => {
      checkbox.click();
    });
    const confirm = buttonByText("Delete wallet and log out");
    confirm.focus();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });
    expect(document.activeElement).toBe(checkbox);

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
        })
      );
    });
    expect(document.activeElement).toBe(confirm);
  });

  it("only logs out after acknowledgement and explicit confirm", async () => {
    await render();
    await openDialog();
    const confirm = buttonByText("Delete wallet and log out");
    await act(async () => {
      confirm.click();
    });
    expect(logout).not.toHaveBeenCalled();

    const checkbox = container.querySelector(
      'input[type="checkbox"]'
    ) as HTMLInputElement;
    await act(async () => {
      checkbox.click();
    });
    expect(confirm.disabled).toBe(false);
    await act(async () => {
      confirm.click();
    });
    expect(logout).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/create");
  });

  it("lock then unlock fully closes and resets the ticked dialog", async () => {
    await render();
    await openDialog();
    const checkbox = container.querySelector(
      'input[type="checkbox"]'
    ) as HTMLInputElement;
    await act(async () => {
      checkbox.click();
    });

    walletStatus = "locked";
    await render();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(logout).not.toHaveBeenCalled();

    walletStatus = "unlocked";
    await render();
    // Unlocking must not reopen the dialog on its own.
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await openDialog();
    expect(
      (container.querySelector('input[type="checkbox"]') as HTMLInputElement).checked
    ).toBe(false);
    expect(buttonByText("Delete wallet and log out").disabled).toBe(true);
  });
});
