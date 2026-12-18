import { describe, expect, it, vi } from "vitest";

import {
  assetKey,
  createHorizonOrderbookTransport,
  formatAtomicAmount,
  formatDisplayValue,
  midPriceFromOrderBook,
  parsePriceRational,
  PriceParseError,
  rationalToDecimalString,
  roundHalfUpDiv,
  ValuationStore,
  valuatePortfolio,
  type PriceTransport,
  type QuoteInput,
} from "../lib/stellar/valuation";

const ISSUER = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const ASSET = { assetCode: "TEST", assetIssuer: ISSUER };

describe("parsePriceRational", () => {
  it("parses plain decimals with many places exactly", () => {
    expect(parsePriceRational("0.000000000000000001")).toEqual({
      numerator: 1n,
      denominator: 10n ** 18n,
    });
    expect(parsePriceRational("1.2500")).toEqual({ numerator: 5n, denominator: 4n });
    expect(parsePriceRational(".5")).toEqual({ numerator: 1n, denominator: 2n });
  });

  it("accepts exponent notation", () => {
    expect(parsePriceRational("1.25e-3")).toEqual({ numerator: 1n, denominator: 800n });
    expect(parsePriceRational("2E2")).toEqual({ numerator: 200n, denominator: 1n });
    expect(parsePriceRational("1e-7")).toEqual({
      numerator: 1n,
      denominator: 10_000_000n,
    });
  });

  it("rejects zero, negative, malformed, and out-of-range values", () => {
    for (const bad of [
      "",
      "  ",
      "0",
      "0.000",
      "0e5",
      "-1",
      "+1",
      "NaN",
      "Infinity",
      "1,000",
      "1e1001",
      "1e-1001",
      "abc",
      "1.2.3",
    ]) {
      expect(() => parsePriceRational(bad), bad).toThrow(PriceParseError);
    }
    expect(() => parsePriceRational("1".repeat(1001))).toThrow(/too many digits/);
  });
});

describe("rounding and formatting", () => {
  it("rounds half-up exactly", () => {
    expect(roundHalfUpDiv(5n, 2n)).toBe(3n);
    expect(roundHalfUpDiv(4n, 2n)).toBe(2n);
    expect(roundHalfUpDiv(1n, 3n)).toBe(0n);
    expect(roundHalfUpDiv(-5n, 2n)).toBe(-3n);
  });

  it("formats atomic amounts and display currency without floats", () => {
    expect(formatAtomicAmount(123456789n, 2)).toBe("1234567.89");
    expect(formatAtomicAmount(5n, 7)).toBe("0.0000005");
    expect(formatAtomicAmount(123n, 0)).toBe("123");
    expect(formatDisplayValue(123456789n, { currency: "USD", precision: 2 })).toBe(
      "$1,234,567.89"
    );
    expect(formatDisplayValue(123456789n, { currency: "EUR", precision: 2 })).toBe(
      "€1,234,567.89"
    );
    expect(formatDisplayValue(1234n, { currency: "XLM", precision: 2 })).toBe(
      "12.34 XLM"
    );
    expect(
      formatDisplayValue(999999999999999999999n, { currency: "USD", precision: 2 })
    ).toBe("$9,999,999,999,999,999,999.99");
  });

  it("renders a rational as a bounded decimal string", () => {
    expect(rationalToDecimalString({ numerator: 1n, denominator: 3n }, 4)).toBe("0.3333");
    expect(rationalToDecimalString({ numerator: 1n, denominator: 8n }, 4)).toBe("0.125");
  });
});

