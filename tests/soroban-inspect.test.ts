import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  Account,
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { SorobanTxPreview } from "../components/SorobanTxPreview";
import { WalletProvider } from "../components/WalletProvider";
import { inspectSorobanTransaction } from "../lib/soroban/inspect";

const SOURCE = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
const OTHER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const ASSET_CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 8));

function contractDataKey(contractId: string, key: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent,
    })
  );
}

function invocation(
  functionName = "transfer",
  subInvocations: xdr.SorobanAuthorizedInvocation[] = []
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(CONTRACT_ID).toScAddress(),
        functionName,
        args: [xdr.ScVal.scvSymbol("amount")],
      })
    ),
    subInvocations,
  });
}

function authEntry(
  authorizer: string | null,
  expirationLedger = 2000,
  root: xdr.SorobanAuthorizedInvocation = invocation()
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials:
      authorizer === null
        ? xdr.SorobanCredentials.sorobanCredentialsSourceAccount()
        : xdr.SorobanCredentials.sorobanCredentialsAddress(
            new xdr.SorobanAddressCredentials({
              address: Address.fromString(authorizer).toScAddress(),
              nonce: xdr.Int64.fromString("42"),
              signatureExpirationLedger: expirationLedger,
              signature: xdr.ScVal.scvVoid(),
            })
          ),
    rootInvocation: root,
  });
}

interface FixtureOptions {
  auth?: xdr.SorobanAuthorizationEntry[];
  extraOps?: xdr.Operation[];
  readOnly?: xdr.LedgerKey[];
  readWrite?: xdr.LedgerKey[];
  resourceFee?: string;
  baseFee?: string;
  withSorobanData?: boolean;
}

function fixtureXdr(options: FixtureOptions = {}): string {
  const builder = new TransactionBuilder(new Account(SOURCE, "5"), {
    fee: options.baseFee ?? "100",
    networkPassphrase: Networks.TESTNET,
  }).addOperation(
    Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeInvokeContract(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(CONTRACT_ID).toScAddress(),
          functionName: "transfer",
          args: [
            xdr.ScVal.scvAddress(Address.fromString(OTHER).toScAddress()),
            xdr.ScVal.scvSymbol("hello"),
          ],
        })
      ),
      auth: options.auth ?? [authEntry(SOURCE)],
    })
  );
  for (const op of options.extraOps ?? []) builder.addOperation(op);
  if (options.withSorobanData !== false) {
    builder.setSorobanData(
      new SorobanDataBuilder()
        .setFootprint(options.readOnly ?? [], options.readWrite ?? [])
        .setResourceFee(options.resourceFee ?? "250000")
        .build()
    );
  }
  return builder.setTimeout(30).build().toXdr();
}

const warningCodes = (xdrText: string, opts = {}) =>
  inspectSorobanTransaction(xdrText, opts).warnings.map((w) => w.code);

