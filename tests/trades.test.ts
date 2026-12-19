import { describe, expect, it } from "vitest";

import { NATIVE_ASSET, type AssetRef } from "../lib/stellar/orderbook";
import { formatRational, rational } from "../lib/stellar/rational";
import {
  appendTrades,
  applyRefresh,
  parseTrade,
  parseTradesPage,
  type TradesPage,
} from "../lib/stellar/trades";

const USDC: AssetRef = {
  code: "USDC",
  issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
};

/** A Horizon-shaped trade: base = XLM, counter = USDC. */
function raw(overrides: Record<string, unknown> = {}) {
  return {
    id: "100-0",
    paging_token: "100-0",
    ledger_close_time: "2026-12-18T10:00:00Z",
    trade_type: "orderbook",
    base_amount: "10.0000000",
    base_asset_type: "native",
    counter_amount: "2.7000000",
    counter_asset_type: "credit_alphanum4",
    counter_asset_code: "USDC",
    counter_asset_issuer: USDC.issuer,
    base_is_seller: true,
    price: { n: "27", d: "100" },
    ...overrides,
  };
}

/** The same market as Horizon might report it with the assets swapped. */
function flippedRaw(overrides: Record<string, unknown> = {}) {
  return {
    id: "200-0",
    paging_token: "200-0",
    ledger_close_time: "2026-12-18T10:00:00Z",
    trade_type: "orderbook",
    base_amount: "2.7000000",
    base_asset_type: "credit_alphanum4",
    base_asset_code: "USDC",
    base_asset_issuer: USDC.issuer,
    counter_amount: "10.0000000",
    counter_asset_type: "native",
    base_is_seller: true,
    price: { n: "100", d: "27" },
    ...overrides,
  };
}

