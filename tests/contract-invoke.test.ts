import { describe, expect, it, vi } from "vitest";
import {
  Account,
  Address,
  Networks,
  rpc,
  SorobanDataBuilder,
  StrKey,
  xdr,
} from "@stellar/stellar-sdk";

import {
  decodeScVal,
  encodeArg,
  encodeArgs,
  isValidFunctionName,
  validateArg,
  validateArgs,
} from "../lib/soroban/args";
import {
  buildSimulationTransaction,
  simulateContractCall,
  SimulationError,
  type SimulationRpcClient,
} from "../lib/soroban/rpc";
import {
  buildContractDeepLink,
  clearRecentCalls,
  loadRecentCalls,
  parseContractDeepLink,
  parseRecentCalls,
  recordRecentCall,
  type RecentCallsStorage,
} from "../lib/soroban/recent";
import { isValidContractId } from "../lib/stellar/validation";

// Checksum-valid strkeys built from fixed bytes, like validation.test.ts.
const CONTRACT_ID = StrKey.encodeContract(new Uint8Array(32).fill(7));
const OTHER_CONTRACT_ID = StrKey.encodeContract(new Uint8Array(32).fill(8));
const SOURCE = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));
const OTHER_ACCOUNT = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(2));

describe("isValidContractId / isValidFunctionName", () => {
  it("accepts a checksum-valid C-address and rejects corruptions", () => {
    expect(isValidContractId(CONTRACT_ID)).toBe(true);
    expect(isValidContractId(` ${CONTRACT_ID} `)).toBe(true);
    const corrupt = CONTRACT_ID.slice(0, -1) + (CONTRACT_ID.endsWith("A") ? "B" : "A");
    expect(isValidContractId(corrupt)).toBe(false);
    expect(isValidContractId(SOURCE)).toBe(false);
    expect(isValidContractId("C" + "A".repeat(55))).toBe(false);
    expect(isValidContractId("")).toBe(false);
  });

  it("accepts symbol-shaped function names only", () => {
    expect(isValidFunctionName("balance")).toBe(true);
    expect(isValidFunctionName("get_admin_2")).toBe(true);
    expect(isValidFunctionName("a".repeat(32))).toBe(true);
    expect(isValidFunctionName("a".repeat(33))).toBe(false);
    expect(isValidFunctionName("has-dash")).toBe(false);
    expect(isValidFunctionName("has space")).toBe(false);
    expect(isValidFunctionName("")).toBe(false);
  });
});

