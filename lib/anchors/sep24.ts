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
 * The only allowlisted entry is Stellar's own test anchor (maintainer-
 * approved on PR #180; not a commercial partner), enabled only on a
 * testnet config and labelled in the UI as a practice anchor. Tests and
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
  /** Optional TRANSFER_SERVER (SEP-6 API flow) base URL from stellar.toml. */
  sep6TransferServer?: string;
  /** Optional SEP-38 QUOTE_SERVER base URL from stellar.toml. */
  quoteServer?: string;
  /** Off-chain asset id used for SEP-38 quotes; defaults to iso4217:USD. */
  offChainAsset?: string;
  /** Assets this anchor is allowlisted for in Nyx. */
  assets: AnchorAsset[];
  /** Network this entry may run on; omitted means any configured network. */
  network?: "testnet" | "mainnet";
  /** Practice/test anchor: UI must label it testnet-only, no real cash. */
  practice?: boolean;
}

/**
 * Reviewed anchors. Do not add entries from user input.
 *
 * The single entry is Stellar's test anchor, approved by the maintainer on
 * PR #180 (values verified against
 * https://testanchor.stellar.org/.well-known/stellar.toml). SRT only, and
 * only on a testnet config — see {@link anchorsForNetwork}.
 */
export const ANCHOR_ALLOWLIST: readonly AnchorConfig[] = [
  {
    id: "sdf-test-anchor",
    name: "Stellar Test Anchor (practice)",
    homeDomain: "testanchor.stellar.org",
    webAuthEndpoint: "https://testanchor.stellar.org/auth",
    signingKey: "GCHLHDBOKG2JWMJQBTLSL5XG6NO7ESXI2TAQKZXCXWXB5WI2X6W233PR",
    transferServerSep24: "https://testanchor.stellar.org/sep24",
    assets: [
      {
        code: "SRT",
        issuer: "GCDNJUBQSX7AJWLJACMJ7I4BC3Z47BQUTMHEICZLE6MU4KQBRYG5JY6B",
      },
    ],
    network: "testnet",
    practice: true,
  },
];

/** Allowlisted anchors enabled on `network` (entries may pin a network). */
export function anchorsForNetwork(
  network: "testnet" | "mainnet",
  anchors: readonly AnchorConfig[] = ANCHOR_ALLOWLIST
): AnchorConfig[] {
  return anchors.filter((a) => a.network === undefined || a.network === network);
}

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
    // redirect: "error" — an allowlisted anchor endpoint must never bounce
    // Nyx (and its Authorization header) to a different origin.
    response = await fetchFn(url, { ...init, redirect: "error", signal: deps.signal });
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
  /**
   * Amount the session was started with, if any. Shown on the leaving-Nyx
   * interstitial so a resumed session never silently carries a different
   * amount than the one the user just entered.
   */
  amount?: string;
  /** Memo the session was started with, if any. Also shown pre-launch. */
  memo?: string;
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
    amount: req.amount?.trim() ? req.amount.trim() : undefined,
    memo: req.memo ? req.memo : undefined,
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

/**
 * How long a pending/returned record (and, while still pending, its
 * interactive URL) is kept on this device. Records at or past this age are
 * deleted from storage on load rather than accumulating account, amount,
 * memo, and session-URL data indefinitely. Seven days leaves room for slow
 * anchor KYC/settlement while bounding that retention.
 */
