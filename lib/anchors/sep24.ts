import {
  compareAmounts,
  isValidAddress,
  isValidAmount,
  isValidAssetCode,
  isValidIssuer,
  isValidMemo,
} from "../stellar/validation";
import {
  AnchorAuthError,
  authenticateWithAnchor,
  isSafeAnchorUrl,
  safeAnchorText,
  validateSep10Config,
  type ChallengeSigner,
  type Sep10AnchorConfig,
} from "./auth";

/**
 * SEP-24 interactive deposit/withdraw (issue #57).
 *
 * Nyx stays a client only: it authenticates with SEP-10 (see `./auth`),
 * asks the anchor to start an interactive session, launches the
 * anchor-hosted URL only after verifying its origin against the allowlisted
 * TRANSFER_SERVER_SEP0024 origin, listens for the completion postMessage
 * with strict origin + source-window checks, and persists the transaction
 * id locally so a reload, an abandoned popup, or a blocked popup never
 * loses or duplicates the session.
 *
 * Anchor-agnostic by design: no partner is named in code or fixtures.
 * {@link ANCHOR_ALLOWLIST} ships empty — until a maintainer adds a reviewed
 * anchor, the UI honestly reports that no anchor is configured. Tests and
 * future reviewed entries inject an {@link AnchorConfig} (plus fetch /
 * signer / storage) instead of reaching for globals.
 */

export type AnchorDirection = "deposit" | "withdraw";

/** One asset an allowlisted anchor supports. Omit `issuer` for native XLM. */
export interface AnchorAsset {
  code: string;
  issuer?: string;
}

/**
 * A reviewed allowlist entry. Every URL/key here is maintainer-reviewed
 * configuration, never user input and never fetched from stellar.toml at
 * runtime.
 */
export interface AnchorConfig extends Sep10AnchorConfig {
  /** Stable local id used in persisted pending records. */
  id: string;
  /** Display name shown on the "you are leaving Nyx" interstitial. */
  name: string;
  /** TRANSFER_SERVER_SEP0024 base URL from the anchor's stellar.toml. */
  transferServerSep24: string;
  /** Assets this anchor is allowlisted for in Nyx. */
  assets: AnchorAsset[];
}

/**
 * Reviewed anchors. Empty by default: no anchor is configured until a
 * maintainer reviews and adds one here. Do not add entries from user input.
 */
export const ANCHOR_ALLOWLIST: readonly AnchorConfig[] = [];

/** SEP-24 failure with a message that is safe to render as text. */
export class AnchorError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(safeAnchorText(message));
    this.name = "AnchorError";
    this.code = code;
  }
}

export { AnchorAuthError, safeAnchorText };
export type { ChallengeSigner };

/** Minimal storage surface (localStorage-shaped) for pending records. */
export interface AnchorStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Injectable dependencies for tests; production defaults are the browser's. */
export interface Sep24Deps {
  fetchFn?: typeof fetch;
  /** SEP-10 signer; defaults to the unlocked session via `./auth`. */
  sign?: ChallengeSigner;
  /** Token provider override (tests); defaults to SEP-10 authentication. */
  getToken?: (account: string) => Promise<string>;
  storage?: AnchorStorage | null;
  now?: () => number;
  signal?: AbortSignal;
}

function defaultStorage(): AnchorStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function parseTransferServer(config: AnchorConfig): URL {
  validateSep10Config(config);
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(config.id)) {
    throw new AnchorError("invalid_config", "The anchor id is not valid.");
  }
  if (!config.name.trim()) {
    throw new AnchorError("invalid_config", "The anchor name is not valid.");
  }
  let url: URL;
  try {
    url = new URL(config.transferServerSep24);
  } catch {
    throw new AnchorError(
      "invalid_config",
      "The anchor transfer server is not a valid URL."
    );
  }
  if (!isSafeAnchorUrl(url) || url.username || url.password) {
    throw new AnchorError(
      "invalid_config",
      "The anchor transfer server must be an https URL without embedded credentials."
    );
  }
  for (const asset of config.assets) {
    if (!isValidAssetCode(asset.code)) {
      throw new AnchorError(
        "invalid_config",
        "An allowlisted anchor asset code is invalid."
      );
    }
    if (asset.issuer !== undefined && !isValidIssuer(asset.issuer)) {
      throw new AnchorError(
        "invalid_config",
        "An allowlisted anchor asset issuer is invalid."
      );
    }
  }
  return url;
}

