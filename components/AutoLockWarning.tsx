"use client";

import { useEffect, useState } from "react";

import {
  AUTO_LOCK_WARNING_LEAD_MS,
  monotonicNow,
  secondsRemaining,
  warningDelayMs,
} from "../lib/auto-lock-ui";
import { INACTIVITY_TIMEOUT_MS } from "../lib/wallet/session";
import { useWallet } from "./WalletProvider";

/**
 * Pre-lock warning UI (issue #19).
 *
 * Shows a non-modal countdown 30 seconds before the existing 5-minute idle
 * lock. It consumes only `walletStatus` from WalletProvider and mirrors the
 * session's existing activity events for rescheduling its own display. It
 * never calls `touchSession`, so the warning itself cannot extend the
 * session; the session's own timer locks on schedule even if this UI fails.
 *
 * Accessibility: no focus is stolen, no animation is used, text carries the
 * message (not colour alone), and a polite live region announces the warning
 * at useful thresholds for screen-reader users.
 */

export interface AutoLockWarningPolicy {
  /** Default false: the warning UI never extends the session. */
  allowExtend: boolean;
  /** Only rendered when `allowExtend` is true (maintainer-approved policy). */
  onExtend?: () => void;
  /** Override lead time for tests; defaults to 30 seconds. */
  warningLeadMs?: number;
}

export const DEFAULT_AUTO_LOCK_WARNING_POLICY: AutoLockWarningPolicy = {
  allowExtend: false,
};

/** Event names the session watchers treat as activity (read-only mirror). */
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "visibilitychange"] as const;

export function AutoLockWarning({
  policy = DEFAULT_AUTO_LOCK_WARNING_POLICY,
}: {
  policy?: AutoLockWarningPolicy;
}) {
  const { walletStatus } = useWallet();
  const active = walletStatus === "unlocked";
  const leadMs = policy.warningLeadMs ?? AUTO_LOCK_WARNING_LEAD_MS;
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);

  useEffect(() => {
    if (!active) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reset warning when the session leaves the unlocked state
      setSecondsLeft(null);
      return;
    }

    let warnTimer: ReturnType<typeof setTimeout> | null = null;
    let tickTimer: ReturnType<typeof setInterval> | null = null;

    const stopTimers = () => {
      if (warnTimer !== null) {
        clearTimeout(warnTimer);
        warnTimer = null;
      }
      if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
    };

    const schedule = () => {
      stopTimers();
      setSecondsLeft(null);
      const delay = warningDelayMs(leadMs, INACTIVITY_TIMEOUT_MS);
      warnTimer = setTimeout(() => {
        const deadline = monotonicNow() + leadMs;
        const update = () => {
          const left = secondsRemaining(deadline, monotonicNow());
          setSecondsLeft(left);
          if (left <= 0) stopTimers();
        };
        update();
        tickTimer = setInterval(update, 1000);
      }, delay);
    };

    schedule();
    for (const event of ACTIVITY_EVENTS) {
      window.addEventListener(event, schedule);
    }
    return () => {
      stopTimers();
      for (const event of ACTIVITY_EVENTS) {
        window.removeEventListener(event, schedule);
      }
    };
  }, [active, leadMs]);

  if (secondsLeft === null) return null;

  const totalSeconds = Math.ceil(leadMs / 1000);
  let announcement = "";
  if (secondsLeft === totalSeconds) {
    announcement = `Automatic lock in ${secondsLeft} seconds. Any click or key press resets the timer.`;
  } else if (secondsLeft === 10) {
    announcement = "Automatic lock in 10 seconds.";
  } else if (secondsLeft === 5) {
    announcement = "Automatic lock in 5 seconds.";
  } else if (secondsLeft === 1) {
    announcement = "Automatic lock in 1 second.";
  } else if (secondsLeft <= 0) {
    announcement = "Locking now.";
  }

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-40 flex justify-center px-4">
      <div className="pointer-events-auto max-w-sm rounded-xl border border-blush-200 bg-white px-4 py-3 text-sm text-ink shadow-card">
        <p className="font-medium">
          {secondsLeft > 0 ? `Automatic lock in ${secondsLeft}s` : "Automatic lock now"}
        </p>
        <p className="mt-1 text-xs text-dim">
          Any click or key press resets the timer. Unsent form input is not saved when Nyx
          locks.
        </p>
        {policy.allowExtend && policy.onExtend && (
          <button
            type="button"
            onClick={() => policy.onExtend?.()}
            className="mt-2 rounded-xl bg-blush-100 px-3 py-1 text-xs font-medium text-blush-600 hover:bg-blush-200"
          >
            Stay signed in
          </button>
        )}
        <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          {announcement}
        </p>
      </div>
    </div>
  );
}
