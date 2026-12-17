import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  rpc,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

import { redactSensitive } from "../errors";
import { stellarConfig } from "../stellar/config";
import { withTimeout } from "../stellar/client";
import {
  isValidAddress,
  isValidContractId,
  stroopsToAmount,
} from "../stellar/validation";
import {
  decodeScVal,
  encodeArgs,
  isValidFunctionName,
  type ContractArgInput,
} from "./args";

/**
 * Read-only Soroban RPC access for contract-call simulation.
 *
 * This module deliberately exposes exactly one network operation —
 * simulation — plus the account/footprint reads it needs. There is no
 * signing and no submission path here or in the UI that uses it: the
 * transaction is built unsigned, in memory, only so the RPC server can
 * simulate it.
 *
 * Endpoint note (maintainer decision): network config is maintainer-only,
 * so this does not add an env var or touch `lib/stellar/config.ts`. It uses
 * the public testnet RPC endpoint when Nyx is configured for testnet, and
 * refuses on mainnet until a maintainer picks a mainnet endpoint.
 */

const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";

/** The Soroban RPC endpoint for the configured network. */
export function sorobanRpcUrl(): string {
  if (stellarConfig.name !== "testnet") {
    throw new Error(
      "Contract simulation is only available on testnet for now. " +
        "A maintainer needs to choose a mainnet RPC endpoint first."
    );
  }
  return TESTNET_RPC_URL;
}

/**
 * The slice of the RPC client simulation needs. Tests inject a fixture
 * implementation; production uses {@link defaultSimulationClient}.
 */
export interface SimulationRpcClient {
  getAccount(address: string): Promise<Account>;
  simulateTransaction(tx: Transaction): Promise<rpc.Api.SimulateTransactionResponse>;
  getLedgerEntries(...keys: xdr.LedgerKey[]): Promise<rpc.Api.GetLedgerEntriesResponse>;
}

/** Production client: the SDK RPC server, under the app-wide timeout. */
export function defaultSimulationClient(): SimulationRpcClient {
  const server = new rpc.Server(sorobanRpcUrl());
  return {
    getAccount: (address) => withTimeout(server.getAccount(address)),
    simulateTransaction: (tx) => withTimeout(server.simulateTransaction(tx)),
    getLedgerEntries: (...keys) => withTimeout(server.getLedgerEntries(...keys)),
  };
}

export interface SimulateParams {
  /** Connected account (G-address) used as the simulation source. */
  source: string;
  contractId: string;
  functionName: string;
  args: ContractArgInput[];
}

/** One footprint entry, in plain language. */
export interface FootprintEntry {
  kind: string;
  label: string;
  detail: string;
  /** Ledger at which this entry expires, when the RPC reported one. */
  liveUntilLedgerSeq?: number;
  /** Ledgers remaining before expiry, relative to the simulation ledger. */
  ledgersRemaining?: number;
}

/** One authorization requirement the simulated call would have. */
export interface AuthRequirement {
  kind: "source-account" | "address";
  /** Authorizing address, for address credentials. */
  address?: string;
  contractId?: string;
  functionName?: string;
  subInvocations: number;
  signatureExpirationLedger?: number;
  /** True when someone other than the connected account must authorize. */
  needsOtherAccount: boolean;
  explanation: string;
}

/** Everything the preview renders, decoded from a simulation response. */
export interface SimulationPreview {
  latestLedger: number;
  result: { typeLabel: string; display: string } | null;
  footprint: { readOnly: FootprintEntry[]; readWrite: FootprintEntry[] };
  /** Resource fee in stroops, as reported by the RPC server. */
  resourceFeeStroops: string;
  /** The same fee in XLM, for display. */
  resourceFeeXlm: string;
  auth: AuthRequirement[];
  /** True when archived entries must be restored before any future submit. */
  restoreNeeded: boolean;
  warnings: string[];
}

/** Thrown when simulation cannot run or the contract call would fail. */
export class SimulationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SimulationError";
  }
}

function validateParams(params: SimulateParams): void {
  if (!isValidAddress(params.source)) {
    throw new SimulationError("Connect (unlock) an account before simulating.");
  }
  if (!isValidContractId(params.contractId)) {
    throw new SimulationError(
      "Enter a valid contract id (starts with C, 56 characters, checksum included)."
    );
  }
  if (!isValidFunctionName(params.functionName)) {
    throw new SimulationError("Function names are 1–32 letters, digits, or underscores.");
  }
}

/**
 * Build the unsigned invocation transaction that gets simulated. It is never
 * signed and never submitted; it exists only as simulation input.
 */
