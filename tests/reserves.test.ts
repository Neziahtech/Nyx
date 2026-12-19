import { describe, expect, it } from "vitest";

import { computeReserveBreakdown, type RawReserveAccount } from "../lib/stellar/reserves";

const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const LIVE = { baseReserveStroops: 5_000_000n, estimated: false };

function account(overrides: Partial<RawReserveAccount> = {}): RawReserveAccount {
  return {
    subentry_count: 0,
    num_sponsoring: 0,
    num_sponsored: 0,
    signers: [{}],
    data: {},
    balances: [{ asset_type: "native", balance: "100.0000000" }],
    ...overrides,
  };
}

describe("computeReserveBreakdown", () => {
  it("bare account: minimum is 2 × base reserve, reconciles exactly", () => {
    const b = computeReserveBreakdown(account(), LIVE);
    expect(b.minimumBalanceStroops).toBe(10_000_000n);
    expect(b.xlm?.available).toBe("99");
    expect(
      (b.xlm?.availableRawStroops ?? 0n) +
        b.minimumBalanceStroops +
        (b.xlm?.sellingLiabilitiesStroops ?? 0n)
    ).toBe(b.xlm?.totalStroops);
  });

  it("subentry mix: trustlines, pool-share, signers, data, offers remainder", () => {
    const b = computeReserveBreakdown(
      account({
        subentry_count: 7,
        signers: [{}, {}],
        data: { note: "x" },
        balances: [
          { asset_type: "native", balance: "100" },
          {
            asset_type: "credit_alphanum4",
            asset_code: "USDC",
            asset_issuer: ISSUER,
            balance: "50",
            selling_liabilities: "20",
            buying_liabilities: "5",
          },
          { asset_type: "liquidity_pool", balance: "3", liquidity_pool_id: "p" },
        ],
      }),
      LIVE
    );
    expect(b.composition).toEqual({
      trustlines: 1,
      poolShareTrustlines: 1,
      extraSigners: 1,
      dataEntries: 1,
      offers: 3,
    });
    expect(b.minimumBalance).toBe("4.5"); // (2+7) × 0.5
    const usdc = b.assets.find((a) => a.assetCode === "USDC");
    expect(usdc?.available).toBe("30"); // 50 − 20 selling; buying ignored
    expect(usdc?.reservedStroops).toBe(0n);
  });

  it("XLM selling liabilities reduce available; buying do not double-count", () => {
    const b = computeReserveBreakdown(
      account({
        subentry_count: 1,
        balances: [
          {
            asset_type: "native",
            balance: "10",
            selling_liabilities: "2",
            buying_liabilities: "3",
          },
        ],
      }),
      LIVE
    );
    expect(b.minimumBalance).toBe("1.5");
    expect(b.xlm?.available).toBe("6.5"); // 10 − 1.5 − 2, buying not subtracted
  });

  it("exactly at minimum balance: zero available, no shortfall", () => {
    const b = computeReserveBreakdown(
      account({
        subentry_count: 2,
        balances: [{ asset_type: "native", balance: "2" }],
      }),
      LIVE
    );
    expect(b.xlm?.availableStroops).toBe(0n);
    expect(b.xlm?.shortfallStroops).toBe(0n);
  });

  it("liabilities exceeding balance clamp at zero with explicit shortfall", () => {
    const b = computeReserveBreakdown(
      account({
        balances: [
          {
            asset_type: "credit_alphanum4",
            asset_code: "USDC",
            asset_issuer: ISSUER,
            balance: "5",
            selling_liabilities: "7.5",
          },
          { asset_type: "native", balance: "0.5" },
        ],
      }),
      LIVE
    );
    const usdc = b.assets.find((a) => a.assetCode === "USDC");
    expect(usdc?.available).toBe("0");
    expect(usdc?.shortfall).toBe("2.5");
    expect(b.xlm?.available).toBe("0"); // 0.5 total < 1 minimum
    expect(b.xlm?.shortfall).toBe("0.5");
  });

  it("sponsorship: sponsored subtracts, sponsoring adds", () => {
    const b = computeReserveBreakdown(
      account({ subentry_count: 4, num_sponsored: 2, num_sponsoring: 1 }),
      LIVE
    );
    expect(b.hasSponsorship).toBe(true);
    expect(b.minimumBalance).toBe("2.5"); // (2+4−2+1) × 0.5
  });

  it("base-reserve change flows through without code changes", () => {
    const doubled = computeReserveBreakdown(account({ subentry_count: 2 }), {
      baseReserveStroops: 10_000_000n,
      estimated: false,
    });
    expect(doubled.minimumBalance).toBe("4"); // (2+2) × 1.0
    expect(doubled.estimated).toBe(false);
  });

  it("estimated flag is carried through for labelling", () => {
    const b = computeReserveBreakdown(account(), {
      baseReserveStroops: 5_000_000n,
      estimated: true,
    });
    expect(b.estimated).toBe(true);
  });
});
