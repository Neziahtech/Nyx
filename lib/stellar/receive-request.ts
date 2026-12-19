/**
 * Receive-request encode/decode and payment matching (UI-free).
 *
 * This module keeps the receive-request contract out of components.
 * It exposes:
 *   - encodeRequest / decodeRequest
 *   - isExpired / remainingSeconds
 *   - classifyMatchingPayment
 *
 * Amounts are compared in BigInt stroops, never floats.
 */

export type AssetKind = "native" | { code: string; issuer: string };

export interface ReceiveRequest {
  receiver: string;
  asset: AssetKind;
  /** exact amount requested; omit when any amount is accepted */
  amount?: string;
  memo?: string;
  /** UTC epoch seconds the request stops being valid */
  expiresAt: number;
  /** unique id embedded in the request so Nyx can reconcile it */
  requestId: string;
}

export interface DecodedRequest {
  receiver: string;
  asset: AssetKind;
  amount?: string;
  memo?: string;
  expiresAt: number;
  requestId: string;
}

export type PaymentClassification =
  | { kind: "exact"; transactionHash: string; amount: string }
  | { kind: "partial"; transactionHash: string; amount: string; requested: string }
  | { kind: "over"; transactionHash: string; amount: string; requested: string }
  | {
      kind: "wrong-asset";
      transactionHash: string;
      receivedAsset: AssetKind;
      requestedAsset: AssetKind;
    }
  | { kind: "wrong-memo"; transactionHash: string; receivedMemo: string | undefined }
  | { kind: "unknown-payment"; transactionHash: string; receivedAddress: string };

export interface RequestPaymentRecord {
  id: string;
  transactionHash: string;
  /** transaction-level memo, if any */
  memo?: string;
  asset: AssetKind;
  amount: string;
  from: string;
  to: string;
  createdAt: string;
}

/**
 * Encode a receive request into a copyable string Nyx can read back.
 *
 * The format is a simple Nyx-specific pipe-separated payload, not a general
 * URI or SEP-0007 standardisation. Only Nyx screens read or write it.
 */
export function encodeRequest(request: ReceiveRequest): string {
  const parts: string[] = [
    "nyx",
    "r",
    request.receiver,
    request.asset === "native"
      ? "native"
      : `${request.asset.code}:${request.asset.issuer}`,
    request.amount ?? "",
    request.memo ?? "",
    String(request.expiresAt),
    request.requestId,
  ];
  return parts.join("|");
}

/**
 * Decode a Nyx receive request string.
 *
 * Unknown or malformed payloads return null so callers can show a plain
 * "not a Nyx receive request" message instead of guessing.
 */
export function decodeRequest(payload: string): DecodedRequest | null {
  if (!payload || typeof payload !== "string") return null;
  if (!payload.startsWith("nyx|r|")) return null;

  const rest = payload.slice(6);
  const parts = rest.split("|");
  if (parts.length < 5) return null;

  const receiver = parts[0];
  const assetPart = parts[1];
  const amountPart = parts[2];
  const memoPart = parts[3];
  const expiresAtPart = parts[4];
  const requestId = parts[5];

  if (!receiver || !assetPart || !expiresAtPart || !requestId) return null;

  const expiresAt = Number(expiresAtPart);
  if (Number.isNaN(expiresAt) || expiresAt <= 0) return null;

  let asset: AssetKind;
  if (assetPart === "native") {
    asset = "native";
  } else {
    const colonIndex = assetPart.indexOf(":");
    const code = colonIndex >= 0 ? assetPart.slice(0, colonIndex) : assetPart;
    const issuer = colonIndex >= 0 ? assetPart.slice(colonIndex + 1) : "";
    if (!code || !issuer) return null;
    asset = { code, issuer };
  }

  const amount = amountPart.trim() || undefined;
  const memo = memoPart.trim() || undefined;

  return { receiver, asset, amount, memo, expiresAt, requestId };
}

export function isExpired(request: DecodedRequest): boolean {
  return Date.now() / 1000 >= request.expiresAt;
}

export function remainingSeconds(request: DecodedRequest): number {
  const left = request.expiresAt - Date.now() / 1000;
  return Math.max(0, Math.ceil(left));
}

/**
 * Classify whether an incoming payment matches a receive request.
 *
 * Matching rules documented here:
 *  - destination must equal the request receiver
 *  - asset must match exactly (native vs native, or code + issuer exactly)
 *  - same-code/different-issuer never satisfies the request
 *  - memo-bearing requests must match the memo; memo-less requests accept any memo
 *  - requests with an exact amount must match the amount exactly (stroops)
 *  - partial and over-payments are classified, never reported as exact
 *
 * Amounts are compared in BigInt stroops, not floats.
 */
export function classifyMatchingPayment(
  request: DecodedRequest,
  payment: RequestPaymentRecord
): PaymentClassification {
  if (payment.to !== request.receiver) {
    return {
      kind: "unknown-payment",
      transactionHash: payment.transactionHash,
      receivedAddress: payment.to,
    };
  }

  if (!assetMatches(request.asset, payment.asset)) {
    return {
      kind: "wrong-asset",
      transactionHash: payment.transactionHash,
      receivedAsset: payment.asset,
      requestedAsset: request.asset,
    };
  }

  if (request.memo !== undefined && payment.memo !== request.memo) {
    return {
      kind: "wrong-memo",
      transactionHash: payment.transactionHash,
      receivedMemo: payment.memo,
    };
  }

  if (request.amount !== undefined) {
    const requestedStroops = toStroopsExact(request.amount);
    const paidStroops = toStroopsExact(payment.amount);

    if (requestedStroops === paidStroops) {
      return {
        kind: "exact",
        transactionHash: payment.transactionHash,
        amount: payment.amount,
      };
    }
    if (paidStroops < requestedStroops) {
      return {
        kind: "partial",
        transactionHash: payment.transactionHash,
        amount: payment.amount,
        requested: request.amount,
      };
    }
    return {
      kind: "over",
      transactionHash: payment.transactionHash,
      amount: payment.amount,
      requested: request.amount,
    };
  }

  return {
    kind: "exact",
    transactionHash: payment.transactionHash,
    amount: payment.amount,
  };
}

function assetMatches(requested: AssetKind, received: AssetKind): boolean {
  if (requested === "native" && received === "native") return true;
  if (requested === "native" || received === "native") return false;
  return requested.code === received.code && requested.issuer === received.issuer;
}

/**
 * Convert a decimal amount string to stroops with exact 7-decimal scaling.
 *
 * Used for amount matching; the request builder validates amounts before
 * they reach this point, so this is the matching-time comparison path.
 */
function toStroopsExact(amount: string): bigint {
  const trimmed = amount.trim();
  const [whole, frac = ""] = trimmed.split(".");
  const padded = (frac + "0".repeat(7)).slice(0, 7);
  return BigInt(whole || "0") * 10_000_000n + BigInt(padded || "0");
}