export const PENDING_RECORD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether an anchor-reported status is terminal (no further progress). */
export function isTerminalAnchorStatus(status?: string): boolean {
  return TERMINAL_STATUSES.has(status ?? "");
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

export interface PendingAnchorRecord {
  id: string;
  anchorId: string;
  anchorName: string;
  assetCode: string;
  assetIssuer?: string;
  direction: AnchorDirection;
  account: string;
  /**
   * Amount the session was started with: a decimal string, or `null` when
   * the user deliberately left it to choose at the anchor. `undefined` only
   * on records written before amount/memo were persisted — unknown, so such
   * a record must never be silently resumed for any request (see
   * {@link findResumablePending}); explicit Resume from the list still works
   * and the interstitial tells the user to confirm the amount at the anchor.
   */
  amount?: string | null;
  /** Memo the session was started with; same null/undefined rules as amount. */
  memo?: string | null;
  /** ISO timestamp of when the session was created in Nyx. */
  createdAt: string;
  /** "pending" until a verified callback/return marks it "returned". */
  state: "pending" | "returned";
  /** Which anchor protocol created the record; omitted means SEP-24. */
  protocol?: "sep24" | "sep6";
  /** Anchor-reported status from the callback, as safe text. */
  status?: string;
  /**
   * Origin-verified interactive URL, kept only while the session is still
   * pending so it can be resumed. Deleted as soon as the session returns or
   * reaches a terminal status — a session URL is a bearer-ish link and must
   * not linger in localStorage after it has served its purpose.
   */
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
    (r.amount === undefined ||
      r.amount === null ||
      (typeof r.amount === "string" && isValidAmount(r.amount))) &&
    (r.memo === undefined ||
      r.memo === null ||
      (typeof r.memo === "string" && isValidMemo(r.memo))) &&
    typeof r.createdAt === "string" &&
    !Number.isNaN(Date.parse(r.createdAt)) &&
    (r.state === "pending" || r.state === "returned") &&
    (r.protocol === undefined || r.protocol === "sep24" || r.protocol === "sep6") &&
    (r.status === undefined || typeof r.status === "string") &&
    (r.interactiveUrl === undefined || typeof r.interactiveUrl === "string")
  );
}

/**
 * Load persisted pending records. Malformed entries are dropped, records at
 * or past {@link PENDING_RECORD_MAX_AGE_MS} are expired, and a stored
 * interactive URL is only kept for a still-pending record whose URL still
 * passes the origin check against the matching allowlisted anchor —
 * storage is not trusted input. Returned/terminal records never keep their
 * URL (including ones written before that rule existed). Whenever load
 * drops or scrubs anything, the cleaned list is written back so the
 * deletion actually happens in storage, not just in memory.
 */
export function loadPendingRecords(
  anchors: readonly AnchorConfig[] = ANCHOR_ALLOWLIST,
  storage: AnchorStorage | null = defaultStorage(),
  nowMs: number = Date.now()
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
  let changed = false;
  for (const entry of parsed) {
    if (!isPendingRecord(entry) || byId.has(entry.id)) {
      changed = true;
      continue;
    }
    if (nowMs - Date.parse(entry.createdAt) >= PENDING_RECORD_MAX_AGE_MS) {
      changed = true;
      continue;
    }
    const record: PendingAnchorRecord = {
      ...entry,
      anchorName: safeAnchorText(entry.anchorName, 80),
      status: entry.status ? safeAnchorText(entry.status, 64) : undefined,
      // Normalise the "not specified" spellings new records are written
      // with; a legacy record's missing fields stay undefined (unknown).
      amount: typeof entry.amount === "string" ? entry.amount.trim() : entry.amount,
      memo: entry.memo === "" ? null : entry.memo,
    };
    if (record.amount !== entry.amount || record.memo !== entry.memo) {
      changed = true;
    }
    if (record.state === "returned" || TERMINAL_STATUSES.has(record.status ?? "")) {
      // Returned/terminal: the interactive URL must not remain stored.
      if (record.state !== "returned" || record.interactiveUrl) changed = true;
      record.state = "returned";
      delete record.interactiveUrl;
    } else if (record.interactiveUrl) {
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
          changed = true;
        }
      }
    }
    byId.set(record.id, record);
  }
  const records = [...byId.values()].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  );
  return changed ? writePendingRecords(records, storage) : records;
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
  storage: AnchorStorage | null = defaultStorage(),
  nowMs: number = Date.now()
): PendingAnchorRecord[] {
  const existing = loadPendingRecords(anchors, storage, nowMs).filter(
    (r) => r.id !== record.id
  );
  // A returned/terminal record is never (re-)saved with its interactive URL.
  const toSave: PendingAnchorRecord = { ...record };
  if (toSave.state === "returned" || TERMINAL_STATUSES.has(toSave.status ?? "")) {
    toSave.state = "returned";
    delete toSave.interactiveUrl;
  }
  return writePendingRecords([toSave, ...existing], storage);
}

