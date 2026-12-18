import { describe, expect, it } from "vitest";

import {
  invertOrderbook,
  parseOrderbook,
  NATIVE_ASSET,
  type AssetRef,
  type RawOrderbook,
} from "../lib/stellar/orderbook";
import { formatRational, rational } from "../lib/stellar/rational";

const USDC: AssetRef = {
  code: "USDC",
  issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
};

const normal: RawOrderbook = {
  bids: [
    { price_r: { n: 27, d: 250 }, amount: "48267.4195456" },
    { price_r: { n: 1, d: 10 }, amount: "30.0000000" },
  ],
  asks: [
    { price_r: { n: 297, d: 2500 }, amount: "1540.7094773" },
    { price_r: { n: 3, d: 25 }, amount: "20.0000000" },
  ],
};

describe("parseOrderbook", () => {
  it("parses a two-sided book with exact spread", () => {
    const book = parseOrderbook(normal, NATIVE_ASSET, USDC, 1000);
    expect(book.state).toBe("two-sided");
    expect(book.bestBid).toEqual(rational(27n, 250n));
    expect(book.bestAsk).toEqual(rational(297n, 2500n));
    // 297/2500 - 27/250 = 297/2500 - 270/2500 = 27/2500
    expect(book.spread).toEqual(rational(27n, 2500n));
    expect(book.spreadDisplay).toBe("0.0108");
    // spread/mid = (27/2500) / ((270+297)/5000) = 54/567 = 6/63 = 2/21
    expect(book.spreadRatioOfMid).toEqual(rational(2n, 21n));
    expect(book.bids[0].amountStroops).toBe(482_674_195_456n);
    expect(book.bids[1].cumulativeStroops).toBe(482_674_195_456n + 300_000_000n);
    expect(book.truncatedLevels).toBe(0);
  });

  it("empty and one-sided books are explicit, never zeroes", () => {
    const empty = parseOrderbook({ bids: [], asks: [] }, NATIVE_ASSET, USDC, 0);
    expect(empty.state).toBe("empty");
    expect(empty.bestBid).toBeNull();
    expect(empty.spread).toBeNull();

    const bidsOnly = parseOrderbook(
      { bids: normal.bids, asks: [] },
      NATIVE_ASSET,
      USDC,
      0
    );
    expect(bidsOnly.state).toBe("bids-only");
    expect(bidsOnly.spread).toBeNull();
    expect(bidsOnly.spreadRatioOfMid).toBeNull();

    const asksOnly = parseOrderbook(
      { bids: [], asks: normal.asks },
      NATIVE_ASSET,
      USDC,
      0
    );
    expect(asksOnly.state).toBe("asks-only");
  });

  it("repeating-decimal prices round half-up at 7 places, exactly", () => {
    expect(formatRational(rational(1n, 3n))).toBe("0.3333333");
    expect(formatRational(rational(2n, 3n))).toBe("0.6666667");
    // Exactly half at the 8th place rounds up: 0.00000005 -> 0.0000001
    expect(formatRational(rational(1n, 20_000_000n))).toBe("0.0000001");
    const book = parseOrderbook(
      {
        bids: [{ price_r: { n: 1, d: 3 }, amount: "3" }],
        asks: [{ price_r: { n: 1, d: 3 }, amount: "3" }],
      },
      NATIVE_ASSET,
      USDC,
      0
    );
    expect(book.bids[0].priceDisplay).toBe("0.3333333");
    expect(book.spread).toEqual(rational(0n, 1n));
  });

  it("cumulative depth stays exact for large books and caps levels", () => {
    const levels = Array.from({ length: 500 }, (_, i) => ({
      price_r: { n: 1000 - i, d: 1000 },
      amount: "922337203685.4775807",
    }));
    const book = parseOrderbook({ bids: levels, asks: [] }, NATIVE_ASSET, USDC, 0);
    expect(book.bids).toHaveLength(50);
    expect(book.truncatedLevels).toBe(450);
    expect(book.bids[49].cumulativeStroops).toBe(50n * 9_223_372_036_854_775_807n);
    expect(book.bids[49].depthBasisPoints).toBe(10_000);
  });

  it("swapping pair direction inverts prices as exact reciprocals", () => {
    const book = parseOrderbook(normal, NATIVE_ASSET, USDC, 1000);
    const inverted = invertOrderbook(book);
    expect(inverted.base).toEqual(USDC);
    expect(inverted.counter).toEqual(NATIVE_ASSET);
    // Best inverted bid = reciprocal of best ask 297/2500 -> 2500/297
    expect(inverted.bestBid).toEqual(rational(2500n, 297n));
    // Best inverted ask = reciprocal of best bid 27/250 -> 250/27
    expect(inverted.bestAsk).toEqual(rational(250n, 27n));
    expect(inverted.state).toBe("two-sided");
    // Double inversion returns the original best prices.
    const back = invertOrderbook(inverted);
    expect(back.bestBid).toEqual(book.bestBid);
    expect(back.bestAsk).toEqual(book.bestAsk);
  });
});
