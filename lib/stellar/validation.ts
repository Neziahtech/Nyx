import { StrKey } from "@stellar/stellar-sdk";

/**
 * Input validation for every user-supplied value in Nyx. The UI calls these,
 * and the transaction builders call them again before touching the network —
 * validation must never live only in components.
 */

// ---------------------------------------------------------------------------
// Destination paste guard
// ---------------------------------------------------------------------------

/**
 * The result of `classifyDestinationInput`. On "ok" the caller gets a
 * normalised address (outer whitespace trimmed); on any problem variant it
 * gets a typed reason but never the raw input echoed back — the secret-key
 * variant in particular carries no value so callers cannot accidentally
 * surface it.
 */
export type DestinationClassification =
  | { kind: "ok"; address: string }
  | { kind: "secret-key" }
  | { kind: "muxed" }
  | { kind: "internal-whitespace" }
  | { kind: "invalid" };

/**
 * Classify a destination field value before it reaches validation or review.
 *
 * Rules applied in order:
 *  1. Trim outer whitespace and newlines (common from chat-app paste).
 *  2. Reject if any whitespace or control characters remain after trimming
 *     (a split-line paste: the original address is unrecoverable, so we do
 *     not guess at which part is correct).
 *  3. Reject with `"secret-key"` if the trimmed string looks like a Stellar
 *     secret seed (S…, 56 chars, valid StrKey checksum, or close enough to
 *     be unambiguously a secret-shaped paste).
 *  4. Reject with `"muxed"` if the trimmed string is a valid M… muxed address
 *     (Nyx does not support muxed destinations; callers surface a specific
 *     "unsupported" message rather than a generic invalid-address error).
 *  5. Reject with `"invalid"` for any other string that does not pass
 *     `isValidAddress` (wrong prefix/length/checksum).
 *  6. Return `{ kind: "ok", address }` with the trimmed, normalised address.
 *
 * The `"secret-key"` path deliberately returns no value — callers must not
 * echo, log, store, or transmit the input.
 *
 * Fed addresses (`name*domain`) are not classified here: `isFederatedAddress`
 * in federation.ts handles them before `classifyDestinationInput` is reached.
 */
export function classifyDestinationInput(raw: string): DestinationClassification {
  const trimmed = raw.trim();

  // Internal whitespace / control characters: address split across lines by
  // a chat app. We cannot recover the original address, so reject cleanly.

  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    return { kind: "internal-whitespace" };
  }

  // Secret-key detection. We check structurally rather than via full StrKey
  // decode so that partial pastes (e.g. a secret with surrounding noise that
  // trimmed away) and near-misses are still caught.
  //
  // A Stellar secret seed strkey:
  //   • starts with 'S'
  //   • is exactly 56 base32 characters
  //   • has a valid CRC16 checksum
  //
  // We flag anything that starts with S and is 56 chars without requiring a
  // valid checksum — a corrupted secret is still a secret paste.
  if (trimmed.startsWith("S") && trimmed.length === 56) {
    // Even if the checksum is bad it is still unambiguously a secret-shaped
    // paste (or someone deliberately crafted a 56-char S-string, which we
    // also reject to stay safe).
    return { kind: "secret-key" };
  }

  // Muxed address (M…). Nyx does not support muxed destinations; return a
  // specific kind so the UI can give a more useful message than "invalid".
  if (isValidMuxedAddress(trimmed)) {
    return { kind: "muxed" };
  }

  // Final verdict via the existing checksum-validated address check.
  if (!isValidAddress(trimmed)) {
    return { kind: "invalid" };
  }

  return { kind: "ok", address: trimmed };
}

/** Maximum memo length in bytes, per the Stellar protocol. */
export const MAX_MEMO_BYTES = 28;

/** Maximum number of digits after the decimal point for Stroop-denominated assets. */
export const MAX_AMOUNT_DECIMALS = 7;

/**
 * Check a Stellar account address (unmuxed G-address).
 *
 * @returns true if `address` is a valid ed25519 public key strkey.
 */
export function isValidAddress(address: string): boolean {
  const trimmed = address.trim();
  if (!trimmed.startsWith("G") || trimmed.length !== 56) return false;
  try {
    return StrKey.isValidEd25519PublicKey(trimmed);
  } catch {
    return false;
  }
}

