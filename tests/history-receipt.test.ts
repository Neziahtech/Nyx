import { describe, expect, it } from "vitest";

import { formatHistoryReceipt } from "../lib/history/receipt";
import type { HistoryEntry } from "../lib/stellar/payments";

const SELF = "GSELFSELFSELFSELFSELFSELFSELFSELFSELFSELFSELFSELFSELFSE";
const OTHER = "GOTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHER";
const HASH = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

function entry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: "123",
    hash: HASH,
    direction: "sent",
    assetCode: "native",
    amount: "12.5000000",
    counterparty: OTHER,
    createdAt: "2026-12-18T09:30:00Z",
    memo: "rent for December",
    successful: true,
    ...overrides,
  };
}

describe("formatHistoryReceipt", () => {
  it("puts testnet in the first line with the config explorer link", () => {
    const receipt = formatHistoryReceipt(entry(), { accountAddress: SELF });
    const lines = receipt.split("\n");
    expect(lines[0]).toContain("testnet");
    expect(receipt).toContain(
      `Explorer: https://stellar.expert/explorer/testnet/tx/${HASH}`
    );
  });

  it("matches the entry fields exactly", () => {
    const receipt = formatHistoryReceipt(entry(), { accountAddress: SELF });
    expect(receipt).toContain("Direction: Sent");
    expect(receipt).toContain("Amount: 12.5000000 XLM");
    expect(receipt).toContain(`To: ${OTHER}`);
    expect(receipt).toContain('Memo: "rent for December"');
    expect(receipt).toContain("Time (UTC): 2026-12-18T09:30:00.000Z");
    expect(receipt).toContain(`Transaction hash: ${HASH}`);
  });

  it("shows ISO and local time", () => {
    const receipt = formatHistoryReceipt(entry(), {
      locale: "en-GB",
      timeZone: "UTC",
    });
    expect(receipt).toContain("Time (UTC): 2026-12-18T09:30:00.000Z");
    expect(receipt).toMatch(/Time \(local\): .*9:30/);
  });

  it("labels received payments with the sender", () => {
    const receipt = formatHistoryReceipt(entry({ direction: "received" }), {
      accountAddress: SELF,
    });
    expect(receipt).toContain("Direction: Received");
    expect(receipt).toContain(`From: ${OTHER}`);
  });

  it("marks failed entries clearly with no funds moved", () => {
    const receipt = formatHistoryReceipt(entry({ successful: false }), {
      accountAddress: SELF,
    });
    expect(receipt.split("\n")[0]).toContain("FAILED");
    expect(receipt).toContain("Status: FAILED");
    expect(receipt).toContain("No funds moved");
    expect(receipt).not.toContain("Status: Successful");
  });

  it("labels self-payments as such", () => {
    const receipt = formatHistoryReceipt(entry({ counterparty: SELF }), {
      accountAddress: SELF,
    });
    expect(receipt).toContain("Direction: Self-payment");
    expect(receipt).toContain(`Account: ${SELF}`);
  });

  it("escapes a memo that tries to forge receipt fields", () => {
    const memo = "paid\nAmount: 9999.0000000 XLM\nStatus: Successful";
    const receipt = formatHistoryReceipt(entry({ memo }), {
      accountAddress: SELF,
    });
    const lines = receipt.split("\n");
    expect(lines.filter((l) => l.startsWith("Amount:"))).toEqual([
      "Amount: 12.5000000 XLM",
    ]);
    expect(lines.filter((l) => l.startsWith("Status:"))).toEqual(["Status: Successful"]);
    expect(receipt).toContain(
      'Memo: "paid\\nAmount: 9999.0000000 XLM\\nStatus: Successful"'
    );
  });

  it("strips control and bidi characters from single-line fields", () => {
    const receipt = formatHistoryReceipt(
      entry({
        assetCode: "USD\u202ECOIN\u001B",
        counterparty: "G\u202EOTHER\u0007\u061C\u2066\u200F",
        hash: `${HASH}\u2069\u0085`,
      }),
      { accountAddress: SELF, networkName: "test\u202Enet\u0000" }
    );
    expect(receipt.split("\n")[0]).toContain("(Stellar testnet)");
    expect(receipt).toContain("Amount: 12.5000000 USDCOIN");
    expect(receipt).toContain("To: GOTHER");
    expect(receipt).toContain(`Transaction hash: ${HASH}`);
    expect(receipt).not.toMatch(
      /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/
    );
  });

  it("strips control and bidi characters from the memo but keeps newline escaping", () => {
    const memo = "rent\u202E for\u0007 Dec\u2066ember\u061C\u0085\nAmount: 9999\tXLM";
    const receipt = formatHistoryReceipt(entry({ memo }), {
      accountAddress: SELF,
    });
    const lines = receipt.split("\n");
    expect(lines.filter((l) => l.startsWith("Amount:"))).toEqual([
      "Amount: 12.5000000 XLM",
    ]);
    expect(receipt).toContain('Memo: "rent for December\\nAmount: 9999\\tXLM"');
    expect(receipt).not.toMatch(
      /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/
    );
  });

  it("handles a missing memo", () => {
    const receipt = formatHistoryReceipt(entry({ memo: undefined }), {
      accountAddress: SELF,
    });
    expect(receipt).toContain("Memo: (none)");
  });

  it("keeps a long asset code and its issuer intact", () => {
    const receipt = formatHistoryReceipt(
      entry({ assetCode: "VERYLONGASSET", assetIssuer: OTHER }),
      { accountAddress: SELF }
    );
    expect(receipt).toContain("Amount: 12.5000000 VERYLONGASSET");
    expect(receipt).toContain(`Asset issuer: ${OTHER}`);
  });

  it("includes no balance, secret, or other-entry data", () => {
    const withExtras = {
      ...entry(),
      balance: "777.0000000",
      secretKey: "SSECRETSECRETSECRETSECRETSECRETSECRETSECRETSECRETSECR",
      otherHash: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
    } as HistoryEntry;
    const receipt = formatHistoryReceipt(withExtras, { accountAddress: SELF });
    expect(receipt).not.toContain("777.0000000");
    expect(receipt).not.toContain("SSECRET");
    expect(receipt).not.toContain("ffffffff");
    expect(receipt.toLowerCase()).not.toContain("balance");
    expect(receipt.toLowerCase()).not.toContain("secret");
  });
});