describe("typed argument validation and encoding", () => {
  it("round-trips every supported scalar type through ScVal", () => {
    const cases = [
      { type: "address", value: SOURCE },
      { type: "address", value: CONTRACT_ID },
      { type: "i128", value: "-12345678901234567890" },
      { type: "u128", value: "340282366920938463463374607431768211455" },
      { type: "bool", value: "true" },
      { type: "string", value: "hello soroban" },
      { type: "symbol", value: "balance" },
      { type: "bytes", value: "0xdeadbeef" },
    ];
    for (const arg of cases) {
      expect(validateArg(arg)).toBeNull();
      const decoded = decodeScVal(encodeArg(arg));
      expect(decoded.typeLabel).toBe(arg.type === "bool" ? "bool" : arg.type);
    }
    expect(decodeScVal(encodeArg({ type: "i128", value: "-5" })).display).toBe("-5");
    expect(decodeScVal(encodeArg({ type: "bytes", value: "dead" })).display).toBe(
      "0xdead"
    );
    expect(decodeScVal(encodeArg({ type: "address", value: SOURCE })).display).toBe(
      SOURCE
    );
  });

  it("round-trips vec and map basics with nested typed entries", () => {
    const vec = {
      type: "vec",
      value: JSON.stringify([
        { type: "symbol", value: "admin" },
        { type: "i128", value: "42" },
        { type: "vec", value: [{ type: "bool", value: true }] },
      ]),
    };
    expect(validateArg(vec)).toBeNull();
    expect(decodeScVal(encodeArg(vec))).toEqual({
      typeLabel: "vec",
      display: "[admin, 42, [true]]",
    });

    const map = {
      type: "map",
      value: JSON.stringify([
        {
          key: { type: "symbol", value: "owner" },
          value: { type: "address", value: SOURCE },
        },
      ]),
    };
    expect(validateArg(map)).toBeNull();
    expect(decodeScVal(encodeArg(map)).display).toContain(SOURCE);
  });

  it("blocks invalid inputs with field errors", () => {
    expect(validateArg({ type: "address", value: "G123" })).toMatch(/valid/);
    expect(validateArg({ type: "i128", value: "1.5" })).toMatch(/whole number/);
    expect(validateArg({ type: "i128", value: (2n ** 127n).toString() })).toMatch(
      /outside the i128 range/
    );
    expect(validateArg({ type: "u128", value: "-1" })).toMatch(/u128 range/);
    expect(validateArg({ type: "bool", value: "yes" })).toMatch(/true or false/);
    expect(validateArg({ type: "symbol", value: "has-dash" })).toMatch(/Symbols/);
    expect(validateArg({ type: "bytes", value: "0xabc" })).toMatch(/hex/);
    expect(validateArg({ type: "vec", value: "not json" })).toMatch(/JSON/);
    expect(validateArg({ type: "vec", value: '[{"type":"i128","value":"x"}]' })).toMatch(
      /Entry 1/
    );
    expect(
      validateArg({ type: "map", value: '[{"key":{"type":"symbol","value":"k"}}]' })
    ).toMatch(/Entry 1 value/);
  });

  it("reports unsupported types gracefully instead of guessing", () => {
    expect(validateArg({ type: "u64", value: "5" })).toMatch(
      /Unsupported argument type "u64"/
    );
    expect(() => encodeArg({ type: "tuple", value: "()" })).toThrow(
      /Unsupported argument type/
    );
  });

  it("caps argument count and nesting depth", () => {
    const many = Array.from({ length: 33 }, () => ({ type: "bool", value: "true" }));
    expect(validateArgs(many).filter(Boolean)).toHaveLength(1);
    expect(() => encodeArgs(many)).toThrow(/At most 32/);

    let nested: unknown = { type: "bool", value: "true" };
    for (let i = 0; i < 6; i++) nested = { type: "vec", value: [nested] };
    expect(validateArg({ type: "vec", value: JSON.stringify([nested]) })).toMatch(
      /nested/
    );
  });
});

function contractDataKey(contractId: string, keySymbol: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key: encodeArg({ type: "symbol", value: keySymbol }),
      durability: xdr.ContractDataDurability.persistent,
    })
  );
}

function authEntry(
  credentials: xdr.SorobanCredentials,
  functionName = "transfer"
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(CONTRACT_ID).toScAddress(),
          functionName,
          args: [],
        })
      ),
      subInvocations: [],
    }),
  });
}

function addressCredentials(address: string): xdr.SorobanCredentials {
  return xdr.SorobanCredentials.sorobanCredentialsAddress(
    new xdr.SorobanAddressCredentials({
      address: Address.fromString(address).toScAddress(),
      nonce: xdr.Int64.fromString("42"),
      signatureExpirationLedger: 123456,
      signature: xdr.ScVal.scvVoid(),
    })
  );
}

function successResponse(
  overrides: Partial<rpc.Api.SimulateTransactionSuccessResponse> = {}
): rpc.Api.SimulateTransactionSuccessResponse {
  const readOnly = contractDataKey(CONTRACT_ID, "balance");
  const readWrite = contractDataKey(CONTRACT_ID, "counter");
  return {
    id: "1",
    latestLedger: 1000,
    events: [],
    _parsed: true,
    transactionData: new SorobanDataBuilder()
      .setFootprint([readOnly], [readWrite])
      .setResourceFee("250000"),
    minResourceFee: "250000",
    result: {
      auth: [
        authEntry(xdr.SorobanCredentials.sorobanCredentialsSourceAccount()),
        authEntry(addressCredentials(OTHER_ACCOUNT)),
      ],
      retval: encodeArg({ type: "i128", value: "777" }),
    },
    ...overrides,
  };
}

