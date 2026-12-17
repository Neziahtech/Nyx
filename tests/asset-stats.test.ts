import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockCall, mockForAssetCode, mockForAssetIssuer, mockBuilder } = vi.hoisted(
  () => ({
    mockCall: vi.fn(),
    mockForAssetCode: vi.fn(),
    mockForAssetIssuer: vi.fn(),
    mockBuilder: {} as Record<string, unknown>,
  })
);
Object.assign(mockBuilder, {
  forCode: mockForAssetCode.mockReturnValue(mockBuilder),
  forIssuer: mockForAssetIssuer.mockReturnValue(mockBuilder),
  call: mockCall,
});

vi.mock("../lib/stellar/client", () => ({
  horizon: { assets: () => mockBuilder },
  withTimeout: (promise: Promise<unknown>) => promise,
}));

import { AssetDetail } from "../components/AssetDetail";
import {
  AssetStatsError,
  formatExactAmount,
  loadAssetStats,
  normalizeAssetStats,
} from "../lib/stellar/asset-stats";

const ISSUER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

beforeEach(() => {
  mockCall.mockReset();
  mockForAssetCode.mockClear();
  mockForAssetIssuer.mockClear();
});

describe("normalizeAssetStats", () => {
  it("preserves Horizon decimal digits and maps its balances breakdown", () => {
    expect(
      normalizeAssetStats({
        amount: "1234567.1234567",
        num_accounts: 42,
        balances: {
          authorized: "1000000.0000001",
          authorized_to_maintain_liabilities: "2.0000000",
          unauthorized: "3.0000000",
          claimable: "4.0000000",
          liquidity_pools: "5.0000000",
        },
      })
    ).toEqual({
      amount: "1234567.1234567",
      numAccounts: 42,
      balances: {
        authorized: "1000000.0000001",
        authorizedToMaintainLiabilities: "2.0000000",
        unauthorized: "3.0000000",
        claimable: "4.0000000",
        pool: "5.0000000",
      },
    });
  });

  it("represents missing optional breakdown values as unknown, not zero", () => {
    expect(
      normalizeAssetStats({
        amount: "0.0000000",
        num_accounts: 0,
        balances: {},
      }).balances
    ).toEqual({
      authorized: null,
      authorizedToMaintainLiabilities: null,
      unauthorized: null,
      claimable: null,
      pool: null,
    });
  });

  it("rejects malformed supply rather than silently coercing it", () => {
    expect(() =>
      normalizeAssetStats({
        amount: 1.25,
        num_accounts: 1,
        balances: {},
      })
    ).toThrow(AssetStatsError);
  });
});

describe("loadAssetStats", () => {
  it("queries the exact code and issuer and returns the first matching record", async () => {
    mockCall.mockResolvedValue({
      records: [
        {
          amount: "7.1234567",
          num_accounts: 1,
          balances: { authorized: "7.1234567" },
        },
      ],
    });

    await expect(loadAssetStats("USD", ISSUER)).resolves.toEqual({
      kind: "found",
      stats: {
        amount: "7.1234567",
        numAccounts: 1,
        balances: {
          authorized: "7.1234567",
          authorizedToMaintainLiabilities: null,
          unauthorized: null,
          claimable: null,
          pool: null,
        },
      },
    });
    expect(mockForAssetCode).toHaveBeenCalledWith("USD");
    expect(mockForAssetIssuer).toHaveBeenCalledWith(ISSUER);
  });

  it("returns a typed not-found result for an empty Horizon asset collection", async () => {
    mockCall.mockResolvedValue({ records: [] });
    await expect(loadAssetStats("EMPTY", ISSUER)).resolves.toEqual({
      kind: "not-found",
    });
  });

  it("maps request failures to a readable asset statistics error", async () => {
    mockCall.mockRejectedValue({ response: { status: 400 } });
    await expect(loadAssetStats("USD", ISSUER)).rejects.toMatchObject({
      name: "AssetStatsError",
      message:
        "Could not reach the Stellar network. Check your connection and try again.",
    });
  });

  it("groups very large amounts without changing their decimal precision", () => {
    expect(formatExactAmount("12345678901234567890.1234567")).toBe(
      "12,345,678,901,234,567,890.1234567"
    );
  });
});

describe("AssetDetail", () => {
  it("explains that XLM has no issuer statistics endpoint", () => {
    const html = renderToStaticMarkup(
      createElement(AssetDetail, {
        assetCode: "XLM",
        balance: "1.0000000",
        onClose: () => undefined,
      })
    );
    expect(html).toContain("has no issuer or asset supply statistics endpoint");
    expect(html).toContain("Statistics are Horizon-reported and can lag.");
  });
});
