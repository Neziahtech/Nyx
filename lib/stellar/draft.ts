import type { StellarNetwork } from "../env";
import { getNonSecretStorage, type NonSecretStorage } from "../wallet/storage";
import type { Balance } from "./account";
import { horizon, withTimeout } from "./client";
import { horizonStatus } from "./retry";
import {
  containsSecretKeyShape,
  isDraftAmountInput,
  isValidAddress,
  isValidAssetCode,
  isValidIssuer,
  isValidMemo,
} from "./validation";

/**
 * Resumable send-draft persistence and UI state machine (issue #36).
 *
 * Pure, UI-free module: persists only non-secret form fields (never keys,
 * passwords, session material, signed XDR, or built transactions) with a
 * strict schema version, network tag, TTL expiry, and lock grace window.
 * Restoring a draft always lands in "editing" — never "reviewing" or
 * "submitting" — and requires fresh validation before review is reachable.
 */

export const SEND_DRAFT_STORAGE_KEY = "nyx.send_draft.v1";
export const SEND_DRAFT_SCHEMA_VERSION = 1;
/** Drafts expire after 30 minutes of inactivity. */
export const SEND_DRAFT_MAX_AGE_MS = 30 * 60 * 1000;
/**
 * Short grace window after wallet lock: quick lock/unlock keeps the draft
 * (always restored into editing + revalidated); locking longer discards it.
 */
export const SEND_DRAFT_LOCK_GRACE_MS = 2 * 60 * 1000;

/** Memo types that round-trip cleanly as plain non-secret draft strings. */
export type DraftMemoType = "none" | "text";

/** Explicit send-flow UI state machine phases. */
export type SendFlowPhase =
  "editing" | "reviewing" | "submitting" | "confirmed" | "failed";

export type SendFlowEvent =
  | { type: "RESTORE_DRAFT" }
  | { type: "EDIT" }
  | { type: "DISCARD_DRAFT" }
  | { type: "ENTER_REVIEW"; canEnterReview: boolean }
  | { type: "VALIDATION_FAILED" }
  | { type: "BACK_TO_EDIT" }
  | { type: "START_SUBMIT"; canSubmit: boolean }
  | { type: "SUBMIT_SUCCEEDED" }
  | { type: "SUBMIT_FAILED" }
  | { type: "RETRY_REVIEW" }
  | { type: "RESET" };

export type SendFlowTransitionResult =
  { ok: true; next: SendFlowPhase } | { ok: false; next: SendFlowPhase; reason: string };

/**
 * Guarded transition function for the send state machine:
 * editing -> reviewing -> submitting -> confirmed | failed.
 * Illegal transitions (such as submitting directly from editing or
 * confirmed, or editing while submitting) are refused without mutating phase.
 */
