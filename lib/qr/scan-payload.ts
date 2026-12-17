import { StrKey } from "@stellar/stellar-sdk";

import {
  isValidAddress,
  isValidContractId,
  isValidMuxedAddress,
} from "../stellar/validation";

/**
 * Rejection categories for scanned QR payloads. Kept structured so callers
 * and tests can distinguish why a payload was refused without parsing prose.
 */
export type ScanRejectionReason =
  | "empty"
  | "secret-key"
  | "payment-request"
  | "url"
  | "muxed-address"
  | "contract-address"
  | "invalid";

export type ScanPayloadResult =
  | { ok: true; address: string }
  | { ok: false; reason: ScanRejectionReason; message: string };

const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function looksLikeSecretKey(value: string): boolean {
  try {
    if (StrKey.isValidEd25519SecretSeed(value)) return true;
  } catch {
    // Fall through to shape check so malformed S... seeds are still flagged safely.
  }
  return /^s[a-z2-7]{55}$/i.test(value);
}

/**
 * Strictly parse decoded QR text for the send destination field.
 *
 * Only a bare, checksum-valid Stellar ed25519 public key (`G…`) is accepted
 * (after trimming surrounding whitespace). Secret keys, URLs, SEP-0007
 * payment-request URIs, muxed/contract addresses, and arbitrary text are
 * rejected with a plain explanation and never echoed back in full.
 */
export function parseScanPayload(raw: string): ScanPayloadResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      reason: "empty",
      message: "The QR code was empty. Nothing was filled.",
    };
  }

  if (looksLikeSecretKey(trimmed)) {
    return {
      ok: false,
      reason: "secret-key",
      message:
        "That QR code contains a Stellar secret key, not a public address. Nothing was filled — never share or send funds to a secret key.",
    };
  }

  if (/^web\+stellar:/i.test(trimmed)) {
    return {
      ok: false,
      reason: "payment-request",
      message:
        "Payment-request QR codes are not supported yet. Scan a plain Stellar public address (G…) or paste it manually.",
    };
  }

  if (/^https?:\/\//i.test(trimmed) || SCHEME_PATTERN.test(trimmed)) {
    return {
      ok: false,
      reason: "url",
      message:
        "URL QR codes are not accepted. Scan a plain Stellar public address (G…) or paste it manually.",
    };
  }

  if (isValidMuxedAddress(trimmed)) {
    return {
      ok: false,
      reason: "muxed-address",
      message:
        "Muxed addresses (M…) are not supported yet. Scan or paste a standard G… account address.",
    };
  }

  if (isValidContractId(trimmed)) {
    return {
      ok: false,
      reason: "contract-address",
      message:
        "Contract addresses (C…) cannot be used as a send destination. Scan a G… account address.",
    };
  }

  if (isValidAddress(trimmed)) {
    return {
      ok: true,
      address: trimmed,
    };
  }

  return {
    ok: false,
    reason: "invalid",
    message:
      "That QR code is not a valid Stellar public address (starts with G, 56 characters). Nothing was filled.",
  };
}
