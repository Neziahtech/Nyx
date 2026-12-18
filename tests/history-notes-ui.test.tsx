// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HistoryList } from "../components/HistoryList";
import { HISTORY_NOTES_STORAGE_KEY, MAX_NOTE_LENGTH } from "../lib/history-notes";
import type { HistoryEntry, HistoryPage } from "../lib/stellar/payments";

const ACCOUNT = "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H";
const HASH = "a1".repeat(32);

const entry: HistoryEntry = {
  id: "1001",
  hash: HASH,
  direction: "sent",
  assetCode: "native",
  amount: "10.0000000",
  counterparty: "GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA",
  createdAt: "2026-01-03T10:00:00Z",
  successful: true,
};

const { friendlyError } = vi.hoisted(() => ({
  friendlyError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

vi.mock("../components/WalletProvider", () => ({
  useWallet: () => ({
    publicKey: ACCOUNT,
    status: "ready",
    friendlyError,
  }),
}));

vi.mock("../lib/stellar/payments", () => ({
  fetchHistoryPage: vi.fn(async (): Promise<HistoryPage> => ({
    entries: [entry],
    nextCursor: null,
  })),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function buttonByName(name: string | RegExp): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll("button"));
  const match = buttons.find((el) =>
    typeof name === "string"
      ? el.getAttribute("aria-label") === name || el.textContent?.trim() === name
      : name.test(el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "")
  );
  if (!match) throw new Error(`button not found: ${name}`);
  return match as HTMLButtonElement;
}

function typeInto(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto =
    el.tagName === "TEXTAREA"
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function render() {
  await act(async () => {
    root.render(<HistoryList />);
  });
  // Flush the mocked Horizon fetch.
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem("nyx.keystore.v1", "keystore-sentinel");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.clearAllMocks();
});

describe("history notes UI", () => {
  it("adds a note with tags, announces save, and keeps it after reload", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await render();
    expect(container.textContent).toContain("stored as plain text in this browser only");
    expect(container.textContent).toContain(
      "Anyone with access to this browser profile can read them"
    );
    expect(container.textContent).toContain("stay after you lock or log out");

    await act(async () => {
      buttonByName(/Add private note/).click();
    });
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog?.textContent).toContain("plain text");
    expect(dialog?.textContent).toContain("stay after lock or logout");

    const textarea = container.querySelector("#history-note-text") as HTMLTextAreaElement;
    const tags = container.querySelector("#history-note-tags") as HTMLInputElement;
    expect(dialog?.textContent).toContain("Private note");
    expect(dialog?.textContent).toContain("Tags");

    await act(async () => {
      typeInto(textarea, "rent test");
      typeInto(tags, "rent, test");
    });
    await act(async () => {
      buttonByName("Save note").click();
    });

    expect(container.textContent).toContain("rent test");
    expect(container.textContent).toContain("#rent");
    expect(container.textContent).toContain("#test");
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Private note saved in this browser"
    );
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    // Editing notes is local only: no fetch was made.
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();

    // Reload: unmount and render a fresh component over the same storage.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await render();
    expect(container.textContent).toContain("rent test");
  });

  it("shows inline length errors and keeps the dialog open", async () => {
    await render();
    await act(async () => {
      buttonByName(/Add private note/).click();
    });
    const textarea = container.querySelector("#history-note-text") as HTMLTextAreaElement;
    await act(async () => {
      typeInto(textarea, "x".repeat(MAX_NOTE_LENGTH + 1));
    });
    await act(async () => {
      buttonByName("Save note").click();
    });

    expect(container.querySelector('[role="dialog"]')).toBeTruthy();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      `at most ${MAX_NOTE_LENGTH} characters`
    );
    expect(textarea.getAttribute("aria-invalid")).toBe("true");
    expect(window.localStorage.getItem(HISTORY_NOTES_STORAGE_KEY)).toBeNull();
  });

  it("confirms before clearing all notes and never touches the keystore", async () => {
    await render();
    await act(async () => {
      buttonByName(/Add private note/).click();
    });
    await act(async () => {
      typeInto(
        container.querySelector("#history-note-text") as HTMLTextAreaElement,
        "faucet top-up"
      );
    });
    await act(async () => {
      buttonByName("Save note").click();
    });

    await act(async () => {
      buttonByName("Clear all notes").click();
    });
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Clear all private notes?");
    expect(dialog?.textContent).toContain("wallet, keys, and funds are not affected");
    // Still there until the user confirms.
    expect(window.localStorage.getItem(HISTORY_NOTES_STORAGE_KEY)).not.toBeNull();
    expect(container.textContent).toContain("faucet top-up");

    await act(async () => {
      const confirm = Array.from(dialog!.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Clear all notes"
      ) as HTMLButtonElement;
      confirm.click();
    });

    expect(window.localStorage.getItem(HISTORY_NOTES_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem("nyx.keystore.v1")).toBe("keystore-sentinel");
    expect(container.textContent).not.toContain("faucet top-up");
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "All private notes cleared"
    );
  });

  it("enables clear-all when another account or network has notes", async () => {
    const other = "GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA";
    window.localStorage.setItem(
      HISTORY_NOTES_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        notes: {
          [`mainnet:${other}:${"b2".repeat(32)}`]: {
            note: "other account note",
            tags: [],
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      })
    );
    await render();
    const clear = buttonByName("Clear all notes") as HTMLButtonElement;
    expect(clear.disabled).toBe(false);

    await act(async () => {
      clear.click();
    });
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("all accounts, networks, and history entries");
    await act(async () => {
      const confirm = Array.from(dialog!.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Clear all notes"
      ) as HTMLButtonElement;
      confirm.click();
    });
    expect(window.localStorage.getItem(HISTORY_NOTES_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem("nyx.keystore.v1")).toBe("keystore-sentinel");
    expect(buttonByName("Clear all notes").disabled).toBe(true);
  });

  it("warns on an unreadable book and backs it up before overwriting", async () => {
    const bad = "{not json";
    window.localStorage.setItem(HISTORY_NOTES_STORAGE_KEY, bad);
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "could not be read"
    );

    await act(async () => {
      buttonByName(/Add private note/).click();
    });
    await act(async () => {
      typeInto(
        container.querySelector("#history-note-text") as HTMLTextAreaElement,
        "fresh note"
      );
    });
    await act(async () => {
      buttonByName("Save note").click();
    });

    expect(window.localStorage.getItem("nyx.history-notes.v1.backup")).toBe(bad);
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Unreadable old notes were kept in a backup"
    );
    expect(window.localStorage.getItem("nyx.keystore.v1")).toBe("keystore-sentinel");
  });

  it("deletes a single note and announces it", async () => {
    await render();
    await act(async () => {
      buttonByName(/Add private note/).click();
    });
    await act(async () => {
      typeInto(
        container.querySelector("#history-note-text") as HTMLTextAreaElement,
        "temp"
      );
    });
    await act(async () => {
      buttonByName("Save note").click();
    });
    await act(async () => {
      buttonByName(/Edit private note/).click();
    });
    await act(async () => {
      buttonByName("Delete note").click();
    });

    expect(container.textContent).not.toContain("temp");
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Private note deleted"
    );
    expect(window.localStorage.getItem("nyx.keystore.v1")).toBe("keystore-sentinel");
  });
});
