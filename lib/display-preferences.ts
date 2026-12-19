/**
 * Display preferences: text size and density.
 *
 * Non-secret only. The stored payload is versioned so a future shape can
 * replace it cleanly, and anything missing, corrupt, or from another
 * version falls back to the defaults. Nothing here touches the keystore
 * or the lock/session state, so the preference can be set while locked
 * without exposing wallet content.
 */

export type TextSize = "default" | "large";
export type Density = "comfortable" | "compact";

export interface DisplayPreferences {
  textSize: TextSize;
  density: Density;
}

export const DISPLAY_PREFERENCES_STORAGE_KEY = "nyx.display-preferences.v1";
export const DISPLAY_PREFERENCES_VERSION = 1;

export const DEFAULT_DISPLAY_PREFERENCES: DisplayPreferences = {
  textSize: "default",
  density: "comfortable",
};

interface StoredDisplayPreferences extends DisplayPreferences {
  version: number;
}

function isTextSize(value: unknown): value is TextSize {
  return value === "default" || value === "large";
}

function isDensity(value: unknown): value is Density {
  return value === "comfortable" || value === "compact";
}

/**
 * Parse a stored payload. Unknown versions and corrupt JSON return the
 * defaults whole. A known version with one bad field keeps the good field
 * and defaults the bad one, so a single stray value does not reset both.
 */
export function parseDisplayPreferences(raw: string | null): DisplayPreferences {
  if (!raw) return { ...DEFAULT_DISPLAY_PREFERENCES };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_DISPLAY_PREFERENCES };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { ...DEFAULT_DISPLAY_PREFERENCES };
  }
  const stored = parsed as Partial<StoredDisplayPreferences>;
  if (stored.version !== DISPLAY_PREFERENCES_VERSION) {
    return { ...DEFAULT_DISPLAY_PREFERENCES };
  }
  return {
    textSize: isTextSize(stored.textSize)
      ? stored.textSize
      : DEFAULT_DISPLAY_PREFERENCES.textSize,
    density: isDensity(stored.density)
      ? stored.density
      : DEFAULT_DISPLAY_PREFERENCES.density,
  };
}

export function serializeDisplayPreferences(prefs: DisplayPreferences): string {
  const stored: StoredDisplayPreferences = {
    version: DISPLAY_PREFERENCES_VERSION,
    textSize: prefs.textSize,
    density: prefs.density,
  };
  return JSON.stringify(stored);
}

/** Minimal storage shape so tests use a Map and the browser passes localStorage. */
export interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function loadDisplayPreferences(
  storage: PreferenceStorage | null
): DisplayPreferences {
  if (!storage) return { ...DEFAULT_DISPLAY_PREFERENCES };
  try {
    return parseDisplayPreferences(storage.getItem(DISPLAY_PREFERENCES_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_DISPLAY_PREFERENCES };
  }
}

export function saveDisplayPreferences(
  storage: PreferenceStorage | null,
  prefs: DisplayPreferences
): void {
  if (!storage) return;
  try {
    storage.setItem(DISPLAY_PREFERENCES_STORAGE_KEY, serializeDisplayPreferences(prefs));
  } catch {
    // Private mode or a full store: the choice still applies for this
    // session through applyDisplayPreferences, it just will not persist.
  }
}

export function clearDisplayPreferences(storage: PreferenceStorage | null): void {
  if (!storage) return;
  try {
    storage.removeItem(DISPLAY_PREFERENCES_STORAGE_KEY);
  } catch {
    // Nothing to clear if the store is unavailable.
  }
}

/** Browser storage, or null where localStorage is unavailable. */
export function browserPreferenceStorage(): PreferenceStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Apply preferences to the root element. globals.css keys the font scale
 * and spacing variables off these data attributes, so every screen picks
 * the choice up without per-screen wiring.
 */
export function applyDisplayPreferences(
  prefs: DisplayPreferences,
  root?: { dataset: Record<string, string | undefined> }
): void {
  const target =
    root ?? (typeof document !== "undefined" ? document.documentElement : null);
  if (!target) return;
  target.dataset.textSize = prefs.textSize;
  target.dataset.density = prefs.density;
}

/**
 * Pre-paint script for app/layout.tsx. Runs before first paint so a saved
 * large/comfortable choice does not flash at the default size on reload.
 * It mirrors parseDisplayPreferences for the fields it needs and never
 * throws: any problem leaves the defaults in place.
 */
export const DISPLAY_PREFERENCES_SCRIPT = `(function(){try{var raw=window.localStorage.getItem(${JSON.stringify(
  DISPLAY_PREFERENCES_STORAGE_KEY
)});var prefs={textSize:"default",density:"comfortable"};if(raw){var parsed=JSON.parse(raw);if(parsed&&parsed.version===${DISPLAY_PREFERENCES_VERSION}){if(parsed.textSize==="large"||parsed.textSize==="default")prefs.textSize=parsed.textSize;if(parsed.density==="compact"||parsed.density==="comfortable")prefs.density=parsed.density;}}document.documentElement.dataset.textSize=prefs.textSize;document.documentElement.dataset.density=prefs.density;}catch(e){document.documentElement.dataset.textSize="default";document.documentElement.dataset.density="comfortable";}})();`;
