import { describe, expect, it } from "vitest";

import {
  destinationMinStroops,
  parsePathQuotes,
  sourceMaxStroops,
  type QuoteRequest,
} from "../lib/stellar/paths";
import { assetKey, NATIVE_ASSET, type AssetRef } from "../lib/stellar/orderbook";
import { rational } from "../lib/stellar/rational";

const USDC: AssetRef = {
  code: "USDC",
  issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
};
const EURC: AssetRef = {
  code: "EURC",
  issuer: "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2",
};
const TRUSTED = new Set([assetKey(NATIVE_ASSET), assetKey(USDC)]);

const sendRequest: QuoteRequest = {
  mode: "strict-send",
  source: NATIVE_ASSET,
  destination: USDC,
  amount: "10",
};

function record(overrides: Record<string, unknown> = {}) {
  return {
    source_asset_type: "native",
    source_amount: "10.0000000",
    destination_asset_type: "credit_alphanum4",
    destination_asset_code: "USDC",
    destination_asset_issuer: USDC.issuer,
    destination_amount: "1.0800000",
    path: [],
    ...overrides,
  } as never;
}

describe("parsePathQuotes", () => {
  it("direct quote: exact rate, quoted state, expiry set", () => {
    const result = parsePathQuotes(
      [record()],
      sendRequest,
      { trustedAssetKeys: TRUSTED },
      1000
    );
    expect(result.state).toBe("quoted");
    expect(result.quotes[0].effectiveRate).toEqual(rational(27n, 250n));
    expect(result.quotes[0].effectiveRateDisplay).toBe("0.108");
    expect(result.expiresAt).toBe(1000 + 15_000);
  });

  it("multi-hop: untrusted intermediate is flagged; trusted route wins ties", () => {
    const viaEurc = record({
      path: [
        {
          asset_type: "credit_alphanum4",
          asset_code: "EURC",
          asset_issuer: EURC.issuer,
        },
      ],
    });
    const result = parsePathQuotes(
      [viaEurc, record()],
      sendRequest,
      { trustedAssetKeys: TRUSTED },
      0
    );
    // Same destination amount: direct (fewer hops) sorts first.
    expect(result.quotes[0].path).toHaveLength(0);
    expect(result.quotes[1].untrustedHops).toEqual([EURC]);
    expect(result.state).toBe("quoted");

    const onlyUntrusted = parsePathQuotes(
      [viaEurc],
      sendRequest,
      { trustedAssetKeys: TRUSTED },
      0
    );
    expect(onlyUntrusted.state).toBe("untrusted-intermediate-only");
  });

  it("no path and destination-without-trustline are distinct states", () => {
    const none = parsePathQuotes([], sendRequest, { trustedAssetKeys: TRUSTED }, 0);
    expect(none.state).toBe("no-path");

    const noTrust = parsePathQuotes(
      [record()],
      sendRequest,
      { trustedAssetKeys: new Set([assetKey(NATIVE_ASSET)]) },
      0
    );
    expect(noTrust.state).toBe("destination-no-trustline");
    expect(noTrust.quotes).toHaveLength(1); // still shown, labelled
  });

  it("pool-share hops are excluded and counted, never presented", () => {
    const pool = record({
      path: [{ asset_type: "liquidity_pool", liquidity_pool_id: "abc" }],
    });
    const result = parsePathQuotes(
      [pool, record()],
      sendRequest,
      { trustedAssetKeys: TRUSTED },
      0
    );
    expect(result.excludedPoolSharePaths).toBe(1);
    expect(result.quotes).toHaveLength(1);
  });

  it("strict-receive sorts by least source; unaffordable is marked", () => {
    const req: QuoteRequest = {
      mode: "strict-receive",
      source: NATIVE_ASSET,
      destination: USDC,
      amount: "1.08",
    };
    const dear = record({ source_amount: "12.0000000" });
    const cheap = record({ source_amount: "10.0000000" });
    const result = parsePathQuotes(
      [dear, cheap],
      req,
      {
        trustedAssetKeys: TRUSTED,
        availableSourceStroops: 110_000_000n, // 11 XLM available
      },
      0
    );
    expect(result.quotes[0].sourceAmount).toBe("10");
    expect(result.quotes[0].unaffordable).toBe(false);
    expect(result.quotes[1].unaffordable).toBe(true);
  });

  it("boundary amounts are displayed verbatim, never overstated", () => {
    const boundary = record({
      source_amount: "922337203685.4775807",
      destination_amount: "0.0000001",
    });
    const result = parsePathQuotes(
      [boundary],
      { ...sendRequest, amount: "922337203685.4775807" },
      { trustedAssetKeys: TRUSTED },
      0
    );
    expect(result.quotes[0].destinationAmountStroops).toBe(1n);
    expect(result.quotes[0].effectiveRate).toEqual(
      rational(1n, 9_223_372_036_854_775_807n)
    );
  });
});

describe("slippage bounds (ADR design parameters)", () => {
  it("destination-min floors, source-max ceils", () => {
    expect(destinationMinStroops(10_800_000n, 50)).toBe(10_746_000n);
    expect(destinationMinStroops(1n, 50)).toBe(0n); // floor, never overstates
    expect(sourceMaxStroops(100_000_000n, 50)).toBe(100_500_000n);
    expect(sourceMaxStroops(1n, 1)).toBe(2n); // ceil
    expect(destinationMinStroops(100n, 0)).toBe(100n);
  });

  it("rejects out-of-range slippage", () => {
    expect(() => destinationMinStroops(100n, -1)).toThrow();
    expect(() => sourceMaxStroops(100n, 5001)).toThrow();
    expect(() => sourceMaxStroops(100n, 1.5)).toThrow();
  });
});
