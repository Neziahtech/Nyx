import { describe, expect, it } from "vitest";

import {
  assetKey,
  formatAssetLabel,
  formatStroops,
  summariseHistory,
} from "../lib/history/summary";
import type { HistoryEntry } from "../lib/stellar/payments";

const ME = "GME00000000000000000000000000000000000000000000000000000";
const ALICE = "GALICE000000000000000000000000000000000000000000000000000";
const ISSUER_A = "GISSUERA00000000000000000000000000000000000000000000AAAA";
const ISSUER_B = "GISSUERB00000000000000000000000000000000000000000000BBBB";

let seq = 0;
function entry(overrides: Partial<HistoryEntry>): HistoryEntry {
  seq += 1;
  return {
    id: `op-${seq}`,
    hash: `tx-${seq}`,
    direction: "received",
    assetCode: "native",
    amount: "1",
    counterparty: ALICE,
    createdAt: "2026-12-10T12:00:00Z",
    successful: true,
    ...overrides,
  };
}

const opts = { accountId: ME, timeZone: "UTC" };

describe("summariseHistory", () => {
  it("sums 7-decimal amounts exactly (0.1 + 0.2 style float traps)", () => {
    const summary = summariseHistory(
      [
        entry({ amount: "0.1000000" }),
        entry({ amount: "0.2000000" }),
        entry({ amount: "0.0000001" }),
        entry({ direction: "sent", amount: "0.3000001" }),
      ],
      opts
    );
    const [native] = summary.months[0].assets;
    // Hand computed: 0.1 + 0.2 + 0.0000001 = 0.3000001 received.
    expect(native.receivedStroops).toBe(3_000_001n);
    expect(formatStroops(native.receivedStroops)).toBe("0.3000001");
    expect(formatStroops(native.sentStroops)).toBe("0.3000001");
    expect(native.netStroops).toBe(0n);
    expect(native.entryCount).toBe(4);
  });

  it("keeps amounts beyond float precision exact", () => {
    // 900719925.4740993 XLM + 0.0000001 → 9007199254740994 stroops,
    // which is above Number.MAX_SAFE_INTEGER (9007199254740991).
    const summary = summariseHistory(
      [
        entry({ amount: "900719925.4740993" }),
        entry({ amount: "0.0000001" }),
        entry({ direction: "sent", amount: "100000000.0000001" }),
      ],
      opts
    );
    const [native] = summary.months[0].assets;
    expect(native.receivedStroops).toBe(9_007_199_254_740_994n);
    expect(formatStroops(native.receivedStroops)).toBe("900719925.4740994");
    expect(formatStroops(native.sentStroops)).toBe("100000000.0000001");
    expect(formatStroops(native.netStroops)).toBe("800719925.4740993");
  });

  it("separates same code with different issuers and native from lookalikes", () => {
    const summary = summariseHistory(
      [
        entry({ assetCode: "USDC", assetIssuer: ISSUER_A, amount: "10" }),
        entry({ assetCode: "USDC", assetIssuer: ISSUER_B, amount: "3.5" }),
        entry({
          assetCode: "USDC",
          assetIssuer: ISSUER_A,
          direction: "sent",
          amount: "2.25",
        }),
        entry({ assetCode: "native", amount: "5" }),
        entry({ assetCode: "XLM", assetIssuer: ISSUER_B, amount: "7" }),
      ],
      opts
    );
    const assets = summary.months[0].assets;
    expect(assets.map((asset) => asset.key)).toEqual([
      "native",
      `USDC:${ISSUER_A}`,
      `USDC:${ISSUER_B}`,
      `XLM:${ISSUER_B}`,
    ]);
    expect(assets.map((asset) => formatStroops(asset.netStroops))).toEqual([
      "5",
      "7.75",
      "3.5",
      "7",
    ]);
    expect(formatAssetLabel(assets[0])).toBe("XLM (native)");
    expect(formatAssetLabel(assets[3])).toBe("XLM · GISS…BBBB");
    expect(assetKey({ assetCode: "XLM", assetIssuer: ISSUER_A })).not.toBe("native");
  });

  it("never lets failed entries or self-payments inflate received/sent", () => {
    const summary = summariseHistory(
      [
        entry({ amount: "10" }),
        entry({ amount: "1000", successful: false }),
        entry({ direction: "sent", amount: "500", successful: false }),
        entry({ direction: "sent", counterparty: ME, amount: "25" }),
        entry({ direction: "sent", counterparty: ME, amount: "40", successful: false }),
      ],
      opts
    );
    const month = summary.months[0];
    const [native] = month.assets;
    expect(formatStroops(native.receivedStroops)).toBe("10");
    expect(native.sentStroops).toBe(0n);
    expect(formatStroops(native.netStroops)).toBe("10");
    expect(native.entryCount).toBe(1);
    expect(native.failedCount).toBe(3);
    expect(native.selfPaymentCount).toBe(1);
    expect(formatStroops(native.selfPaymentStroops)).toBe("25");
    expect(month).toMatchObject({ entryCount: 1, failedCount: 3, selfPaymentCount: 1 });
    expect(summary.totalEntries).toBe(5);
  });

  it("counts zero-amount entries without changing totals and reports negative net", () => {
    const summary = summariseHistory(
      [
        entry({ amount: "0" }),
        entry({ direction: "sent", amount: "0.0000000" }),
        entry({ direction: "sent", amount: "1.5" }),
      ],
      opts
    );
    const [native] = summary.months[0].assets;
    expect(native.entryCount).toBe(3);
    expect(native.receivedStroops).toBe(0n);
    expect(formatStroops(native.netStroops)).toBe("-1.5");
  });

  it("splits the year boundary by local month, newest first", () => {
    const rows = [
      entry({ createdAt: "2026-01-01T00:30:00Z", amount: "2" }),
      entry({ createdAt: "2025-12-31T23:30:00Z", amount: "3" }),
    ];
    const utc = summariseHistory(rows, opts);
    expect(utc.months.map((month) => month.key)).toEqual(["2026-01", "2025-12"]);
    expect(
      utc.months.map((month) => formatStroops(month.assets[0].receivedStroops))
    ).toEqual(["2", "3"]);

    // In Lagos (UTC+1) both rows fall on 1 January 2026.
    const lagos = summariseHistory(rows, { accountId: ME, timeZone: "Africa/Lagos" });
    expect(lagos.months.map((month) => month.key)).toEqual(["2026-01"]);
    expect(formatStroops(lagos.months[0].assets[0].receivedStroops)).toBe("5");

    // In Los Angeles (UTC-8) both rows fall in December 2025.
    const la = summariseHistory(rows, {
      accountId: ME,
      timeZone: "America/Los_Angeles",
    });
    expect(la.months.map((month) => month.key)).toEqual(["2025-12"]);
  });

  it("updates the right month when another page is appended, without double counting", () => {
    const page1 = [
      entry({ createdAt: "2026-12-05T10:00:00Z", amount: "4" }),
      entry({ createdAt: "2026-11-28T10:00:00Z", amount: "1.25" }),
    ];
    const page2 = [
      entry({ createdAt: "2026-11-02T10:00:00Z", direction: "sent", amount: "0.75" }),
      entry({ createdAt: "2026-10-30T10:00:00Z", amount: "9" }),
      page1[1], // overlap with the previous page must not count twice
    ];
    const before = summariseHistory(page1, opts);
    expect(before.months.map((month) => month.key)).toEqual(["2026-12", "2026-11"]);
    expect(formatStroops(before.months[1].assets[0].netStroops)).toBe("1.25");

    const after = summariseHistory([...page1, ...page2], opts);
    expect(after.totalEntries).toBe(4);
    expect(after.months.map((month) => month.key)).toEqual([
      "2026-12",
      "2026-11",
      "2026-10",
    ]);
    const november = after.months[1].assets[0];
    expect(formatStroops(november.receivedStroops)).toBe("1.25");
    expect(formatStroops(november.sentStroops)).toBe("0.75");
    expect(formatStroops(november.netStroops)).toBe("0.5");
    expect(november.entryCount).toBe(2);
    // December is untouched by the older page.
    expect(after.months[0]).toEqual(before.months[0]);
  });

  it("skips unreadable rows instead of guessing", () => {
    const summary = summariseHistory(
      [
        entry({ amount: "abc" }),
        entry({ createdAt: "not a date" }),
        entry({ amount: "1.12345678" }),
        entry({ amount: "2" }),
      ],
      opts
    );
    expect(summary.skippedCount).toBe(3);
    expect(summary.totalEntries).toBe(4);
    expect(formatStroops(summary.months[0].assets[0].receivedStroops)).toBe("2");
  });

  it("stays fast for hundreds of rows", () => {
    const rows = Array.from({ length: 600 }, (_, index) =>
      entry({
        createdAt: new Date(
          Date.UTC(2026, index % 12, 1 + (index % 27), 12)
        ).toISOString(),
        direction: Math.floor(index / 12) % 2 === 0 ? "received" : "sent",
        amount: "0.0000001",
      })
    );
    const started = performance.now();
    const summary = summariseHistory(rows, opts);
    expect(performance.now() - started).toBeLessThan(500);
    expect(summary.months).toHaveLength(12);
    expect(summary.months.every((month) => month.assets[0].netStroops === 0n)).toBe(true);
  });
});