describe("inspectSorobanTransaction decoding", () => {
  it("decodes call, typed args, footprint, fees, and auth from fixture XDR", () => {
    const result = inspectSorobanTransaction(
      fixtureXdr({
        readOnly: [contractDataKey(CONTRACT_ID, xdr.ScVal.scvSymbol("balance"))],
        readWrite: [contractDataKey(CONTRACT_ID, xdr.ScVal.scvSymbol("counter"))],
      }),
      { currentLedger: 1000, now: new Date("2026-12-17T00:00:00Z") }
    );
    expect(result.canReview).toBe(true);
    expect(result.sourceAccount).toBe(SOURCE);
    expect(result.call?.contractId).toBe(CONTRACT_ID);
    expect(result.call?.functionName).toBe("transfer");
    expect(result.call?.args).toEqual([
      { typeLabel: "address", display: OTHER },
      { typeLabel: "symbol", display: "hello" },
    ]);
    expect(result.footprint.map((f) => f.access)).toEqual(["read", "write"]);
    expect(result.footprint[0].label).toContain("Contract data");
    expect(result.fees?.resourceFeeStroops).toBe("250000");
    expect(result.fees?.totalFeeStroops).toBe("250100");
    expect(result.fees?.inclusionFeeStroops).toBe("100");
    expect(result.authEntries).toHaveLength(1);
    expect(result.authEntries[0].authorizer).toBe(SOURCE);
    expect(result.authEntries[0].nonce).toBe("42");
    expect(result.authEntries[0].signatureExpirationLedger).toBe(2000);
    expect(result.authEntries[0].ledgersUntilExpiry).toBe(1000);
    expect(result.authEntries[0].estimatedExpiryAt).toBe("2026-12-17T01:23:20.000Z");
    expect(result.warnings).toEqual([]);
  });

  it("decodes exotic ScVal footprint keys without throwing", () => {
    const exotic = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("nested"), xdr.ScVal.scvU32(3)]),
        val: xdr.ScVal.scvBytes(Buffer.from([0xde, 0xad])),
      }),
    ]);
    const result = inspectSorobanTransaction(
      fixtureXdr({ readWrite: [contractDataKey(CONTRACT_ID, exotic)] })
    );
    expect(result.canReview).toBe(true);
    expect(result.footprint[0].detail).toContain("nested");
  });

  it("unwraps a fee-bump envelope and reports both payers", () => {
    const inner = fixtureXdr();
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)),
      "500000",
      new Transaction(inner, Networks.TESTNET),
      Networks.TESTNET
    );
    const result = inspectSorobanTransaction(feeBump.toXdr());
    expect(result.canReview).toBe(true);
    expect(result.sourceAccount).toBe(SOURCE);
    expect(result.feeBumpSourceAccount).toBe(
      Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey()
    );
    expect(result.fees?.feeBumpFeeStroops).toBeDefined();
    expect(result.call?.functionName).toBe("transfer");
  });

  it("renders nested sub-invocations recursively with a depth bound", () => {
    let deep = invocation("leaf");
    for (let i = 0; i < 8; i++) deep = invocation(`level${i}`, [deep]);
    const result = inspectSorobanTransaction(
      fixtureXdr({ auth: [authEntry(SOURCE, 2000, deep)] })
    );
    expect(result.canReview).toBe(true);
    expect(result.warnings.map((w) => w.code)).toContain("auth-invocation-truncated");
    let node = result.authEntries[0].rootInvocation;
    let depth = 0;
    while (node.subInvocations.length > 0) {
      node = node.subInvocations[0];
      depth += 1;
    }
    expect(depth).toBeLessThanOrEqual(5);
    expect(node.truncated).toBe(true);
  });
});

describe("inspectSorobanTransaction risk rules", () => {
  it("auth for a different account warns; same account does not", () => {
    expect(
      warningCodes(fixtureXdr({ auth: [authEntry(OTHER)] }), {
        currentLedger: 1000,
      })
    ).toContain("auth-different-account");
    expect(
      warningCodes(fixtureXdr({ auth: [authEntry(SOURCE)] }), {
        currentLedger: 1000,
      })
    ).not.toContain("auth-different-account");
    // Source-account credentials never warn.
    expect(
      warningCodes(fixtureXdr({ auth: [authEntry(null)] }), {
        currentLedger: 1000,
      })
    ).toEqual([]);
  });

  it("expired and near-expiry auth warn; comfortable expiry does not", () => {
    expect(
      warningCodes(fixtureXdr({ auth: [authEntry(SOURCE, 900)] }), {
        currentLedger: 1000,
      })
    ).toContain("auth-expired");
    expect(
      warningCodes(fixtureXdr({ auth: [authEntry(SOURCE, 1050)] }), {
        currentLedger: 1000,
      })
    ).toContain("auth-near-expiry");
    expect(
      warningCodes(fixtureXdr({ auth: [authEntry(SOURCE, 5000)] }), {
        currentLedger: 1000,
      })
    ).toEqual([]);
  });

  it("write footprint touching a user asset contract warns; reads do not", () => {
    const key = contractDataKey(ASSET_CONTRACT_ID, xdr.ScVal.scvSymbol("balance"));
    expect(
      warningCodes(fixtureXdr({ readWrite: [key] }), {
        userAssetContractIds: [ASSET_CONTRACT_ID],
      })
    ).toContain("write-footprint-user-asset");
    expect(
      warningCodes(fixtureXdr({ readOnly: [key] }), {
        userAssetContractIds: [ASSET_CONTRACT_ID],
      })
    ).not.toContain("write-footprint-user-asset");
    expect(
      warningCodes(fixtureXdr({ readWrite: [key] }), {
        userAssetContractIds: [CONTRACT_ID],
      })
    ).not.toContain("write-footprint-user-asset");
  });

  it("fee above the configurable threshold warns; below does not", () => {
    const pricey = fixtureXdr({ resourceFee: "20000000" });
    expect(warningCodes(pricey)).toContain("fee-above-threshold");
    expect(
      warningCodes(pricey, { feeWarningThresholdStroops: 100_000_000n })
    ).not.toContain("fee-above-threshold");
    expect(warningCodes(fixtureXdr())).not.toContain("fee-above-threshold");
  });
});