/** Remove a record (user dismissed an abandoned session). */
export function dismissPendingRecord(
  id: string,
  anchors: readonly AnchorConfig[] = ANCHOR_ALLOWLIST,
  storage: AnchorStorage | null = defaultStorage(),
  nowMs: number = Date.now()
): PendingAnchorRecord[] {
  return writePendingRecords(
    loadPendingRecords(anchors, storage, nowMs).filter((r) => r.id !== id),
    storage
  );
}

/**
 * Mark a record returned (verified callback or matching return params).
 * The stored interactive URL is deleted in the same write: once the anchor
 * has reported back, the session link has no further use and must not stay
 * in localStorage.
 */
export function markPendingReturned(
  id: string,
  status?: string,
  anchors: readonly AnchorConfig[] = ANCHOR_ALLOWLIST,
  storage: AnchorStorage | null = defaultStorage(),
  nowMs: number = Date.now()
): PendingAnchorRecord[] {
  const records = loadPendingRecords(anchors, storage, nowMs).map((r) => {
    if (r.id !== id) return r;
    const returned: PendingAnchorRecord = {
      ...r,
      state: "returned",
      status: status ? safeAnchorText(status, 64) : r.status,
    };
    delete returned.interactiveUrl;
    return returned;
  });
  return writePendingRecords(records, storage);
}

/**
 * Record an anchor-reported status (from a status check). Only terminal
 * statuses move the record to "returned" (deleting its stored interactive
 * URL in the same write); an in-progress status keeps it pending and
 * resumable, URL included.
 */
export function updatePendingStatus(
  id: string,
  status: string,
  anchors: readonly AnchorConfig[] = ANCHOR_ALLOWLIST,
  storage: AnchorStorage | null = defaultStorage(),
  nowMs: number = Date.now()
): PendingAnchorRecord[] {
  const clean = safeAnchorText(status, 64);
  const terminal = TERMINAL_STATUSES.has(clean);
  const records = loadPendingRecords(anchors, storage, nowMs).map((r) => {
    if (r.id !== id) return r;
    const updated: PendingAnchorRecord = {
      ...r,
      status: clean,
      state: terminal ? "returned" : r.state,
    };
    if (terminal || updated.state === "returned") delete updated.interactiveUrl;
    return updated;
  });
  return writePendingRecords(records, storage);
}

/**
 * An existing still-pending session that may be resumed *silently* (i.e.
 * without the user explicitly picking it from the pending list): same
 * anchor/account/asset/direction AND exactly the same amount and memo as
 * the new request. Amounts compare as exact decimals ("25.50" is the same
 * amount as "25.5", never via floats); memos compare byte-for-byte, so a
 * trailing space is a different memo. "Not specified" (`null`) only matches
 * "not specified", and a legacy record whose amount/memo are unknown
 * (`undefined`) never matches — resuming it for a request that names a
 * different amount/memo than the session was created with would send the
 * user to the anchor under false pretences.
 */
