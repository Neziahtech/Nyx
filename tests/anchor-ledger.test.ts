import { describe, expect, it } from "vitest";

import {
  acknowledgeAnchorRecord,
  ANCHOR_LEDGER_STORAGE_KEY,
  anchorRecordKey,
  csvEscape,
  dedupeAnchorRecords,
  exportAnchorLedgerCsv,
  exportAnchorLedgerJson,
  importAnchorLedgerJson,
  isAnchorLedgerRecord,
  loadAnchorLedger,
  mergeAnchorRecords,
  parseAnchorLedger,
  reconcileAnchorLedger,
  saveAnchorLedger,
  type AnchorLedgerRecord,
  type AnchorLedgerStorage,
} from "../lib/anchors/ledger";
import type { HistoryEntry } from "../lib/stellar/payments";

const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const HASH_D = "d".repeat(64);

function record(overrides: Partial<AnchorLedgerRecord> = {}): AnchorLedgerRecord {
  return {
    anchorId: "example-anchor",
    anchorDomain: "anchor.example",
    transactionId: "tx-1",
    direction: "deposit",
    assetCode: "USDC",
    assetIssuer: ISSUER,
    amount: "10.0000001",
    status: "completed",
    onChainTxHash: HASH_A,
    createdAt: "2026-12-18T10:00:00.000Z",
    updatedAt: "2026-12-18T10:00:00.000Z",
    ...overrides,
  };
}

function historyEntry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: "op-1",
    hash: HASH_A,
    direction: "received",
    assetCode: "USDC",
    assetIssuer: ISSUER,
    amount: "10.0000001",
    counterparty: ISSUER,
    createdAt: "2026-12-18T10:00:00Z",
    successful: true,
    ...overrides,
  };
}

function memoryStorage(): AnchorLedgerStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

describe("record guard", () => {
  it("accepts the documented shape", () => {
    expect(isAnchorLedgerRecord(record())).toBe(true);
    expect(
      isAnchorLedgerRecord(record({ onChainTxHash: undefined, amount: undefined }))
    ).toBe(true);
  });

  it("rejects unexpected, credential, memo, and KYC fields", () => {
    expect(isAnchorLedgerRecord({ ...record(), token: "jwt" })).toBe(false);
    expect(isAnchorLedgerRecord({ ...record(), secretKey: "S..." })).toBe(false);
    expect(isAnchorLedgerRecord({ ...record(), memo: "rent" })).toBe(false);
    expect(isAnchorLedgerRecord({ ...record(), kycStatus: "verified" })).toBe(false);
    expect(isAnchorLedgerRecord({ ...record(), email: "a@b.example" })).toBe(false);
    expect(isAnchorLedgerRecord({ ...record(), amount: "1.12345678" })).toBe(false);
    expect(isAnchorLedgerRecord({ ...record(), onChainTxHash: "not-a-hash" })).toBe(
      false
    );
    expect(isAnchorLedgerRecord({ ...record(), direction: "swap" })).toBe(false);
  });
});

describe("de-duplication and merge", () => {
  it("uses the anchor + transaction id composite key", () => {
    const first = record({ anchorId: "anchor-one" });
    const second = record({ anchorId: "anchor-two" });
    expect(anchorRecordKey(first)).not.toBe(anchorRecordKey(second));
    expect(dedupeAnchorRecords([first, second])).toHaveLength(2);

    const newer = record({ updatedAt: "2026-12-19T10:00:00.000Z", status: "completed" });
    const older = record({ updatedAt: "2026-12-18T10:00:00.000Z", status: "pending" });
    expect(dedupeAnchorRecords([older, newer])).toEqual([newer]);
  });

  it("reports added, duplicate, conflicting, and rejected imports", () => {
    const existing = [record({ amount: "10" })];
    const result = mergeAnchorRecords(existing, [
      record({ amount: "10" }),
      record({ amount: "11" }),
      record({ transactionId: "tx-2" }),
      { ...record({ transactionId: "tx-3" }), token: "abc" },
    ]);
    expect(result.report).toMatchObject({
      added: 1,
      duplicates: 1,
      conflicting: 1,
    });
    expect(result.report.rejected).toHaveLength(1);
    expect(result.records.find((r) => r.transactionId === "tx-1")?.amount).toBe("10");
  });
});