/** Validate an allowlist entry and return its transfer-server URL. */
export function validateAnchorConfig(config: AnchorConfig): URL {
  return parseTransferServer(config);
}

/** The one origin interactive URLs and postMessages may come from. */
export function allowedAnchorOrigin(config: AnchorConfig): string {
  return parseTransferServer(config).origin;
}

/**
 * Verify a URL the anchor handed us before opening it: it must parse, be
 * https (loopback http aside), carry no embedded credentials, and its
 * origin must exactly equal the allowlisted transfer-server origin.
 */
export function assertAllowedInteractiveUrl(config: AnchorConfig, raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AnchorError(
      "untrusted_url",
      "The anchor returned an interactive URL Nyx could not parse, so it was not opened."
    );
  }
  if (
    !isSafeAnchorUrl(url) ||
    url.username ||
    url.password ||
    url.origin !== allowedAnchorOrigin(config)
  ) {
    throw new AnchorError(
      "untrusted_url",
      "The anchor returned an interactive URL on an origin that is not allowlisted, so it was not opened."
    );
  }
  return url;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new AnchorError(
      "invalid_response",
      "The anchor returned a response Nyx could not read."
    );
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new AnchorError(
      "invalid_response",
      "The anchor returned a response Nyx could not read."
    );
  }
  return body as Record<string, unknown>;
}

function throwAnchorBodyError(body: Record<string, unknown>, fallback: string): never {
  const raw = typeof body.error === "string" ? safeAnchorText(body.error) : "";
  throw new AnchorError("anchor_error", raw || fallback);
}

async function anchorFetch(
  deps: Sep24Deps,
  url: string,
  init: RequestInit,
  unreachable: string
): Promise<Record<string, unknown>> {
  const fetchFn = deps.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(url, { ...init, signal: deps.signal });
  } catch {
    throw new AnchorError("network", unreachable);
  }
  const body = await readJson(response);
  if (!response.ok) {
    throwAnchorBodyError(body, "The anchor refused the request.");
  }
  return body;
}

function joinUrl(base: URL, path: string): string {
  const root = base.toString().replace(/\/+$/, "");
  return `${root}${path}`;
}

/** Per-asset limits from GET /info. Amounts stay decimal strings (no floats). */
export interface Sep24AssetInfo {
  enabled: boolean;
  minAmount?: string;
  maxAmount?: string;
  feeFixed?: string;
  feePercent?: string;
}

export interface Sep24Info {
  deposit: Record<string, Sep24AssetInfo>;
  withdraw: Record<string, Sep24AssetInfo>;
}

function parseAssetInfo(raw: unknown): Record<string, Sep24AssetInfo> {
  const out: Record<string, Sep24AssetInfo> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [code, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidAssetCode(code) || typeof value !== "object" || value === null) continue;
    const v = value as Record<string, unknown>;
    const amount = (x: unknown): string | undefined =>
      typeof x === "number" && Number.isFinite(x) && x >= 0
        ? String(x)
        : typeof x === "string" && /^\d+(\.\d{1,7})?$/.test(x)
          ? x
          : undefined;
    out[code] = {
      enabled: v.enabled === true,
      minAmount: amount(v.min_amount),
      maxAmount: amount(v.max_amount),
      feeFixed: amount(v.fee_fixed),
      feePercent: amount(v.fee_percent),
    };
  }
  return out;
}

