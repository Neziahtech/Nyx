import { compareAmounts } from "../stellar/validation";

/**
 * Local, non-secret display preferences for the asset lists: which assets
 * are pinned, and whether zero balances are hidden.
 *
 * Preferences live in localStorage on this device only, keyed by network
 * and account public key so one context never sees another's pins. They are
 * never synced and never contain key material. Storage that is missing,
 * full, corrupted, or from another schema version degrades to defaults (or
 * to session-only memory) without surfacing an error.
 */

/** Bump when the stored shape changes; other versions fall back to defaults. */
export const ASSET_PREFS_VERSION = 1;

const KEY_PREFIX = "nyx.assetprefs.v1";
const MAX_PINNED = 200;
/** XLM is "native"; issued assets are CODE:ISSUER with the full issuer. */
const ASSET_KEY_PATTERN = /^(native|[A-Za-z0-9]{1,12}:G[A-Z2-7]{55})$/;

export interface AssetPreferences {
  /** Asset keys (`native` or `CODE:ISSUER`), in the order they were pinned. */
  pinned: string[];
  hideZero: boolean;
}

/** Shared, never-mutated default used for server render and empty state. */
export const DEFAULT_ASSET_PREFERENCES: AssetPreferences = {
  pinned: [],
  hideZero: false,
};

export interface PreferenceContext {
  network: string;
  publicKey: string;
}

/** Minimal key-value surface so tests (and fallbacks) need no real localStorage. */
export interface PreferenceBackend {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface BalanceLike {
  assetCode: string;
  assetIssuer?: string;
  total: string;
}

/** Stable identifier for a balance: `native`, or `CODE:ISSUER` (never code alone). */
export function assetKeyOf(b: Pick<BalanceLike, "assetCode" | "assetIssuer">): string {
  return b.assetIssuer && b.assetCode !== "native"
    ? `${b.assetCode}:${b.assetIssuer}`
    : "native";
}

/** Parse a stored value, falling back to defaults on anything unexpected. */
export function parseStoredPreferences(raw: string | null): AssetPreferences {
  if (raw === null) return { pinned: [], hideZero: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) throw new Error("shape");
    const p = parsed as Record<string, unknown>;
    if (
      p.version !== ASSET_PREFS_VERSION ||
      typeof p.hideZero !== "boolean" ||
      !Array.isArray(p.pinned)
    ) {
      throw new Error("shape");
    }
    const pinned: string[] = [];
    for (const key of p.pinned) {
      if (
        typeof key === "string" &&
        ASSET_KEY_PATTERN.test(key) &&
        !pinned.includes(key) &&
        pinned.length < MAX_PINNED
      ) {
        pinned.push(key);
      }
    }
    return { pinned, hideZero: p.hideZero };
  } catch {
    return { pinned: [], hideZero: false };
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIssued(a: BalanceLike, b: BalanceLike): number {
  return (
    compareText(a.assetCode.toUpperCase(), b.assetCode.toUpperCase()) ||
    compareText(a.assetCode, b.assetCode) ||
    compareText(a.assetIssuer ?? "", b.assetIssuer ?? "")
  );
}

/**
 * Deterministic display order: pinned assets first (in pin order), then
 * XLM, then everything else alphabetically by code then issuer. Pins for
 * assets that are no longer held are ignored. A pin matches the full
 * `CODE:ISSUER`, so a copycat with the same code but another issuer is
 * never treated as pinned. Pure; does not mutate its input.
 */
export function orderBalances<T extends BalanceLike>(
  balances: readonly T[],
  pinned: readonly string[]
): T[] {
  const byKey = new Map<string, T>();
  for (const b of balances) {
    const key = assetKeyOf(b);
    if (!byKey.has(key)) byKey.set(key, b);
  }
  const first: T[] = [];
  const used = new Set<string>();
  for (const key of pinned) {
    const hit = byKey.get(key);
    if (hit && !used.has(key)) {
      first.push(hit);
      used.add(key);
    }
  }
  const rest = balances.filter((b) => !used.has(assetKeyOf(b)));
  const native = rest.filter((b) => assetKeyOf(b) === "native");
  const issued = rest.filter((b) => assetKeyOf(b) !== "native").sort(compareIssued);
  return [...first, ...native, ...issued];
}

/**
 * Apply the hide-zero preference. XLM and pinned assets are never hidden,
 * and the number of hidden rows is always returned so the UI can show it.
 */
export function applyHideZero<T extends BalanceLike>(
  balances: readonly T[],
  prefs: Pick<AssetPreferences, "pinned" | "hideZero">
): { visible: T[]; hiddenCount: number } {
  if (!prefs.hideZero) return { visible: [...balances], hiddenCount: 0 };
  const pinned = new Set(prefs.pinned);
  const visible = balances.filter((b) => {
    const key = assetKeyOf(b);
    return key === "native" || pinned.has(key) || compareAmounts(b.total, "0") !== 0;
  });
  return { visible, hiddenCount: balances.length - visible.length };
}

/**
 * Preference store over an injectable backend. Reads are cached per
 * context (stable references for `useSyncExternalStore`); writes persist
 * if they can and otherwise stay in memory for the session.
 */
export function createAssetPreferenceStore(backend: PreferenceBackend | null) {
  const sessionOnly = new Map<string, string>();
  const cache = new Map<string, AssetPreferences>();
  const listeners = new Set<() => void>();
  const keyOf = (ctx: PreferenceContext) =>
    `${KEY_PREFIX}:${ctx.network}:${ctx.publicKey}`;

  function get(ctx: PreferenceContext): AssetPreferences {
    const key = keyOf(ctx);
    const cached = cache.get(key);
    if (cached) return cached;
    let raw: string | null = sessionOnly.get(key) ?? null;
    if (raw === null && backend) {
      try {
        raw = backend.getItem(key);
      } catch {
        raw = null; // storage blocked: behave as if nothing is stored
      }
    }
    const prefs = parseStoredPreferences(raw);
    cache.set(key, prefs);
    return prefs;
  }

  function write(ctx: PreferenceContext, next: AssetPreferences) {
    const key = keyOf(ctx);
    cache.set(key, next);
    const raw = JSON.stringify({
      version: ASSET_PREFS_VERSION,
      pinned: next.pinned,
      hideZero: next.hideZero,
    });
    let persisted = false;
    if (backend) {
      try {
        backend.setItem(key, raw);
        persisted = true;
        sessionOnly.delete(key);
      } catch {
        // Quota or private mode: keep the choice for this session only.
      }
    }
    if (!persisted) sessionOnly.set(key, raw);
    listeners.forEach((listener) => listener());
  }

  return {
    get,
    togglePin(ctx: PreferenceContext, assetKey: string) {
      if (!ASSET_KEY_PATTERN.test(assetKey)) return;
      const current = get(ctx);
      const pinned = current.pinned.includes(assetKey)
        ? current.pinned.filter((k) => k !== assetKey)
        : [...current.pinned, assetKey].slice(-MAX_PINNED);
      write(ctx, { ...current, pinned });
    },
    setHideZero(ctx: PreferenceContext, hideZero: boolean) {
      const current = get(ctx);
      if (current.hideZero === hideZero) return;
      write(ctx, { ...current, hideZero });
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function browserBackend(): PreferenceBackend | null {
  if (typeof window === "undefined") return null;
  return {
    getItem: (key) => window.localStorage.getItem(key),
    setItem: (key, value) => window.localStorage.setItem(key, value),
  };
}

/** The app-wide store, backed by localStorage in the browser. */
export const assetPreferenceStore = createAssetPreferenceStore(browserBackend());