export function buildSimulationTransaction(
  params: SimulateParams & { sequence: string }
): Transaction {
  validateParams(params);
  const contract = new Contract(params.contractId.trim());
  return new TransactionBuilder(new Account(params.source, params.sequence), {
    fee: BASE_FEE,
    networkPassphrase: stellarConfig.networkPassphrase,
  })
    .addOperation(contract.call(params.functionName.trim(), ...encodeArgs(params.args)))
    .setTimeout(30)
    .build();
}

function shortAddress(address: string): string {
  return address.length > 14 ? `${address.slice(0, 8)}…${address.slice(-4)}` : address;
}

/** Decode one footprint ledger key into plain language. Never throws. */
export function describeLedgerKey(key: xdr.LedgerKey): FootprintEntry {
  try {
    switch (key.type) {
      case "contractData": {
        const data = key.value;
        const contractId = Address.fromScAddress(data.contract).toString();
        const decoded = decodeScVal(data.key);
        return {
          kind: "contract-data",
          label: `Contract data (${data.durability.name})`,
          detail: `${shortAddress(contractId)} · key ${decoded.display} (${decoded.typeLabel})`,
        };
      }
      case "contractCode": {
        const hash = Array.from(key.value.hash.toBytes(), (b) =>
          b.toString(16).padStart(2, "0")
        ).join("");
        return {
          kind: "contract-code",
          label: "Contract code",
          detail: `Wasm hash ${hash.slice(0, 16)}…`,
        };
      }
      case "account": {
        const accountId = StrKey.encodeEd25519PublicKey(
          key.value.accountId.value.toBytes()
        );
        return {
          kind: "account",
          label: "Account",
          detail: shortAddress(accountId),
        };
      }
      case "trustline": {
        const accountId = StrKey.encodeEd25519PublicKey(
          key.value.accountId.value.toBytes()
        );
        return {
          kind: "trustline",
          label: "Trustline",
          detail: `held by ${shortAddress(accountId)}`,
        };
      }
      default:
        return {
          kind: key.type,
          label: key.type,
          detail: "Ledger entry touched by this call",
        };
    }
  } catch {
    return {
      kind: key.type,
      label: key.type,
      detail: "Ledger entry touched by this call",
    };
  }
}

function describeInvocation(invocation: xdr.SorobanAuthorizedInvocation): {
  contractId?: string;
  functionName?: string;
} {
  const fn = invocation.function;
  if (fn.type === "sorobanAuthorizedFunctionTypeContractFn") {
    return {
      contractId: Address.fromScAddress(fn.value.contractAddress).toString(),
      functionName: String(fn.value.functionName),
    };
  }
  return {};
}

/** Decode one authorization entry into plain language. Never throws. */
export function describeAuthEntry(
  entry: xdr.SorobanAuthorizationEntry,
  connectedAccount: string
): AuthRequirement {
  const { contractId, functionName } = describeInvocation(entry.rootInvocation);
  const subInvocations = entry.rootInvocation.subInvocations.length;
  const callLabel = functionName
    ? `“${functionName}”${contractId ? ` on ${shortAddress(contractId)}` : ""}`
    : "this call";

  if (entry.credentials.type === "sorobanCredentialsSourceAccount") {
    return {
      kind: "source-account",
      contractId,
      functionName,
      subInvocations,
      needsOtherAccount: false,
      explanation:
        `Covered by the transaction source account (${shortAddress(connectedAccount)}), ` +
        `so no separate authorization signature would be needed for ${callLabel}.`,
    };
  }

  const credentials =
    entry.credentials.type === "sorobanCredentialsAddressWithDelegates"
      ? entry.credentials.value.addressCredentials
      : entry.credentials.value;
  const address = Address.fromScAddress(credentials.address).toString();
  const needsOtherAccount = address !== connectedAccount;
  return {
    kind: "address",
    address,
    contractId,
    functionName,
    subInvocations,
    signatureExpirationLedger: credentials.signatureExpirationLedger,
    needsOtherAccount,
    explanation: needsOtherAccount
      ? `${shortAddress(address)} would have to authorize ${callLabel}. ` +
        "That is a different account from yours — Nyx cannot ask for or make " +
        "that signature, so this call could not proceed as-is."
      : `Your account (${shortAddress(address)}) would have to authorize ${callLabel} ` +
        "with a separate signature. Simulation does not sign anything.",
  };
}

/**
 * Decode a successful simulation response into the preview shape.
 * `ttlByKeyXdr` optionally maps footprint key XDR (base64) to the ledger at
 * which that entry expires, so the preview can show footprint TTL.
 */