/** GET {transfer}/info — what the anchor currently offers, per asset. */
export async function getSep24Info(
  config: AnchorConfig,
  deps: Sep24Deps = {}
): Promise<Sep24Info> {
  const base = parseTransferServer(config);
  const body = await anchorFetch(
    deps,
    joinUrl(base, "/info"),
    { method: "GET", headers: { Accept: "application/json" } },
    "Nyx could not reach the anchor. Check your connection and try again."
  );
  return {
    deposit: parseAssetInfo(body.deposit),
    withdraw: parseAssetInfo(body.withdraw),
  };
}

export interface InteractiveRequest {
  direction: AnchorDirection;
  assetCode: string;
  account: string;
  /** Optional decimal-string amount; validated exactly, never via floats. */
  amount?: string;
  /** Optional text memo (at most 28 UTF-8 bytes). */
  memo?: string;
}

export interface InteractiveSession {
  /** Anchor transaction id — persisted before the URL is ever opened. */
  id: string;
  /** Origin-verified interactive URL to launch. */
  url: string;
  direction: AnchorDirection;
  assetCode: string;
  /** True when an existing pending session was resumed instead of created. */
  resumed: boolean;
}

function validateInteractiveRequest(config: AnchorConfig, req: InteractiveRequest): void {
  if (req.direction !== "deposit" && req.direction !== "withdraw") {
    throw new AnchorError("invalid_request", "Choose deposit or withdraw.");
  }
  if (!isValidAssetCode(req.assetCode)) {
    throw new AnchorError("invalid_request", "That asset code is not valid.");
  }
  if (config.assets.length > 0 && !config.assets.some((a) => a.code === req.assetCode)) {
    throw new AnchorError(
      "invalid_request",
      "That asset is not allowlisted for this anchor in Nyx."
    );
  }
  if (!isValidAddress(req.account)) {
    throw new AnchorError("invalid_request", "Unlock a valid wallet account first.");
  }
  if (req.amount !== undefined && req.amount !== "" && !isValidAmount(req.amount)) {
    throw new AnchorError(
      "invalid_request",
      "Enter a positive amount with at most 7 decimal places."
    );
  }
  if (req.memo !== undefined && req.memo !== "" && !isValidMemo(req.memo)) {
    throw new AnchorError("invalid_request", "Memo must be at most 28 bytes.");
  }
}