export function transitionSendFlow(
  current: SendFlowPhase,
  event: SendFlowEvent
): SendFlowTransitionResult {
  switch (current) {
    case "editing": {
      if (
        event.type === "RESTORE_DRAFT" ||
        event.type === "EDIT" ||
        event.type === "DISCARD_DRAFT" ||
        event.type === "VALIDATION_FAILED" ||
        event.type === "RESET"
      ) {
        return { ok: true, next: "editing" };
      }
      if (event.type === "ENTER_REVIEW") {
        if (!event.canEnterReview) {
          return {
            ok: false,
            next: "editing",
            reason: "Validation and account checks must pass before entering review.",
          };
        }
        return { ok: true, next: "reviewing" };
      }
      return {
        ok: false,
        next: "editing",
        reason: `Cannot perform ${event.type} while editing.`,
      };
    }

    case "reviewing": {
      if (
        event.type === "BACK_TO_EDIT" ||
        event.type === "EDIT" ||
        event.type === "DISCARD_DRAFT" ||
        event.type === "VALIDATION_FAILED" ||
        event.type === "RESET"
      ) {
        return { ok: true, next: "editing" };
      }
      if (event.type === "START_SUBMIT") {
        if (!event.canSubmit) {
          return {
            ok: false,
            next: "reviewing",
            reason: "Wallet must be unlocked and checks valid before submitting.",
          };
        }
        return { ok: true, next: "submitting" };
      }
      return {
        ok: false,
        next: "reviewing",
        reason: `Cannot perform ${event.type} while reviewing.`,
      };
    }

    case "submitting": {
      if (event.type === "SUBMIT_SUCCEEDED") {
        return { ok: true, next: "confirmed" };
      }
      if (event.type === "SUBMIT_FAILED") {
        return { ok: true, next: "failed" };
      }
      return {
        ok: false,
        next: "submitting",
        reason: `Cannot perform ${event.type} while submission is in flight.`,
      };
    }

    case "failed": {
      if (
        event.type === "BACK_TO_EDIT" ||
        event.type === "EDIT" ||
        event.type === "DISCARD_DRAFT" ||
        event.type === "VALIDATION_FAILED" ||
        event.type === "RESET"
      ) {
        return { ok: true, next: "editing" };
      }
      if (event.type === "RETRY_REVIEW") {
        return { ok: true, next: "reviewing" };
      }
      if (event.type === "START_SUBMIT") {
        if (!event.canSubmit) {
          return {
            ok: false,
            next: "failed",
            reason: "Review and validation must be re-checked before submitting again.",
          };
        }
        return { ok: true, next: "submitting" };
      }
      return {
        ok: false,
        next: "failed",
        reason: `Cannot perform ${event.type} from failed state.`,
      };
    }

    case "confirmed": {
      if (event.type === "RESET") {
        return { ok: true, next: "editing" };
      }
      return {
        ok: false,
        next: "confirmed",
        reason: `Cannot perform ${event.type} after transaction confirmation.`,
      };
    }
  }
}

export function canTransitionSendFlow(
  current: SendFlowPhase,
  event: SendFlowEvent
): boolean {
  return transitionSendFlow(current, event).ok;
}

/** Non-secret persisted send draft fields. */
export interface SendDraft {
  version: number;
  network: StellarNetwork;
  account: string;
  destination: string;
  assetCode: string;
  assetIssuer?: string;
  amount: string;
  memoType: DraftMemoType;
  memoValue: string;
  updatedAt: number;
  revision: number;
  tabId?: string;
}

export interface SendDraftInput {
  network: StellarNetwork;
  account: string;
  destination: string;
  assetCode: string;
  assetIssuer?: string;
  amount: string;
  memoType: string;
  memoValue: string;
  tabId?: string;
}

export type DraftDiscardReason =
  | "corrupt"
  | "wrong-version"
  | "wrong-network"
  | "wrong-account"
  | "expired"
  | "lock-expired"
  | "unsupported-memo"
  | "secret-rejected";

export type LoadDraftResult =
  | { status: "empty" }
  | { status: "restored"; draft: SendDraft }
  | { status: "discarded"; reason: DraftDiscardReason; message: string };

export type SaveDraftResult =
  | { ok: true; draft: SendDraft; serialized: string }
  | {
      ok: false;
      reason: "unsupported-memo" | "secret-rejected" | "invalid-fields" | "storage-error";
      message: string;
    };

const FORBIDDEN_SECRET_KEYS = new Set([
  "secret",
  "secretkey",
  "seed",
  "password",
  "passphrase",
  "mnemonic",
  "session",
  "signedxdr",
  "xdr",
  "transactionxdr",
  "builder",
]);

const ALLOWED_DRAFT_KEYS = new Set([
  "version",
  "network",
  "account",
  "destination",
  "assetCode",
  "assetIssuer",
  "amount",
  "memoType",
  "memoValue",
  "updatedAt",
  "revision",
  "tabId",
]);

function hasForbiddenKeys(record: Record<string, unknown>): boolean {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) return true;
    if (!ALLOWED_DRAFT_KEYS.has(key)) return true;
  }
  return false;
}

function hasSecretValue(fields: {
  destination: string;
  assetCode: string;
  assetIssuer?: string;
  amount: string;
  memoValue: string;
}): boolean {
  return (
    containsSecretKeyShape(fields.destination) ||
    containsSecretKeyShape(fields.assetCode) ||
    (fields.assetIssuer !== undefined && containsSecretKeyShape(fields.assetIssuer)) ||
    containsSecretKeyShape(fields.amount) ||
    containsSecretKeyShape(fields.memoValue)
  );
}

