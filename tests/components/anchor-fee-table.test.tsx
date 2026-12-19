// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AnchorFeeTable, staticFeeSource } from "../../components/AnchorFeeTable";
import type { AnchorInfoSnapshot } from "../../lib/anchors/fees";
import { createHarness, flush, typeInto, type Harness } from "./helpers";

/** AnchorFeeTable states: unknowns, limits, stale data, notice (issue #123). */

const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);

const snap = (
  anchorId: string,
  anchorName: string,
  usdc: Record<string, unknown>,
  fetchedAt = NOW - 60_000
): AnchorInfoSnapshot => ({
  anchorId,
  anchorName,
  sep: 24,
  fetchedAt,
  info: { deposit: { USDC: usdc } },
  issuers: { USDC: ISSUER },
});

const SNAPSHOTS = [
  snap("none", "Silent Anchor", { enabled: true }), // advertises no fees
  snap("pricey", "Pricey Anchor", {
    enabled: true,
    fee_fixed: "5",
    fee_percent: "0",
    min_amount: "100",
    max_amount: "1000",
  }),
  snap("cheap", "Cheap Anchor", { enabled: true, fee_fixed: "1", fee_percent: "0" }),
  snap("off", "Off Anchor", { enabled: false }),
  snap(
    "old",
    "Old Anchor",
    { enabled: true, fee_fixed: "2", fee_percent: "0" },
    NOW - 48 * 3_600_000
  ),
];

let h: Harness;
beforeEach(() => {
  h = createHarness();
});
afterEach(async () => {
  await h.unmount();
});

async function renderTable(snapshots = SNAPSHOTS) {
  await h.render(<AnchorFeeTable source={staticFeeSource(snapshots)} now={NOW} />);
  await flush();
}

const anchorOrder = () =>
  Array.from(h.container.querySelectorAll("tbody tr")).map((tr) =>
    tr
      .querySelector("td")
      ?.textContent?.replace(/SEP-\d+/, "")
      .trim()
  );

describe("AnchorFeeTable", () => {
  it("always shows the 'final fees are set by the anchor' notice", async () => {
    await renderTable();
    const note = h.byRole("note")[0].textContent ?? "";
    expect(note).toContain("Final fees are set by the anchor at transaction time");
    expect(note).toContain("indicative");
  });

  it("renders missing fee fields as 'Not advertised', never 0", async () => {
    await renderTable([snap("none", "Silent Anchor", { enabled: true })]);
    const row = h.container.querySelector("tbody tr")!;
    expect(row.textContent).toContain("Not advertised");
    expect(row.textContent).not.toMatch(/\b0\b/);
    await typeInto(h.byLabel("Amount"), "100");
    expect(h.container.querySelector("tbody tr")!.textContent).toContain(
      "Not advertised"
    );
    expect(h.container.querySelector("tbody tr")!.textContent).not.toMatch(/\b0 USDC/);
  });

  it("sorts by computed total with unknowns after known and disabled last", async () => {
    await renderTable();
    expect(anchorOrder()).toEqual([
      "Silent Anchor",
      "Pricey Anchor",
      "Cheap Anchor",
      "Off Anchor",
      "Old Anchor",
    ]); // no amount yet: input order
    await typeInto(h.byLabel("Amount"), "200");
    expect(anchorOrder()).toEqual([
      "Cheap Anchor",
      "Old Anchor",
      "Pricey Anchor",
      "Silent Anchor",
      "Off Anchor",
    ]);
  });

  it("flags min/max violations inline without hiding the row", async () => {
    await renderTable();
    await typeInto(h.byLabel("Amount"), "50");
    expect(h.text()).toContain("Below minimum (100)");
    expect(anchorOrder()).toContain("Pricey Anchor");
    await typeInto(h.byLabel("Amount"), "5000");
    expect(h.text()).toContain("Above maximum (1000)");
    expect(anchorOrder()).toContain("Pricey Anchor");
  });

  it("labels a direction the anchor disabled", async () => {
    await renderTable();
    await typeInto(h.byLabel("Amount"), "10");
    const off = Array.from(h.container.querySelectorAll("tbody tr")).find((tr) =>
      tr.textContent?.includes("Off Anchor")
    )!;
    expect(off.textContent).toContain("Not available");
    expect(off.textContent).toContain("Disabled by anchor");
  });

  it("shows the data timestamp and marks old data stale", async () => {
    await renderTable();
    const old = Array.from(h.container.querySelectorAll("tbody tr")).find((tr) =>
      tr.textContent?.includes("Old Anchor")
    )!;
    expect(old.textContent).toContain("stale");
    expect(old.querySelector("time")?.getAttribute("datetime")).toBe(
      new Date(NOW - 48 * 3_600_000).toISOString()
    );
    const fresh = Array.from(h.container.querySelectorAll("tbody tr")).find((tr) =>
      tr.textContent?.includes("Cheap Anchor")
    )!;
    expect(fresh.textContent).not.toContain("stale");
  });

  it("rejects an invalid amount and computes nothing", async () => {
    await renderTable();
    await typeInto(h.byLabel("Amount"), "1.123456789");
    expect(h.text()).toContain("positive amount with up to 7 decimals");
    expect(h.text()).toContain("Enter an amount");
  });

  it("shows an honest empty state and an error state", async () => {
    await h.render(<AnchorFeeTable source={staticFeeSource([])} now={NOW} />);
    await flush();
    expect(h.text()).toContain("No anchor fee data is available yet.");
    await h.unmount();
    h = createHarness();
    await h.render(
      <AnchorFeeTable
        source={{
          load: async () => {
            throw new Error("registry offline");
          },
        }}
        now={NOW}
      />
    );
    await flush();
    expect(h.byRole("alert")[0].textContent).toContain("registry offline");
  });

  it("keeps same-code assets from different issuers as separate choices", async () => {
    const other: AnchorInfoSnapshot = {
      ...snap("other", "Other Anchor", {
        enabled: true,
        fee_fixed: "1",
        fee_percent: "0",
      }),
      issuers: { USDC: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" },
    };
    await renderTable([SNAPSHOTS[2], other]);
    const options = Array.from(
      (h.container.querySelector("#fees-asset") as HTMLSelectElement).options
    );
    expect(options).toHaveLength(2);
  });
});