describe("parseTrade", () => {
  it("normalises amounts to stroops and keeps the price exact", () => {
    const t = parseTrade(raw(), NATIVE_ASSET, USDC)!;
    expect(t.baseAmountStroops).toBe(100_000_000n);
    expect(t.counterAmountStroops).toBe(27_000_000n);
    expect(t.baseAmount).toBe("10");
    expect(t.counterAmount).toBe("2.7");
    expect(t.price).toEqual(rational(27n, 100n));
    expect(t.priceDisplay).toBe("0.27");
    expect(t.priceExact).toBe(true);
    expect(t.type).toBe("orderbook");
    expect(t.offerSide).toBe("sold-base");
    expect(t.closedAtMs).toBe(Date.parse("2026-12-18T10:00:00Z"));
  });

  it("keeps 7-dp amounts exact with no float rounding", () => {
    const t = parseTrade(
      raw({ base_amount: "0.1234567", counter_amount: "922337203685.4775807" }),
      NATIVE_ASSET,
      USDC
    )!;
    expect(t.baseAmountStroops).toBe(1_234_567n);
    expect(t.counterAmountStroops).toBe(9_223_372_036_854_775_807n);
    expect(t.baseAmount).toBe("0.1234567");
    expect(t.counterAmount).toBe("922337203685.4775807");
  });

  it("renders repeating-decimal prices rounded half-up, flagged inexact, fraction retained", () => {
    const third = parseTrade(raw({ price: { n: 1, d: 3 } }), NATIVE_ASSET, USDC)!;
    expect(third.priceDisplay).toBe("0.3333333");
    expect(third.priceExact).toBe(false);
    expect(third.price).toEqual(rational(1n, 3n));

    const twoThirds = parseTrade(raw({ price: { n: "2", d: "3" } }), NATIVE_ASSET, USDC)!;
    expect(twoThirds.priceDisplay).toBe("0.6666667"); // half-up at the 7th place
    expect(twoThirds.priceExact).toBe(false);
  });

  it("accepts a 7-decimal price as exact", () => {
    const t = parseTrade(raw({ price: { n: 1, d: 10_000_000 } }), NATIVE_ASSET, USDC)!;
    expect(t.priceDisplay).toBe("0.0000001");
    expect(t.priceExact).toBe(true);
  });

  it("derives the price from the amounts when Horizon omits it", () => {
    const t = parseTrade(raw({ price: undefined }), NATIVE_ASSET, USDC)!;
    expect(t.price).toEqual(rational(27n, 100n));
  });

  it("flips a reversed record: swaps amounts, inverts the price, flips the offer side", () => {
    const t = parseTrade(flippedRaw(), NATIVE_ASSET, USDC)!;
    expect(t.baseAmountStroops).toBe(100_000_000n); // 10 XLM, the requested base
    expect(t.counterAmountStroops).toBe(27_000_000n);
    expect(t.price).toEqual(rational(27n, 100n)); // USDC per XLM, as requested
    expect(formatRational(t.price)).toBe("0.27");
    // The record's base (USDC) was the seller, so the offer BOUGHT the requested base (XLM).
    expect(t.offerSide).toBe("bought-base");
  });

  it("gives the same numbers for both record orientations", () => {
    const a = parseTrade(raw(), NATIVE_ASSET, USDC)!;
    const b = parseTrade(flippedRaw(), NATIVE_ASSET, USDC)!;
    expect(b.baseAmountStroops).toBe(a.baseAmountStroops);
    expect(b.counterAmountStroops).toBe(a.counterAmountStroops);
    expect(b.price).toEqual(a.price);
  });

  it("reports offer side as not-reported when Horizon omits base_is_seller", () => {
    expect(
      parseTrade(raw({ base_is_seller: undefined }), NATIVE_ASSET, USDC)!.offerSide
    ).toBe("not-reported");
    expect(
      parseTrade(raw({ base_is_seller: false }), NATIVE_ASSET, USDC)!.offerSide
    ).toBe("bought-base");
  });

  it("recognises liquidity-pool trades and unknown types", () => {
    expect(
      parseTrade(raw({ trade_type: "liquidity_pool" }), NATIVE_ASSET, USDC)!.type
    ).toBe("liquidity_pool");
    expect(parseTrade(raw({ trade_type: "weird" }), NATIVE_ASSET, USDC)!.type).toBe(
      "unknown"
    );
  });

  it("rejects malformed records and other pairs instead of guessing", () => {
    for (const bad of [
      null,
      "x",
      raw({ id: undefined }),
      raw({ ledger_close_time: "not a date" }),
      raw({ base_amount: "1e3" }),
      raw({ base_amount: "1.12345678" }),
      raw({ base_amount: "-1.0000000" }),
      raw({ base_amount: "0.0000000" }),
      raw({ counter_amount: undefined }),
      raw({ counter_asset_issuer: undefined }),
      raw({ price: { n: "1", d: "0" }, base_amount: "0.0000000" }),
      raw({ counter_asset_code: "EURC" }), // a different pair
    ]) {
      expect(parseTrade(bad, NATIVE_ASSET, USDC)).toBeNull();
    }
  });

  it("ignores a garbage price when the amounts can supply one", () => {
    const t = parseTrade(raw({ price: { n: "abc", d: "3" } }), NATIVE_ASSET, USDC)!;
    expect(t.price).toEqual(rational(27n, 100n));
  });
});

