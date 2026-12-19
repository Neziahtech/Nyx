import {
  Account,
  Asset,
  Memo,
  Operation,
  Transaction,
  TransactionBuilder,
  BASE_FEE,
} from "@stellar/stellar-sdk";

import { horizon, withTimeout } from "./client";
import { stellarConfig } from "./config";
import { horizonStatus, withReadRetry } from "./retry";
import {
  isAmountWithinBalance,
  isValidAddress,
  isValidAmount,
  isValidMemo,
  MAX_MEMO_BYTES,
} from "./validation";

/**
 * Building send transactions and reading payment history.
 *
 * Nyx never signs here: builders return an unsigned transaction whose XDR
 * is signed by the unlocked session in `lib/wallet/`, and the signed result
 * is submitted to Horizon.
 */

export interface SendParams {
  /** Public key of the connected (sending) account. */
  source: string;
  /** Sequence number of the source account, as loaded from Horizon. */
  sequence: string;
  /** Destination account address. */
  destination: string;
  /** Asset code, or "native" for XLM. */
  assetCode: string;
  /** Issuer address; ignored for XLM. */
  assetIssuer?: string;
  /** Amount as a decimal string (max 7 places). */
  amount: string;
  /** Optional text memo, max 28 bytes. */
  memo?: string;
  /** Spendable balance for the chosen asset (total minus reserves). */
  spendable?: string;
  /** Network base fee in stroops (defaults to the protocol base fee). */
  baseFee?: string;
}

/** Resolve an asset code/issuer pair into an SDK Asset ("native" = XLM). */
export function parseAsset(assetCode: string, assetIssuer?: string): Asset {
  if (assetCode === "native") return Asset.native();
  if (!assetIssuer) {
    throw new Error(`Asset ${assetCode} is missing an issuer.`);
  }
  return new Asset(assetCode.trim(), assetIssuer.trim());
}

/**
 * Build an unsigned payment transaction.
 *
 * @throws {Error} If the source is not a valid address, the destination is
 *   invalid, the amount fails validation (including exceeding the spendable
 *   balance when supplied), or the memo is too long.
 */
export function buildSendTransaction(params: SendParams): Transaction {
  if (!isValidAddress(params.source)) {
    throw new Error("The connected account address is not valid.");
  }
  if (!isValidAddress(params.destination)) {
    throw new Error("Destination address is not a valid Stellar account.");
  }
  if (!isValidAmount(params.amount)) {
    throw new Error("Amount must be a positive number with at most 7 decimal places.");
  }
  if (params.memo && !isValidMemo(params.memo)) {
    throw new Error(`Memo must be at most ${MAX_MEMO_BYTES} bytes.`);
  }
  if (params.spendable !== undefined) {
    if (!isAmountWithinBalance(params.amount, params.spendable)) {
      throw new Error("Amount exceeds your spendable balance (balance minus reserves).");
    }
  }

  const sourceAccount = new Account(params.source, params.sequence);
  const builder = new TransactionBuilder(sourceAccount, {
    fee: params.baseFee ?? BASE_FEE,
    networkPassphrase: stellarConfig.networkPassphrase,
  }).addOperation(
    Operation.payment({
      destination: params.destination.trim(),
      asset: parseAsset(params.assetCode, params.assetIssuer),
      amount: params.amount.trim(),
    })
  );

  if (params.memo) {
    builder.addMemo(Memo.text(params.memo));
  }

  return builder
    .setTimeout(30) // seconds until this transaction expires if unsigned
    .build();
}

/** Estimated network fee, in XLM, for an n-operation transaction. */
export function estimateFeeXlm(operations: number, baseFeeStroops: bigint): string {
  const stroops = baseFeeStroops * BigInt(operations);
  return (Number(stroops) / 10_000_000).toFixed(7);
}

/**
 * Fetch the network's current base fee (stroops) so the UI can show an
 * honest fee estimate before confirmation.
 */
export async function fetchBaseFee(): Promise<bigint> {
  const feeStats = await withReadRetry(() => withTimeout(horizon.feeStats()));
  return BigInt(feeStats.last_ledger_base_fee ?? BASE_FEE);
}

/**
 * Submit a transaction XDR that has already been signed to Horizon.
 *
 * @param signedXdr Transaction XDR already signed by the user's wallet.
 * @returns The transaction hash on success.
 * @throws {Error} A readable message on failure (see describeSubmitError).
 */
export async function submitSignedTransaction(signedXdr: string): Promise<string> {
  const tx = new Transaction(signedXdr, stellarConfig.networkPassphrase);
  try {
    const result = await withTimeout(horizon.submitTransaction(tx));
    return result.hash;
  } catch (error) {
    const message = describeSubmitError(error);
    if (isSequenceConflict(error)) throw new SequenceConflictError(message);
    throw new Error(message);
  }
}