describe("JSON export and import", () => {
  it("round-trips losslessly with exact decimal strings", () => {
    const records = [
      record({ amount: "1234567.1234567" }),
      record({ transactionId: "tx-2", amount: undefined }),
    ];
    const json = exportAnchorLedgerJson(records, Date.parse("2026-12-19T12:00:00Z"));
    const parsed = JSON.parse(json) as {
      version: number;
      exportedAt: string;
      records: AnchorLedgerRecord[];
    };
    expect(parsed.version).toBe(1);
    expect(parsed.exportedAt).toBe("2026-12-19T12:00:00.000Z");
    expect(parsed.records[0].amount).toBe("1234567.1234567");
    expect("amount" in parsed.records[1]).toBe(false);

    const imported = importAnchorLedgerJson(json);
    expect(imported.error).toBeUndefined();
    expect(imported.records).toEqual(records);
    expect(imported.report).toMatchObject({ added: 2, duplicates: 0, conflicting: 0 });
  });

  it("is idempotent on a second import and keeps existing values on conflict", () => {
    const json = exportAnchorLedgerJson([record({ amount: "10" })]);
    const first = importAnchorLedgerJson(json, []);
    expect(first.report.added).toBe(1);

    const second = importAnchorLedgerJson(json, first.records);
    expect(second.report).toMatchObject({ added: 0, duplicates: 1, conflicting: 0 });
    expect(second.records).toEqual(first.records);

    const conflicting = importAnchorLedgerJson(
      exportAnchorLedgerJson([record({ amount: "11" })]),
      first.records
    );
    expect(conflicting.report).toMatchObject({ added: 0, duplicates: 0, conflicting: 1 });
    expect(conflicting.records[0].amount).toBe("10");
  });

  it("rejects a newer export version and malformed JSON without merging", () => {
    const existing = [record()];
    expect(importAnchorLedgerJson('{"version":99,"records":[]}', existing).error).toMatch(
      /newer version/i
    );
    expect(importAnchorLedgerJson("{not json", existing).error).toMatch(
      /not valid JSON/i
    );
    expect(importAnchorLedgerJson('{"nope":true}', existing).error).toMatch(
      /no records list/i
    );
  });
});

describe("CSV export", () => {
  it("escapes commas, quotes, and newlines", () => {
    expect(csvEscape('anchor, "quoted"\nexample')).toBe('"anchor, ""quoted""\nexample"');
    expect(csvEscape("plain")).toBe("plain");
  });

  it("keeps exact amounts and leaves missing amounts empty", () => {
    const csv = exportAnchorLedgerCsv([
      record({ anchorDomain: 'anchor, "quoted"\nexample', amount: "0.0000001" }),
      record({ transactionId: "tx-2", amount: undefined }),
    ]);
    const lines = csv.split("\n");
    expect(lines[0]).toBe(
      "anchor_id,anchor_domain,transaction_id,direction,asset_code,asset_issuer,amount,status,created_at,updated_at,on_chain_tx_hash,user_acknowledged"
    );
    expect(csv).toContain('"anchor, ""quoted""\nexample"');
    expect(csv).toContain("0.0000001");
    // No fabricated zero for a pending record: the amount cell is empty.
    expect(csv).toMatch(/tx-2,deposit,USDC,[^,]+,,completed/);
  });
});

