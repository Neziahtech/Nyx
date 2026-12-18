// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HistoryList } from "../components/HistoryList";
import type { HistoryEntry } from "../lib/stellar/payments";

const SELF = "GSELFSELFSELFSELFSELFSELFSELFSELFSELFSELFSELFSELFSELFSE";
const OTHER = "GOTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHER";

const mockEntry: HistoryEntry = {
  id: "1",
  hash: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
  direction: "sent",
  assetCode: "native",
  amount: "12.5000000",
  counterparty: OTHER,
  createdAt: "2026-12-18T09:30:00Z",
  successful: true,
};

const mockFriendlyError = vi.fn((e: unknown) => String(e));

vi.mock("../components/WalletProvider", () => ({
  useWallet: () => ({
    publicKey: SELF,
    status: "ready",
    friendlyError: mockFriendlyError,
  }),
}));

vi.mock("../lib/stellar/payments", () => ({
  fetchHistoryPage: vi.fn(async () => ({ entries: [mockEntry], nextCursor: null })),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function render() {
  await act(async () => {
    root.render(<HistoryList />);
  });
}

function copyButton(): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((el) =>
    el.textContent?.includes("Copy receipt")
  );
  if (!button) throw new Error("Copy receipt button not found");
  return button as HTMLButtonElement;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});

describe("HistoryList copy receipt", () => {
  it("shows the privacy note and copies the receipt", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    await render();
    expect(container.textContent).toContain(
      "shares that one payment's amount and counterparty"
    );
    await act(async () => {
      copyButton().click();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0][0] as string;
    expect(copied.split("\n")[0]).toContain("testnet");
    expect(copied).toContain("Amount: 12.5000000 XLM");
    expect(copied).toContain(OTHER);
    expect(container.textContent).toContain("Receipt copied.");
  });

  it("falls back to selectable text when the clipboard is denied", async () => {
    const writeText = vi.fn(async (_text: string) => {
      throw new Error("denied");
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    await render();
    await act(async () => {
      copyButton().click();
    });
    const area = container.querySelector("textarea");
    expect(area).not.toBeNull();
    expect(area?.readOnly).toBe(true);
    expect(area?.value).toContain("Amount: 12.5000000 XLM");
    expect(container.textContent).toContain("Select the receipt text");
  });
});
