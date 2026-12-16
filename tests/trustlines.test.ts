import { describe, expect, it, vi } from "vitest";
import { Asset, Networks, StrKey, Transaction } from "@stellar/stellar-sdk";

// Mock the Horizon client before importing modules under test, so no test
// ever touches the network. Builders are pure; listing reads go through
// account.ts, which imports the client at module load.
vi.mock("../lib/stellar/client", () => ({
  horizon: {
    accounts: () => ({ accountId: () => ({ call: vi.fn() }) }),
  },
  withTimeout: (promise: Promise<unknown>) => promise,
  MIN_REFRESH_INTERVAL_MS: 10_000,
  HORIZON_TIMEOUT_MS: 15_000,
}));

import {
  buildAddTrustlineTransaction,
  buildRemoveTrustlineTransaction,
  UNLIMITED_LIMIT,
} from "../lib/stellar/trustlines";
import { getBalances, getReserveInfo, type AccountRecord } from "../lib/stellar/account";
import { describeSubmitError } from "../lib/stellar/payments";

const SOURCE = StrKey.encodeEd25519PublicKey(new Uint8Array(32));
const ISSUER = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(2));
const OTHER_ISSUER = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(3));

const addParams = {
  source: SOURCE,
  sequence: "5",
  assetCode: "USDC",
  assetIssuer: ISSUER,
};

type ChangeTrustOp = Extract<Transaction["operations"][number], { type: "changeTrust" }>;

function onlyOp(tx: Transaction): ChangeTrustOp {
  expect(tx.operations).toHaveLength(1);
  const op = tx.operations[0];
  expect(op.type).toBe("changeTrust");
  return op as ChangeTrustOp;
}

describe("buildAddTrustlineTransaction", () => {
  it("builds an unsigned changeTrust with the unlimited limit", () => {
    const tx = buildAddTrustlineTransaction(addParams);
    expect(tx).toBeInstanceOf(Transaction);
    expect(tx.source).toBe(SOURCE);
    expect(tx.sequence.toString()).toBe("6");
    expect(tx.networkPassphrase).toBe(Networks.TESTNET);
    expect(tx.signatures).toHaveLength(0);

    const op = onlyOp(tx);
    expect((op.line as Asset).code).toBe("USDC");
    expect((op.line as Asset).issuer).toBe(ISSUER);
    // Regression: the limit is a decimal amount (int64-max stroops expressed
    // in asset units). Passing raw stroops ("9223372036854775807") makes
    // stellar-sdk 17 throw, which broke add-trustline entirely.
    expect(UNLIMITED_LIMIT).toBe("922337203685.4775807");
    expect(op.limit).toBe(UNLIMITED_LIMIT);
  });

  it("accepts asset-code length boundaries 1, 4, and 12", () => {
    for (const assetCode of ["A", "USDC", "ABCDEFGHIJKL", "abc123"]) {
      const op = onlyOp(buildAddTrustlineTransaction({ ...addParams, assetCode }));
      expect((op.line as Asset).code).toBe(assetCode);
    }
  });

  it("trims surrounding whitespace on code and issuer", () => {
    const op = onlyOp(
      buildAddTrustlineTransaction({
        ...addParams,
        assetCode: " USDC ",
        assetIssuer: ` ${ISSUER} `,
      })
    );
    expect((op.line as Asset).code).toBe("USDC");
    expect((op.line as Asset).issuer).toBe(ISSUER);
  });

  it("builds a self-issuer trustline the network will reject", () => {
    // Documented current behaviour: no self-issuer guard in the builder, so
    // this builds — but Stellar rejects self-trustlines at submission with
    // op_self_not_allowed (an issuer needs no trustline for its own asset);
    // it is not a no-op. describeSubmitError maps that rejection (below).
    const op = onlyOp(
      buildAddTrustlineTransaction({ ...addParams, assetIssuer: SOURCE })
    );
    expect((op.line as Asset).issuer).toBe(SOURCE);
  });

  it("building twice for the same asset is identical (already-trusted is idempotent)", () => {
    // There is no already-trusted check in the builder: re-adding sets the
    // same unlimited limit again, which the network accepts as a no-op.
    const first = buildAddTrustlineTransaction(addParams);
    const second = buildAddTrustlineTransaction(addParams);
    expect(onlyOp(second).limit).toBe(onlyOp(first).limit);
    expect((onlyOp(second).line as Asset).code).toBe("USDC");
  });

  it("rejects invalid asset codes before building anything", () => {
    for (const assetCode of [
      "",
      "ABCDEFGHIJKLM",
      "USD-1",
      "USD_1",
      "US DC",
      "ＵＳＤＣ",
    ]) {
      expect(() => buildAddTrustlineTransaction({ ...addParams, assetCode })).toThrow(
        /Asset code must be 1-12/
      );
    }
  });

  it("rejects invalid issuers before building anything", () => {
    const secretShaped = StrKey.encodeEd25519SecretSeed(new Uint8Array(32));
    for (const assetIssuer of [
      "",
      "   ",
      "not-an-address",
      secretShaped,
      ISSUER.slice(1),
    ]) {
      expect(() => buildAddTrustlineTransaction({ ...addParams, assetIssuer })).toThrow(
        /Issuer must be a valid/
      );
    }
  });

  it("rejects an invalid source account", () => {
    expect(() =>
      buildAddTrustlineTransaction({ ...addParams, source: "not-an-address" })
    ).toThrow(/connected account address is not valid/);
  });
});