/** True when all user-editable draft fields are back to empty defaults. */
export function isEmptySendDraft(
  input: Pick<SendDraftInput, "destination" | "assetCode" | "amount" | "memoValue">
): boolean {
  return (
    input.destination.trim() === "" &&
    (input.assetCode === "" || input.assetCode === "native") &&
    input.amount.trim() === "" &&
    input.memoValue === ""
  );
}

/**
 * Validate and serialize non-secret send draft fields without touching floats
 * or allowing unsupported memo types or secret-like values.
 */
export function serializeSendDraft(
  input: SendDraftInput,
  options: { nowMs?: number; revision?: number } = {}
): SaveDraftResult {
  if (input.memoType !== "none" && input.memoType !== "text") {
    return {
      ok: false,
      reason: "unsupported-memo",
      message: `Memo type "${input.memoType}" cannot be saved in a local draft without alteration.`,
    };
  }
  if (!isValidAddress(input.account)) {
    return {
      ok: false,
      reason: "invalid-fields",
      message: "Cannot save a draft without a valid sender account.",
    };
  }
  if (
    hasSecretValue({
      destination: input.destination,
      assetCode: input.assetCode,
      assetIssuer: input.assetIssuer,
      amount: input.amount,
      memoValue: input.memoValue,
    })
  ) {
    return {
      ok: false,
      reason: "secret-rejected",
      message: "Secret-shaped input is never persisted to browser storage.",
    };
  }

  const assetCode = input.assetCode.trim() || "native";
  if (assetCode !== "native") {
    if (
      !isValidAssetCode(assetCode) ||
      !input.assetIssuer ||
      !isValidIssuer(input.assetIssuer)
    ) {
      return {
        ok: false,
        reason: "invalid-fields",
        message: "Draft asset must be XLM or a valid asset code and issuer.",
      };
    }
  }

  const amount = input.amount.trim();
  if (!isDraftAmountInput(amount)) {
    return {
      ok: false,
      reason: "invalid-fields",
      message: "Draft amount must be a decimal string with at most 7 decimal places.",
    };
  }

  const memoType: DraftMemoType =
    input.memoType === "text" && input.memoValue.length > 0 ? "text" : input.memoType;
  if (memoType === "text" && !isValidMemo(input.memoValue)) {
    return {
      ok: false,
      reason: "invalid-fields",
      message: "Memo exceeds 28 UTF-8 bytes.",
    };
  }

  const nowMs = options.nowMs ?? Date.now();
  const revision = options.revision ?? 1;
  const draft: SendDraft = {
    version: SEND_DRAFT_SCHEMA_VERSION,
    network: input.network,
    account: input.account.trim(),
    destination: input.destination.trim(),
    assetCode,
    ...(assetCode !== "native" && input.assetIssuer
      ? { assetIssuer: input.assetIssuer.trim() }
      : {}),
    amount,
    memoType,
    memoValue: memoType === "none" ? "" : input.memoValue,
    updatedAt: Math.floor(nowMs),
    revision,
    ...(input.tabId ? { tabId: input.tabId } : {}),
  };

  return {
    ok: true,
    draft,
    serialized: JSON.stringify(draft),
  };
}

/**
 * Parse and validate a raw stored send-draft string against schema version,
 * network, account, expiry, lock grace window, memo round-trip safety, and
 * absence of secrets or floating-point amount numbers.
 */
