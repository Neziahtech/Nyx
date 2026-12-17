"use client";

import { useSyncExternalStore } from "react";

import {
  getThemePreferenceSnapshot,
  setThemePreference,
  subscribeToTheme,
  type ThemePreference,
} from "../lib/theme";

const OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

const SERVER_SNAPSHOT = (): ThemePreference => "light";

/**
 * Light / Dark / System theme switcher persisted in localStorage.
 * Updates `document.documentElement` immediately and follows OS changes when
 * "System" is selected.
 */
export function ThemeToggle() {
  const preference = useSyncExternalStore(
    subscribeToTheme,
    getThemePreferenceSnapshot,
    SERVER_SNAPSHOT
  );

  return (
    <div
      role="group"
      aria-label="Color theme"
      className="inline-flex items-center rounded-xl border border-blush-200 bg-blush-50 p-0.5 dark:border-blush-800 dark:bg-blush-950"
    >
      {OPTIONS.map((option) => {
        const active = preference === option.value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => setThemePreference(option.value)}
            className={`rounded-lg px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blush-400 ${
              active
                ? "bg-white text-blush-600 shadow-card dark:bg-blush-800 dark:text-blush-300"
                : "text-dim hover:text-ink dark:text-dim-dark dark:hover:text-ink-dark"
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
