/**
 * UI-only helpers for the auto-lock experience (issue #19).
 *
 * Session internals live in `lib/wallet/session.ts` and are maintainer-only;
 * this module reads the existing exported timeout constant and shapes copy
 * and timing for the warning UI. It never changes lock timing or persists
 * anything.
 */

import { INACTIVITY_TIMEOUT_MS } from "./wallet/session";

/** How long before the idle auto-lock the warning appears. */
export const AUTO_LOCK_WARNING_LEAD_MS = 30_000;

/** Why the session locked, as far as the UI can observe. */
export type LockReason = "idle" | "manual" | "tab-hidden";

/** Classify a locked transition using only UI-observable signals. */
export function resolveLockReason(input: {
  manual: boolean;
  tabHidden: boolean;
}): LockReason {
  if (input.manual) return "manual";
  return input.tabHidden ? "tab-hidden" : "idle";
}

/**
 * Monotonic time source for the countdown. Uses `performance.now()` so a
 * system clock change during the idle window cannot make the warning jump
 * negative or display a wrong remaining time.
 */
export function monotonicNow(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/** Whole seconds remaining until the deadline, clamped at zero. */
export function secondsRemaining(deadlineMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
}

export interface LockReasonCopy {
  title: string;
  body: string;
}

/** Copy shown on /unlock explaining why the wallet locked. */
export function lockReasonCopy(
  reason: LockReason,
  idleMinutes = Math.round(INACTIVITY_TIMEOUT_MS / 60_000)
): LockReasonCopy {
  if (reason === "manual") {
    return {
      title: "You locked this wallet",
      body: "The stored wallet is still in this browser. Enter your password to unlock it again. Anything typed in an unsent form was cleared — Nyx does not save passwords, secret keys, amounts, or signed transactions to restore a form.",
    };
  }
  if (reason === "tab-hidden") {
    return {
      title: "Locked after inactivity in a background tab",
      body: `This tab was in the background and had no activity for ${idleMinutes} minutes. Background time counts toward auto-lock. Nothing was sent, and unsent form input was not saved; re-enter details and review them again after unlocking.`,
    };
  }
  return {
    title: `Locked after ${idleMinutes} minutes without activity`,
    body: "Nyx locked itself to protect your key. Nothing was sent. Anything typed in an unsent form was not saved; after unlocking, re-enter the details and review them again before sending.",
  };
}

/** Delay before the warning appears after unlock/activity. */
export function warningDelayMs(
  leadMs = AUTO_LOCK_WARNING_LEAD_MS,
  inactivityMs = INACTIVITY_TIMEOUT_MS
): number {
  return Math.max(0, inactivityMs - leadMs);
}