/** Check an amount against /info limits with exact decimal comparison. */
export function assertAmountWithinInfo(
  amount: string,
  info: Sep24AssetInfo | undefined,
  assetCode: string
): void {
  if (!info) return;
  if (!info.enabled) {
    throw new AnchorError(
      "asset_disabled",
      `The anchor is not currently accepting ${assetCode} for this direction.`
    );
  }
  if (info.minAmount && compareAmounts(amount, info.minAmount) < 0) {
    throw new AnchorError(
      "amount_too_small",
      `The anchor's minimum for ${assetCode} is ${info.minAmount}.`
    );
  }
  if (info.maxAmount && compareAmounts(amount, info.maxAmount) > 0) {
    throw new AnchorError(
      "amount_too_large",
      `The anchor's maximum for ${assetCode} is ${info.maxAmount}.`
    );
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * POST /transactions/{deposit,withdraw}/interactive with the SEP-10 JWT.
 * The returned URL is origin-verified before this resolves; an
 * `interactive_customer_info_needed` (or any error) body surfaces the
 * anchor's message as safe text.
 */
export async function startInteractiveSession(
  config: AnchorConfig,
  req: InteractiveRequest,
  token: string,
  deps: Sep24Deps = {}
): Promise<InteractiveSession> {
  const base = parseTransferServer(config);
  validateInteractiveRequest(config, req);
  if (!token) {
    throw new AnchorError("not_authenticated", "Authenticate with the anchor first.");
  }
  const form = new URLSearchParams();
  form.set("asset_code", req.assetCode);
  form.set("account", req.account);
  if (req.amount) form.set("amount", req.amount.trim());
  if (req.memo) {
    form.set("memo", req.memo);
    form.set("memo_type", "text");
  }
  const body = await anchorFetch(
    deps,
    joinUrl(base, `/transactions/${req.direction}/interactive`),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    },
    "Nyx could not reach the anchor to start the session. Check your connection and try again."
  );
  if (body.type !== "interactive_customer_info_needed") {
    throwAnchorBodyError(body, "The anchor did not start an interactive session.");
  }
  const id = typeof body.id === "string" ? body.id.trim() : "";
  const rawUrl = typeof body.url === "string" ? body.url : "";
  if (!SAFE_ID.test(id)) {
    throw new AnchorError(
      "invalid_response",
      "The anchor did not return a valid transaction id, so the session was not opened."
    );
  }
  const url = assertAllowedInteractiveUrl(config, rawUrl);
  return {
    id,
    url: url.toString(),
    direction: req.direction,
    assetCode: req.assetCode,
    resumed: false,
  };
}

export interface Sep24TransactionStatus {
  id: string;
  status: string;
  kind?: string;
}

/** GET /transaction?id=… with the SEP-10 JWT (status polling / resume check). */
export async function getSep24Transaction(
  config: AnchorConfig,
  id: string,
  token: string,
  deps: Sep24Deps = {}
): Promise<Sep24TransactionStatus> {
  const base = parseTransferServer(config);
  if (!SAFE_ID.test(id)) {
    throw new AnchorError("invalid_request", "That transaction id is not valid.");
  }
  const url = new URL(joinUrl(base, "/transaction"));
  url.searchParams.set("id", id);
  const body = await anchorFetch(
    deps,
    url.toString(),
    {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    },
    "Nyx could not reach the anchor to check the transaction status."
  );
  const tx =
    typeof body.transaction === "object" && body.transaction !== null
      ? (body.transaction as Record<string, unknown>)
      : {};
  const status = typeof tx.status === "string" ? safeAnchorText(tx.status, 64) : "";
  if (!status) {
    throw new AnchorError(
      "invalid_response",
      "The anchor did not return a transaction status."
    );
  }
  return {
    id,
    status,
    kind: typeof tx.kind === "string" ? safeAnchorText(tx.kind, 32) : undefined,
  };
}

/* ------------------------------------------------------------------ */
/* Pending-session persistence: dedupe, resume, dismiss, reload-safe.  */
/* ------------------------------------------------------------------ */

export const PENDING_STORAGE_KEY = "nyx:anchors:sep24:pending:v1";

export interface PendingAnchorRecord {
  id: string;
  anchorId: string;
  anchorName: string;
  assetCode: string;
  assetIssuer?: string;
  direction: AnchorDirection;
  account: string;
  /** ISO timestamp of when the session was created in Nyx. */
  createdAt: string;
  /** "pending" until a verified callback/return marks it "returned". */
  state: "pending" | "returned";
  /** Anchor-reported status from the callback, as safe text. */
  status?: string;
  /** Origin-verified interactive URL, kept so the session can be resumed. */
  interactiveUrl?: string;
}

function isPendingRecord(raw: unknown): raw is PendingAnchorRecord {
  if (typeof raw !== "object" || raw === null) return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    SAFE_ID.test(r.id) &&
    typeof r.anchorId === "string" &&
    typeof r.anchorName === "string" &&
    typeof r.assetCode === "string" &&
    isValidAssetCode(r.assetCode) &&
    (r.assetIssuer === undefined ||
      (typeof r.assetIssuer === "string" && isValidIssuer(r.assetIssuer))) &&
    (r.direction === "deposit" || r.direction === "withdraw") &&
    typeof r.account === "string" &&
    isValidAddress(r.account) &&
    typeof r.createdAt === "string" &&
    !Number.isNaN(Date.parse(r.createdAt)) &&
    (r.state === "pending" || r.state === "returned") &&
    (r.status === undefined || typeof r.status === "string") &&
    (r.interactiveUrl === undefined || typeof r.interactiveUrl === "string")
  );
}

