/**
 * Browser storage health inspection (UI-free).
 *
 * Wraps the Storage API (`navigator.storage.estimate()`, `persisted()`, and
 * `persist()`) with feature detection and typed outcomes so the Status page
 * can surface whether this origin's storage is marked persistent and how much
 * quota is in use.
 *
 * Privacy / security invariant:
 * This module NEVER reads, inspects, or exposes `localStorage` or the
 * encrypted keystore (`nyx.keystore.v1`). It only queries browser-level
 * storage metadata via `navigator.storage`.
 */

export type PersistenceState =
  | "persisted"
  | "not-persisted"
  | "denied"
  | "unsupported"
  | "unknown";

export type PersistRequestOutcome =
  | "persisted"
  | "denied"
  | "unsupported"
  | "unknown";

export type QuotaStatus = "ok" | "unsupported" | "unknown";

export interface StorageQuota {
  /** Bytes currently used by this origin, or `null` if unavailable. */
  usageBytes: number | null;
  /** Total byte quota allocated to this origin, or `null` if unavailable. */
  quotaBytes: number | null;
  /** Percentage of quota used (0–100, rounded to 1 decimal), or `null` if unavailable. */
  percentUsed: number | null;
  /** Whether `estimate()` was supported and resolved cleanly. */
  status: QuotaStatus;
}

export interface StorageHealth {
  persistence: PersistenceState;
  /** Whether `navigator.storage.persist()` is available to call. */
  canRequestPersistence: boolean;
  quota: StorageQuota;
}

/** Minimal subset of `StorageManager` used by this module (aids mocking). */
export interface StorageManagerLike {
  estimate?: () => Promise<{ usage?: number; quota?: number }>;
  persisted?: () => Promise<boolean>;
  persist?: () => Promise<boolean>;
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;
const KIB = 1024;

function isValidByteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function getDefaultStorageManager(): StorageManagerLike | null {
  if (typeof navigator === "undefined" || !navigator || !navigator.storage) {
    return null;
  }
  return navigator.storage as StorageManagerLike;
}

/**
 * Compute a clean percentage (0–100) rounded to one decimal place without
 * floating-point representation artefacts.
 */
export function computePercentUsed(
  usageBytes: number | null,
  quotaBytes: number | null
): number | null {
  if (usageBytes === null || quotaBytes === null || quotaBytes <= 0) {
    return null;
  }
  const raw = (usageBytes / quotaBytes) * 100;
  if (!Number.isFinite(raw)) return null;
  const clamped = Math.min(100, Math.max(0, raw));
  return Math.round(clamped * 10) / 10;
}

/**
 * Format a byte count into a human-readable string (e.g. `1.5 MB`, `512 B`)
 * without floating-point precision artefacts.
 */
export function formatBytes(bytes: number): string {
  if (!isValidByteCount(bytes)) return "Unknown";
  const wholeBytes = Math.trunc(bytes);
  if (wholeBytes < KIB) {
    return `${wholeBytes} B`;
  }

  let unitIndex = 0;
  let value = wholeBytes;
  while (value >= KIB && unitIndex < BYTE_UNITS.length - 1) {
    value /= KIB;
    unitIndex += 1;
  }

  // Round to 1 decimal place using integer tenths to avoid float artefacts.
  let tenths = Math.round(value * 10);
  if (tenths >= KIB * 10 && unitIndex < BYTE_UNITS.length - 1) {
    tenths = Math.round(tenths / KIB);
    unitIndex += 1;
  }

  const whole = Math.floor(tenths / 10);
  const frac = tenths % 10;
  const unit = BYTE_UNITS[unitIndex];
  return frac === 0 ? `${whole} ${unit}` : `${whole}.${frac} ${unit}`;
}

/**
 * Format an exact byte count for tooltips (`title` attributes), e.g.
 * `"1,048,576 bytes"` or `"1 byte"`.
 */
export function formatExactBytes(bytes: number): string {
  if (!isValidByteCount(bytes)) return "Unknown bytes";
  const wholeBytes = Math.trunc(bytes);
  const formatted = new Intl.NumberFormat("en-US").format(wholeBytes);
  return wholeBytes === 1 ? "1 byte" : `${formatted} bytes`;
}

/**
 * Format a usage percentage cleanly without float artefacts.
 */
export function formatPercentUsed(
  usageBytes: number | null,
  quotaBytes: number | null
): string | null {
  const pct = computePercentUsed(usageBytes, quotaBytes);
  if (pct === null) return null;
  if (pct === 0 && usageBytes !== null && usageBytes > 0) {
    return "<0.1%";
  }
  const tenths = Math.round(pct * 10);
  const whole = Math.floor(tenths / 10);
  const frac = tenths % 10;
  return frac === 0 ? `${whole}%` : `${whole}.${frac}%`;
}

/**
 * Query the current browser storage health (persistence + quota estimate).
 * Never throws; degrades to `"unsupported"` or `"unknown"` states.
 */
export async function getStorageHealth(
  storageManager?: StorageManagerLike | null
): Promise<StorageHealth> {
  const manager =
    storageManager === undefined ? getDefaultStorageManager() : storageManager;

  if (!manager) {
    return {
      persistence: "unsupported",
      canRequestPersistence: false,
      quota: {
        usageBytes: null,
        quotaBytes: null,
        percentUsed: null,
        status: "unsupported",
      },
    };
  }

  const canRequestPersistence = typeof manager.persist === "function";

  let persistence: PersistenceState;
  if (typeof manager.persisted !== "function") {
    persistence = "unsupported";
  } else {
    try {
      const isPersisted = await manager.persisted();
      persistence = isPersisted === true ? "persisted" : "not-persisted";
    } catch {
      persistence = "unknown";
    }
  }

  let quota: StorageQuota;
  if (typeof manager.estimate !== "function") {
    quota = {
      usageBytes: null,
      quotaBytes: null,
      percentUsed: null,
      status: "unsupported",
    };
  } else {
    try {
      const estimate = await manager.estimate();
      const usageBytes = isValidByteCount(estimate?.usage)
        ? Math.trunc(estimate.usage)
        : null;
      const quotaBytes = isValidByteCount(estimate?.quota)
        ? Math.trunc(estimate.quota)
        : null;
      quota = {
        usageBytes,
        quotaBytes,
        percentUsed: computePercentUsed(usageBytes, quotaBytes),
        status: "ok",
      };
    } catch {
      quota = {
        usageBytes: null,
        quotaBytes: null,
        percentUsed: null,
        status: "unknown",
      };
    }
  }

  return {
    persistence,
    canRequestPersistence,
    quota,
  };
}

/**
 * Request persistent storage from the browser (`navigator.storage.persist()`).
 * Never throws and never blocks wallet usage.
 */
export async function requestPersistentStorage(
  storageManager?: StorageManagerLike | null
): Promise<PersistRequestOutcome> {
  const manager =
    storageManager === undefined ? getDefaultStorageManager() : storageManager;

  if (!manager || typeof manager.persist !== "function") {
    return "unsupported";
  }

  try {
    const granted = await manager.persist();
    return granted === true ? "persisted" : "denied";
  } catch {
    return "unknown";
  }
}