export function decodeSimulation(
  response: rpc.Api.SimulateTransactionSuccessResponse,
  connectedAccount: string,
  ttlByKeyXdr: Map<string, number> = new Map()
): SimulationPreview {
  const data = response.transactionData.build();
  const footprint = data.resources.footprint;
  const describeWithTtl = (key: xdr.LedgerKey): FootprintEntry => {
    const entry = describeLedgerKey(key);
    const liveUntil = ttlByKeyXdr.get(key.toXdr("base64"));
    if (liveUntil !== undefined) {
      entry.liveUntilLedgerSeq = liveUntil;
      entry.ledgersRemaining = liveUntil - response.latestLedger;
    }
    return entry;
  };

  const restoreNeeded = rpc.Api.isSimulationRestore(response);
  const warnings: string[] = [];
  if (restoreNeeded) {
    warnings.push(
      "Some ledger entries this call touches are archived/expired. They would " +
        "have to be restored before this call could ever be submitted; the " +
        "preview below assumes they are present."
    );
  }
  const expiringSoon = [...footprint.readOnly, ...footprint.readWrite]
    .map((key) => ttlByKeyXdr.get(key.toXdr("base64")))
    .filter(
      (liveUntil): liveUntil is number =>
        liveUntil !== undefined && liveUntil - response.latestLedger < 100
    );
  if (expiringSoon.length > 0) {
    warnings.push(
      "Part of this footprint expires within about 100 ledgers. A footprint " +
        "from this simulation would go stale quickly."
    );
  }

  return {
    latestLedger: response.latestLedger,
    result: response.result ? decodeScVal(response.result.retval) : null,
    footprint: {
      readOnly: footprint.readOnly.map(describeWithTtl),
      readWrite: footprint.readWrite.map(describeWithTtl),
    },
    resourceFeeStroops: response.minResourceFee,
    resourceFeeXlm: stroopsToAmount(BigInt(response.minResourceFee)),
    auth: (response.result?.auth ?? []).map((entry) =>
      describeAuthEntry(entry, connectedAccount)
    ),
    restoreNeeded,
    warnings,
  };
}

/** Plain-language, redacted rendering of an RPC/contract error string. */
function describeSimulationFailure(error: string): string {
  const cleaned = redactSensitive(error).trim();
  const capped = cleaned.length > 500 ? `${cleaned.slice(0, 499)}…` : cleaned;
  return `The contract call would fail: ${capped}`;
}

/**
 * Simulate a contract call read-only and decode the preview.
 *
 * Builds the invocation in memory from the connected account, asks the RPC
 * server to simulate it, and best-effort fetches footprint TTLs. Nothing is
 * signed and nothing is submitted.
 *
 * @throws {SimulationError} On invalid input, an unfunded/unreachable
 *   account, or a simulation that reports the call would fail.
 */
export async function simulateContractCall(
  params: SimulateParams,
  client: SimulationRpcClient = defaultSimulationClient()
): Promise<SimulationPreview> {
  validateParams(params);
  // Encode up front so argument errors surface before any network call.
  encodeArgs(params.args);

  let account: Account;
  try {
    account = await client.getAccount(params.source);
  } catch {
    throw new SimulationError(
      "Could not load your account from the Soroban RPC server. " +
        "It may not be funded on this network yet, or the server is unreachable."
    );
  }

  const tx = buildSimulationTransaction({
    ...params,
    sequence: account.sequenceNumber(),
  });

  let response: rpc.Api.SimulateTransactionResponse;
  try {
    response = await client.simulateTransaction(tx);
  } catch {
    throw new SimulationError(
      "The Soroban RPC server could not be reached. Check your connection and try again."
    );
  }

  if (rpc.Api.isSimulationError(response)) {
    throw new SimulationError(describeSimulationFailure(response.error));
  }

  // Footprint TTLs are a nice-to-have: a failed lookup must not fail the
  // whole preview, so this stays best-effort.
  const ttlByKeyXdr = new Map<string, number>();
  try {
    const data = response.transactionData.build();
    const keys = [
      ...data.resources.footprint.readOnly,
      ...data.resources.footprint.readWrite,
    ].slice(0, 200);
    if (keys.length > 0) {
      const entries = await client.getLedgerEntries(...keys);
      for (const entry of entries.entries ?? []) {
        if (entry.liveUntilLedgerSeq !== undefined) {
          ttlByKeyXdr.set(entry.key.toXdr("base64"), entry.liveUntilLedgerSeq);
        }
      }
    }
  } catch {
    // Preview still renders, just without expiry ledgers.
  }

  return decodeSimulation(response, params.source, ttlByKeyXdr);
}
