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

export interface InspectedDelegate {
  address: string;
  nestedDelegates: InspectedDelegate[];
  /** True when deeper nested delegates were cut off at the depth bound. */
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
  /** Delegate signers attached to address credentials (may be empty). */
  delegates: InspectedDelegate[];
}

export interface InspectedOtherOperation {
  /** Position in the transaction's operation list (0-based). */
  index: number;
  type: string;
  /** Operation source account, when it differs/is set explicitly. */
  sourceAccount?: string;
  summary: string;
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
  | "auth-invocation-truncated"
  | "mixed-operations"
  | "auth-delegates";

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
  /** Non-invocation operations in a mixed transaction, fully decoded. */
  otherOperations: InspectedOtherOperation[];
  authEntries: InspectedAuthEntry[];
  footprint: InspectedFootprintEntry[];
  fees?: InspectedFees;
  warnings: InspectionWarning[];
}

function cannotReview(reason: string): SorobanInspection {
  return {
    canReview: false,
    cannotReviewReason: reason,
    otherOperations: [],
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

function decodeDelegates(
  delegates: xdr.SorobanDelegateSignature[],
  depth: number
): InspectedDelegate[] {
  return delegates.map((delegate) => {
    const address = Address.fromScAddress(delegate.address).toString();
    if (depth >= MAX_AUTH_INVOCATION_DEPTH) {
      return {
        address,
        nestedDelegates: [],
        truncated: delegate.nestedDelegates.length > 0,
      };
    }
    return {
      address,
      nestedDelegates: decodeDelegates(delegate.nestedDelegates, depth + 1),
      truncated: false,
    };
  });
}

function delegatesTruncated(delegates: InspectedDelegate[]): boolean {
  return delegates.some((d) => d.truncated || delegatesTruncated(d.nestedDelegates));
}

function flattenDelegateAddresses(delegates: InspectedDelegate[]): string[] {
  return delegates.flatMap((d) => [
    d.address,
    ...flattenDelegateAddresses(d.nestedDelegates),
  ]);
}

/** Human label for an XDR asset (classic, trustline, or pool share). */
function describeAsset(asset: unknown): string {
  const a = asset as {
    type?: string;
    value?: {
      assetCode?: unknown;
      issuer?: { toString(): string };
      assetA?: unknown;
      assetB?: unknown;
    };
  };
  if (!a || typeof a !== "object") return "(unknown asset)";
  if (a.type === "assetTypeNative") return "XLM";
  if (a.type === "assetTypePoolShare") {
    return `liquidity-pool shares (${describeAsset(a.value?.assetA)} / ${describeAsset(a.value?.assetB)})`;
  }
  const code = a.value?.assetCode;
  const codeText =
    typeof code === "string"
      ? code
      : code && typeof code === "object" && "toString" in code
        ? String(code).replace(/\0+$/g, "")
        : "?";
  const issuer = a.value?.issuer?.toString();
  return issuer ? `${codeText} (issuer ${shortAddress(issuer)})` : codeText;
}

function amountLabel(stroops: unknown): string {
  try {
    return stroopsToAmount(BigInt(String(stroops)));
  } catch {
    return String(stroops);
  }
}

function accountLabel(value: unknown): string {
  if (typeof value === "string") return shortAddress(value);
  const muxed = value as xdr.MuxedAccount | undefined;
  if (muxed && typeof muxed === "object" && "type" in muxed) {
    const decoded = decodeMuxedAccount(muxed);
    if (decoded) return shortAddress(decoded);
  }
  return shortAddress(String(value));
}

/**
 * Decode one non-invocation operation in a mixed transaction (issue #69
 * review): every classic/Soroban-maintenance operation gets a plain summary,
 * and anything unrecognised returns null so the caller can refuse review
 * instead of silently ignoring an operation the signer would execute.
 */
function decodeOtherOperation(
  op: xdr.Operation,
  index: number
): InspectedOtherOperation | null {
  const type = op.body.type as string;
  const v = (op.body as unknown as { value?: Record<string, unknown> }).value ?? {};
  const sourceAccount = op.sourceAccount
    ? decodeMuxedAccount(op.sourceAccount)
    : undefined;
  const base = { index, type, sourceAccount };
  switch (type) {
    case "createAccount":
      return {
        ...base,
        summary: `Create account ${accountLabel(v.destination)} with ${amountLabel(v.startingBalance)} XLM`,
      };
    case "payment":
      return {
        ...base,
        summary: `Pay ${amountLabel(v.amount)} ${describeAsset(v.asset)} to ${accountLabel(v.destination)}`,
      };
    case "pathPaymentStrictReceive":
      return {
        ...base,
        summary: `Path payment: receive ${amountLabel(v.destAmount)} ${describeAsset(v.destAsset)} at ${accountLabel(v.destination)}, sending at most ${amountLabel(v.sendMax)} ${describeAsset(v.sendAsset)}`,
      };
    case "pathPaymentStrictSend":
      return {
        ...base,
        summary: `Path payment: send ${amountLabel(v.sendAmount)} ${describeAsset(v.sendAsset)} to ${accountLabel(v.destination)}, receiving at least ${amountLabel(v.destMin)} ${describeAsset(v.destAsset)}`,
      };
    case "manageSellOffer":
    case "manageBuyOffer":
    case "createPassiveSellOffer": {
      const verb =
        type === "createPassiveSellOffer"
          ? "Create passive sell offer"
          : v.offerId && String(v.offerId) !== "0"
            ? `Update/delete offer ${String(v.offerId)}`
            : type === "manageSellOffer"
              ? "Create sell offer"
              : "Create buy offer";
      return {
        ...base,
        summary: `${verb}: ${amountLabel(v.amount)} ${describeAsset(v.selling)} for ${describeAsset(v.buying)} at price ${String((v.price as { n?: unknown })?.n ?? "?")}/${String((v.price as { d?: unknown })?.d ?? "?")}`,
      };
    }
    case "setOptions": {
      const fields = Object.entries(v)
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([key]) => key);
      return {
        ...base,
        summary: `Change account options (${fields.length ? fields.join(", ") : "no fields set"}) — can change signers, thresholds, and home domain`,
      };
    }
    case "changeTrust":
      return {
        ...base,
        summary: `Set trustline for ${describeAsset(v.line)} to limit ${amountLabel(v.limit)}`,
      };
    case "allowTrust":
      return {
        ...base,
        summary: `${v.authorize ? "Authorise" : "Deauthorise"} trustline of ${accountLabel(v.trustor)} for asset ${String(v.asset)}`,
      };
    case "accountMerge":
      return {
        ...base,
        summary: `Merge this account into ${accountLabel(v.destination)} — all XLM moves and the account is deleted`,
      };
    case "inflation":
      return { ...base, summary: "Run inflation (legacy operation)" };
    case "manageData":
      return {
        ...base,
        summary: `${v.dataValue ? "Set" : "Delete"} account data entry “${String(v.dataName)}”`,
      };
    case "bumpSequence":
      return { ...base, summary: `Bump sequence number to ${String(v.bumpTo)}` };
    case "createClaimableBalance":
      return {
        ...base,
        summary: `Create claimable balance of ${amountLabel(v.amount)} ${describeAsset(v.asset)} for ${(v.claimants as unknown[] | undefined)?.length ?? 0} claimant(s)`,
      };
    case "claimClaimableBalance":
      return { ...base, summary: "Claim a claimable balance" };
    case "beginSponsoringFutureReserves":
      return {
        ...base,
        summary: `Begin sponsoring future reserves for ${accountLabel(v.sponsoredId)}`,
      };
    case "endSponsoringFutureReserves":
      return { ...base, summary: "End sponsoring future reserves" };
    case "revokeSponsorship":
      return { ...base, summary: "Revoke a sponsorship" };
    case "clawback":
      return {
        ...base,
        summary: `Claw back ${amountLabel(v.amount)} ${describeAsset(v.asset)} from ${accountLabel(v.from)}`,
      };
    case "clawbackClaimableBalance":
      return { ...base, summary: "Claw back a claimable balance" };
    case "setTrustLineFlags":
      return {
        ...base,
        summary: `Set trustline flags for ${accountLabel(v.trustor)} / ${describeAsset(v.asset)} (clear ${String(v.clearFlags)}, set ${String(v.setFlags)})`,
      };
    case "liquidityPoolDeposit":
      return {
        ...base,
        summary: `Deposit into a liquidity pool (max ${amountLabel(v.maxAmountA)} / ${amountLabel(v.maxAmountB)})`,
      };
    case "liquidityPoolWithdraw":
      return {
        ...base,
        summary: `Withdraw ${amountLabel(v.amount)} pool shares from a liquidity pool`,
      };
    case "extendFootprintTtl":
      return {
        ...base,
        summary: `Extend Soroban footprint TTL by ${String(v.extendTo)} ledgers`,
      };
    case "restoreFootprint":
      return { ...base, summary: "Restore archived Soroban footprint entries" };
    default:
      return null;
  }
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

  // Mixed transactions (issue #69 review): non-Soroban operations execute
  // alongside the invocation, so each one is decoded and shown — and an
  // operation type Nyx cannot decode blocks review entirely rather than
  // being silently ignored.
  const otherOperations: InspectedOtherOperation[] = [];
  for (const [index, op] of tx.operations.entries()) {
    if (op.body.type === "invokeHostFunction") continue;
    const decoded = decodeOtherOperation(op, index);
    if (!decoded) {
      return {
        ...cannotReview(
          `This transaction also contains a “${op.body.type}” operation Nyx cannot decode. Signing would execute it alongside the Soroban call, so Nyx will not partially review this transaction.`
        ),
        sourceAccount,
        feeBumpSourceAccount,
      };
    }
    otherOperations.push(decoded);
  }

  const warnings: InspectionWarning[] = [];
  if (otherOperations.length > 0) {
    warnings.push({
      code: "mixed-operations",
      severity: "warning",
      title: "Mixed transaction",
      detail: `This transaction also executes ${otherOperations.length} non-Soroban operation(s) alongside the contract call: ${otherOperations
        .map((op) => op.summary)
        .join("; ")}. Signing approves all of them together.`,
    });
  }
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
      otherOperations,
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
          delegates: [],
          explanation: `Covered by the transaction source account, so no separate authorisation signature is needed for ${callLabel}.`,
        });
        continue;
      }

      const delegates =
        entry.credentials.type === "sorobanCredentialsAddressWithDelegates"
          ? decodeDelegates(entry.credentials.value.delegates, 0)
          : [];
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
        delegates,
        explanation: `${shortAddress(authorizer)} must authorise ${callLabel} (nonce ${credentials.nonce.toString()}, signature expires at ledger ${expiryLedger}).`,
      });

      if (delegates.length > 0) {
        const delegateAddresses = flattenDelegateAddresses(delegates);
        warnings.push({
          code: "auth-delegates",
          severity: "danger",
          title: "Delegate authorisers attached",
          detail: `This authorisation also names delegate signer(s) ${delegateAddresses
            .map(shortAddress)
            .join(
              ", "
            )} who can authorise ${callLabel} on behalf of ${shortAddress(authorizer)}.${
            delegatesTruncated(delegates)
              ? " Deeper nested delegates are not shown (depth bound reached) — review the raw XDR."
              : ""
          } Only sign if you recognise and trust every delegate.`,
        });
      }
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
      otherOperations,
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
    otherOperations,
    authEntries,
    footprint,
    fees,
    warnings,
  };
}