describe("valuatePortfolio", () => {
  it("computes exact per-asset and total valuations at precision boundaries", () => {
    const result = valuatePortfolio({
      balances: [
        { assetCode: "native", total: "10.0000000" },
        { assetCode: "TEST", assetIssuer: ISSUER, total: "2.5" },
      ],
      quotes: {
        native: { price: "0.5" },
        [`TEST:${ISSUER}`]: { price: "2" },
      },
      currency: "USD",
      precision: 2,
    });

    expect(result.rows.map((r) => r.value)).toEqual(["5.00", "5.00"]);
    expect(result.total).toBe("10.00");
    expect(result.partial).toBe(false);
    expect(result.totalAvailable).toBe(true);

    // Half-up boundary: 0.005 -> 0.01, 0.0049999 -> 0.00.
    const boundary = valuatePortfolio({
      balances: [
        { assetCode: "native", total: "1.0000000" },
        { assetCode: "UP", assetIssuer: ISSUER, total: "1.0000000" },
      ],
      quotes: {
        native: { price: "0.005" },
        [`UP:${ISSUER}`]: { price: "0.0049999" },
      },
      currency: "USD",
      precision: 2,
    });
    expect(boundary.rows.map((r) => r.value)).toEqual(["0.01", "0.00"]);
  });

  it("handles tiny and very large balances without floats", () => {
    const result = valuatePortfolio({
      balances: [
        { assetCode: "native", total: "0.0000001" }, // 1 stroop
        { assetCode: "BIG", assetIssuer: ISSUER, total: "922337203685.4775807" },
      ],
      quotes: {
        native: { price: "0.5" },
        [`BIG:${ISSUER}`]: { price: "1.5" },
      },
      currency: "USD",
      precision: 2,
    });
    // 1 stroop * 0.5 = 0.00000005 -> rounds to 0.00 at 2 places.
    expect(result.rows[0].value).toBe("0.00");
    // 922337203685.4775807 * 1.5 = 1383505805528.21637105 -> .22 half-up.
    expect(result.rows[1].value).toBe("1383505805528.22");
    expect(result.rows[1].valueAtomic).toBe(138350580552822n);
  });

  it("total equals the exact sum of rounded per-asset rows", () => {
    // Exact total is 0.01, but both rows round up to 0.01 so displayed total
    // is 0.02 — equal to the displayed rows, never a mystery off-by-one.
    const result = valuatePortfolio({
      balances: [
        { assetCode: "A", assetIssuer: ISSUER, total: "0.005" },
        { assetCode: "B", assetIssuer: ISSUER, total: "0.005" },
      ],
      quotes: {
        [`A:${ISSUER}`]: { price: "1" },
        [`B:${ISSUER}`]: { price: "1" },
      },
      currency: "USD",
      precision: 2,
    });
    expect(result.rows.map((r) => r.value)).toEqual(["0.01", "0.01"]);
    expect(result.total).toBe("0.02");
    const sum = result.rows.reduce((acc, row) => acc + (row.valueAtomic ?? 0n), 0n);
    expect(result.totalAtomic).toBe(sum);
  });

  it("excludes unpriced and invalid-price assets and marks the total partial", () => {
    const result = valuatePortfolio({
      balances: [
        { assetCode: "native", total: "10.0000000" },
        { assetCode: "NOPRICE", assetIssuer: ISSUER, total: "5" },
        { assetCode: "BADPRICE", assetIssuer: ISSUER, total: "5" },
      ],
      quotes: {
        native: { price: "1" },
        [`NOPRICE:${ISSUER}`]: null,
        [`BADPRICE:${ISSUER}`]: { price: "-2" },
      },
      currency: "USD",
      precision: 2,
    });
    expect(result.rows.map((r) => r.status)).toEqual([
      "priced",
      "unpriced",
      "invalid-price",
    ]);
    expect(result.rows[1].value).toBeNull();
    expect(result.rows[2].value).toBeNull();
    expect(result.total).toBe("10.00");
    expect(result.partial).toBe(true);
    expect(result.unpricedKeys).toEqual([`NOPRICE:${ISSUER}`, `BADPRICE:${ISSUER}`]);
  });

  it("labels an all-unpriced portfolio partial and not available", () => {
    const result = valuatePortfolio({
      balances: [{ assetCode: "native", total: "1" }],
      quotes: null,
      currency: "USD",
      precision: 2,
    });
    expect(result.partial).toBe(true);
    expect(result.totalAvailable).toBe(false);
    expect(result.total).toBe("0.00");
    expect(result.unpricedKeys).toEqual(["native"]);
  });
});

