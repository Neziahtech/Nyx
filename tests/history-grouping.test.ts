import { describe, expect, it } from "vitest";

import {
  formatAbsoluteHistoryTime,
  formatHistoryGroupLabel,
  formatRelativeHistoryTime,
  groupHistoryEntries,
} from "../lib/history/grouping";
import type { HistoryEntry } from "../lib/stellar/payments";

function entry(id: string, createdAt: string): HistoryEntry {
  return {
    id, hash: id, direction: "sent", assetCode: "native", amount: "1",
    counterparty: "G123", createdAt, successful: true,
  };
}

describe("groupHistoryEntries", () => {
  const now = new Date("2026-12-18T12:00:00.000Z");
  it("groups local calendar days across month and year boundaries", () => {
    const groups = groupHistoryEntries([
      entry("today", "2026-12-18T09:00:00Z"),
      entry("yesterday", "2026-12-17T09:00:00Z"),
      entry("month", "2026-11-30T09:00:00Z"),
      entry("year", "2025-12-31T09:00:00Z"),
    ], now, "UTC");
    expect(groups.map((group) => group.label)).toEqual([
      "Today", "Yesterday", "Monday, November 30", "Wednesday, December 31, 2025",
    ]);
  });

  it("uses the requested timezone around midnight and merges appended same-day rows", () => {
    const groups = groupHistoryEntries([
      entry("first", "2026-12-18T08:30:00Z"),
      entry("older-day", "2026-12-17T20:00:00Z"),
      entry("appended", "2026-12-18T09:00:00Z"),
    ], now, "America/Los_Angeles");
    expect(groups).toHaveLength(2);
    expect(groups[0].entries.map((item) => item.id)).toEqual(["first", "appended"]);
    expect(groups[1].label).toBe("Yesterday");
  });

  it("keeps entries on the same local day together across a DST jump", () => {
    const dstNow = new Date("2026-03-08T12:00:00Z");
    const groups = groupHistoryEntries([
      entry("before-jump", "2026-03-08T06:30:00Z"),
      entry("after-jump", "2026-03-08T07:30:00Z"),
    ], dstNow, "America/New_York");
    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe("Today");
    expect(groups[0].entries.map((item) => item.id)).toEqual(["before-jump", "after-jump"]);
  });

  it("preserves entry order and skips invalid timestamps", () => {
    const groups = groupHistoryEntries([
      entry("new", "2026-12-18T11:00:00Z"),
      entry("bad", "not-a-date"),
      entry("old", "2026-12-18T08:00:00Z"),
    ], now, "UTC");
    expect(groups[0].entries.map((item) => item.id)).toEqual(["new", "old"]);
  });

  it("labels exact local midnight correctly", () => {
    expect(formatHistoryGroupLabel("2026-12-18", now, "UTC")).toBe("Today");
    expect(formatHistoryGroupLabel("2026-12-17", now, "UTC")).toBe("Yesterday");
  });
});

describe("history timestamp formatting", () => {
  const now = new Date("2026-12-18T12:00:00Z");
  it("formats minute, hour and day thresholds", () => {
    expect(formatRelativeHistoryTime("2026-12-18T11:59:30Z", now)).toBe("Just now");
    expect(formatRelativeHistoryTime("2026-12-18T11:00:00Z", now)).toBe("1h ago");
    expect(formatRelativeHistoryTime("2026-12-17T12:00:00Z", now)).toBe("1d ago");
  });

  it("never reports a future relative time", () => {
    expect(formatRelativeHistoryTime("2026-12-19T12:00:00Z", now)).toBe("Just now");
  });

  it("includes timezone information in the absolute timestamp", () => {
    expect(formatAbsoluteHistoryTime("2026-12-18T12:00:00Z", "UTC")).toContain("UTC");
  });
});
