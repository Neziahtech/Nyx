import {
  ANCHOR_ALLOWLIST,
  anchorsForNetwork,
  type AnchorAsset,
  type AnchorConfig,
  type AnchorDirection,
  type PendingAnchorRecord,
} from "./sep24";
import { UNLIMITED_LIMIT } from "../stellar/trustlines";
import type { Balance, ReserveInfo } from "../stellar/account";
import { compareAmounts, subtractAmounts } from "../stellar/validation";

/**
 * Neutral anchor registry and flow helpers (issue #61).
 *
 * Derives what each allowlisted anchor can do from its reviewed config —
 * never from user input or a runtime stellar.toml — and keeps the flow's
 * pre-checks, duplicate-start guard, and screen-reader announcement
 * throttling as pure functions so they can be tested directly.
 */

/** Minimum spendable XLM kept for network fees before a flow is warned. */
export const ANCHOR_FLOW_MIN_FEE_XLM = "0.01";

/** Minimum gap between status-poll announcements to screen readers. */
export const STATUS_ANNOUNCE_MIN_INTERVAL_MS = 5_000;

export interface AnchorCapabilities {
  /** SEP-24 interactive deposit/withdraw. */
  sep24: boolean;
  /** SEP-6 API deposit/withdraw. */
  sep6: boolean;
  /** SEP-38 indicative quotes. */
  sep38: boolean;
}

export interface AnchorDirectoryEntry {
  anchor: AnchorConfig;
  capabilities: AnchorCapabilities;
  /** Short neutral summary; no partner or endorsement implied. */
  summary: string;
}

export function anchorCapabilities(anchor: AnchorConfig): AnchorCapabilities {
  return {
    sep24: Boolean(anchor.transferServerSep24),
    sep6: Boolean(anchor.sep6TransferServer),
    sep38: Boolean(anchor.quoteServer),
  };
}

/** Whether the anchor flow feature flag is on (off/0/false disables it). */
export function isAnchorFlowFlagEnabled(flag: string | undefined): boolean {
  if (flag === undefined) return true;
  const value = flag.trim().toLowerCase();
  return !(value === "off" || value === "false" || value === "0" || value === "no");
}

/** Read the public feature flag; Next inlines the literal member expression. */
export function anchorFlowEnabled(): boolean {
  return isAnchorFlowFlagEnabled(process.env.NEXT_PUBLIC_ANCHOR_FLOW);
}

export function anchorSummary(anchor: AnchorConfig): string {
  const caps = anchorCapabilities(anchor);
  const parts: string[] = [];
  if (caps.sep24) parts.push("Interactive (SEP-24)");
  if (caps.sep6) parts.push("API (SEP-6)");
  if (!parts.length) parts.push("No deposit/withdraw path configured");
  const assets = anchor.assets.map((a) => a.code).join(", ");
  return `${parts.join(" · ")} · Assets: ${assets || "none"}`;
}

/** Neutral directory for a network: allowlisted anchors plus capabilities. */
export function anchorDirectory(
  network: "testnet" | "mainnet",
  anchors: readonly AnchorConfig[] = ANCHOR_ALLOWLIST
): AnchorDirectoryEntry[] {
  return anchorsForNetwork(network, anchors).map((anchor) => ({
    anchor,
    capabilities: anchorCapabilities(anchor),
    summary: anchorSummary(anchor),
  }));
}

/** Protocol choices available for an anchor. */
export type AnchorProtocol = "sep24" | "sep6";

export function anchorProtocols(anchor: AnchorConfig): AnchorProtocol[] {
  const caps = anchorCapabilities(anchor);
  const protocols: AnchorProtocol[] = [];
  if (caps.sep24) protocols.push("sep24");
  if (caps.sep6) protocols.push("sep6");
  return protocols;
}

export interface PendingMatchQuery {
  anchorId: string;
  assetCode: string;
  direction: AnchorDirection;
  account: string;
}

/**
 * Duplicate-start guard: an existing non-terminal record for the same
 * anchor + asset + direction + account. While one exists, the flow must not
 * create a second session; it offers resume, status, or dismiss instead.
 */
