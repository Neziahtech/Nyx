"use client";

import {
  forwardRef,
  useEffect,
  useState,
  type FocusEvent,
  type KeyboardEvent,
} from "react";

import { Input, type InputProps } from "./Input";

export const DEFAULT_AUTO_HIDE_MS = 15_000;

export interface PasswordInputProps extends Omit<InputProps, "type" | "endAdornment"> {
  /** Milliseconds before a revealed password automatically hides again. */
  autoHideMs?: number;
}

/**
 * Safely reads Caps Lock modifier state from keyboard/mouse events,
 * returning false on environments or events that lack `getModifierState`.
 */
export function readCapsLockState(event: unknown): boolean {
  if (
    event &&
    typeof event === "object" &&
    "getModifierState" in event &&
    typeof (event as { getModifierState?: unknown }).getModifierState === "function"
  ) {
    return Boolean(
      (event as { getModifierState: (key: string) => boolean }).getModifierState(
        "CapsLock"
      )
    );
  }
  return false;
}

/**
 * Password field wrapping `Input` with a keyboard-accessible show/hide toggle,
 * live Caps Lock warning, auto-hide on blur/timeout, and unmodified paste/autofill.
 */
export const PasswordInput = forwardRef<HTMLInputElement, PasswordInputProps>(
  function PasswordInput(
    { autoHideMs = DEFAULT_AUTO_HIDE_MS, onBlur, onKeyDown, onKeyUp, ...rest },
    ref
  ) {
    const [revealed, setRevealed] = useState(false);
    const [capsLockOn, setCapsLockOn] = useState(false);

    useEffect(() => {
      if (!revealed || autoHideMs <= 0) return;
      const timer = setTimeout(() => {
        setRevealed(false);
      }, autoHideMs);
      return () => clearTimeout(timer);
    }, [revealed, autoHideMs]);

    const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
      setCapsLockOn(readCapsLockState(e));
      onKeyDown?.(e);
    };

    const handleKeyUp = (e: KeyboardEvent<HTMLInputElement>) => {
      setCapsLockOn(readCapsLockState(e));
      onKeyUp?.(e);
    };

    const handleBlur = (e: FocusEvent<HTMLInputElement>) => {
      setRevealed(false);
      setCapsLockOn(false);
      onBlur?.(e);
    };

    return (
      <div className="flex flex-col gap-1">
        <Input
          ref={ref}
          type={revealed ? "text" : "password"}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onBlur={handleBlur}
          endAdornment={
            <button
              type="button"
              aria-pressed={revealed}
              aria-label={revealed ? "Hide password" : "Show password"}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setRevealed((prev) => !prev)}
              className="rounded-lg px-2 py-1 text-xs font-medium text-dim transition-colors hover:text-ink focus:outline-none focus:ring-2 focus:ring-blush-400"
            >
              {revealed ? "Hide" : "Show"}
            </button>
          }
          {...rest}
        />
        <p
          role="status"
          aria-live="polite"
          className={capsLockOn ? "text-xs font-medium text-blush-600" : "sr-only"}
        >
          {capsLockOn ? "Caps Lock is on." : ""}
        </p>
      </div>
    );
  }
);
