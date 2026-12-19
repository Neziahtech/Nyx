// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BalanceList } from "../../components/BalanceList";
import { HistoryList } from "../../components/HistoryList";
import { computeReserveBreakdown } from "../../lib/stellar/reserves";
import { click, createHarness, flush, type Harness } from "./helpers";

/** BalanceList + HistoryList states (issues #86, #52). */

let wallet: Record<string, unknown>;
const fetchHistoryPage = vi.fn();

vi.mock("../../components/WalletProvider", () => ({
  useWallet: () => wallet,
}));

vi.mock("../../lib/stellar/payments", () => ({
  fetchHistoryPage: (...args: unknown[]) => fetchHistoryPage(...args),
}));

const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

function breakdown() {
  return computeReserveBreakdown(
    {
      subentry_count: 1,
      signers: [{}],
      data: {},
      balances: [
        { asset_type: "native", balance: "100", selling_liabilities: "0" },
        {
          asset_type: "credit_alphanum4",
          asset_code: "USDC",
          asset_issuer: ISSUER,
          balance: "50",
          selling_liabilities: "20",
        },
      ],
    },
    { baseReserveStroops: 5_000_000n, estimated: false }
  );
}

function baseWallet() {
  const b = breakdown();
  return {
    publicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    walletStatus: "unlocked",
    balances: [
      {
        assetCode: "native",
        total: "100",
        available: b.xlm?.available,
        sellingLiabilities: "0",
        buyingLiabilities: "0",
      },
      {
        assetCode: "USDC",
        assetIssuer: ISSUER,
        total: "50",
        limit: "1000",
        available: "30",
        sellingLiabilities: "20",
        buyingLiabilities: "0",
      },
      {
        assetCode: "ZERO",
        assetIssuer: ISSUER,
        total: "0",
        limit: "10",
        available: "0",
        sellingLiabilities: "0",
        buyingLiabilities: "0",
      },
    ],
    reserve: {
      baseReserveXlm: "1",
      perEntryReserveXlm: "0.5",
      subentryCount: 1,
      totalReserved: b.minimumBalance,
      estimated: false,
      breakdown: b,
    },
    notFunded: false,
    status: "ready",
    error: null,
    refresh: vi.fn(async () => {}),
    friendlyError: (e: unknown) => (e instanceof Error ? e.message : "error"),
  };
}

let h: Harness;
beforeEach(() => {
  wallet = baseWallet();
  fetchHistoryPage.mockReset();
  h = createHarness();
});
afterEach(async () => {
  await h.unmount();
});

describe("BalanceList", () => {
  it("renders native, issued, and zero balances with available vs total", async () => {
    await h.render(<BalanceList />);
    expect(h.text()).toContain("98.5 XLM available");
    expect(h.text()).toContain("of 100 total");
    expect(h.text()).toContain("30 USDC available");
    expect(h.text()).toContain("0 ZERO available");
    expect(h.text()).toContain("Minimum balance: 1.5 XLM");
    // Expandable breakdown explains reserves and offer commitments.
    expect(h.text()).toContain("Why isn't it all available?");
    expect(h.text()).toContain("Committed to open offers");
  });

  it("loading, empty, and error states render distinctly", async () => {
    wallet = { ...baseWallet(), balances: [], status: "loading" };
    await h.render(<BalanceList />);
    expect(h.byRole("status").some((e) => e.textContent?.includes("Loading"))).toBe(true);

    wallet = { ...baseWallet(), balances: [], status: "ready" };
    await h.render(<BalanceList />);
    expect(h.text()).toContain("No assets yet.");

    wallet = {
      ...baseWallet(),
      balances: [],
      status: "error",
      error: "network down",
    };
    await h.render(<BalanceList />);
    expect(h.byRole("alert").some((e) => e.textContent?.includes("network down"))).toBe(
      true
    );
    expect(h.text()).not.toContain("No assets yet.");
  });
});

