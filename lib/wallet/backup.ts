import { Keypair } from "@stellar/stellar-sdk";

/**
 * Backup-verification state (issue #29).
 *
 * Only a non-secret status flag is persisted — never the secret key, never
 * any part of it, never the verification input. The flag is keyed to the
 * wallet's public key so a replaced wallet cannot inherit a stale
 * "verified" state.
 *
 * Verification itself compares in memory only:
 * - at create time, against the secret the existing backup step just showed
 *   (the one and only secret-display surface; this module adds none);
 * - later, by deriving the public key from the re-entered secret and
 *   comparing it with the stored wallet's public key. The entered secret is
 *   used transiently for that comparison and is never logged, persisted, or
 *   transmitted. Maintainer confirmation of this handling is requested in
 *   the PR, per the issue.
 */

/** localStorage key for the non-secret backup-verification flag. */
export const BACKUP_VERIFICATION_STORAGE_KEY = "nyx.backup-verification.v1";

/** Wrong attempts allowed before verification must restart / be skipped. */
export const MAX_BACKUP_VERIFICATION_ATTEMPTS = 3;

export type BackupVerificationStatus = "verified" | "unverified";

export interface BackupVerificationState {
  status: BackupVerificationStatus;
  /** G-address this flag belongs to. */
  publicKey: string;
  updatedAt: number;
}

/** The slice of Web Storage this module needs; tests inject a fake. */
export interface BackupStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): BackupStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Read the flag for `publicKey`; null when absent, stale, or unreadable. */
export function loadBackupVerification(
  publicKey: string,
  storage: BackupStorage | null = defaultStorage()
): BackupVerificationState | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(BACKUP_VERIFICATION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<BackupVerificationState>;
    if (
      (parsed.status !== "verified" && parsed.status !== "unverified") ||
      parsed.publicKey !== publicKey ||
      typeof parsed.updatedAt !== "number"
    ) {
      return null;
    }
    return parsed as BackupVerificationState;
  } catch {
    return null;
  }
}

/** Persist the non-secret flag. Storage failures are swallowed. */
export function saveBackupVerification(
  status: BackupVerificationStatus,
  publicKey: string,
  storage: BackupStorage | null = defaultStorage(),
  now: number = Date.now()
): void {
  if (!storage) return;
  try {
    const state: BackupVerificationState = { status, publicKey, updatedAt: now };
    storage.setItem(BACKUP_VERIFICATION_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Best effort: a missing flag reads as "not verified", the safe side.
  }
}

/** Remove the flag (logout / wallet replacement). */
export function clearBackupVerification(
  storage: BackupStorage | null = defaultStorage()
): void {
  try {
    storage?.removeItem(BACKUP_VERIFICATION_STORAGE_KEY);
  } catch {
    // ignore
  }
}

/**
 * Create-flow check: does the re-entered value match the secret the backup
 * step just displayed? Compared in memory; neither value is stored here.
 */
export function matchesCreatedSecret(input: string, createdSecret: string): boolean {
  return input.trim() === createdSecret;
}

/**
 * Later-verify check: does the re-entered secret belong to `publicKey`?
 * Derives the public key transiently; malformed input simply fails.
 */
export function secretMatchesPublicKey(input: string, publicKey: string): boolean {
  try {
    return Keypair.fromSecret(input.trim()).publicKey() === publicKey;
  } catch {
    return false;
  }
}
