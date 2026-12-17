import { Address, StrKey, xdr } from "@stellar/stellar-sdk";

import { stroopsToAmount } from "../stellar/validation";
import { decodeScVal } from "./args";
import { describeLedgerKey, type FootprintEntry } from "./rpc";

/**
 * Read-only inspection of a pasted Soroban transaction envelope (issue #69).
 *
 * Blind signing is the core Soroban wallet risk, so this module decodes an
 * `invokeHostFunction` envelope from raw XDR — host function, typed args,
 * footprint, resource fees, and every authorization entry — and labels the
 * risks a reviewer must see before any future signing surface could exist.
 *
 * It is purely local: no signing, no submission, no network calls, and it
 * never touches keystore/session/signing internals (maintainer-only). When
 * anything cannot be decoded the result is an explicit cannot-review state,
 * never a partial pass.
 */

/** Default total-fee warning threshold: 1 XLM, in stroops. */
export const DEFAULT_FEE_WARNING_THRESHOLD_STROOPS = 10_000_000n;

/** Auth entries expiring within this many ledgers are flagged near-expiry. */
export const DEFAULT_NEAR_EXPIRY_LEDGERS = 100;

/** Sub-invocations are rendered recursively up to this depth. */
export const MAX_AUTH_INVOCATION_DEPTH = 5;

/** Approximate seconds per ledger, for wall-clock expiry estimates only. */
const SECONDS_PER_LEDGER = 5;

export interface InspectOptions {
  /** Account that would sign; defaults to the transaction source. */
  signerAddress?: string;
  /** Latest known ledger, enabling expired/near-expiry auth checks. */
  currentLedger?: number;
  /** "Now" for wall-clock expiry estimates; defaults to the real clock. */
  now?: Date;
  /** Total fee (stroops) above which a warning is raised. */
  feeWarningThresholdStroops?: bigint;
  /** Contract ids of assets the user holds; write footprint hits warn. */
  userAssetContractIds?: string[];
  /** Ledgers-from-now window treated as near-expiry. */
  nearExpiryLedgers?: number;
}

export interface InspectedArg {
  typeLabel: string;
  display: string;
}

export interface InspectedCall {
  hostFunctionType: string;
  contractId?: string;
  functionName?: string;
  args: InspectedArg[];
  /** Plain-language one-liner, e.g. `transfer(5)` on a contract. */
  summary: string;
}

export interface InspectedInvocation {
  contractId?: string;
  functionName?: string;
  args: InspectedArg[];
  subInvocations: InspectedInvocation[];
  /** True when deeper sub-invocations were cut off at the depth bound. */
  truncated: boolean;
}

export interface InspectedAuthEntry {
  kind: "source-account" | "address";
  /** Who authorises; the source account for source-account credentials. */
  authorizer: string;
  nonce?: string;
  signatureExpirationLedger?: number;
  /** Ledgers until expiry relative to `currentLedger`, when known. */
  ledgersUntilExpiry?: number;
  /** Estimated wall-clock expiry (ledger expiry is authoritative). */
  estimatedExpiryAt?: string;
  rootInvocation: InspectedInvocation;
  explanation: string;
}

export interface InspectedFootprintEntry extends FootprintEntry {
  access: "read" | "write";
  contractId?: string;
}

export interface InspectedFees {
  /** Total fee on the (inner) transaction envelope, stroops. */
  totalFeeStroops: string;
  totalFeeXlm: string;
  /** Soroban resource fee from SorobanTransactionData, stroops. */
  resourceFeeStroops: string;
  resourceFeeXlm: string;
  /** Inclusion (classic) portion: total minus resource fee, floored at 0. */
  inclusionFeeStroops: string;
  instructions: number;
  diskReadBytes: number;
  writeBytes: number;
  /** Fee-bump outer fee, when the envelope is fee-bumped. */
  feeBumpFeeStroops?: string;
}

