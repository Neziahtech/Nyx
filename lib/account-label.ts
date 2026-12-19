/**
 * Device-local, non-secret nickname for the currently stored wallet.
 * The record includes the public key so a replacement wallet never inherits it.
 */
export const ACCOUNT_LABEL_STORAGE_KEY = "nyx.account-label.v1";
export const ACCOUNT_LABEL_MAX_LENGTH = 32;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface StoredAccountLabel {
  publicKey: string;
  label: string;
}

function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Return a trimmed, safe nickname, or null when it should not be accepted. */
export function validateAccountLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim();
  if (!label || label.length > ACCOUNT_LABEL_MAX_LENGTH) return null;
  // Reject C0/C1 controls and bidi formatting/override/isolate characters.
  if (
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(label)
  ) {
    return null;
  }
  // A nickname must not be mistaken for a Stellar public address.
  if (/^G[A-Z2-7]{55}$/u.test(label)) return null;
  return label;
}

/** Load only a well-formed label explicitly bound to this public key. */
export function loadAccountLabel(
  publicKey: string,
  storage: StorageLike | null = browserStorage()
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(ACCOUNT_LABEL_STORAGE_KEY);
    if (!raw || raw.length > 4096) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Partial<StoredAccountLabel>;
    if (record.publicKey !== publicKey) return null;
    return validateAccountLabel(record.label);
  } catch {
    return null;
  }
}

/** Persist a validated nickname against the wallet's public key. */
export function saveAccountLabel(
  publicKey: string,
  value: string,
  storage: StorageLike | null = browserStorage()
): string {
  const label = validateAccountLabel(value);
  if (!label) throw new Error("Use 1–32 characters without control or direction-override characters.");
  if (!storage) throw new Error("Browser storage is unavailable.");
  storage.setItem(ACCOUNT_LABEL_STORAGE_KEY, JSON.stringify({ publicKey, label }));
  return label;
}

/** Clear the local nickname, without touching wallet or keystore data. */
export function clearAccountLabel(
  storage: StorageLike | null = browserStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(ACCOUNT_LABEL_STORAGE_KEY);
  } catch {
    // A nickname is optional; storage failure must not affect wallet access.
  }
}
