import { stellarConfig } from "./config";
import { withTimeout } from "./client";

/** What one Friendbot request ended as, in words the UI can act on. */
export type FriendbotOutcome =
  "funded" | "already-funded" | "rate-limited" | "unreachable" | "unavailable";

export interface FriendbotOptions {
  /** Endpoint override for tests; defaults to the configured network. */
  friendbotUrl?: string | null;
  /** Fetch override for tests. */
  fetchFn?: typeof fetch;
}

/**
 * Ask Friendbot to fund a testnet account.
 *
 * Testnet only by construction: mainnet config has a null friendbotUrl,
 * and this returns "unavailable" without any request in that case.
 * Every other ending is a typed outcome, never a thrown raw error, so
 * the caller can show a specific, retryable message for each one.
 */
export async function requestFriendbotFunding(
  publicKey: string,
  options: FriendbotOptions = {}
): Promise<FriendbotOutcome> {
  const base =
    options.friendbotUrl === undefined
      ? stellarConfig.friendbotUrl
      : options.friendbotUrl;
  if (!base) return "unavailable";

  const fetchFn = options.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await withTimeout(
      fetchFn(`${base}?addr=${encodeURIComponent(publicKey)}`)
    );
  } catch {
    return "unreachable";
  }

  if (response.ok) return "funded";
  if (response.status === 429) return "rate-limited";

  const body = await response.text().catch(() => "");
  if (/already.*(funded|exists)|account.*exists/i.test(body)) {
    return "already-funded";
  }
  return "unreachable";
}

/** Plain message for each outcome, shared by every surface that shows one. */
export const FRIENDBOT_MESSAGES: Record<FriendbotOutcome, string> = {
  funded: "Friendbot sent test XLM. Waiting for your balance to show…",
  "already-funded": "This account is already funded on testnet. Refreshing your balance…",
  "rate-limited":
    "Friendbot is rate-limiting requests right now. Wait a minute, then try again.",
  unreachable: "Could not reach Friendbot. Check your connection, then try again.",
  unavailable: "Friendbot only exists on testnet, so there is nothing to request here.",
};

export interface ConfirmFundingOptions {
  /** Refresh balances once. */
  refresh: () => Promise<void>;
  /** True once the account shows as funded after a refresh. */
  isFunded: () => boolean;
  /** True while the tab is hidden; hidden waits never use a poll. */
  isHidden: () => boolean;
  /** False after lock or unmount; polling stops at once. */
  isActive: () => boolean;
  /** Wait between checks, the minimum refresh interval in the app. */
  wait: () => Promise<void>;
  /** Real refreshes allowed before giving up. Defaults to 6. */
  maxPolls?: number;
}

/**
 * Poll until the funded balance shows. A hidden tab only waits: those
 * waits do not count against maxPolls, so coming back to the tab still
 * gets the full set of refreshes. Returns true when funded.
 */
export async function confirmFriendbotFunding(
  options: ConfirmFundingOptions
): Promise<boolean> {
  const maxPolls = options.maxPolls ?? 6;
  let polls = 0;
  while (polls < maxPolls) {
    if (!options.isActive()) return false;
    if (options.isHidden()) {
      await options.wait();
      continue;
    }
    polls++;
    await options.refresh();
    if (!options.isActive()) return false;
    if (options.isFunded()) return true;
    if (polls < maxPolls) await options.wait();
  }
  return false;
}