function mockClient(
  response: rpc.Api.SimulateTransactionResponse,
  ttlLedger?: number
): SimulationRpcClient & {
  simulateTransaction: ReturnType<typeof vi.fn>;
} {
  return {
    getAccount: vi.fn(async () => new Account(SOURCE, "5")),
    simulateTransaction: vi.fn(async () => response),
    getLedgerEntries: vi.fn(async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: 1000,
      entries: keys.map((key) => ({
        key,
        val: xdr.LedgerEntryData.contractData(
          new xdr.ContractDataEntry({
            ext: xdr.ExtensionPoint.v0(),
            contract: Address.fromString(CONTRACT_ID).toScAddress(),
            key: encodeArg({ type: "symbol", value: "balance" }),
            durability: xdr.ContractDataDurability.persistent,
            val: encodeArg({ type: "i128", value: "1" }),
          })
        ),
        liveUntilLedgerSeq: ttlLedger,
      })),
    })),
  };
}

const params = {
  source: SOURCE,
  contractId: CONTRACT_ID,
  functionName: "balance",
  args: [{ type: "address", value: SOURCE }],
};

describe("buildSimulationTransaction", () => {
  it("builds an unsigned invokeHostFunction transaction", () => {
    const tx = buildSimulationTransaction({ ...params, sequence: "5" });
    expect(tx.source).toBe(SOURCE);
    expect(tx.networkPassphrase).toBe(Networks.TESTNET);
    expect(tx.signatures).toHaveLength(0);
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0].type).toBe("invokeHostFunction");
  });

  it("rejects invalid contract ids, function names, and args before building", () => {
    expect(() =>
      buildSimulationTransaction({ ...params, contractId: SOURCE, sequence: "5" })
    ).toThrow(/contract id/);
    expect(() =>
      buildSimulationTransaction({ ...params, functionName: "bad-name", sequence: "5" })
    ).toThrow(/Function names/);
    expect(() =>
      buildSimulationTransaction({
        ...params,
        args: [{ type: "u64", value: "1" }],
        sequence: "5",
      })
    ).toThrow(/Unsupported/);
  });
});

describe("simulateContractCall with a mocked RPC client", () => {
  it("renders result, footprint, fee, and auth from fixtures", async () => {
    const client = mockClient(successResponse(), 5000);
    const preview = await simulateContractCall(params, client);

    expect(client.simulateTransaction).toHaveBeenCalledTimes(1);
    const sentTx = client.simulateTransaction.mock.calls[0][0];
    expect(sentTx.signatures).toHaveLength(0);

    expect(preview.result).toEqual({ typeLabel: "i128", display: "777" });
    expect(preview.resourceFeeStroops).toBe("250000");
    expect(preview.resourceFeeXlm).toBe("0.025");
    expect(preview.footprint.readOnly).toHaveLength(1);
    expect(preview.footprint.readOnly[0].label).toMatch(/Contract data/);
    expect(preview.footprint.readOnly[0].detail).toContain("balance");
    expect(preview.footprint.readOnly[0].liveUntilLedgerSeq).toBe(5000);
    expect(preview.footprint.readOnly[0].ledgersRemaining).toBe(4000);
    expect(preview.footprint.readWrite[0].detail).toContain("counter");
    expect(preview.restoreNeeded).toBe(false);
    expect(preview.warnings).toEqual([]);
  });

  it("explains auth from another account without attempting it", async () => {
    const preview = await simulateContractCall(params, mockClient(successResponse()));
    expect(preview.auth).toHaveLength(2);
    expect(preview.auth[0].kind).toBe("source-account");
    expect(preview.auth[0].needsOtherAccount).toBe(false);
    expect(preview.auth[1].kind).toBe("address");
    expect(preview.auth[1].address).toBe(OTHER_ACCOUNT);
    expect(preview.auth[1].needsOtherAccount).toBe(true);
    expect(preview.auth[1].explanation).toMatch(/different account/);
    expect(preview.auth[1].signatureExpirationLedger).toBe(123456);
  });

  it("warns when footprint entries expire soon", async () => {
    const preview = await simulateContractCall(
      params,
      mockClient(successResponse(), 1050)
    );
    expect(preview.warnings.join(" ")).toMatch(/expires within about 100 ledgers/);
  });

  it("flags restore-needed simulations", async () => {
    const restore = {
      ...successResponse(),
      restorePreamble: {
        minResourceFee: "1000",
        transactionData: new SorobanDataBuilder(),
      },
    } as rpc.Api.SimulateTransactionRestoreResponse;
    const preview = await simulateContractCall(params, mockClient(restore));
    expect(preview.restoreNeeded).toBe(true);
    expect(preview.warnings.join(" ")).toMatch(/archived\/expired/);
  });

  it("surfaces contract failures as plain errors", async () => {
    const failure: rpc.Api.SimulateTransactionErrorResponse = {
      id: "1",
      latestLedger: 1000,
      events: [],
      _parsed: true,
      error: "HostError: Error(Contract, #7) insufficient balance",
    };
    await expect(simulateContractCall(params, mockClient(failure))).rejects.toThrow(
      /would fail: HostError/
    );
  });

  it("still previews when the TTL lookup fails", async () => {
    const client = mockClient(successResponse());
    client.getLedgerEntries = vi.fn(async () => {
      throw new Error("rpc down");
    });
    const preview = await simulateContractCall(params, client);
    expect(preview.result?.display).toBe("777");
    expect(preview.footprint.readOnly[0].liveUntilLedgerSeq).toBeUndefined();
  });

  it("explains an unloadable source account", async () => {
    const client = mockClient(successResponse());
    client.getAccount = vi.fn(async () => {
      throw new Error("not found");
    });
    await expect(simulateContractCall(params, client)).rejects.toBeInstanceOf(
      SimulationError
    );
    await expect(simulateContractCall(params, client)).rejects.toThrow(/not be funded/);
  });
});