/**
 * Load persisted pending records. Malformed entries are dropped, and a
 * stored interactive URL is only kept if it still passes the origin check
 * against the matching allowlisted anchor — storage is not trusted input.
 */
export function loadPendingRecords(
  anchors: readonly AnchorConfig[] = ANCHOR_ALLOWLIST,
  storage: AnchorStorage | null = defaultStorage()
): PendingAnchorRecord[] {
  if (!storage) return [];
  let parsed: unknown;
  try {
    const raw = storage.getItem(PENDING_STORAGE_KEY);
    if (!raw) return [];
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const byId = new Map<string, PendingAnchorRecord>();
  for (const entry of parsed) {
    if (!isPendingRecord(entry) || byId.has(entry.id)) continue;
    const record: PendingAnchorRecord = {
      ...entry,
      anchorName: safeAnchorText(entry.anchorName, 80),
      status: entry.status ? safeAnchorText(entry.status, 64) : undefined,
    };
    if (record.interactiveUrl) {
      // Strip the URL only when its anchor is known and the origin no
      // longer matches. Unknown-anchor records keep theirs (so saving one
      // anchor's record never destroys another's); launching always
      // re-verifies the origin against the anchor config before opening.
      const anchor = anchors.find((a) => a.id === record.anchorId);
      if (anchor) {
        try {
          assertAllowedInteractiveUrl(anchor, record.interactiveUrl);
        } catch {
          delete record.interactiveUrl;
        }
      }
    }
    byId.set(record.id, record);
  }
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function writePendingRecords(
  records: PendingAnchorRecord[],
  storage: AnchorStorage | null
): PendingAnchorRecord[] {
  if (storage) {
    try {
      storage.setItem(PENDING_STORAGE_KEY, JSON.stringify(records));
    } catch {
      // Storage full/blocked: the in-memory list still drives this session,
      // and the caller surfaces state from the returned array.
    }
  }
  return records;
}

/** Insert or replace a record, deduped by transaction id. */
export function savePendingRecord(
  record: PendingAnchorRecord,
  anchors: readonly AnchorConfig[] = ANCHOR_ALLOWLIST,
  storage: AnchorStorage | null = defaultStorage()
): PendingAnchorRecord[] {
  const existing = loadPendingRecords(anchors, storage).filter((r) => r.id !== record.id);
  return writePendingRecords([record, ...existing], storage);
}

/** Remove a record (user dismissed an abandoned session). */
export function dismissPendingRecord(
  id: string,
  anchors: readonly AnchorConfig[] = ANCHOR_ALLOWLIST,
  storage: AnchorStorage | null = defaultStorage()
): PendingAnchorRecord[] {
  return writePendingRecords(
    loadPendingRecords(anchors, storage).filter((r) => r.id !== id),
    storage
  );
}

/** Mark a record returned (verified callback or matching return params). */
export function markPendingReturned(
  id: string,
  status?: string,
  anchors: readonly AnchorConfig[] = ANCHOR_ALLOWLIST,
  storage: AnchorStorage | null = defaultStorage()
): PendingAnchorRecord[] {
  const records = loadPendingRecords(anchors, storage).map((r) =>
    r.id === id
      ? {
          ...r,
          state: "returned" as const,
          status: status ? safeAnchorText(status, 64) : r.status,
        }
      : r
  );
  return writePendingRecords(records, storage);
}

/** SEP-24 statuses after which a session will not progress further. */
const TERMINAL_STATUSES = new Set([
  "completed",
  "error",
  "refunded",
  "expired",
  "no_market",
  "too_small",
  "too_large",
]);

/**
 * Record an anchor-reported status (from a status check). Only terminal
 * statuses move the record to "returned"; an in-progress status keeps it
 * pending and resumable.
 */
export function updatePendingStatus(
  id: string,
  status: string,
  anchors: readonly AnchorConfig[] = ANCHOR_ALLOWLIST,
  storage: AnchorStorage | null = defaultStorage()
): PendingAnchorRecord[] {
  const clean = safeAnchorText(status, 64);
  const records = loadPendingRecords(anchors, storage).map((r) =>
    r.id === id
      ? {
          ...r,
          status: clean,
          state: TERMINAL_STATUSES.has(clean) ? ("returned" as const) : r.state,
        }
      : r
  );
  return writePendingRecords(records, storage);
}

/** An existing still-pending session for the same anchor/account/asset/direction. */
export function findResumablePending(
  records: readonly PendingAnchorRecord[],
  config: AnchorConfig,
  req: InteractiveRequest
): PendingAnchorRecord | undefined {
  return records.find(
    (r) =>
      r.state === "pending" &&
      r.anchorId === config.id &&
      r.account === req.account &&
      r.assetCode === req.assetCode &&
      r.direction === req.direction
  );
}

/* ------------------------------------------------------------------ */
/* Callback handling: strict origin + source-window postMessage checks. */
/* ------------------------------------------------------------------ */

export interface AnchorCallback {
  id: string;
  status?: string;
}

export interface CallbackEventLike {
  origin: string;
  source: unknown;
  data: unknown;
}

/**
 * Parse a completion postMessage. Accepted only when `origin` exactly
 * equals the allowlisted transfer-server origin AND `source` is the exact
 * popup window Nyx opened. Forged, cross-origin, or wrong-window messages
 * return null and are ignored. Payload shapes accepted:
 * `{ transaction: { id, status } }`, `{ id, status }`, `{ transaction_id }`.
 */
export function parseAnchorCallback(
  event: CallbackEventLike,
  config: AnchorConfig,
  expectedSource: unknown
): AnchorCallback | null {
  if (!expectedSource || event.source !== expectedSource) return null;
  if (event.origin !== allowedAnchorOrigin(config)) return null;
  if (typeof event.data !== "object" || event.data === null) return null;
  const data = event.data as Record<string, unknown>;
  const tx =
    typeof data.transaction === "object" && data.transaction !== null
      ? (data.transaction as Record<string, unknown>)
      : data;
  const rawId =
    typeof tx.id === "string"
      ? tx.id
      : typeof data.transaction_id === "string"
        ? data.transaction_id
        : "";
  const id = rawId.trim();
  if (!SAFE_ID.test(id)) return null;
  const status =
    typeof tx.status === "string" ? safeAnchorText(tx.status, 64) : undefined;
  return { id, status: status || undefined };
}

/**
 * Parse same-tab return parameters (`?anchor_tx_id=…&status=…`, also
 * `transaction_id`/`id`). Callers must only honour an id that matches an
 * existing pending record — a crafted link must not create records.
 */
export function parseReturnParams(search: string): AnchorCallback | null {
  const params = new URLSearchParams(search);
  const id = (
    params.get("anchor_tx_id") ??
    params.get("transaction_id") ??
    params.get("id") ??
    ""
  ).trim();
  if (!SAFE_ID.test(id)) return null;
  const status = params.get("status");
  return { id, status: status ? safeAnchorText(status, 64) : undefined };
}

/* ------------------------------------------------------------------ */
/* Launching: popup first, same-tab redirect when the popup is blocked */
/* ------------------------------------------------------------------ */

export interface LaunchDeps {
  openWindow?: (url: string) => Window | null;
  navigate?: (url: string) => void;
}

export type LaunchResult = { mode: "popup"; window: Window } | { mode: "redirect" };

/**
 * Open an origin-verified interactive URL in a popup; if the popup is
 * blocked (null or immediately closed), fall back to a same-tab redirect —
 * the pending record is already persisted, so returning to Nyx resumes it.
 *
 * The popup deliberately keeps its opener: SEP-24 completion is delivered
 * via `window.opener.postMessage`, which `noopener` would sever (and
 * `window.open(..., "noopener")` returns null, indistinguishable from a
 * blocked popup). The mitigations are the exact-origin allowlist check
 * before opening and the strict origin + source check on the callback.
 */
export function launchInteractiveUrl(
  config: AnchorConfig,
  rawUrl: string,
  deps: LaunchDeps = {}
): LaunchResult {
  const url = assertAllowedInteractiveUrl(config, rawUrl).toString();
  const openWindow =
    deps.openWindow ??
    ((target: string) =>
      typeof window === "undefined"
        ? null
        : window.open(target, "nyx-anchor", "popup,width=520,height=760"));
  const navigate =
    deps.navigate ??
    ((target: string) => {
      if (typeof window !== "undefined") window.location.assign(target);
    });
  const popup = openWindow(url);
  if (popup && !popup.closed) {
    try {
      popup.focus();
    } catch {
      // Focus is best-effort; the popup reference is what matters.
    }
    return { mode: "popup", window: popup };
  }
  navigate(url);
  return { mode: "redirect" };
}

/* ------------------------------------------------------------------ */
/* Client: auth + info + start with double-submit and dedupe guards.   */
/* ------------------------------------------------------------------ */

/**
 * Stateful helper binding one allowlisted anchor to its dependencies.
 * `start` is single-flight per request shape (double-submit returns the
 * same in-flight promise instead of creating two interactive sessions) and
 * resumes an existing pending session for the same
 * anchor/account/asset/direction instead of duplicating it — dismiss the
 * pending record first to start a fresh one.
 */
export class Sep24Client {
  private readonly config: AnchorConfig;
  private readonly deps: Sep24Deps;
  private readonly inFlight = new Map<string, Promise<InteractiveSession>>();

  constructor(config: AnchorConfig, deps: Sep24Deps = {}) {
    validateAnchorConfig(config);
    this.config = config;
    this.deps = deps;
  }

  get anchor(): AnchorConfig {
    return this.config;
  }

  info(): Promise<Sep24Info> {
    return getSep24Info(this.config, this.deps);
  }

  private token(account: string): Promise<string> {
    if (this.deps.getToken) return this.deps.getToken(account);
    return authenticateWithAnchor(this.config, account, {
      fetchFn: this.deps.fetchFn,
      sign: this.deps.sign,
      signal: this.deps.signal,
    });
  }

  start(req: InteractiveRequest): Promise<InteractiveSession> {
    validateInteractiveRequest(this.config, req);
    const key = [
      req.direction,
      req.assetCode,
      req.account,
      req.amount?.trim() ?? "",
      req.memo ?? "",
    ].join("|");
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const promise = this.startOnce(req).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  private async startOnce(req: InteractiveRequest): Promise<InteractiveSession> {
    const storage =
      this.deps.storage === undefined ? defaultStorage() : this.deps.storage;
    const resumable = findResumablePending(
      loadPendingRecords([this.config], storage),
      this.config,
      req
    );
    if (resumable?.interactiveUrl) {
      return {
        id: resumable.id,
        url: resumable.interactiveUrl,
        direction: resumable.direction,
        assetCode: resumable.assetCode,
        resumed: true,
      };
    }
    const token = await this.token(req.account);
    const session = await startInteractiveSession(this.config, req, token, this.deps);
    const asset = this.config.assets.find((a) => a.code === req.assetCode);
    // Persist before the URL is opened anywhere: reload/abandon-safe.
    savePendingRecord(
      {
        id: session.id,
        anchorId: this.config.id,
        anchorName: this.config.name,
        assetCode: req.assetCode,
        assetIssuer: asset?.issuer,
        direction: req.direction,
        account: req.account,
        createdAt: new Date(this.deps.now?.() ?? Date.now()).toISOString(),
        state: "pending",
        interactiveUrl: session.url,
      },
      [this.config],
      storage
    );
    return session;
  }

  async transactionStatus(id: string, account: string): Promise<Sep24TransactionStatus> {
    const token = await this.token(account);
    return getSep24Transaction(this.config, id, token, this.deps);
  }
}