export function parseSendDraft(
  raw: string,
  options: {
    network: StellarNetwork;
    account?: string;
    nowMs?: number;
    maxAgeMs?: number;
    lockedAtMs?: number | null;
    lockGraceMs?: number;
  }
): LoadDraftResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      status: "discarded",
      reason: "corrupt",
      message: "Previous send draft was unreadable and has been discarded.",
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      status: "discarded",
      reason: "corrupt",
      message: "Previous send draft was damaged and has been discarded.",
    };
  }

  const obj = parsed as Record<string, unknown>;
  if (hasForbiddenKeys(obj)) {
    return {
      status: "discarded",
      reason: "secret-rejected",
      message: "Previous send draft contained unexpected fields and was discarded.",
    };
  }

  if (obj.version !== SEND_DRAFT_SCHEMA_VERSION) {
    return {
      status: "discarded",
      reason: "wrong-version",
      message: "Previous send draft used an outdated format and has been discarded.",
    };
  }

  if (obj.network !== "testnet" && obj.network !== "mainnet") {
    return {
      status: "discarded",
      reason: "corrupt",
      message: "Previous send draft had an invalid network and was discarded.",
    };
  }

  if (obj.network !== options.network) {
    return {
      status: "discarded",
      reason: "wrong-network",
      message: `Previous send draft belonged to ${obj.network} and was discarded for ${options.network}.`,
    };
  }

  if (typeof obj.account !== "string" || !isValidAddress(obj.account)) {
    return {
      status: "discarded",
      reason: "corrupt",
      message: "Previous send draft had an invalid account and was discarded.",
    };
  }

  if (options.account && obj.account !== options.account) {
    return {
      status: "discarded",
      reason: "wrong-account",
      message: "Previous send draft belonged to a different account and was discarded.",
    };
  }

  if (obj.memoType !== "none" && obj.memoType !== "text") {
    return {
      status: "discarded",
      reason: "unsupported-memo",
      message: "Previous send draft used an unsupported memo type and was discarded.",
    };
  }

  if (
    typeof obj.destination !== "string" ||
    typeof obj.assetCode !== "string" ||
    typeof obj.amount !== "string" ||
    typeof obj.memoValue !== "string" ||
    typeof obj.updatedAt !== "number" ||
    !Number.isFinite(obj.updatedAt) ||
    typeof obj.revision !== "number" ||
    !Number.isInteger(obj.revision) ||
    obj.revision < 0 ||
    (obj.tabId !== undefined && typeof obj.tabId !== "string")
  ) {
    return {
      status: "discarded",
      reason: "corrupt",
      message: "Previous send draft was incomplete and has been discarded.",
    };
  }

  if (obj.assetCode !== "native") {
    if (
      !isValidAssetCode(obj.assetCode) ||
      typeof obj.assetIssuer !== "string" ||
      !isValidIssuer(obj.assetIssuer)
    ) {
      return {
        status: "discarded",
        reason: "corrupt",
        message: "Previous send draft had an invalid asset and was discarded.",
      };
    }
  } else if (obj.assetIssuer !== undefined) {
    return {
      status: "discarded",
      reason: "corrupt",
      message: "Previous send draft had a conflicting native issuer and was discarded.",
    };
  }

  if (!isDraftAmountInput(obj.amount)) {
    return {
      status: "discarded",
      reason: "corrupt",
      message: "Previous send draft had an invalid amount and was discarded.",
    };
  }

  if (obj.memoType === "text" && !isValidMemo(obj.memoValue)) {
    return {
      status: "discarded",
      reason: "corrupt",
      message: "Previous send draft had an invalid memo and was discarded.",
    };
  }

  if (
    hasSecretValue({
      destination: obj.destination,
      assetCode: obj.assetCode,
      assetIssuer: typeof obj.assetIssuer === "string" ? obj.assetIssuer : undefined,
      amount: obj.amount,
      memoValue: obj.memoValue,
    })
  ) {
    return {
      status: "discarded",
      reason: "secret-rejected",
      message: "Previous send draft contained secret-shaped text and was discarded.",
    };
  }

  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? SEND_DRAFT_MAX_AGE_MS;
  if (obj.updatedAt > nowMs + 60_000 || nowMs - obj.updatedAt >= maxAgeMs) {
    return {
      status: "discarded",
      reason: "expired",
      message: "Previous send draft expired and has been discarded.",
    };
  }

  const lockGraceMs = options.lockGraceMs ?? SEND_DRAFT_LOCK_GRACE_MS;
  if (
    typeof options.lockedAtMs === "number" &&
    Number.isFinite(options.lockedAtMs) &&
    nowMs - options.lockedAtMs > lockGraceMs
  ) {
    return {
      status: "discarded",
      reason: "lock-expired",
      message: "Previous send draft cleared because the wallet remained locked.",
    };
  }

  const draft: SendDraft = {
    version: SEND_DRAFT_SCHEMA_VERSION,
    network: obj.network,
    account: obj.account,
    destination: obj.destination,
    assetCode: obj.assetCode,
    ...(typeof obj.assetIssuer === "string" ? { assetIssuer: obj.assetIssuer } : {}),
    amount: obj.amount,
    memoType: obj.memoType,
    memoValue: obj.memoType === "none" ? "" : obj.memoValue,
    updatedAt: obj.updatedAt,
    revision: obj.revision,
    ...(typeof obj.tabId === "string" ? { tabId: obj.tabId } : {}),
  };

  return { status: "restored", draft };
}