function memoryStorage(): RecentCallsStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

describe("recent calls storage", () => {
  it("stores only contract id + function name, newest first, clearable", () => {
    const storage = memoryStorage();
    recordRecentCall({ contractId: CONTRACT_ID, functionName: "balance" }, storage, 1);
    const next = recordRecentCall(
      { contractId: OTHER_CONTRACT_ID, functionName: "transfer" },
      storage,
      2
    );
    expect(next.map((c) => c.functionName)).toEqual(["transfer", "balance"]);
    const stored = [...storage.data.values()].join("");
    expect(stored).not.toMatch(/args|value|secret/i);

    // Re-recording moves the entry to the front without duplicating it.
    const again = recordRecentCall(
      { contractId: CONTRACT_ID, functionName: "balance" },
      storage,
      3
    );
    expect(again).toHaveLength(2);
    expect(again[0].lastUsedAt).toBe(3);

    clearRecentCalls(storage);
    expect(loadRecentCalls(storage)).toEqual([]);
  });

  it("drops corrupted or invalid stored entries", () => {
    expect(parseRecentCalls("not json")).toEqual([]);
    expect(parseRecentCalls('{"nope":true}')).toEqual([]);
    expect(
      parseRecentCalls(
        JSON.stringify([
          { contractId: "C123", functionName: "balance", lastUsedAt: 1 },
          { contractId: CONTRACT_ID, functionName: "bad-name", lastUsedAt: 1 },
          { contractId: CONTRACT_ID, functionName: "balance", lastUsedAt: 2 },
        ])
      )
    ).toEqual([{ contractId: CONTRACT_ID, functionName: "balance", lastUsedAt: 2 }]);
  });

  it("refuses to record invalid calls", () => {
    const storage = memoryStorage();
    expect(
      recordRecentCall({ contractId: SOURCE, functionName: "balance" }, storage)
    ).toEqual([]);
    expect(storage.data.size).toBe(0);
  });
});

describe("contract deep links", () => {
  it("parses and validates query params", () => {
    expect(
      parseContractDeepLink(new URLSearchParams(`contract=${CONTRACT_ID}&fn=balance`))
    ).toEqual({
      contractId: CONTRACT_ID,
      functionName: "balance",
      invalidParams: [],
    });
  });

  it("ignores malicious/invalid pre-fill values and reports them", () => {
    const parsed = parseContractDeepLink({
      contract: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      fn: "transfer;drop",
    });
    expect(parsed.contractId).toBeUndefined();
    expect(parsed.functionName).toBeUndefined();
    expect(parsed.invalidParams).toEqual(["contract", "fn"]);
  });

  it("builds links with contract + function only", () => {
    expect(buildContractDeepLink(CONTRACT_ID, "balance")).toBe(
      `/contracts?contract=${CONTRACT_ID}&fn=balance`
    );
    expect(buildContractDeepLink("junk", "bad-name")).toBe("/contracts");
  });
});
