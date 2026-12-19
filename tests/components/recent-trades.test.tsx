// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RecentTrades } from "../../components/RecentTrades";
import { NATIVE_ASSET } from "../../lib/stellar/orderbook";
import { parseTrade, type TradesPage } from "../../lib/stellar/trades";
import { click, createHarness, flush, type Harness } from "./helpers";

/** RecentTrades picker, states, and paging (issue #116). */

const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC = { code: "USDC", issuer: USDC_ISSUER };

let wallet: Record<string, unknown>;
const fetchPage = vi.fn();

vi.mock("../../components/WalletProvider", () => ({ useWallet: () => wallet }));
vi.mock("../../lib/stellar/trades", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/stellar/trades")>();
  return { ...actual, fetchTradesPage: (...args: unknown[]) => fetchPage(...args) };
});

function trade(i: number, extra: Record<string, unknown> = {}) {
  return parseTrade(
    {
      id: `t${i}`,
      paging_token: `p${i}`,
      ledger_close_time: "2026-12-18T10:00:00Z",
      trade_type: "orderbook",
      base_amount: "10.0000000",
      base_asset_type: "native",
      counter_amount: "3.3333333",
      counter_asset_type: "credit_alphanum4",
      counter_asset_code: "USDC",
      counter_asset_issuer: USDC_ISSUER,
      base_is_seller: true,
      price: { n: 1, d: 3 },
      ...extra,
    },
    NATIVE_ASSET,
    USDC
  )!;
}

function page(ids: number[], hasMore: boolean): TradesPage {
  return {
    trades: ids.map((i) => trade(i)),
    nextCursor: hasMore ? `p${ids[ids.length - 1]}` : null,
    hasMore,
    skipped: 0,
    fetchedAt: Date.now(),
  };
}

function choose(select: HTMLSelectElement, value: string) {
  return act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLSelectElement.prototype,
      "value"
    )?.set;
    setter?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const select = (h: Harness, id: string) =>
  h.container.querySelector(`#${id}`) as HTMLSelectElement;

let h: Harness;
beforeEach(() => {
  wallet = {
    walletStatus: "unlocked",
    balances: [
      { assetCode: "native", total: "100" },
      { assetCode: "USDC", assetIssuer: USDC_ISSUER, total: "5" },
    ],
  };
  fetchPage.mockReset();
  h = createHarness();
});
afterEach(async () => {
  await h.unmount();
});

describe("RecentTrades", () => {
  it("offers only XLM and trusted assets in both pickers", async () => {
    fetchPage.mockResolvedValue(page([], false));
    await h.render(<RecentTrades />);
    await flush();
    for (const id of ["trades-base", "trades-counter"]) {
      const values = Array.from(select(h, id).options).map((o) => o.value);
      expect(values).toEqual(["native", `USDC:${USDC_ISSUER}`]);
    }
  });

  it("shows exact trades with an approximate marker only for rounded prices", async () => {
    fetchPage.mockResolvedValue(page([2, 1], false));
    await h.render(<RecentTrades />);
    await flush();
    expect(h.text()).toContain("≈ 0.3333333");
    expect(h.text()).toContain("10");
    expect(h.text()).toContain("3.3333333");
    expect(h.text()).toContain("Offer sold base");
    expect(h.text()).toContain("End of trade history.");
    expect(h.container.querySelector("button[disabled]")).toBeNull();
  });

  it("explains an empty testnet market as illiquidity, not an error", async () => {
    fetchPage.mockResolvedValue(page([], false));
    await h.render(<RecentTrades />);
    await flush();
    expect(h.text()).toContain("No recent trades — this asset may be illiquid on");
    expect(h.byRole("alert")).toHaveLength(0);
  });

  it("blocks the same asset on both sides with an explanation and no fetch", async () => {
    fetchPage.mockResolvedValue(page([1], false));
    await h.render(<RecentTrades />);
    await flush();
    fetchPage.mockClear();
    await choose(select(h, "trades-counter"), "native");
    expect(h.text()).toContain("Pick two different assets");
    expect(h.text()).not.toContain("Load more");
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it("loads more by cursor, appends without duplicates, and ends cleanly", async () => {
    fetchPage.mockResolvedValueOnce(page([5, 4, 3], true));
    await h.render(<RecentTrades />);
    await flush();
    expect(h.text()).not.toContain("End of trade history.");

    fetchPage.mockResolvedValueOnce(page([3, 2, 1], false)); // overlaps on t3
    await click(h.button("Load more"));
    await flush();
    expect(fetchPage).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ cursor: "p3" })
    );
    expect(h.container.querySelectorAll("tbody tr")).toHaveLength(5);
    expect(h.text()).toContain("End of trade history.");
    expect(() => h.button("Load more")).toThrow();
  });

  it("surfaces a persistent fetch failure as an alert", async () => {
    fetchPage.mockRejectedValue(
      new Error("Horizon is rate limiting requests. Try again.")
    );
    await h.render(<RecentTrades />);
    await flush();
    expect(h.byRole("alert").some((e) => e.textContent?.includes("rate limiting"))).toBe(
      true
    );
  });

  it("asks for a trustline when the account trusts nothing", async () => {
    wallet = {
      walletStatus: "unlocked",
      balances: [{ assetCode: "native", total: "1" }],
    };
    await h.render(<RecentTrades />);
    await flush();
    expect(h.text()).toContain("Add a trustline first");
    expect(fetchPage).not.toHaveBeenCalled();
  });
});
