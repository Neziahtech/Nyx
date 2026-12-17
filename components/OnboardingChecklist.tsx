"use client";

import { useCallback, useEffect, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { useWallet } from "./WalletProvider";
import { stellarConfig } from "../lib/stellar/config";
import { fetchHistoryPage } from "../lib/stellar/payments";
import { friendlyErrorMessage } from "../lib/errors";

// ---------------------------------------------------------------------------
// Step derivation — pure, exported for unit tests
// ---------------------------------------------------------------------------

/**
 * The three onboarding steps Nyx guides a new user through.
 *
 * Completion is derived from real account/chain state, never self-reported.
 * When a step's data is still loading the status is "unknown" so an
 * in-progress fetch never reads as "done".
 */
export interface OnboardingSteps {
  /** Account has an on-chain record (funded via Friendbot or a transfer). */
  funded: "done" | "pending" | "unknown";
  /**
   * Account holds at least one non-XLM asset trustline.
   * "unknown" while balances are loading.
   */
  hasTrustline: "done" | "pending" | "unknown";
  /**
   * Account has at least one payment in its history (sent or received).
   * "unknown" while the history fetch is in flight or if it errored —
   * a failed fetch must never read as "done" or "pending".
   */
  hasPayment: "done" | "pending" | "unknown";
}

export interface DeriveStepsInput {
  /** Whether the account has no on-chain record yet. */
  notFunded: boolean;
  /** Account-data load status from WalletProvider. */
  accountStatus: "loading" | "ready" | "error";
  /** Balances array from WalletProvider. Empty while loading. */
  balances: Array<{ assetCode: string }>;
  /** History-fetch result for the checklist's own one-time query. */
  historyStatus: "loading" | "empty" | "has-entries" | "error";
}

/**
 * Derive the three onboarding step states from account + history data.
 *
 * Rules:
 * - "unknown" while the relevant data is still loading or errored — a failed
 *   fetch must never read as done.
 * - "done" only when the evidence is unambiguous (funded, non-native balance
 *   present, or at least one history entry exists).
 * - "pending" otherwise (data loaded, condition not yet met).
 */
export function deriveOnboardingSteps({
  notFunded,
  accountStatus,
  balances,
  historyStatus,
}: DeriveStepsInput): OnboardingSteps {
  // --- Step 1: funded ---
  const funded: OnboardingSteps["funded"] =
    accountStatus === "loading" || accountStatus === "error"
      ? "unknown"
      : notFunded
        ? "pending"
        : "done";

  // --- Step 2: has trustline ---
  const hasTrustline: OnboardingSteps["hasTrustline"] =
    accountStatus === "loading" || accountStatus === "error"
      ? "unknown"
      : // A trustline only makes sense on a funded account.
        notFunded || !balances.some((b) => b.assetCode !== "native")
        ? "pending"
        : "done";

  // --- Step 3: has payment ---
  const hasPayment: OnboardingSteps["hasPayment"] =
    historyStatus === "loading" || historyStatus === "error"
      ? "unknown"
      : historyStatus === "has-entries"
        ? "done"
        : "pending";

  return { funded, hasTrustline, hasPayment };
}

/**
 * Returns true when every step is "done". Used to auto-hide the checklist
 * once all onboarding actions have been completed.
 */
export function allStepsDone(steps: OnboardingSteps): boolean {
  return (
    steps.funded === "done" &&
    steps.hasTrustline === "done" &&
    steps.hasPayment === "done"
  );
}

// ---------------------------------------------------------------------------
// Persistence helpers — dismiss state in localStorage
// ---------------------------------------------------------------------------

/** Versioned localStorage key so a schema change resets the stored state. */
const DISMISS_KEY = "nyx.onboarding.v1.dismissed";

function readDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISS_KEY) === "true";
  } catch {
    // localStorage unavailable (SSR, private browsing restrictions) —
    // show the checklist rather than hiding it silently.
    return false;
  }
}

function writeDismissed(value: boolean): void {
  try {
    if (value) {
      localStorage.setItem(DISMISS_KEY, "true");
    } else {
      localStorage.removeItem(DISMISS_KEY);
    }
  } catch {
    // Best-effort; if we cannot persist, the checklist just reappears on
    // next reload, which is acceptable.
  }
}

// ---------------------------------------------------------------------------
// Step UI helpers
// ---------------------------------------------------------------------------

type StepStatus = "done" | "pending" | "unknown";

function StepIcon({ status }: { status: StepStatus }) {
  if (status === "done") {
    return (
      <span
        aria-hidden="true"
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-success/10 text-success"
      >
        ✓
      </span>
    );
  }
  if (status === "pending") {
    return (
      <span
        aria-hidden="true"
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 border-blush-300 text-blush-300"
      >
        ○
      </span>
    );
  }
  // "unknown" — loading / error
  return (
    <span
      aria-hidden="true"
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blush-100 text-dim"
    >
      …
    </span>
  );
}

interface StepRowProps {
  status: StepStatus;
  label: string;
  description: string;
  /** Link text; shown only when status is "pending". */
  actionLabel?: string;
  /** href for the action link. */
  actionHref?: string;
}