describe("buildRemoveTrustlineTransaction", () => {
  const removeParams = { ...addParams, balance: "0" };

  it("builds a changeTrust with limit 0 at zero balance", () => {
    const tx = buildRemoveTrustlineTransaction(removeParams);
    const op = onlyOp(tx);
    expect((op.line as Asset).code).toBe("USDC");
    expect((op.line as Asset).issuer).toBe(ISSUER);
    expect(op.limit).toBe("0.0000000");
    expect(tx.signatures).toHaveLength(0);
  });

  it("accepts every spelling of a zero balance", () => {
    for (const balance of ["0", "0.0", "0.0000000"]) {
      expect(() =>
        buildRemoveTrustlineTransaction({ ...removeParams, balance })
      ).not.toThrow();
    }
  });

  it("blocks removal while any balance remains, down to one stroop", () => {
    for (const balance of ["0.0000001", "1", "100.5"]) {
      expect(() => buildRemoveTrustlineTransaction({ ...removeParams, balance })).toThrow(
        /only remove a trustline when its balance is zero/
      );
    }
  });

  it("blocks removal on unparseable or negative balances", () => {
    for (const balance of ["abc", "-1"]) {
      expect(() => buildRemoveTrustlineTransaction({ ...removeParams, balance })).toThrow(
        /balance is zero/
      );
    }
  });

  it("KNOWN GAP pin: an empty-string balance is treated as zero", () => {
    // Current behaviour, pinned deliberately: Number("") === 0, so the
    // builder's zero check passes and a limit-0 removal builds. Callers pass
    // Horizon balance strings (never ""), so this is unreachable from the UI
    // today; if the builder is hardened to reject "", this pin should flip
    // to expecting a throw.
    const op = onlyOp(buildRemoveTrustlineTransaction({ ...removeParams, balance: "" }));
    expect(op.limit).toBe("0.0000000");
  });

  it("rejects invalid asset code or issuer", () => {
    expect(() =>
      buildRemoveTrustlineTransaction({ ...removeParams, assetCode: "NO GOOD!" })
    ).toThrow(/Asset code and issuer must be valid/);
    expect(() =>
      buildRemoveTrustlineTransaction({ ...removeParams, assetIssuer: "" })
    ).toThrow(/Asset code and issuer must be valid/);
  });

  it("rejects an invalid source account (via the SDK Account guard)", () => {
    // Unlike the add builder, remove has no explicit source check; the SDK
    // Account constructor still rejects it before any network call.
    expect(() =>
      buildRemoveTrustlineTransaction({ ...removeParams, source: "bad" })
    ).toThrow(/accountId is invalid/);
  });

  it("removing a non-existent trustline still builds (network is the arbiter)", () => {
    // Documented current behaviour: the builder does not know account state,
    // so limit=0 for an untrusted asset builds fine and Horizon rejects it
    // at submission; describeSubmitError maps that rejection (below).
    const op = onlyOp(
      buildRemoveTrustlineTransaction({ ...removeParams, assetIssuer: OTHER_ISSUER })
    );
    expect(op.limit).toBe("0.0000000");
  });
});

