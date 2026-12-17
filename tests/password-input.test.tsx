import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_AUTO_HIDE_MS,
  PasswordInput,
  readCapsLockState,
} from "../components/ui/PasswordInput";

describe("PasswordInput", () => {
  it("renders a masked password field with a non-submitting show toggle and live Caps Lock region", () => {
    const html = renderToStaticMarkup(
      <PasswordInput
        label="Password"
        autoComplete="new-password"
        hint="At least 12 characters."
      />
    );

    expect(html).toContain('type="password"');
    expect(html).toContain('autoComplete="new-password"');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="Show password"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("At least 12 characters.");
  });

  it("passes through current-password autoComplete and inline errors", () => {
    const html = renderToStaticMarkup(
      <PasswordInput
        label="Confirm password"
        autoComplete="current-password"
        error="The two passwords do not match."
      />
    );

    expect(html).toContain('autoComplete="current-password"');
    expect(html).toContain("The two passwords do not match.");
  });

  it("defines a positive auto-hide timeout", () => {
    expect(DEFAULT_AUTO_HIDE_MS).toBeGreaterThan(0);
  });
});

describe("readCapsLockState", () => {
  it("returns true when getModifierState('CapsLock') is true", () => {
    const fakeEvent = {
      getModifierState: (key: string) => key === "CapsLock",
    };
    expect(readCapsLockState(fakeEvent)).toBe(true);
  });

  it("returns false when getModifierState('CapsLock') is false", () => {
    const fakeEvent = {
      getModifierState: () => false,
    };
    expect(readCapsLockState(fakeEvent)).toBe(false);
  });

  it("returns false safely when getModifierState is missing", () => {
    expect(readCapsLockState(null)).toBe(false);
    expect(readCapsLockState(undefined)).toBe(false);
    expect(readCapsLockState({})).toBe(false);
  });
});