/**
 * Thrown when the account sequence changed between building and submitting.
 * The UI refreshes the account instead of asking the user to retype anything.
 */
export class SequenceConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SequenceConflictError";
  }
}

/** Result codes Horizon attaches to a rejected submission. */
function resultCodes(error: unknown): {
  transaction?: string;
  operations: string[];
} {
  // stellar-sdk 17 wraps a rejected submission in a TransactionFailedError
  // whose `response` is the HTTP response details, so Horizon's payload —
  // `extras.result_codes` included — lives at `error.response.data.extras`.
  // Older shapes (and hand-built errors) put `extras` at the top level, so
  // keep that as a fallback; the nested shape wins when both are present.
  type ResultCodes = { transaction?: unknown; operations?: unknown };
  const err = error as {
    response?: { data?: { extras?: { result_codes?: ResultCodes } } };
    extras?: { result_codes?: ResultCodes };
  } | null;
  const codes = err?.response?.data?.extras?.result_codes ?? err?.extras?.result_codes;
  return {
    transaction: typeof codes?.transaction === "string" ? codes.transaction : undefined,
    operations: Array.isArray(codes?.operations)
      ? codes.operations.filter((op): op is string => typeof op === "string")
      : [],
  };
}

/**
 * Whether a submission failed because the source account's sequence moved
 * (another tab, another device, or a payment that landed first).
 */
export function isSequenceConflict(error: unknown): boolean {
  const { transaction, operations } = resultCodes(error);
  return transaction === "tx_bad_seq" || operations.includes("tx_bad_seq");
}

/**
 * Turn a Horizon submission error into a plain-language message.
 *
 * Covers the cases a public testnet deploy actually produces: trustline and
 * reserve failures, a stale sequence or fee, an expired transaction, rate
 * limiting, and network/timeout failures. Anything unrecognised keeps
 * Horizon's own message so it is still reportable.
 */
export function describeSubmitError(error: unknown): string {
  const err = error as { message?: string };
  const ops = resultCodes(error).operations;
  const tx = resultCodes(error).transaction;

  if (tx === "tx_bad_seq") {
    return "Your account changed since this payment was prepared (another transaction went through first). The balance has been refreshed — review and send again.";
  }
  if (tx === "tx_insufficient_fee") {
    return "The network fee rose before this payment was submitted. Review the updated fee and confirm again.";
  }
  if (tx === "tx_too_late") {
    return "This transaction expired before it reached the network. Prepare it again and confirm.";
  }
  if (tx === "tx_insufficient_balance") {
    return "Your account does not have enough XLM to cover this payment plus the network fee and the reserve.";
  }
  if (tx === "tx_no_source_account") {
    return "The sending account does not exist on this network yet. Fund it first.";
  }
  if (tx === "tx_bad_auth") {
    return "The network rejected the signature. This transaction is not valid for this account and network.";
  }

  if (ops.includes("op_no_trust_line") || ops.includes("op_no_trust")) {
    return "The recipient does not have a trustline for this asset. Ask them to add a trustline for it first, then send again.";
  }
  if (ops.includes("op_account_not_found") || ops.includes("op_no_destination")) {
    return "The destination account does not exist yet. It must be funded (at least 1 XLM) before it can receive assets.";
  }
  if (ops.includes("op_line_not_authorized") || ops.includes("op_not_authorized")) {
    return "The asset issuer has not authorized this transfer for the recipient.";
  }
  if (ops.includes("op_underfunded")) {
    return "The account does not have enough of this asset after reserves.";
  }
  if (ops.includes("op_low_reserve")) {
    return "This would drop the account below the minimum XLM reserve. Leave at least 1 XLM plus 0.5 XLM per trustline.";
  }
  if (ops.includes("op_line_full")) {
    return "The recipient's trustline limit for this asset is already full.";
  }
  if (ops.includes("op_no_issuer")) {
    return "The issuer account for this asset does not exist on this network. Check the issuer address and try again.";
  }
  if (ops.includes("op_invalid_limit")) {
    return "The network rejected that trustline limit. If you are removing this trustline, clear its balance and any open offers first.";
  }
  if (ops.includes("op_self_not_allowed")) {
    return "You cannot add a trustline for an asset you issue yourself — your account already holds its own asset without a trustline.";
  }
  if (ops.includes("op_malformed")) {
    return "The network rejected this payment as malformed. This looks like a Nyx bug — please report it with the details.";
  }

  if (horizonStatus(error) === 429) {
    return "The Stellar network is rate-limiting submissions right now. Wait a few seconds and try again.";
  }

  return err?.message
    ? `The network rejected the transaction: ${err.message}`
    : "The transaction could not be submitted. Check your connection and try again.";
}