export function findPendingMatch(
  records: readonly PendingAnchorRecord[],
  query: PendingMatchQuery
): PendingAnchorRecord | undefined {
  return records.find(
    (r) =>
      r.state === "pending" &&
      r.anchorId === query.anchorId &&
      r.assetCode === query.assetCode &&
      r.direction === query.direction &&
      r.account === query.account
  );
}

/** Records are tied to the account that started them; never resume another's. */
export function pendingBelongsToAccount(
  record: PendingAnchorRecord,
  account: string | null | undefined
): boolean {
  return Boolean(account) && record.account === account;
}

export type PreconditionCode = "unfunded" | "trustline-missing" | "reserve-low";

export interface PreconditionIssue {
  code: PreconditionCode;
  message: string;
  /** Link to a page that resolves the issue, when one exists. */
  action?: "fund" | "trustlines" | "receive";
  actionLabel?: string;
}

export interface AnchorPreconditionInput {
  asset: AnchorAsset | undefined;
  direction: AnchorDirection;
  balances: readonly Balance[];
  reserve: ReserveInfo | null;
  notFunded: boolean;
  accountReady: boolean;
}

/**
 * Trustline and reserve pre-checks shown before authentication is requested.
 * They use the same allowance/trustline data as the trustlines screen:
 * native XLM needs no trustline, an issued asset must be trusted with the
 * exact code AND issuer (unlimited limit as Nyx adds it), and the account
 * must keep a little spendable XLM for network fees after reserves.
 */
export function checkAnchorPreconditions(
  input: AnchorPreconditionInput
): PreconditionIssue[] {
  const issues: PreconditionIssue[] = [];
  if (!input.accountReady) return issues;
  if (input.notFunded) {
    issues.push({
      code: "unfunded",
      message:
        "This account does not exist on the network yet, so an anchor cannot deposit to it. Fund it first, then come back.",
      action: "fund",
      actionLabel: "Fund this account",
    });
    return issues;
  }
  const asset = input.asset;
  if (asset?.issuer) {
    const matching = input.balances.find(
      (b) => b.assetCode === asset.code && b.assetIssuer === asset.issuer
    );
    if (!matching) {
      issues.push({
        code: "trustline-missing",
        message: `You do not have a trustline for ${asset.code} from this issuer yet, so your account cannot receive or hold it. Add the trustline first (limit ${UNLIMITED_LIMIT} XLM/reserve rules apply), then start the ${input.direction}.`,
        action: "trustlines",
        actionLabel: "Add a trustline",
      });
    }
  }
  const native = input.balances.find((b) => b.assetCode === "native");
  if (native && input.reserve) {
    const spendable = subtractAmounts(native.total, input.reserve.totalReserved);
    if (compareAmounts(spendable, ANCHOR_FLOW_MIN_FEE_XLM) < 0) {
      issues.push({
        code: "reserve-low",
        message: `You have only ${spendable} XLM spendable after reserves. Keep at least ${ANCHOR_FLOW_MIN_FEE_XLM} XLM free for network fees, or the ${input.direction} may fail.`,
        action: "receive",
        actionLabel: "Receive XLM",
      });
    }
  }
  return issues;
}

export interface AnnouncementState {
  text: string;
  lastAt: number;
}

export interface AnnouncementUpdate extends AnnouncementState {
  changed: boolean;
}

/**
 * Throttle screen-reader announcements. Stage changes pass `force = true`;
 * repeated status-poll updates go through the throttle so polling cannot
 * flood the live region. A dropped candidate is announced later once the
 * interval has passed, since it still differs from `state.text`.
 */
export function nextAnnouncement(
  state: AnnouncementState,
  candidate: string,
  now: number,
  force = false,
  minIntervalMs: number = STATUS_ANNOUNCE_MIN_INTERVAL_MS
): AnnouncementUpdate {
  const text = candidate.trim();
  if (!text || text === state.text) return { ...state, changed: false };
  if (!force && state.lastAt > 0 && now - state.lastAt < minIntervalMs) {
    return { ...state, changed: false };
  }
  return { text, lastAt: now, changed: true };
}

/** Human-readable step labels for the flow's step indicator. */
export const ANCHOR_FLOW_STEPS = [
  "Details & quote",
  "Authenticate & start",
  "Open anchor / submit",
  "Track status",
] as const;
