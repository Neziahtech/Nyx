// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CreateWalletPage from "../app/create/page";
import UnlockPage from "../app/unlock/page";
import { SendForm } from "../components/SendForm";
import { TrustlineManager } from "../components/TrustlineManager";

const replace = vi.fn();
const signAndSubmit = vi.fn();
const refresh = vi.fn();

const VALID_PUBLIC_KEY = "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUV";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  usePathname: () => "/",
}));

vi.mock("../components/WalletProvider", () => ({
  useWallet: () => ({
    publicKey: VALID_PUBLIC_KEY,
    walletStatus: "unlocked",
    account: {
      id: VALID_PUBLIC_KEY,
      sequence: "1",
      subentryCount: 0,
      balances: [{ assetCode: "native", total: "100.0000000" }],
    },
    balances: [{ assetCode: "native", total: "100.0000000" }],
    reserve: { baseReserve: "0.5000000", subentries: 0, totalReserved: "1.0000000" },
    status: "ready",
    fetchedAt: Date.now(),
    signAndSubmit,
    refresh,
    friendlyError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  }),
}));

vi.mock("../lib/wallet/wallet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/wallet/wallet")>();
  return {
    ...actual,
    storedPublicKey: () => VALID_PUBLIC_KEY,
    unlockWithPassword: vi.fn(async () => {
      const { WalletPasswordError } = await import("../lib/wallet/keystore");
      throw new WalletPasswordError();
    }),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  replace.mockClear();
  signAndSubmit.mockClear();
  refresh.mockClear();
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

function setNativeValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function assertEveryInputHasLabel(scope: HTMLElement) {
  const controls = scope.querySelectorAll("input, select, textarea");
  expect(controls.length).toBeGreaterThan(0);
  for (const control of Array.from(controls)) {
    const id = control.getAttribute("id");
    expect(id, `control missing id: ${control.outerHTML}`).toBeTruthy();
    const label = scope.querySelector(`label[for="${id}"]`);
    expect(label, `control #${id} missing <label for>`).not.toBeNull();
    expect(label?.textContent?.trim().length).toBeGreaterThan(0);
  }
}

describe("accessible forms (#142)", () => {
  it("CreateWalletPage (import flow): labels, autocomplete, hints, focus on error summary, and field links", async () => {
    await act(async () => {
      root.render(<CreateWalletPage />);
    });

    const importBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Import an existing secret key")
    ) as HTMLButtonElement;
    await act(async () => {
      importBtn.click();
    });

    assertEveryInputHasLabel(container);

    const secretInput = container.querySelector("#create-secret-key") as HTMLInputElement;
    const passwordInput = container.querySelector("#create-password") as HTMLInputElement;
    const confirmInput = container.querySelector(
      "#create-confirm-password"
    ) as HTMLInputElement;

    // Attributes & pre-submission hints
    expect(secretInput.getAttribute("autocomplete")).toBe("off");
    expect(secretInput.getAttribute("autocapitalize")).toBe("none");
    expect(secretInput.getAttribute("autocorrect")).toBe("off");
    expect(secretInput.getAttribute("spellcheck")).toBe("false");
    expect(secretInput.getAttribute("aria-describedby")).toContain(
      "create-secret-key-hint"
    );

    expect(passwordInput.getAttribute("autocomplete")).toBe("new-password");
    expect(passwordInput.getAttribute("aria-describedby")).toContain(
      "create-password-hint"
    );
    expect(confirmInput.getAttribute("autocomplete")).toBe("new-password");
    expect(confirmInput.getAttribute("aria-describedby")).toContain(
      "create-confirm-password-hint"
    );

    // Submit empty form -> focuses error summary and associates each error with its field
    const form = container.querySelector("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const summary = container.querySelector('[role="alert"]') as HTMLDivElement;
    expect(summary).not.toBeNull();
    expect(document.activeElement).toBe(summary);

    expect(secretInput.getAttribute("aria-invalid")).toBe("true");
    expect(secretInput.getAttribute("aria-describedby")).toContain(
      "create-secret-key-error"
    );
    expect(passwordInput.getAttribute("aria-invalid")).toBe("true");
    expect(confirmInput.getAttribute("aria-invalid")).toBe("true");

    // Non-colour error indicator ("Error:") is present in error message
    const secretErr = container.querySelector("#create-secret-key-error");
    expect(secretErr?.textContent).toContain("Error:");

    // Clicking summary link moves focus directly to the referenced input
    const link = summary.querySelector('a[href="#create-password"]') as HTMLAnchorElement;
    expect(link).not.toBeNull();
    await act(async () => {
      link.click();
    });
    expect(document.activeElement).toBe(passwordInput);

    // Typing into confirm password shows inline mismatch without stealing focus
    confirmInput.focus();
    await act(async () => {
      setNativeValue(passwordInput, "a-very-long-password");
    });
    confirmInput.focus();
    await act(async () => {
      setNativeValue(confirmInput, "different");
    });
    expect(document.activeElement).toBe(confirmInput);
    expect(confirmInput.getAttribute("aria-invalid")).toBe("true");
  });

  it("UnlockPage: current-password autocomplete, pre-submission hint, and focus on submit error", async () => {
    await act(async () => {
      root.render(<UnlockPage />);
    });

    assertEveryInputHasLabel(container);

    const passwordInput = container.querySelector("#unlock-password") as HTMLInputElement;
    expect(passwordInput.getAttribute("autocomplete")).toBe("current-password");
    expect(passwordInput.getAttribute("aria-describedby")).toContain(
      "unlock-password-hint"
    );

    const form = container.querySelector("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const summary = container.querySelector('[role="alert"]') as HTMLDivElement;
    expect(summary).not.toBeNull();
    expect(document.activeElement).toBe(summary);
    expect(passwordInput.getAttribute("aria-invalid")).toBe("true");
    expect(passwordInput.getAttribute("aria-describedby")).toContain(
      "unlock-password-error"
    );
  });

  it("SendForm: labels, inputmode/autocapitalize/autocorrect, hints, and error summary focus", async () => {
    await act(async () => {
      root.render(<SendForm />);
    });

    assertEveryInputHasLabel(container);

    const dest = container.querySelector("#send-destination") as HTMLInputElement;
    const amount = container.querySelector("#send-amount") as HTMLInputElement;
    const memo = container.querySelector("#send-memo") as HTMLInputElement;

    expect(dest.getAttribute("autocomplete")).toBe("off");
    expect(dest.getAttribute("autocapitalize")).toBe("none");
    expect(dest.getAttribute("autocorrect")).toBe("off");
    expect(dest.getAttribute("spellcheck")).toBe("false");
    expect(dest.getAttribute("aria-describedby")).toContain("send-destination-hint");

    expect(amount.getAttribute("inputmode")).toBe("decimal");
    expect(amount.getAttribute("aria-describedby")).toContain("send-amount-hint");

    expect(memo.getAttribute("autocomplete")).toBe("off");
    expect(memo.getAttribute("autocorrect")).toBe("off");
    expect(memo.getAttribute("spellcheck")).toBe("false");
    expect(memo.getAttribute("aria-describedby")).toContain("send-memo-hint");

    // Submit with invalid fields -> error summary gets focus with links to fields
    const form = container.querySelector("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const summary = container.querySelector('[role="alert"]') as HTMLDivElement;
    expect(summary).not.toBeNull();
    expect(document.activeElement).toBe(summary);
    expect(dest.getAttribute("aria-invalid")).toBe("true");
    expect(amount.getAttribute("aria-invalid")).toBe("true");

    const amountLink = summary.querySelector(
      'a[href="#send-amount"]'
    ) as HTMLAnchorElement;
    expect(amountLink).not.toBeNull();
    await act(async () => {
      amountLink.click();
    });
    expect(document.activeElement).toBe(amount);
  });

  it("TrustlineManager: labels, hints, address attributes, and error summary focus on submit", async () => {
    await act(async () => {
      root.render(<TrustlineManager />);
    });

    const form = container.querySelector("form") as HTMLFormElement;
    expect(form).not.toBeNull();
    assertEveryInputHasLabel(form);

    const code = container.querySelector("#trustline-code") as HTMLInputElement;
    const issuer = container.querySelector("#trustline-issuer") as HTMLInputElement;

    expect(code.getAttribute("autocomplete")).toBe("off");
    expect(code.getAttribute("autocorrect")).toBe("off");
    expect(code.getAttribute("aria-describedby")).toContain("trustline-code-hint");

    expect(issuer.getAttribute("autocomplete")).toBe("off");
    expect(issuer.getAttribute("autocapitalize")).toBe("none");
    expect(issuer.getAttribute("autocorrect")).toBe("off");
    expect(issuer.getAttribute("spellcheck")).toBe("false");
    expect(issuer.getAttribute("aria-describedby")).toContain("trustline-issuer-hint");

    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const summary = form.querySelector('[role="alert"]') as HTMLDivElement;
    expect(summary).not.toBeNull();
    expect(document.activeElement).toBe(summary);
    expect(code.getAttribute("aria-invalid")).toBe("true");
    expect(issuer.getAttribute("aria-invalid")).toBe("true");

    const issuerLink = summary.querySelector(
      'a[href="#trustline-issuer"]'
    ) as HTMLAnchorElement;
    expect(issuerLink).not.toBeNull();
    await act(async () => {
      issuerLink.click();
    });
    expect(document.activeElement).toBe(issuer);
  });
});
