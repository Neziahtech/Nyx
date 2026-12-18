// @vitest-environment jsdom
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";

import CreateWalletPage from "../app/create/page";
import { click, createHarness, flush, type Harness } from "./components/helpers";

/** Create-flow step indicator and abandonment guard (issue #102). */

const replace = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
}));
vi.mock("../components/WalletProvider", () => ({
  useWallet: () => ({
    walletStatus: "none",
    friendlyError: (e: unknown) => (e instanceof Error ? e.message : "error"),
  }),
}));
vi.mock("../lib/wallet/wallet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/wallet/wallet")>();
  return { ...actual, finalizeWallet: vi.fn(async () => {}) };
});

let h: Harness;
let confirmSpy: MockInstance<typeof window.confirm>;

beforeEach(() => {
  replace.mockReset();
  confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
  h = createHarness();
});
afterEach(async () => {
  await h.unmount();
  confirmSpy.mockRestore();
  vi.restoreAllMocks();
});

function currentStep(): string | null {
  const items = Array.from(h.container.querySelectorAll("ol[aria-label] > li"));
  const current = items.filter((li) => li.getAttribute("aria-current") === "step");
  expect(current.length).toBeLessThanOrEqual(1);
  // The label is the one text span that is not the number badge or sr-only text.
  const label = Array.from(current[0]?.querySelectorAll("span") ?? []).find(
    (el) => el.getAttribute("aria-hidden") !== "true" && !el.classList.contains("sr-only")
  );
  return label?.textContent ?? null;
}

function announcement(): string {
  return h
    .byRole("status")
    .map((e) => e.textContent)
    .join(" ");
}

/** True when a `beforeunload` would be intercepted (the guard is armed). */
function guardArmed(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

function backupCheckbox(): HTMLInputElement {
  const box = h.container.querySelector('input[type="checkbox"]');
  if (!box) throw new Error("backup checkbox not found");
  return box as HTMLInputElement;
}

async function toBackup() {
  await h.render(<CreateWalletPage />);
  await click(h.button("Create a new wallet"));
}

describe("step indicator", () => {
  it("tracks the create path with aria-current and announces each step", async () => {
    await h.render(<CreateWalletPage />);
    expect(currentStep()).toBe("Create");
    expect(announcement()).toContain("Step 1 of 4: Create");

    await click(h.button("Create a new wallet"));
    expect(currentStep()).toBe("Save secret");
    expect(announcement()).toContain("Step 2 of 4: Save secret");

    await click(backupCheckbox());
    await click(h.button("Continue"));
    expect(currentStep()).toBe("Set password");
    expect(announcement()).toContain("Step 3 of 4: Set password");
  });

  it("marks earlier steps complete for screen readers", async () => {
    await toBackup();
    expect(h.text()).toContain("(completed)"); // "Create" is done once on Save secret
  });

  it("uses a shorter, accurate list on the import path", async () => {
    await h.render(<CreateWalletPage />);
    await click(h.button("Import an existing secret key"));
    expect(currentStep()).toBe("Key and password");
    expect(announcement()).toContain("Step 2 of 3: Key and password");
    const labels = Array.from(h.container.querySelectorAll("ol[aria-label] > li")).map(
      (li) => li.textContent
    );
    expect(labels.join(" ")).not.toContain("Save secret");
  });
});

describe("abandonment guard", () => {
  it("is not armed before the secret is shown", async () => {
    await h.render(<CreateWalletPage />);
    expect(guardArmed()).toBe(false);
  });

  it("is armed while the secret is displayed and unconfirmed", async () => {
    await toBackup();
    expect(guardArmed()).toBe(true);
  });

  it("disarms once the backup is confirmed, and stays off on later steps", async () => {
    await toBackup();
    await click(backupCheckbox());
    expect(guardArmed()).toBe(false);
    await click(h.button("Continue"));
    expect(guardArmed()).toBe(false);
  });

  it("re-arms if the user un-ticks the confirmation while the secret is shown", async () => {
    await toBackup();
    await click(backupCheckbox());
    await click(backupCheckbox());
    expect(guardArmed()).toBe(true);
  });

  it("is never armed on the import path", async () => {
    await h.render(<CreateWalletPage />);
    await click(h.button("Import an existing secret key"));
    expect(guardArmed()).toBe(false);
  });

  it("removes its listeners on unmount", async () => {
    await toBackup();
    await h.unmount();
    expect(guardArmed()).toBe(false);
    h = createHarness(); // keep afterEach's unmount valid
  });

  it("asks before following an in-app link and honours Cancel", async () => {
    await toBackup();
    const link = document.createElement("a");
    link.href = "/unlock";
    document.body.appendChild(link);
    confirmSpy.mockReturnValue(false);
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(String(confirmSpy.mock.calls[0][0])).toContain("will not be shown again");
    expect(event.defaultPrevented).toBe(true);
    link.remove();
  });

  it("lets the link through when the user confirms leaving", async () => {
    await toBackup();
    const link = document.createElement("a");
    link.href = "/unlock";
    document.body.appendChild(link);
    confirmSpy.mockReturnValue(true);
    // Stop jsdom attempting real navigation after the guard has let it pass.
    link.addEventListener("click", (e) => e.preventDefault());
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    // Guard did not stop propagation, so the later listener saw the click.
    link.remove();
  });

  it("does not prompt for external links, new-tab links, or modified clicks", async () => {
    await toBackup();
    const external = document.createElement("a");
    external.href = "https://example.com/docs";
    const newTab = document.createElement("a");
    newTab.href = "/unlock";
    newTab.target = "_blank";
    const plain = document.createElement("a");
    plain.href = "/unlock";
    document.body.append(external, newTab, plain);
    for (const a of [external, newTab]) {
      a.addEventListener("click", (e) => e.preventDefault());
      a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    }
    plain.addEventListener("click", (e) => e.preventDefault());
    plain.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true })
    );
    expect(confirmSpy).not.toHaveBeenCalled();
    external.remove();
    newTab.remove();
    plain.remove();
  });

  it("does not prompt when the guard is off", async () => {
    await h.render(<CreateWalletPage />);
    const link = document.createElement("a");
    link.href = "/unlock";
    document.body.appendChild(link);
    link.addEventListener("click", (e) => e.preventDefault());
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(confirmSpy).not.toHaveBeenCalled();
    link.remove();
  });

  it("confirms on browser Back and stays put when cancelled", async () => {
    await toBackup();
    const pushState = vi.spyOn(window.history, "pushState");
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    confirmSpy.mockReturnValue(false);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await flush();
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(pushState).toHaveBeenCalled(); // sentinel restored
    expect(back).not.toHaveBeenCalled();
  });

  it("goes back when the user confirms leaving on browser Back", async () => {
    await toBackup();
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    confirmSpy.mockReturnValue(true);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await flush();
    expect(back).toHaveBeenCalledTimes(1);
  });
});

describe("secret handling is unchanged", () => {
  it("never puts the secret in the URL or in localStorage", async () => {
    await toBackup();
    const secret = h.container.querySelector("code.text-danger, code[class*='danger']");
    const value = secret?.textContent ?? "";
    expect(value).toMatch(/^S[A-Z2-7]{55}$/);
    expect(window.location.href).not.toContain(value);
    expect(JSON.stringify({ ...localStorage })).not.toContain(value);
  });
});