describe("parseTradesPage", () => {
  const rec = (i: number) =>
    raw({
      id: `t${i}`,
      paging_token: `p${i}`,
      ledger_close_time: "2026-12-18T10:00:00Z",
    });

  it("returns trades newest-first with a cursor when the page is full", () => {
    const page = parseTradesPage([rec(3), rec(2), rec(1)], NATIVE_ASSET, USDC, {
      limit: 3,
      fetchedAt: 5,
    });
    expect(page.trades.map((t) => t.id)).toEqual(["t3", "t2", "t1"]);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe("p1");
    expect(page.fetchedAt).toBe(5);
  });

  it("ends cleanly on a short page and on an empty page", () => {
    const short = parseTradesPage([rec(2), rec(1)], NATIVE_ASSET, USDC, {
      limit: 3,
      fetchedAt: 1,
    });
    expect(short.hasMore).toBe(false);
    expect(short.nextCursor).toBeNull();

    const empty = parseTradesPage([], NATIVE_ASSET, USDC, { limit: 3, fetchedAt: 1 });
    expect(empty.trades).toEqual([]);
    expect(empty.hasMore).toBe(false);
    expect(empty.nextCursor).toBeNull();
    expect(
      parseTradesPage(undefined, NATIVE_ASSET, USDC, { fetchedAt: 1 }).trades
    ).toEqual([]);
  });

  it("stops if the cursor does not advance (no infinite paging)", () => {
    const page = parseTradesPage([rec(1)], NATIVE_ASSET, USDC, {
      limit: 1,
      requestCursor: "p1",
      fetchedAt: 1,
    });
    expect(page.hasMore).toBe(false);
  });

  it("skips bad records but keeps paging from the last raw record", () => {
    const page = parseTradesPage(
      [rec(3), raw({ id: "bad", paging_token: "pbad", base_amount: "oops" })],
      NATIVE_ASSET,
      USDC,
      { limit: 2, fetchedAt: 1 }
    );
    expect(page.trades.map((t) => t.id)).toEqual(["t3"]);
    expect(page.skipped).toBe(1);
    expect(page.nextCursor).toBe("pbad");
  });

  it("drops duplicate ids inside one page", () => {
    const page = parseTradesPage([rec(1), rec(1)], NATIVE_ASSET, USDC, {
      limit: 5,
      fetchedAt: 1,
    });
    expect(page.trades).toHaveLength(1);
  });
});

describe("cursor paging without duplicates", () => {
  const trade = (i: number) =>
    parseTrade(raw({ id: `t${i}`, paging_token: `p${i}` }), NATIVE_ASSET, USDC)!;

  it("appendTrades never repeats a trade already loaded", () => {
    const first = [trade(5), trade(4), trade(3)];
    const older = [trade(3), trade(2), trade(1)]; // overlaps on t3
    const merged = appendTrades(first, older);
    expect(merged.map((t) => t.id)).toEqual(["t5", "t4", "t3", "t2", "t1"]);
    expect(appendTrades(merged, older)).toHaveLength(5);
  });

  const page = (trades: ReturnType<typeof trade>[], hasMore: boolean): TradesPage => ({
    trades,
    nextCursor: hasMore ? "next" : null,
    hasMore,
    skipped: 0,
    fetchedAt: 0,
  });

  it("applyRefresh prepends only new trades and keeps older pages", () => {
    const existing = [trade(5), trade(4), trade(3), trade(2), trade(1)];
    const result = applyRefresh(existing, page([trade(7), trade(6), trade(5)], true));
    expect(result.reset).toBe(false);
    expect(result.trades.map((t) => t.id)).toEqual([
      "t7",
      "t6",
      "t5",
      "t4",
      "t3",
      "t2",
      "t1",
    ]);
  });

  it("applyRefresh is a no-op when nothing is new", () => {
    const existing = [trade(2), trade(1)];
    const result = applyRefresh(existing, page([trade(2), trade(1)], false));
    expect(result.trades.map((t) => t.id)).toEqual(["t2", "t1"]);
    expect(result.reset).toBe(false);
  });

  it("applyRefresh resets instead of leaving a gap when a full page shares nothing", () => {
    const existing = [trade(2), trade(1)];
    const result = applyRefresh(existing, page([trade(9), trade(8), trade(7)], true));
    expect(result.reset).toBe(true);
    expect(result.trades.map((t) => t.id)).toEqual(["t9", "t8", "t7"]);
  });

  it("applyRefresh on an empty list just takes the page", () => {
    const result = applyRefresh([], page([trade(1)], false));
    expect(result.trades.map((t) => t.id)).toEqual(["t1"]);
    expect(result.reset).toBe(true);
  });
});