describe("inspectSorobanTransaction cannot-review states", () => {
  it("garbage, empty, and non-Soroban input cannot be reviewed", () => {
    for (const input of ["", "not-xdr!!!", "AAAA"]) {
      const result = inspectSorobanTransaction(input);
      expect(result.canReview).toBe(false);
      expect(result.cannotReviewReason).toBeTruthy();
    }
    const payment = new TransactionBuilder(new Account(SOURCE, "5"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: OTHER,
          asset: Asset.native(),
          amount: "1",
        })
      )
      .setTimeout(30)
      .build()
      .toXdr();
    expect(inspectSorobanTransaction(payment).canReview).toBe(false);
  });

  it("invocation without Soroban data cannot be reviewed", () => {
    const result = inspectSorobanTransaction(fixtureXdr({ withSorobanData: false }));
    expect(result.canReview).toBe(false);
    expect(result.cannotReviewReason).toContain("no Soroban transaction data");
  });
});

describe("SorobanTxPreview component", () => {
  it("renders sections, warnings, and raw XDR for a decodable envelope", () => {
    const html = renderToStaticMarkup(
      createElement(
        WalletProvider,
        null,
        createElement(SorobanTxPreview, {
          initialXdr: fixtureXdr({ auth: [authEntry(OTHER)] }),
          currentLedger: 1000,
        })
      )
    );
    expect(html).toContain("transfer");
    expect(html).toContain("Authorisations (1)");
    expect(html).toContain("Footprint (0)");
    expect(html).toContain("Fees");
    expect(html).toContain("Authorisation from a different account");
    expect(html).toContain("Raw XDR");
    expect(html).not.toContain("Approve");
    expect(html).not.toContain(">Sign<");
  });

  it("renders the cannot-fully-decode state with no approve affordance", () => {
    const html = renderToStaticMarkup(
      createElement(
        WalletProvider,
        null,
        createElement(SorobanTxPreview, { initialXdr: "garbage" })
      )
    );
    expect(html).toContain("Cannot fully decode");
    expect(html).toContain("no approve action");
  });
});