/**
 * Check a Soroban contract id (C-address, checksum included).
 *
 * @returns true if `contractId` is a valid contract strkey.
 */
export function isValidContractId(contractId: string): boolean {
  const trimmed = contractId.trim();
  if (!trimmed.startsWith("C") || trimmed.length !== 56) return false;
  try {
    return StrKey.isValidContract(trimmed);
  } catch {
    return false;
  }
}

/**
 * Check a muxed account address (M-address: an ed25519 key plus a 64-bit
 * id). Nyx does not send to muxed addresses yet; this exists so callers
 * can recognise one and explain, instead of truncating it to the base
 * account — which can deliver funds to the wrong party.
 */
export function isValidMuxedAddress(address: string): boolean {
  const trimmed = address.trim();
  if (!trimmed.startsWith("M")) return false;
  try {
    return StrKey.isValidMed25519PublicKey(trimmed);
  } catch {
    return false;
  }
}

/**
 * Check an asset code: 1-12 alphanumeric characters (the Stellar limit).
 */
export function isValidAssetCode(code: string): boolean {
  return /^[A-Za-z0-9]{1,12}$/.test(code.trim());
}

/**
 * Check an asset issuer: must be a valid account address. An empty string
 * is explicitly invalid.
 */
export function isValidIssuer(issuer: string): boolean {
  return issuer.trim() !== "" && isValidAddress(issuer);
}

/**
 * Check memo text: at most 28 UTF-8 bytes. An empty memo is allowed
 * (callers omit the memo in that case).
 *
 * @throws never; returns false for invalid input.
 */
export function isValidMemo(memo: string): boolean {
  const byteLength = new TextEncoder().encode(memo).length;
  return byteLength <= MAX_MEMO_BYTES;
}

/** Format check only: positive decimal with at most 7 decimal places. */
const AMOUNT_PATTERN = /^\d+(\.\d{1,7})?$/;

/**
 * Check that `amount` is a syntactically valid, strictly positive Stellar
 * amount (at most 7 decimal places). Does not consider balances.
 */
export function isValidAmount(amount: string): boolean {
  const trimmed = amount.trim();
  if (!AMOUNT_PATTERN.test(trimmed)) return false;
  // Pattern rejects negatives; exact compare rejects 0 and 0.000.
  return compareAmounts(trimmed, "0") > 0;
}

/**
 * Check that `amount` is valid and does not exceed `spendable` (the balance
 * left after reserves). Comparisons are exact (integer-scaled), not floating
 * point.
 */
export function isAmountWithinBalance(amount: string, spendable: string): boolean {
  if (!isValidAmount(amount)) return false;
  return compareAmounts(amount.trim(), spendable) <= 0;
}

/**
 * Compare two decimal amount strings exactly.
 *
 * @returns negative if a < b, 0 if equal, positive if a > b.
 */
export function compareAmounts(a: string, b: string): number {
  const scale = (value: string): bigint => {
    const [whole, frac = ""] = value.split(".");
    const padded = (frac + "0".repeat(MAX_AMOUNT_DECIMALS)).slice(0, MAX_AMOUNT_DECIMALS);
    return (
      BigInt(whole || "0") * 10n ** BigInt(MAX_AMOUNT_DECIMALS) + BigInt(padded || "0")
    );
  };
  const left = scale(a);
  const right = scale(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Subtract two decimal amount strings exactly: returns `a - b` as a string
 * with at most 7 decimals, floored at zero.
 */
export function subtractAmounts(a: string, b: string): string {
  const stroops = toStroops(a) - toStroops(b);
  return stroopsToAmount(stroops > 0n ? stroops : 0n);
}

/** Convert a decimal amount string to stroops (1 XLM = 10,000,000 stroops). */
export function toStroops(amount: string): bigint {
  const [whole, frac = ""] = amount.trim().split(".");
  const padded = (frac + "0".repeat(7)).slice(0, 7);
  return BigInt(whole || "0") * 10_000_000n + BigInt(padded || "0");
}

/** Convert stroops back to a trimmed decimal amount string. */
export function stroopsToAmount(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}