export type InspectionWarningCode =
  | "auth-different-account"
  | "auth-expired"
  | "auth-near-expiry"
  | "write-footprint-user-asset"
  | "fee-above-threshold"
  | "unknown-host-function"
  | "auth-invocation-truncated";

export interface InspectionWarning {
  code: InspectionWarningCode;
  severity: "warning" | "danger";
  title: string;
  detail: string;
}

export interface SorobanInspection {
  /** False means "cannot fully decode" — no approve affordance may show. */
  canReview: boolean;
  /** Why review is blocked, when `canReview` is false. */
  cannotReviewReason?: string;
  sourceAccount?: string;
  feeBumpSourceAccount?: string;
  call?: InspectedCall;
  authEntries: InspectedAuthEntry[];
  footprint: InspectedFootprintEntry[];
  fees?: InspectedFees;
  warnings: InspectionWarning[];
}

function cannotReview(reason: string): SorobanInspection {
  return {
    canReview: false,
    cannotReviewReason: reason,
    authEntries: [],
    footprint: [],
    warnings: [],
  };
}

function decodeMuxedAccount(account: xdr.MuxedAccount): string | undefined {
  try {
    if (account.type === "keyTypeEd25519") {
      return StrKey.encodeEd25519PublicKey(account.ed25519.toBytes());
    }
    if (account.type === "keyTypeMuxedEd25519") {
      return StrKey.encodeEd25519PublicKey(account.value.ed25519.toBytes());
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function decodeArgs(args: xdr.ScVal[]): InspectedArg[] {
  return args.map((arg) => decodeScVal(arg));
}

function decodeInvocation(
  invocation: xdr.SorobanAuthorizedInvocation,
  depth: number
): InspectedInvocation {
  const fn = invocation.function;
  const base: InspectedInvocation = {
    args: [],
    subInvocations: [],
    truncated: false,
  };
  if (fn.type === "sorobanAuthorizedFunctionTypeContractFn") {
    base.contractId = Address.fromScAddress(fn.value.contractAddress).toString();
    base.functionName = String(fn.value.functionName);
    base.args = decodeArgs(fn.value.args);
  } else if (
    fn.type === "sorobanAuthorizedFunctionTypeCreateContractHostFn" ||
    fn.type === "sorobanAuthorizedFunctionTypeCreateContractV2HostFn"
  ) {
    base.functionName = "(create contract)";
  }
  if (depth >= MAX_AUTH_INVOCATION_DEPTH) {
    base.truncated = invocation.subInvocations.length > 0;
    return base;
  }
  base.subInvocations = invocation.subInvocations.map((sub) =>
    decodeInvocation(sub, depth + 1)
  );
  return base;
}

function invocationTruncated(invocation: InspectedInvocation): boolean {
  return invocation.truncated || invocation.subInvocations.some(invocationTruncated);
}

function shortAddress(address: string): string {
  return address.length > 14 ? `${address.slice(0, 8)}…${address.slice(-4)}` : address;
}

/**
 * Inspect a base64 transaction envelope containing a Soroban invocation.
 * Never throws and never performs I/O: undecodable input returns
 * `canReview: false` with the reason.
 */
export function inspectSorobanTransaction(
  envelopeXdr: string,
  options: InspectOptions = {}
): SorobanInspection {
  const trimmed = envelopeXdr.trim();
  if (!trimmed) return cannotReview("Paste a transaction envelope XDR to inspect it.");

  let envelope: xdr.TransactionEnvelope;
  try {
    envelope = xdr.TransactionEnvelope.fromXdr(trimmed, "base64");
  } catch {
    return cannotReview(
      "This is not a decodable Stellar transaction envelope. Nyx cannot review what it cannot decode, so nothing here can be approved."
    );
  }

  let feeBumpSourceAccount: string | undefined;
  let feeBumpFeeStroops: string | undefined;
  let tx: xdr.Transaction;
  try {
    if (envelope.type === "envelopeTypeTxFeeBump") {
      const feeBump = envelope.value.tx;
      feeBumpSourceAccount = decodeMuxedAccount(feeBump.feeSource);
      feeBumpFeeStroops = feeBump.fee.toString();
      const inner = feeBump.innerTx;
      if (inner.type !== "envelopeTypeTx") {
        return cannotReview(
          "The fee-bump envelope wraps an inner transaction Nyx cannot decode."
        );
      }
      tx = inner.value.tx;
    } else if (envelope.type === "envelopeTypeTx") {
      tx = envelope.v1.tx;
    } else if (envelope.type === "envelopeTypeTxV0") {
      return cannotReview(
        "This is a legacy (v0) envelope, which cannot carry a Soroban invocation. Nyx cannot review it as a Soroban call."
      );
    } else {
      return cannotReview("Unknown envelope type. Nyx cannot review this transaction.");
    }
  } catch {
    return cannotReview(
      "The envelope structure could not be decoded. Nyx cannot review this transaction."
    );
  }

  const sourceAccount = decodeMuxedAccount(tx.sourceAccount);
  const signer = options.signerAddress ?? sourceAccount;

  const invokeOps = tx.operations.filter((op) => op.body.type === "invokeHostFunction");
  if (invokeOps.length === 0) {
    return {
      ...cannotReview(
        "This transaction contains no Soroban invocation (invokeHostFunction operation), so there is no contract call to review here."
      ),
      sourceAccount,
      feeBumpSourceAccount,
    };
  }
  if (invokeOps.length > 1) {
    return {
      ...cannotReview(
        "This transaction contains more than one Soroban invocation. Nyx will not partially review it."
      ),
      sourceAccount,
      feeBumpSourceAccount,
    };
  }

  const warnings: InspectionWarning[] = [];
  const opBody = invokeOps[0].body;
  if (opBody.type !== "invokeHostFunction") {
    return cannotReview("The invocation operation could not be decoded.");
  }
  const hostFunction = opBody.value.hostFunction;

  let call: InspectedCall;
  let unknownHostFunction = false;
  try {
    switch (hostFunction.type) {
      case "hostFunctionTypeInvokeContract": {
        const args = hostFunction.value;
        const contractId = Address.fromScAddress(args.contractAddress).toString();
        const functionName = String(args.functionName);
        const decoded = decodeArgs(args.args);
        call = {
          hostFunctionType: hostFunction.type,
          contractId,
          functionName,
          args: decoded,
          summary: `${functionName}(${decoded.map((a) => a.display).join(", ")}) on ${shortAddress(contractId)}`,
        };
        break;
      }
      case "hostFunctionTypeCreateContract":
      case "hostFunctionTypeCreateContractV2":
        call = {
          hostFunctionType: hostFunction.type,
          args: [],
          summary: "Create (deploy) a new contract instance",
        };
        break;
      case "hostFunctionTypeUploadContractWasm":
        call = {
          hostFunctionType: hostFunction.type,
          args: [],
          summary: `Upload contract Wasm (${hostFunction.value.length} bytes)`,
        };
        break;
      default: {
        unknownHostFunction = true;
        const unknownType = (hostFunction as { type: string }).type;
        call = {
          hostFunctionType: unknownType,
          args: [],
          summary: `Unknown host function (${unknownType})`,
        };
        break;
      }
    }
  } catch {
    return {
      ...cannotReview(
        "The host function could not be fully decoded. Nyx cannot review this transaction."
      ),
      sourceAccount,
      feeBumpSourceAccount,
    };
  }

  if (unknownHostFunction) {
    warnings.push({
      code: "unknown-host-function",
      severity: "danger",
      title: "Unknown host function",
      detail:
        "Nyx does not recognise this host function type, so it cannot explain what signing would do. Treat this as unreviewable.",
    });
  }

  // Footprint + resource fees come from SorobanTransactionData in tx ext.
  let footprint: InspectedFootprintEntry[] = [];
  let fees: InspectedFees | undefined;
  const ext = tx.ext;
  if (ext.type !== "sorobanData") {
    return {
      canReview: false,
      cannotReviewReason:
        "This invocation carries no Soroban transaction data (footprint/resource fees), so its effects and cost cannot be reviewed. It would also be rejected by the network as-is.",
      sourceAccount,
      feeBumpSourceAccount,
      call,
      authEntries: [],
      footprint: [],
      warnings,
    };
  }
  try {
    const data = ext.value;
    const describe = (
      key: xdr.LedgerKey,
      access: "read" | "write"
    ): InspectedFootprintEntry => {
      const entry = describeLedgerKey(key);
      let contractId: string | undefined;
      if (key.type === "contractData") {
        try {
          contractId = Address.fromScAddress(key.value.contract).toString();
        } catch {
          contractId = undefined;
        }
      }
      return { ...entry, access, contractId };
    };
    footprint = [
      ...data.resources.footprint.readOnly.map((k) => describe(k, "read")),
      ...data.resources.footprint.readWrite.map((k) => describe(k, "write")),
    ];

    const totalFee = BigInt(tx.fee.toString());
    const resourceFee = BigInt(data.resourceFee.toString());
    const inclusionFee = totalFee > resourceFee ? totalFee - resourceFee : 0n;
    fees = {
      totalFeeStroops: totalFee.toString(),
      totalFeeXlm: stroopsToAmount(totalFee),
      resourceFeeStroops: resourceFee.toString(),
      resourceFeeXlm: stroopsToAmount(resourceFee),
      inclusionFeeStroops: inclusionFee.toString(),
      instructions: data.resources.instructions,
      diskReadBytes: data.resources.diskReadBytes,
      writeBytes: data.resources.writeBytes,
      feeBumpFeeStroops,
    };

    const threshold =
      options.feeWarningThresholdStroops ?? DEFAULT_FEE_WARNING_THRESHOLD_STROOPS;
    if (totalFee > threshold) {
      warnings.push({
        code: "fee-above-threshold",
        severity: "warning",
        title: "Unusually high fee",
        detail: `The total fee is ${fees.totalFeeXlm} XLM, above the ${stroopsToAmount(threshold)} XLM warning threshold. Check the resource fee breakdown before approving anything like this.`,
      });
    }
  } catch {
    return {
      ...cannotReview(
        "The Soroban transaction data (footprint/fees) could not be decoded. Nyx cannot review this transaction."
      ),
      sourceAccount,
      feeBumpSourceAccount,
      call,
      warnings,
    };
  }

  const userAssets = new Set(options.userAssetContractIds ?? []);
  const writeHits = footprint.filter(
    (entry) =>
      entry.access === "write" &&
      entry.contractId !== undefined &&
      userAssets.has(entry.contractId)
  );
  if (writeHits.length > 0) {
    warnings.push({
      code: "write-footprint-user-asset",
      severity: "warning",
      title: "Writes to an asset contract you hold",
      detail: `The write footprint touches ${writeHits
        .map((h) => shortAddress(h.contractId ?? ""))
        .join(
          ", "
        )}, which is an asset contract in your wallet. This call can change your balance of that asset.`,
    });
  }

  // Authorization entries: who authorises what, nonce, expiry.
  const authEntries: InspectedAuthEntry[] = [];
  const nearExpiry = options.nearExpiryLedgers ?? DEFAULT_NEAR_EXPIRY_LEDGERS;
  try {
    for (const entry of opBody.value.auth) {
      const rootInvocation = decodeInvocation(entry.rootInvocation, 0);
      const callLabel = rootInvocation.functionName
        ? `“${rootInvocation.functionName}”${
            rootInvocation.contractId
              ? ` on ${shortAddress(rootInvocation.contractId)}`
              : ""
          }`
        : "this call";

      if (invocationTruncated(rootInvocation)) {
        warnings.push({
          code: "auth-invocation-truncated",
          severity: "warning",
          title: "Deeply nested authorisation",
          detail: `An authorisation entry nests sub-invocations deeper than ${MAX_AUTH_INVOCATION_DEPTH} levels; deeper calls are not shown. Review the raw XDR before trusting it.`,
        });
      }

      if (entry.credentials.type === "sorobanCredentialsSourceAccount") {
        authEntries.push({
          kind: "source-account",
          authorizer: sourceAccount ?? "(transaction source)",
          rootInvocation,
          explanation: `Covered by the transaction source account, so no separate authorisation signature is needed for ${callLabel}.`,
        });
        continue;
      }

      const credentials =
        entry.credentials.type === "sorobanCredentialsAddressWithDelegates"
          ? entry.credentials.value.addressCredentials
          : entry.credentials.value;
      const authorizer = Address.fromScAddress(credentials.address).toString();
      const expiryLedger = credentials.signatureExpirationLedger;
      const ledgersUntilExpiry =
        options.currentLedger !== undefined
          ? expiryLedger - options.currentLedger
          : undefined;
      const estimatedExpiryAt =
        ledgersUntilExpiry !== undefined
          ? new Date(
              (options.now ?? new Date()).getTime() +
                ledgersUntilExpiry * SECONDS_PER_LEDGER * 1000
            ).toISOString()
          : undefined;

      authEntries.push({
        kind: "address",
        authorizer,
        nonce: credentials.nonce.toString(),
        signatureExpirationLedger: expiryLedger,
        ledgersUntilExpiry,
        estimatedExpiryAt,
        rootInvocation,
        explanation: `${shortAddress(authorizer)} must authorise ${callLabel} (nonce ${credentials.nonce.toString()}, signature expires at ledger ${expiryLedger}).`,
      });

      if (signer && authorizer !== signer) {
        warnings.push({
          code: "auth-different-account",
          severity: "danger",
          title: "Authorisation from a different account",
          detail: `An authorisation entry is for ${shortAddress(authorizer)}, not the signing account ${shortAddress(signer)}. Signing this would rely on (or impersonate the intent of) another account's authorisation.`,
        });
      }
      if (ledgersUntilExpiry !== undefined && ledgersUntilExpiry < 0) {
        warnings.push({
          code: "auth-expired",
          severity: "danger",
          title: "Authorisation already expired",
          detail: `An authorisation entry expired at ledger ${expiryLedger} (current ledger ${options.currentLedger}). The network would reject it; do not sign a refreshed copy without re-reviewing.`,
        });
      } else if (ledgersUntilExpiry !== undefined && ledgersUntilExpiry <= nearExpiry) {
        warnings.push({
          code: "auth-near-expiry",
          severity: "warning",
          title: "Authorisation expires soon",
          detail: `An authorisation entry expires at ledger ${expiryLedger}, about ${ledgersUntilExpiry} ledgers (~${ledgersUntilExpiry * SECONDS_PER_LEDGER}s) from now. Ledger expiry is authoritative; the wall-clock estimate is approximate.`,
        });
      }
    }
  } catch {
    return {
      ...cannotReview(
        "An authorisation entry could not be fully decoded. Nyx cannot review this transaction."
      ),
      sourceAccount,
      feeBumpSourceAccount,
      call,
      footprint,
      fees,
      warnings,
    };
  }

  return {
    canReview: !unknownHostFunction,
    cannotReviewReason: unknownHostFunction
      ? "Unknown host function type — Nyx cannot explain what this would do, so it cannot be reviewed or approved here."
      : undefined,
    sourceAccount,
    feeBumpSourceAccount,
    call,
    authEntries,
    footprint,
    fees,
    warnings,
  };
}