describe("mixed transactions and delegates (#69 review)", () => {
  it("decodes classic operations alongside the invocation and warns", () => {
    const result = inspectSorobanTransaction(
      fixtureXdr({
        extraOps: [
          Operation.payment({
            destination: OTHER,
            asset: Asset.native(),
            amount: "12.5",
          }),
          Operation.changeTrust({
            asset: new Asset("USD", OTHER),
            limit: "100",
          }),
          Operation.accountMerge({ destination: OTHER }),
        ],
      })
    );
    expect(result.canReview).toBe(true);
    expect(result.otherOperations.map((op) => op.type)).toEqual([
      "payment",
      "changeTrust",
      "accountMerge",
    ]);
    expect(result.otherOperations[0].summary).toContain("Pay 12.5 XLM");
    expect(result.otherOperations[0].summary).toContain(OTHER.slice(0, 8));
    expect(result.otherOperations[1].summary).toContain("USD");
    expect(result.otherOperations[2].summary).toContain("Merge this account");
    expect(result.warnings.map((w) => w.code)).toContain("mixed-operations");
    const mixed = result.warnings.find((w) => w.code === "mixed-operations");
    expect(mixed?.detail).toContain("Pay 12.5 XLM");
  });

  it("pure invocation has no other operations and no mixed warning", () => {
    const result = inspectSorobanTransaction(fixtureXdr());
    expect(result.otherOperations).toEqual([]);
    expect(result.warnings.map((w) => w.code)).not.toContain("mixed-operations");
  });

  it("preview UI shows the other operations section", () => {
    const html = renderToStaticMarkup(
      createElement(
        WalletProvider,
        null,
        createElement(SorobanTxPreview, {
          initialXdr: fixtureXdr({
            extraOps: [
              Operation.payment({
                destination: OTHER,
                asset: Asset.native(),
                amount: "3",
              }),
            ],
          }),
        })
      )
    );
    expect(html).toContain("Other operations in this transaction (1)");
    expect(html).toContain("Pay 3 XLM");
    expect(html).toContain("Mixed transaction");
  });

  function delegateEntry(): xdr.SorobanAuthorizationEntry {
    const delegate = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
    const nested = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 10)).publicKey();
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddressWithDelegates(
        new xdr.SorobanAddressCredentialsWithDelegates({
          addressCredentials: new xdr.SorobanAddressCredentials({
            address: Address.fromString(SOURCE).toScAddress(),
            nonce: xdr.Int64.fromString("7"),
            signatureExpirationLedger: 2000,
            signature: xdr.ScVal.scvVoid(),
          }),
          delegates: [
            new xdr.SorobanDelegateSignature({
              address: Address.fromString(delegate).toScAddress(),
              signature: xdr.ScVal.scvVoid(),
              nestedDelegates: [
                new xdr.SorobanDelegateSignature({
                  address: Address.fromString(nested).toScAddress(),
                  signature: xdr.ScVal.scvVoid(),
                  nestedDelegates: [],
                }),
              ],
            }),
          ],
        })
      ),
      rootInvocation: invocation(),
    });
  }

  it("shows delegates (incl. nested) and raises a danger warning", () => {
    const delegate = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
    const nested = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 10)).publicKey();
    const result = inspectSorobanTransaction(fixtureXdr({ auth: [delegateEntry()] }), {
      currentLedger: 1000,
    });
    expect(result.canReview).toBe(true);
    expect(result.authEntries[0].delegates).toHaveLength(1);
    expect(result.authEntries[0].delegates[0].address).toBe(delegate);
    expect(result.authEntries[0].delegates[0].nestedDelegates[0].address).toBe(nested);
    const warning = result.warnings.find((w) => w.code === "auth-delegates");
    expect(warning?.severity).toBe("danger");
    expect(warning?.detail).toContain(delegate.slice(0, 8));
    expect(warning?.detail).toContain(nested.slice(0, 8));
  });

  it("preview UI lists delegate authorisers", () => {
    const delegate = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
    const html = renderToStaticMarkup(
      createElement(
        WalletProvider,
        null,
        createElement(SorobanTxPreview, {
          initialXdr: fixtureXdr({ auth: [delegateEntry()] }),
          currentLedger: 1000,
        })
      )
    );
    expect(html).toContain("Delegate authorisers");
    expect(html).toContain(delegate);
  });

  it("plain address credentials have no delegates and no delegate warning", () => {
    const result = inspectSorobanTransaction(fixtureXdr(), {
      currentLedger: 1000,
    });
    expect(result.authEntries[0].delegates).toEqual([]);
    expect(result.warnings.map((w) => w.code)).not.toContain("auth-delegates");
  });
});