/** A normalized history row for display. */
export interface HistoryEntry {
  id: string;
  hash: string;
  direction: "sent" | "received";
  assetCode: string;
  assetIssuer?: string;
  amount: string;
  counterparty: string;
  createdAt: string;
  memo?: string;
  successful: boolean;
  /** Safe, normalized Horizon transaction result code for failed entries. */
  resultCode?: string;
  /** Fee charged in XLM, when Horizon reports it. */
  feeCharged?: string;
}

export interface HistoryPage {
  entries: HistoryEntry[];
  /** Cursor for the next (older) page; null when there is nothing more. */
  nextCursor: string | null;
}

/** On-wire shape of a payment operation record (subset Nyx displays). */
interface PaymentLike {
  id: string;
  paging_token?: string;
  type_contains?: string;
  transaction_hash: string;
  transaction_successful: boolean;
  created_at: string;
  from: string;
  to: string;
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  amount?: string;
  transaction_fee?: string;
}

/**
 * Fetch one page of payment operations for `address`, newest first, and
 * enrich each row with its transaction memo (best effort).
 *
 * @param cursor Horizon cursor from a previous page; omit for the newest.
 * @throws {Error} If the Horizon request fails or times out.
 */
export async function fetchHistoryPage(
  address: string,
  cursor?: string
): Promise<HistoryPage> {
  let call = horizon.payments().forAccount(address).limit(20).order("desc");
  if (cursor) call = call.cursor(cursor);

  // Reads are safe to repeat; retry transient Horizon failures here.
  // A brand-new account has no payment history yet and Horizon answers 404;
  // treat that as an empty page instead of a network failure.
  let page: unknown;
  try {
    page = await withReadRetry(() => withTimeout(call.call()));
  } catch (error) {
    if (horizonStatus(error) === 404) {
      return { entries: [], nextCursor: null };
    }
    throw error;
  }

  const pageRecords = (page as { records: PaymentLike[] }).records;
  const records = pageRecords.filter(
    (p) => p.type_contains === "payment" && p.from && p.to
  );

  // Memos live on the parent transaction: fetch unique hashes in parallel,
  // skipping failures so a bad memo lookup can't blank the whole list.
  const hashes = [...new Set(records.map((r) => r.transaction_hash))];
  const memoByHash = new Map<string, string>();
  const resultByHash = new Map<string, { code?: string; fee?: string }>();
  await Promise.all(
    hashes.map(async (hash) => {
      try {
        const txRecord = await withTimeout(
          horizon.transactions().transaction(hash).call()
        );
        if (txRecord.memo && txRecord.memo !== "none") {
          memoByHash.set(hash, txRecord.memo);
        }
        // Horizon transaction records expose result_codes.transaction rather
        // than a top-level result_code. Keep a legacy top-level fallback for
        // compatible Horizon proxies and fixtures.
        const transaction = txRecord as {
          result_codes?: { transaction?: unknown };
          result_code?: unknown;
          fee_charged?: unknown;
        };
        const resultCode =
          transaction.result_codes?.transaction ?? transaction.result_code;
        const fee = transaction.fee_charged;
        resultByHash.set(hash, {
          code: typeof resultCode === "string" ? resultCode : undefined,
          fee: typeof fee === "string" ? fee : undefined,
        });
      } catch {
        // best-effort enrichment
      }
    })
  );

  const entries: HistoryEntry[] = records.map((p) => {
    const direction = p.from === address ? "sent" : "received";
    const counterparty = p.from === address ? p.to : p.from;
    return {
      id: p.id,
      hash: p.transaction_hash,
      direction,
      assetCode: p.asset_type === "native" ? "native" : (p.asset_code ?? "?"),
      assetIssuer: p.asset_issuer,
      amount: p.amount ?? "0",
      counterparty,
      createdAt: p.created_at,
      memo: memoByHash.get(p.transaction_hash),
      successful: p.transaction_successful,
      resultCode: resultByHash.get(p.transaction_hash)?.code,
      feeCharged: resultByHash.get(p.transaction_hash)?.fee,
    };
  });

  const nextLink: string | undefined = (
    page as unknown as {
      _links?: { next?: { href?: string } };
    }
  )?._links?.next?.href;
  const cursorMatch = nextLink?.match(/cursor=([^&]+)/);
  // The SDK's collection page strips `_links` (it exposes next()/prev()
  // instead), so against real Horizon there is no next href to parse.
  // A full page means there may be older records: resume from the last
  // record's paging token. A short page is the end of history.
  const lastPagingToken = pageRecords.at(-1)?.paging_token;
  const fallbackCursor =
    pageRecords.length >= 20 && typeof lastPagingToken === "string"
      ? lastPagingToken
      : null;

  return {
    entries,
    nextCursor: cursorMatch ? decodeURIComponent(cursorMatch[1]) : fallbackCursor,
  };
}
