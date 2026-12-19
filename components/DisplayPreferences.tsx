"use client";

import { useEffect, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import {
  applyDisplayPreferences,
  browserPreferenceStorage,
  DEFAULT_DISPLAY_PREFERENCES,
  DISPLAY_PREFERENCES_STORAGE_KEY,
  loadDisplayPreferences,
  parseDisplayPreferences,
  saveDisplayPreferences,
  type Density,
  type DisplayPreferences as DisplayPreferencesValue,
  type TextSize,
} from "../lib/display-preferences";

const TEXT_SIZE_OPTIONS: { value: TextSize; label: string; hint: string }[] = [
  { value: "default", label: "Default", hint: "Standard text size" },
  { value: "large", label: "Large", hint: "Bigger text across the wallet" },
];

const DENSITY_OPTIONS: { value: Density; label: string; hint: string }[] = [
  { value: "comfortable", label: "Comfortable", hint: "More spacing" },
  { value: "compact", label: "Compact", hint: "Tighter lists, same tap targets" },
];

/**
 * Text size and density control. The choice is stored in localStorage as
 * a non-secret, versioned payload and applied to the root element, so it
 * covers dashboard, send, receive, trustlines, unlock, and history.
 */
export function DisplayPreferences() {
  const [prefs, setPrefs] = useState<DisplayPreferencesValue>(
    DEFAULT_DISPLAY_PREFERENCES
  );

  useEffect(() => {
    const loaded = loadDisplayPreferences(browserPreferenceStorage());
    // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing from localStorage (external system) on mount
    setPrefs(loaded);
    applyDisplayPreferences(loaded);

    const onStorage = (event: StorageEvent) => {
      if (event.key !== DISPLAY_PREFERENCES_STORAGE_KEY) return;
      const next = parseDisplayPreferences(event.newValue);
      setPrefs(next);
      applyDisplayPreferences(next);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const update = (next: DisplayPreferencesValue) => {
    setPrefs(next);
    applyDisplayPreferences(next);
    saveDisplayPreferences(browserPreferenceStorage(), next);
  };

  return (
    <Card>
      <CardTitle>Display</CardTitle>
      <p className="text-sm text-dim">
        Text size and spacing for the whole wallet. Saved on this device only.
      </p>
      <div className="mt-4 grid gap-5 sm:grid-cols-2">
        <fieldset>
          <legend className="text-sm font-medium text-ink">Text size</legend>
          <div className="mt-2 flex flex-col gap-2">
            {TEXT_SIZE_OPTIONS.map((option) => (
              <label
                key={option.value}
                className="flex min-h-[2.75rem] cursor-pointer items-center gap-3 rounded-xl border border-blush-200 px-3 py-2 has-[:checked]:border-blush-500 has-[:checked]:bg-blush-100 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-blush-400"
              >
                <input
                  type="radio"
                  name="nyx-text-size"
                  value={option.value}
                  checked={prefs.textSize === option.value}
                  onChange={() => update({ ...prefs, textSize: option.value })}
                  className="h-4 w-4 shrink-0 accent-blush-500"
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-ink">
                    {option.label}
                  </span>
                  <span className="block text-xs text-dim">{option.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend className="text-sm font-medium text-ink">Density</legend>
          <div className="mt-2 flex flex-col gap-2">
            {DENSITY_OPTIONS.map((option) => (
              <label
                key={option.value}
                className="flex min-h-[2.75rem] cursor-pointer items-center gap-3 rounded-xl border border-blush-200 px-3 py-2 has-[:checked]:border-blush-500 has-[:checked]:bg-blush-100 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-blush-400"
              >
                <input
                  type="radio"
                  name="nyx-density"
                  value={option.value}
                  checked={prefs.density === option.value}
                  onChange={() => update({ ...prefs, density: option.value })}
                  className="h-4 w-4 shrink-0 accent-blush-500"
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-ink">
                    {option.label}
                  </span>
                  <span className="block text-xs text-dim">{option.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      </div>
    </Card>
  );
}