describe("listing trustlines (getBalances / getReserveInfo)", () => {
  const account = {
    subentry_count: 2,
    balances: [
      { asset_type: "native", balance: "100.0000000" },
      {
        asset_type: "credit_alphanum4",
        asset_code: "USDC",
        asset_issuer: ISSUER,
        balance: "5.0000000",
        limit: "922337203685.4775807",
        buying_liabilities: "0.0000000",
        selling_liabilities: "0.0000000",
      },
      {
        asset_type: "credit_alphanum12",
        asset_code: "LONGASSET123",
        asset_issuer: OTHER_ISSUER,
        balance: "0.0000000",
        limit: "1000.0000000",
      },
      { asset_type: "liquidity_pool", balance: "3.0000000" },
    ],
  } as unknown as AccountRecord;

  it("lists native plus issued trustlines and skips liquidity-pool shares", () => {
    const balances = getBalances(account);
    expect(balances.map((b) => b.assetCode)).toEqual(["native", "USDC", "LONGASSET123"]);
    expect(balances[1]).toMatchObject({
      assetIssuer: ISSUER,
      total: "5.0000000",
      limit: "922337203685.4775807",
    });
    expect(balances[0].limit).toBeUndefined();
  });

  it("KNOWN GAP pin: getBalances drops buying/selling liabilities", () => {
    // Current behaviour, pinned deliberately: Horizon reports liabilities
    // per trustline and Stellar blocks removal while they are non-zero, but
    // getBalances does not carry them through, and the remove builder only
    // receives `balance`. So a zero-balance trustline with open offers
    // looks removable here and builds a limit-0 tx the network then rejects
    // (op_invalid_limit, mapped below). Surfacing liabilities on Balance
    // and blocking removal on them is the follow-up; when it lands, this
    // pin should flip to expecting the fields (and the block).
    const withLiabilities = {
      subentry_count: 1,
      balances: [
        { asset_type: "native", balance: "100.0000000" },
        {
          asset_type: "credit_alphanum4",
          asset_code: "USDC",
          asset_issuer: ISSUER,
          balance: "0.0000000",
          limit: "922337203685.4775807",
          buying_liabilities: "2.5000000",
          selling_liabilities: "1.2500000",
        },
      ],
    } as unknown as AccountRecord;

    const usdc = getBalances(withLiabilities)[1];
    expect(usdc).toEqual({
      assetCode: "USDC",
      assetIssuer: ISSUER,
      total: "0.0000000",
      limit: "922337203685.4775807",
    });
    expect(usdc).not.toHaveProperty("buyingLiabilities");
    expect(usdc).not.toHaveProperty("sellingLiabilities");
    expect(usdc).not.toHaveProperty("buying_liabilities");
    expect(usdc).not.toHaveProperty("selling_liabilities");

    // The downstream consequence: removal builds on the zero balance alone.
    const op = onlyOp(
      buildRemoveTrustlineTransaction({ ...addParams, balance: usdc.total })
    );
    expect(op.limit).toBe("0.0000000");
  });

  it("reserve grows by 0.5 XLM per sub-entry (trustlines included)", () => {
    expect(getReserveInfo(account)).toMatchObject({
      subentryCount: 2,
      totalReserved: "2.0000000",
    });
    const bare = { subentry_count: 0, balances: [] } as unknown as AccountRecord;
    expect(getReserveInfo(bare).totalReserved).toBe("1.0000000");
  });
});