describe("HistoryList", () => {
  it("loading then empty", async () => {
    let resolvePage: (v: unknown) => void = () => {};
    fetchHistoryPage.mockImplementation(
      () => new Promise((resolve) => (resolvePage = resolve))
    );
    await h.render(<HistoryList />);
    expect(h.text()).toContain("Loading activity…");
    resolvePage({ entries: [], nextCursor: null });
    await flush();
    expect(h.text()).toContain("No transactions yet");
  });

  it("error state is announced and distinct from empty", async () => {
    fetchHistoryPage.mockRejectedValue(new Error("horizon unreachable"));
    await h.render(<HistoryList />);
    await flush();
    expect(h.text()).toContain("horizon unreachable");
    expect(h.text()).not.toContain("No transactions yet");
  });

  it("populated rows show direction, amount, asset, counterparty; load more pages", async () => {
    fetchHistoryPage
      .mockResolvedValueOnce({
        entries: [
          {
            id: "1",
            direction: "received",
            amount: "5",
            assetCode: "native",
            counterparty: ISSUER,
            memo: "hi",
            createdAt: "2026-12-18T00:00:00Z",
            successful: true,
            hash: "hash1",
          },
          {
            id: "2",
            direction: "sent",
            amount: "2.5",
            assetCode: "USDC",
            counterparty: ISSUER,
            createdAt: "2026-12-17T00:00:00Z",
            successful: false,
            hash: "hash2",
          },
        ],
        nextCursor: "cursor1",
      })
      .mockResolvedValueOnce({ entries: [], nextCursor: null });
    await h.render(<HistoryList />);
    await flush();
    expect(h.text()).toContain("+5 XLM");
    expect(h.text()).toContain("−2.5 USDC");
    expect(h.text()).toContain("failed");
    await click(h.button("Load more"));
    await flush();
    expect(fetchHistoryPage).toHaveBeenCalledTimes(2);
    expect(h.text()).toContain("+5 XLM"); // first page retained
  });

  it("monthly summary is a captioned table, excludes failed/self rows, and grows with Load more", async () => {
    const me = wallet.publicKey as string;
    const row = (id: string, overrides: Record<string, unknown>) => ({
      id,
      hash: `hash-${id}`,
      direction: "received",
      amount: "1",
      assetCode: "native",
      counterparty: ISSUER,
      createdAt: "2026-12-15T12:00:00Z",
      successful: true,
      ...overrides,
    });
    fetchHistoryPage
      .mockResolvedValueOnce({
        entries: [
          row("a", { amount: "10.0000001" }),
          row("b", { direction: "sent", amount: "2.5" }),
          row("c", { amount: "99", successful: false }),
          row("d", { direction: "sent", amount: "4", counterparty: me }),
        ],
        nextCursor: "cursor1",
      })
      .mockResolvedValueOnce({
        entries: [row("e", { createdAt: "2026-11-15T12:00:00Z", amount: "3" })],
        nextCursor: null,
      });
    await h.render(<HistoryList />);
    await flush();

    const tables = Array.from(h.container.querySelectorAll("table"));
    expect(tables).toHaveLength(1);
    expect(tables[0].querySelector("caption")?.textContent).toMatch(/December 2026/);
    expect(
      Array.from(tables[0].querySelectorAll("th[scope=col]")).map((th) => th.textContent)
    ).toEqual(["Asset", "Received", "Sent", "Net", "Entries"]);
    const cells = Array.from(tables[0].querySelectorAll("tbody tr")).map((tr) =>
      Array.from(tr.children).map((cell) => cell.textContent)
    );
    expect(cells).toEqual([["XLM (native)", "10.0000001", "2.5", "+7.5000001", "2"]]);
    expect(h.text()).toContain("Covers 4 loaded entries across 1 month.");
    expect(h.text()).toContain("Load more extends the summary");
    expect(h.text()).toContain("Self-payments, not counted as received or sent: 1 entry");
    expect(h.text()).toContain("Failed, excluded from totals: 1 entry");
    expect(h.text()).not.toContain("$");

    await click(h.button("Load more"));
    await flush();
    const captions = Array.from(h.container.querySelectorAll("table caption")).map(
      (caption) => caption.textContent
    );
    expect(captions).toEqual(["December 2026", "November 2026"]);
    expect(h.text()).toContain("Covers 5 loaded entries across 2 months.");
    expect(h.text()).toContain("This is all the payment history for this account.");
  });

  it("async resolution after unmount does not throw or warn-set state", async () => {
    let resolvePage: (v: unknown) => void = () => {};
    fetchHistoryPage.mockImplementation(
      () => new Promise((resolve) => (resolvePage = resolve))
    );
    await h.render(<HistoryList />);
    await h.unmount();
    resolvePage({ entries: [], nextCursor: null });
    await flush();
    h = createHarness(); // fresh harness for afterEach unmount
  });
});