describe("persistence", () => {
  it("recovers from corrupt storage and individual bad records", () => {
    const storage = memoryStorage();
    storage.setItem(ANCHOR_LEDGER_STORAGE_KEY, "{broken");
    expect(loadAnchorLedger(storage)).toEqual([]);

    storage.setItem(
      ANCHOR_LEDGER_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        records: [
          record(),
          { nope: true },
          { ...record({ transactionId: "tx-9" }), token: "x" },
        ],
      })
    );
    expect(loadAnchorLedger(storage).map((r) => r.transactionId)).toEqual(["tx-1"]);

    expect(parseAnchorLedger(null)).toEqual([]);
    expect(loadAnchorLedger(null)).toEqual([]);
  });

  it("surfaces quota exhaustion instead of losing data silently", () => {
    const storage: AnchorLedgerStorage = {
      getItem: () => null,
      setItem: () => {
        throw Object.assign(new Error("The quota has been exceeded."), {
          name: "QuotaExceededError",
          code: 22,
        });
      },
      removeItem: () => {},
    };
    expect(saveAnchorLedger([record()], storage)).toMatchObject({
      ok: false,
      reason: "quota",
    });
    expect(saveAnchorLedger([record()], null)).toMatchObject({
      ok: false,
      reason: "unavailable",
    });
    expect(saveAnchorLedger([record()], memoryStorage())).toEqual({ ok: true });
  });
});

describe("reconciliation", () => {
  it("flags matched, amount mismatch, unmatched anchor, and pending rows", () => {
    const records = [
      record({ transactionId: "matched", onChainTxHash: HASH_A, amount: "10.0000001" }),
      record({ transactionId: "mismatch", onChainTxHash: HASH_B, amount: "10" }),
      record({ transactionId: "unmatched", onChainTxHash: HASH_C, amount: "5" }),
      record({ transactionId: "pending", onChainTxHash: undefined, amount: undefined }),
    ];
    const history = [
      historyEntry({ hash: HASH_A, amount: "10.0000001" }),
      historyEntry({ hash: HASH_B, amount: "9" }),
      historyEntry({ hash: HASH_D, amount: "2" }),
    ];
    const result = reconcileAnchorLedger(records, history, {
      anchorSourcedHashes: [HASH_D],
    });

    expect(result.rows.map((row) => row.state)).toEqual([
      "matched",
      "amount-mismatch",
      "unmatched-anchor",
      "pending-on-chain",
    ]);
    expect(result.rows[0].complete).toBe(true);
    expect(result.rows[1].complete).toBe(false);
    expect(result.rows[1].explanation).toMatch(/amount differs/i);
    expect(result.rows[2].complete).toBe(false);
    expect(result.rows[2].explanation).toMatch(/Horizon has no payment/i);
    expect(result.rows[3].complete).toBe(false);
    expect(result.unmatchedOnChain.map((entry) => entry.hash)).toEqual([HASH_D]);
    expect(result.counts).toMatchObject({
      matched: 1,
      amountMismatch: 1,
      unmatchedAnchor: 1,
      pendingOnChain: 1,
      unmatchedOnChain: 1,
    });
  });

  it("never completes a record on anchor status alone", () => {
    const statusOnly = reconcileAnchorLedger(
      [record({ status: "completed", onChainTxHash: undefined, amount: "10" })],
      []
    );
    expect(statusOnly.rows[0].complete).toBe(false);
    expect(statusOnly.rows[0].state).toBe("pending-on-chain");

    const acknowledged = reconcileAnchorLedger(
      [record({ status: "completed", onChainTxHash: undefined, userAcknowledged: true })],
      []
    );
    expect(acknowledged.rows[0]).toMatchObject({ state: "acknowledged", complete: true });
    expect(acknowledged.rows[0].explanation).toMatch(/not on-chain proof/i);

    const acked = acknowledgeAnchorRecord(
      [record({ transactionId: "pending", onChainTxHash: undefined })],
      anchorRecordKey(record({ transactionId: "pending" })),
      true,
      Date.parse("2026-12-19T12:00:00Z")
    );
    expect(acked[0].userAcknowledged).toBe(true);
    expect(acked[0].updatedAt).toBe("2026-12-19T12:00:00.000Z");
  });
});