describe("ValuationStore refresh policy", () => {
  function fixtureTransport(overrides: Partial<PriceTransport> = {}) {
    const calls: { assets: unknown; network: string }[] = [];
    const transport: PriceTransport = {
      fetchPrices:
        overrides.fetchPrices ??
        vi.fn(async ({ assets, network }) => {
          calls.push({ assets, network });
          return {
            source: "fixture",
            quotes: { native: { price: "2" } } satisfies Record<
              string,
              QuoteInput | null
            >,
          };
        }),
    };
    return { transport, calls };
  }

  it("refreshes visible, rate-limits, and makes no request while hidden", async () => {
    let now = 1_000;
    const { transport, calls } = fixtureTransport();
    const store = new ValuationStore({
      transport,
      network: "testnet",
      refreshIntervalMs: 30_000,
      staleAfterMs: 60_000,
      now: () => now,
    });

    await store.refresh([{ assetCode: "native" }], { visible: false });
    expect(calls).toHaveLength(0);

    const first = await store.refresh([{ assetCode: "native" }], { visible: true });
    expect(calls).toHaveLength(1);
    expect(first.snapshot?.source).toBe("fixture");
    expect(first.stale).toBe(false);

    // Within the rate-limit window: no new request.
    now += 10_000;
    await store.refresh([{ assetCode: "native" }], { visible: true });
    expect(calls).toHaveLength(1);

    // Past the interval: refresh again.
    now += 25_000;
    await store.refresh([{ assetCode: "native" }], { visible: true });
    expect(calls).toHaveLength(2);

    // Force bypasses the rate limit but never runs while hidden.
    await store.refresh([{ assetCode: "native" }], { visible: false, force: true });
    expect(calls).toHaveLength(2);
    await store.refresh([{ assetCode: "native" }], { visible: true, force: true });
    expect(calls).toHaveLength(3);
  });

  it("marks a snapshot stale past the window, and on failure keeps it stale", async () => {
    let now = 1_000;
    let fail = false;
    const { transport } = fixtureTransport({
      fetchPrices: vi.fn(async () => {
        if (fail) throw new Error("Horizon unavailable");
        return { source: "fixture", quotes: { native: { price: "2" } } };
      }),
    });
    const store = new ValuationStore({
      transport,
      network: "testnet",
      refreshIntervalMs: 1_000,
      staleAfterMs: 5_000,
      now: () => now,
    });

    await store.refresh([{ assetCode: "native" }]);
    expect(store.getView().stale).toBe(false);

    now += 6_000;
    expect(store.getView().stale).toBe(true);

    // Refresh fails: last value is kept, but marked stale with an error.
    fail = true;
    now += 2_000;
    const view = await store.refresh([{ assetCode: "native" }]);
    expect(view.snapshot?.quotes.native?.price).toBe("2");
    expect(view.stale).toBe(true);
    expect(view.error).toBe("Horizon unavailable");
  });

  it("reports unavailable (no snapshot) when the first fetch fails", async () => {
    const { transport } = fixtureTransport({
      fetchPrices: vi.fn(async () => {
        throw new Error("offline");
      }),
    });
    const store = new ValuationStore({ transport, network: "testnet" });
    const view = await store.refresh([{ assetCode: "native" }]);
    expect(view.snapshot).toBeNull();
    expect(view.error).toBe("offline");
    expect(view.stale).toBe(false);
  });

  it("clears prices on network switch and drops an in-flight old-network reply", async () => {
    let resolveOld: (
      value: Awaited<ReturnType<PriceTransport["fetchPrices"]>>
    ) => void = () => {};
    const oldPending = new Promise<Awaited<ReturnType<PriceTransport["fetchPrices"]>>>(
      (resolve) => {
        resolveOld = resolve;
      }
    );
    const fetchPrices = vi.fn(async ({ network }: { network: string }) =>
      network === "testnet"
        ? oldPending
        : { source: "mainnet-fixture", quotes: { native: { price: "9" } } }
    );
    const store = new ValuationStore({
      transport: { fetchPrices: fetchPrices as PriceTransport["fetchPrices"] },
      network: "testnet",
      refreshIntervalMs: 0,
    });

    const pending = store.refresh([{ assetCode: "native" }]);
    store.setNetwork("mainnet");
    expect(store.getView().snapshot).toBeNull();
    resolveOld({ source: "testnet-fixture", quotes: { native: { price: "2" } } });
    await pending;
    expect(store.getView().snapshot).toBeNull();

    const mainnetView = await store.refresh([{ assetCode: "native" }]);
    expect(mainnetView.snapshot?.network).toBe("mainnet");
    expect(mainnetView.snapshot?.source).toBe("mainnet-fixture");

    store.setNetwork("testnet");
    expect(store.getView().snapshot).toBeNull();
  });
});

