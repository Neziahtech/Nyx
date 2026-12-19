/**
 * Local data management — inventory, sizing, and selective clearing of
 * Nyx's non-secret localStorage entries.
 *
 * Rules this module enforces:
 * - `nyx.keystore.v1` is NEVER cleared here; that path belongs to the
 *   Log-out / wallet-removal flow in `lib/wallet/storage.ts`.
 * - No stored value is ever read back or exposed; sizes are computed by
 *   measuring the raw string without parsing it.
 * - All operations degrade gracefully when localStorage is unavailable
 *   (private mode, SSR) rather than throwing to the caller.
 */

/** The encrypted wallet entry — present in the inventory but never clearable. */
export const KEYSTORE_KEY = "nyx.keystore.v1";

/** Metadata for a key Nyx owns and documents. */
export interface KnownEntry {
  key: string;
  /** One-line human description shown in the panel. */
  purpose: string;
  /** Where the user can remove the wallet itself (not clearable here). */
  removalPath?: string;
}

/**
 * Every key Nyx writes, with a description.
 * Keep in sync with `docs/security.md § localStorage keys`.
 */
export const KNOWN_ENTRIES: readonly KnownEntry[] = [
  {
    key: KEYSTORE_KEY,
    purpose: "Encrypted wallet (AES-256-GCM). Remove the wallet via Log out.",
    removalPath: "/",
  },
  {
    key: "nyx.contracts.recent.v1",
    purpose: "Last 8 simulated contract call IDs and function names (no arguments).",
  },
  {
    key: "nyx:anchors:sep24:pending:v1",
    purpose: "In-progress SEP-24 anchor deposit/withdraw session IDs.",
  },
];

/** Subset of keys this panel is allowed to clear. */
const CLEARABLE_KEYS = new Set(
  KNOWN_ENTRIES.map((e) => e.key).filter((k) => k !== KEYSTORE_KEY)
);

/** Whether `key` may be cleared by this panel (never true for the keystore). */
export function isClearable(key: string): boolean {
  return key !== KEYSTORE_KEY;
}

// ---------------------------------------------------------------------------
// Storage access — returns null instead of throwing when unavailable
// ---------------------------------------------------------------------------

/** Returns the global `localStorage` or `null` when unavailable (SSR, private mode). */
export function getStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    // A private-mode browser may expose the object but throw on first access.
    const len = localStorage.length;
    void len;
    return localStorage;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Size helpers
// ---------------------------------------------------------------------------

/**
 * Byte size of a stored value.
 *
 * localStorage stores UTF-16 code units (2 bytes each), which is the standard
 * browsers use internally. We report bytes, not characters, so a value with
 * BMP characters reads as `length × 2`, matching what DevTools shows.
 */
export function byteSize(raw: string): number {
  return raw.length * 2;
}

/** Format bytes as a compact human string (e.g. "1.2 KB"). */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

/** One row in the data panel. */
export interface StorageEntry {
  key: string;
  /** Purpose from KNOWN_ENTRIES, or undefined for unknown keys. */
  purpose?: string;
  /** Where the wallet can be removed (keystore only). */
  removalPath?: string;
  /** Formatted human size string. */
  sizeLabel: string;
  /** Raw byte count (key + value, matching browser accounting). */
  bytes: number;
  /** Whether this entry may be cleared from the panel. */
  clearable: boolean;
  /** True when this key is the encrypted keystore. */
  isKeystore: boolean;
}

/**
 * Read every Nyx entry from localStorage plus any unknown keys.
 *
 * Returns `null` when storage is unavailable so the UI can show the
 * "storage unavailable" notice instead of an empty list.
 */
export function listStorageEntries(
  storage: Storage | null = getStorage()
): StorageEntry[] | null {
  if (!storage) return null;

  const knownByKey = new Map(KNOWN_ENTRIES.map((e) => [e.key, e]));
  const result: StorageEntry[] = [];
  const seen = new Set<string>();

  // Known keys first (in declaration order), whether present or not.
  for (const entry of KNOWN_ENTRIES) {
    const raw = (() => {
      try {
        return storage.getItem(entry.key);
      } catch {
        return null;
      }
    })();
    if (raw === null) continue; // not stored — skip from listing
    seen.add(entry.key);
    const bytes = byteSize(entry.key) + byteSize(raw);
    result.push({
      key: entry.key,
      purpose: entry.purpose,
      removalPath: entry.removalPath,
      sizeLabel: formatSize(bytes),
      bytes,
      clearable: isClearable(entry.key),
      isKeystore: entry.key === KEYSTORE_KEY,
    });
  }

  // Any remaining keys — unknown (written by a future feature or third-party).
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key || seen.has(key)) continue;
      // Only surface Nyx-prefixed keys and anything else present in this origin.
      const raw = (() => {
        try {
          return storage.getItem(key);
        } catch {
          return null;
        }
      })();
      if (raw === null) continue;
      const bytes = byteSize(key) + byteSize(raw);
      const known = knownByKey.get(key);
      result.push({
        key,
        purpose: known?.purpose,
        removalPath: known?.removalPath,
        sizeLabel: formatSize(bytes),
        bytes,
        clearable: isClearable(key),
        isKeystore: key === KEYSTORE_KEY,
      });
    }
  } catch {
    // Enumerating keys threw (private mode variant) — return what we have.
  }

  return result;
}

// ---------------------------------------------------------------------------
// Clear operations
// ---------------------------------------------------------------------------

/**
 * Remove a single non-keystore key.
 *
 * Returns `true` on success, `false` when the key is the keystore or when
 * storage is unavailable or the remove throws.
 */
export function clearEntry(key: string, storage: Storage | null = getStorage()): boolean {
  if (key === KEYSTORE_KEY) return false;
  if (!storage) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove every clearable key (all non-keystore entries).
 *
 * Returns the list of keys that were successfully removed. The keystore is
 * never touched; the wallet stays in its current lock state.
 */
export function clearAllNonSecretData(storage: Storage | null = getStorage()): string[] {
  if (!storage) return [];

  const removed: string[] = [];

  // Collect all keys first (mutating during iteration is undefined behaviour).
  const keys: string[] = [];
  try {
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k !== KEYSTORE_KEY) keys.push(k);
    }
  } catch {
    // Can't enumerate — fall back to the known clearable list.
    for (const k of CLEARABLE_KEYS) keys.push(k);
  }

  for (const key of keys) {
    if (key === KEYSTORE_KEY) continue;
    try {
      storage.removeItem(key);
      removed.push(key);
    } catch {
      // Best-effort; skip keys that fail.
    }
  }

  return removed;
}