/** Save a validated non-secret send draft to storage. */
export function saveSendDraft(
  input: SendDraftInput,
  options: {
    storage?: NonSecretStorage | null;
    nowMs?: number;
    revision?: number;
  } = {}
): SaveDraftResult {
  const result = serializeSendDraft(input, options);
  if (!result.ok) return result;
  const backend = options.storage === undefined ? getNonSecretStorage() : options.storage;
  if (!backend) {
    return {
      ok: false,
      reason: "storage-error",
      message: "Browser storage is unavailable; draft cannot be saved.",
    };
  }
  try {
    backend.setItem(SEND_DRAFT_STORAGE_KEY, result.serialized);
    return result;
  } catch {
    return {
      ok: false,
      reason: "storage-error",
      message: "Browser storage refused the draft write.",
    };
  }
}

/**
 * Load a send draft from storage; if expired, corrupt, wrong-version,
 * wrong-network, or past the lock grace window, delete it from storage and
 * return a non-blocking discard notice.
 */
export function loadSendDraft(options: {
  network: StellarNetwork;
  account?: string;
  storage?: NonSecretStorage | null;
  nowMs?: number;
  maxAgeMs?: number;
  lockedAtMs?: number | null;
  lockGraceMs?: number;
}): LoadDraftResult {
  const backend = options.storage === undefined ? getNonSecretStorage() : options.storage;
  if (!backend) return { status: "empty" };
  let raw: string | null = null;
  try {
    raw = backend.getItem(SEND_DRAFT_STORAGE_KEY);
  } catch {
    return { status: "empty" };
  }
  if (raw === null) return { status: "empty" };

  const result = parseSendDraft(raw, options);
  if (result.status === "discarded") {
    try {
      backend.removeItem(SEND_DRAFT_STORAGE_KEY);
    } catch {
      // Ignore cleanup error on restricted storage.
    }
  }
  return result;
}

/** Remove any stored send draft. */
export function clearSendDraft(
  storage: NonSecretStorage | null = getNonSecretStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(SEND_DRAFT_STORAGE_KEY);
  } catch {
    // Ignore storage errors on clear.
  }
}

/**
 * Check whether the draft's asset is still held/trusted by the account.
 * Native XLM is always available once the account is funded; issued assets
 * require a matching code + issuer balance line.
 */
export function hasDraftAssetTrustline(
  assetCode: string,
  assetIssuer: string | undefined,
  balances: readonly Balance[]
): boolean {
  if (assetCode === "native") {
    return balances.some((b) => b.assetCode === "native");
  }
  return balances.some((b) => b.assetCode === assetCode && b.assetIssuer === assetIssuer);
}

export type DestinationCheckResult =
  | { status: "exists" }
  | { status: "missing"; message: string }
  | { status: "error"; message: string };

/**
 * Read-only check that a destination G-address exists on the network (was not
 * deleted/merged and is funded).
 */
export async function checkDestinationAccount(
  address: string,
  fetchAccount: (addr: string) => Promise<unknown> = (addr) =>
    withTimeout(horizon.accounts().accountId(addr).call())
): Promise<DestinationCheckResult> {
  const trimmed = address.trim();
  if (!isValidAddress(trimmed)) {
    return {
      status: "missing",
      message: "Enter a valid Stellar account address (starts with G, 56 characters).",
    };
  }
  try {
    await fetchAccount(trimmed);
    return { status: "exists" };
  } catch (error) {
    if (horizonStatus(error) === 404) {
      return {
        status: "missing",
        message:
          "Destination account does not exist on this network (unfunded or merged). Verify the address before sending.",
      };
    }
    return {
      status: "error",
      message: "Could not verify the destination account on Horizon right now.",
    };
  }
}