export function findResumablePending(
  records: readonly PendingAnchorRecord[],
  config: AnchorConfig,
  req: InteractiveRequest
): PendingAnchorRecord | undefined {
  const reqAmount = req.amount?.trim() ? req.amount.trim() : null;
  const reqMemo = req.memo ? req.memo : null;
  return records.find((r) => {
    if (
      r.state !== "pending" ||
      !r.interactiveUrl ||
      r.anchorId !== config.id ||
      r.account !== req.account ||
      r.assetCode !== req.assetCode ||
      r.direction !== req.direction ||
      r.amount === undefined ||
      r.memo === undefined ||
      r.memo !== reqMemo
    ) {
      return false;
    }
    if (r.amount === null || reqAmount === null) return r.amount === reqAmount;
    return (
      isValidAmount(r.amount) &&
      isValidAmount(reqAmount) &&
      compareAmounts(r.amount, reqAmount) === 0
    );
  });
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
 * Whether a (already origin- and window-verified) callback belongs to a
 * session Nyx actually knows about: the currently active session, or a
 * still-pending record for the same anchor. A callback naming any other
 * transaction id — unknown, already returned, or another anchor's — must be
 * ignored entirely: it must not mark anything returned or be presented as
 * the result of a session the user started. Origin/window checks alone do
 * not establish that; the anchor window could be reporting on a session
 * Nyx never created (or one already dismissed/expired).
 */
export function shouldAcceptAnchorCallback(
  callback: AnchorCallback,
  activeSessionId: string | null | undefined,
  records: readonly PendingAnchorRecord[],
  anchorId?: string
): boolean {
  if (activeSessionId && callback.id === activeSessionId) return true;
  return records.some(
    (r) =>
      r.id === callback.id &&
      r.state === "pending" &&
      (anchorId === undefined || r.anchorId === anchorId)
  );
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
 * SECURITY EXCEPTION — popup without `noopener`, maintainer-approved
 * for the allowlisted testanchor.stellar.org origin only (PR #180): see the explicit comment at the `window.open` call below. Do
 * not copy this pattern elsewhere; every other external open in Nyx should
 * use `noopener`/`noreferrer`.
 */
export function launchInteractiveUrl(
  config: AnchorConfig,
  rawUrl: string,
  deps: LaunchDeps = {}
): LaunchResult {
  const url = assertAllowedInteractiveUrl(config, rawUrl).toString();
  const openWindow =
    deps.openWindow ??
    ((target: string) => {
      if (typeof window === "undefined") return null;
      // SECURITY EXCEPTION (maintainer-approved for this anchor only,
      // PR #180): this popup is
      // opened WITHOUT `noopener`/`noreferrer`, deliberately. SEP-24
      // completion is delivered by the anchor page calling
      // `window.opener.postMessage(...)`; `noopener` severs `window.opener`
      // (and makes `window.open` return null, indistinguishable from a
      // blocked popup), so the callback could never arrive and Nyx could
      // not verify which window sent it.
      //
      // Residual risk: the anchor page retains an opener reference and
      // could in principle navigate this tab (tabnabbing) or post messages
      // to it. That is accepted only for a maintainer-reviewed, allowlisted
      // anchor, and only with these mitigations, all of which must stay:
      //   1. `target` was just verified above to be on the exact
      //      allowlisted TRANSFER_SERVER_SEP0024 origin (https, no embedded
      //      credentials) — never a user- or anchor-supplied arbitrary URL.
      //   2. Callbacks are accepted only when `event.origin` exactly equals
      //      that origin AND `event.source` is this exact popup window
      //      (parseAnchorCallback).
      //   3. A callback is honoured only if its transaction id matches the
      //      active session or a still-pending record for this anchor
      //      (shouldAcceptAnchorCallback); everything else is ignored.
      // This approval is scoped to the allowlisted testanchor.stellar.org
      // origin; any future anchor needs its own sign-off, otherwise the
      // fallback is same-tab redirect for every launch (the `navigate`
      // path below), losing the postMessage callback but keeping
      // return-param/status recovery.
      return window.open(target, "nyx-anchor", "popup,width=520,height=760");
    });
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
 * silently resumes an existing pending session only when it matches the
 * request exactly — same anchor/account/asset/direction and the same
 * amount and memo (see {@link findResumablePending}). A request naming a
 * different amount or memo starts a new session instead of quietly
 * relaunching the old one under the new figures; the old record stays in
 * the pending list for the user to resume explicitly or dismiss.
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
    const nowMs = this.deps.now?.() ?? Date.now();
    const resumable = findResumablePending(
      loadPendingRecords([this.config], storage, nowMs),
      this.config,
      req
    );
    if (resumable?.interactiveUrl) {
      return {
        id: resumable.id,
        url: resumable.interactiveUrl,
        direction: resumable.direction,
        assetCode: resumable.assetCode,
        // Exact-match resume: these are the figures the session was
        // created with, and the interstitial shows them before launch.
        amount: resumable.amount ?? undefined,
        memo: resumable.memo ?? undefined,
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
        // Persist exactly what was requested (`null` = deliberately not
        // specified) so a later silent resume can require an exact match.
        amount: session.amount ?? null,
        memo: session.memo ?? null,
        createdAt: new Date(nowMs).toISOString(),
        state: "pending",
        interactiveUrl: session.url,
      },
      [this.config],
      storage,
      nowMs
    );
    return session;
  }

  async transactionStatus(id: string, account: string): Promise<Sep24TransactionStatus> {
    const token = await this.token(account);
    return getSep24Transaction(this.config, id, token, this.deps);
  }
}