describe("Horizon orderbook transport", () => {
  const fetchMock = vi.fn();

  it("computes the orderbook mid-price at exact rational math", () => {
    // Bid 1/2, ask 3/4 -> mid = (1/2 + 3/4)/2 = 5/8.
    expect(
      midPriceFromOrderBook({
        bids: [{ price_r: { n: 1, d: 2 } }],
        asks: [{ price_r: { n: 3, d: 4 } }],
      })
    ).toEqual({ numerator: 5n, denominator: 8n });
    expect(midPriceFromOrderBook({ bids: [], asks: [] })).toBeNull();
    expect(
      midPriceFromOrderBook({
        bids: [{ price: "0.1" }],
        asks: [{ price: "0.2" }],
      })
    ).toEqual({ numerator: 3n, denominator: 20n });
  });

  it("does not round a tiny mid-price to zero", () => {
    const tiny = midPriceFromOrderBook({
      bids: [{ price_r: { n: "1", d: "1" + "0".repeat(30) } }],
      asks: [{ price_r: { n: "1", d: "1" + "0".repeat(30) } }],
    });
    expect(tiny).not.toBeNull();
    // The carried rational keeps the asset priced instead of unpriced.
    const result = valuatePortfolio({
      balances: [{ assetCode: "native", total: "1.0000000" }],
      quotes: {
        native: {
          price: "0",
          priceRational: tiny as { numerator: bigint; denominator: bigint },
        },
      },
      currency: "USD",
      precision: 2,
    });
    expect(result.rows[0].status).toBe("priced");
  });

  it("quotes native as 1 and fetches order books for other assets", async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          bids: [{ price_r: { n: 2, d: 1 } }],
          asks: [{ price_r: { n: 4, d: 1 } }],
        }),
        { status: 200 }
      )
    );
    const transport = createHorizonOrderbookTransport({
      horizonUrl: "https://horizon.example",
      fetchFn: fetchMock as unknown as typeof fetch,
      now: () => 1_700_000_000_000,
    });

    const result = await transport.fetchPrices({
      assets: [{ assetCode: "native" }, ASSET],
      network: "testnet",
    });

    expect(result.quotes.native).toEqual({
      price: "1",
      asOf: new Date(1_700_000_000_000).toISOString(),
    });
    expect(result.quotes[assetKey(ASSET)]).toEqual({
      price: "3",
      priceRational: { numerator: 3n, denominator: 1n },
      asOf: new Date(1_700_000_000_000).toISOString(),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("/order_book?");
    expect(url).toContain("selling_asset_type=credit_alphanum4");
    expect(url).toContain(`selling_asset_code=TEST`);
    expect(url).toContain(`selling_asset_issuer=${ISSUER}`);
    expect(url).toContain("buying_asset_type=native");
  });

  it("returns an unpriced quote for an empty order book and on per-asset errors", async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ bids: [], asks: [] }), { status: 200 })
    );
    const transport = createHorizonOrderbookTransport({
      horizonUrl: "https://horizon.example",
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    const empty = await transport.fetchPrices({ assets: [ASSET], network: "testnet" });
    expect(empty.quotes[assetKey(ASSET)]).toBeNull();

    // A failed order book for one asset must not fail the whole refresh.
    fetchMock.mockResolvedValueOnce(new Response("down", { status: 503 }));
    const failed = await transport.fetchPrices({ assets: [ASSET], network: "testnet" });
    expect(failed.quotes[assetKey(ASSET)]).toBeNull();
  });

  it("isolates per-asset failures during a refresh", async () => {
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            bids: [{ price_r: { n: 2, d: 1 } }],
            asks: [{ price_r: { n: 4, d: 1 } }],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response("down", { status: 503 }));
    const transport = createHorizonOrderbookTransport({
      horizonUrl: "https://horizon.example",
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    const result = await transport.fetchPrices({
      assets: [ASSET, { assetCode: "OTHER", assetIssuer: ISSUER }],
      network: "testnet",
    });
    expect(result.quotes[assetKey(ASSET)]).not.toBeNull();
    expect(result.quotes[`OTHER:${ISSUER}`]).toBeNull();
  });
});