function StepRow({ status, label, description, actionLabel, actionHref }: StepRowProps) {
  return (
    <li className="flex items-start gap-3 py-3">
      <StepIcon status={status} />
      <div className="min-w-0 flex-1">
        <p
          className={`text-sm font-medium ${
            status === "done" ? "text-dim line-through" : "text-ink"
          }`}
        >
          {label}
        </p>
        <p className="mt-0.5 text-xs text-dim">{description}</p>
        {status === "pending" && actionLabel && actionHref && (
          <a
            href={actionHref}
            className="mt-1 inline-block text-xs font-medium text-blush-500 hover:text-blush-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blush-500"
          >
            {actionLabel} →
          </a>
        )}
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// OnboardingChecklist component
// ---------------------------------------------------------------------------

/**
 * A dismissible three-step checklist that guides a new user from unfunded
 * account to first payment. Step completion is derived entirely from live
 * account/chain state — no self-reported clicks.
 *
 * Visibility rules:
 * - Hidden while the wallet is locked or not yet set up (WalletGate handles
 *   routing; this component never renders without a publicKey).
 * - Auto-hides once all three steps are "done".
 * - Dismissed state is persisted to localStorage (versioned key) and
 *   survives reload. Corrupted stored state defaults to showing the checklist.
 * - A "Dismiss" button lets users who don't need the guide skip it. A
 *   "Show setup guide" link re-surfaces it if dismissed before all done.
 *
 * Data sources:
 * - Steps 1 & 2: WalletProvider (account load status, notFunded, balances).
 * - Step 3: a one-time `fetchHistoryPage` call (limit 1) run once when the
 *   account is funded; result is cached in component state for the session.
 */
export function OnboardingChecklist() {
  const { publicKey, notFunded, balances, status: accountStatus } = useWallet();

  const [dismissed, setDismissed] = useState<boolean>(false);
  const [historyStatus, setHistoryStatus] = useState<
    "loading" | "empty" | "has-entries" | "error"
  >("loading");

  // Read dismiss state from localStorage after mount (not during SSR).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reading from localStorage (external system) on mount
    setDismissed(readDismissed());
  }, []);

  // Fetch one history entry to determine step 3 completion. Runs once when
  // the account is funded and ready; re-runs if publicKey changes (new
  // wallet session). A failed fetch leaves status as "error" — never "done".
  useEffect(() => {
    if (!publicKey || accountStatus === "loading" || notFunded) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- resetting to loading when preconditions not met (external state change)
      setHistoryStatus("loading");
      return;
    }
    if (accountStatus === "error") {
      setHistoryStatus("error");
      return;
    }
    let cancelled = false;
    setHistoryStatus("loading");
    fetchHistoryPage(publicKey)
      .then((page) => {
        if (cancelled) return;
        setHistoryStatus(page.entries.length > 0 ? "has-entries" : "empty");
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        // Log the friendly form; never expose raw errors.
        console.error(friendlyErrorMessage(e));
        setHistoryStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [publicKey, accountStatus, notFunded]);

  const steps = deriveOnboardingSteps({
    notFunded,
    accountStatus,
    balances,
    historyStatus,
  });

  const done = allStepsDone(steps);

  const handleDismiss = useCallback(() => {
    setDismissed(true);
    writeDismissed(true);
  }, []);

  const handleShow = useCallback(() => {
    setDismissed(false);
    writeDismissed(false);
  }, []);

  // Don't render anything if there is no active session — WalletGate
  // handles redirecting to /create or /unlock; we just stay invisible.
  if (!publicKey) return null;

  // Once all steps are done the checklist auto-hides permanently; there
  // is nothing left to guide.
  if (done) return null;

  if (dismissed) {
    return (
      <div className="flex justify-end">
        <button
          onClick={handleShow}
          className="text-xs font-medium text-dim hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blush-500"
        >
          Show setup guide ↓
        </button>
      </div>
    );
  }

  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <CardTitle>Get started with Nyx</CardTitle>
        <button
          onClick={handleDismiss}
          aria-label="Dismiss setup guide"
          className="mt-0.5 shrink-0 text-xs font-medium text-dim hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blush-500"
        >
          Dismiss
        </button>
      </div>

      <p className="mb-1 text-xs text-dim">
        This is testnet — play money only. No real funds are at risk.
      </p>

      <ul className="divide-y divide-blush-100" aria-label="Onboarding steps" role="list">
        <StepRow
          status={steps.funded}
          label="Fund your account"
          description={
            notFunded
              ? "Your account doesn't exist on-chain yet. Stellar accounts need a small starting balance (1 XLM) before they can receive or send anything."
              : steps.funded === "done"
                ? "Your account is funded and ready."
                : "Waiting for account data…"
          }
          actionLabel={
            stellarConfig.friendbotUrl ? "Fund with Friendbot (testnet)" : "Get funded"
          }
          actionHref={
            stellarConfig.friendbotUrl
              ? `${stellarConfig.friendbotUrl}?addr=${publicKey}`
              : "/receive"
          }
        />

        <StepRow
          status={steps.hasTrustline}
          label="Add a trustline"
          description="Trustlines let your account hold issued assets (like USDC or test tokens). XLM works without one, but most assets require you to opt in first."
          actionLabel="Manage trustlines"
          actionHref="/trustlines"
        />

        <StepRow
          status={steps.hasPayment}
          label="Make your first payment"
          description="Send XLM or a trusted asset to another account — or share your address to receive one. Each payment settles on the Stellar testnet in a few seconds."
          actionLabel="Send a payment"
          actionHref="/send"
        />
      </ul>

      {steps.funded === "done" && steps.hasTrustline === "pending" && (
        <p className="mt-3 text-xs text-dim">
          Reserve: Stellar locks 0.5 XLM per trustline you add. That XLM is returned when
          you remove the trustline.
        </p>
      )}
    </Card>
  );
}