describe("Horizon error mapping for trustline failures", () => {
  // stellar-sdk 17 rejects a failed submission with a TransactionFailedError
  // whose `response` holds the HTTP details, so Horizon's payload sits at
  // error.response.data.extras.result_codes — not at the top level.
  const withOps = (operations: string[], extra: object = {}) => ({
    message: "Transaction submission failed. Server responded: 400 Bad Request",
    response: {
      status: 400,
      statusText: "Bad Request",
      data: {
        extras: { result_codes: { transaction: "tx_failed", operations } },
      },
    },
    ...extra,
  });

  it("maps low-reserve (cannot afford the trustline reserve)", () => {
    expect(describeSubmitError(withOps(["op_low_reserve"]))).toMatch(
      /minimum XLM reserve/
    );
  });

  it("maps missing trustline and full trustline limit", () => {
    expect(describeSubmitError(withOps(["op_no_trust_line"]))).toMatch(
      /does not have a trustline/
    );
    expect(describeSubmitError(withOps(["op_line_full"]))).toMatch(/limit.*full/);
  });

  it("maps unauthorized / malformed operation rejections", () => {
    expect(describeSubmitError(withOps(["op_no_trust"]))).toMatch(/not authorized/);
    expect(describeSubmitError(withOps(["op_malformed"]))).toMatch(/malformed/);
  });

  it("maps ChangeTrust-specific rejections", () => {
    expect(describeSubmitError(withOps(["op_no_issuer"]))).toMatch(
      /issuer account .* does not exist/
    );
    expect(describeSubmitError(withOps(["op_invalid_limit"]))).toMatch(
      /rejected that trustline limit/
    );
    expect(describeSubmitError(withOps(["op_self_not_allowed"]))).toMatch(
      /cannot add a trustline for an asset you issue yourself/
    );
  });

  it("still reads the legacy top-level extras shape as a fallback", () => {
    expect(
      describeSubmitError({
        extras: { result_codes: { operations: ["op_low_reserve"] } },
      })
    ).toMatch(/minimum XLM reserve/);
    // The nested SDK 17 shape wins when both are present.
    expect(
      describeSubmitError({
        ...withOps(["op_no_issuer"]),
        extras: { result_codes: { operations: ["op_low_reserve"] } },
      })
    ).toMatch(/issuer account .* does not exist/);
  });

  it("unknown errors do not leak the raw Horizon payload", () => {
    const secret = StrKey.encodeEd25519SecretSeed(new Uint8Array(32).fill(9));
    const out = describeSubmitError(
      withOps(["op_some_future_code"], {
        response: {
          status: 400,
          statusText: "Bad Request",
          data: {
            extras: {
              result_codes: { operations: ["op_some_future_code"] },
              envelope_xdr: secret,
              result_xdr: "AAAA".repeat(50),
            },
          },
        },
      })
    );
    expect(out).not.toContain(secret);
    expect(out).not.toContain("AAAA".repeat(10));
  });

  it("tolerates Horizon payload shape variance", () => {
    for (const shape of [
      null,
      undefined,
      {},
      { response: {} },
      { response: { data: {} } },
      { response: { data: { extras: {} } } },
      { response: { data: { extras: { result_codes: {} } } } },
      {
        response: {
          data: { extras: { result_codes: { operations: "op_low_reserve" } } },
        },
      },
      { extras: {} },
      { extras: { result_codes: {} } },
    ]) {
      expect(() => describeSubmitError(shape)).not.toThrow();
      expect(typeof describeSubmitError(shape)).toBe("string");
    }
    // A non-array operations field is ignored, not substring-matched.
    expect(
      describeSubmitError({
        response: {
          data: { extras: { result_codes: { operations: "op_low_reserve" } } },
        },
      })
    ).not.toMatch(/minimum XLM reserve/);
  });
});

// Known gaps are pinned as executable tests above (search "KNOWN GAP pin"):
// liabilities dropped by getBalances, and balance "" treated as zero by the
// remove builder. Both pin current behaviour; implementing the liabilities
// block (and hardening the empty balance) can land as follow-ups that flip
// those pins.
