import { stellarConfig } from "./config";
import { isValidAddress, isValidAssetCode, isValidIssuer } from "./validation";

/**
 * Asset discovery for the trustline flow (issue #51), UI-free.
 *
 * Identity rule: an asset is its code **plus** its issuer. A code alone
 * identifies nothing — anyone can issue a copycat `USDC` — so every result
 * here is keyed, ranked, and displayed by code+issuer, and nothing in this
 * module endorses any issuer as "official". "Pinned" means only that the
 * caller passed the issuer in `pinnedIssuers` (e.g. issuers the user has
 * chosen to trust before); pinned issuers rank first, but the UI must label
 * them as pinned by the user, never as verified/official.
 *
 * Data source: Horizon asset discovery (`GET {horizonUrl}/assets` with
 * `asset_code` and/or `asset_issuer`), because it reflects the configured
 * network (testnet/mainnet per `lib/stellar/config.ts`), needs no new
 * dependency or third-party service, and is the only place a query leaves
 * the browser for. A curated in-repo list is supported as a fallback for
 * Horizon outages, but ships **empty** (`CURATED_ASSETS`): hardcoding
 * issuers would read as an endorsement, testnet issuers rotate, and a stale
 * hardcoded issuer is itself a spoofing risk. Maintainers (or a future
 * user-pinned store) can supply entries via `curatedAssets`/`pinnedIssuers`
 * without code changes here.
 *
 * Ranking policy (deterministic, fixture-tested — see
 * `tests/asset-search.test.ts`). Lexicographic, first differing key wins:
 *   1. exact code match (case-sensitive: `USDC` ≠ `usdc`, never merged);
 *   2. pinned issuer — a small pinned issuer beats a copycat with a huge
 *      trustline count, because counts can be inflated and pinning is the
 *      user's own prior decision;
 *   3. trustline count, descending (unknown counts last);
 *   4. has a home domain before not having one;
 *   5. asset code, then issuer, ascending by code unit (not locale), so
 *      ties always resolve the same way regardless of source order.
 *
 * Horizon `/assets` records do not reliably carry `home_domain` (it lives
 * on the issuer account), so a domain is shown only when the record or a
 * curated entry provides one; this module does not fan out one account
 * request per issuer. Unknown is displayed as unknown, never guessed.
 */

/** Default cap on returned results; exact/pinned matches are kept first. */
export const DEFAULT_MAX_RESULTS = 50;
/** Default cap on Horizon pages followed per search. */
export const DEFAULT_MAX_PAGES = 5;
/** Horizon page size requested (Horizon's maximum is 200). */
export const DEFAULT_PAGE_SIZE = 200;
/** Debounce delay the search UI should use, in milliseconds. */
export const SEARCH_DEBOUNCE_MS = 300;
/** Cap on supplemental pinned-issuer lookups per code search. */
const MAX_PINNED_LOOKUPS = 8;

/** An asset entry supplied by the caller (curated list / pinned metadata). */
export interface CuratedAsset {
  code: string;
  issuer: string;
  homeDomain?: string | null;
  trustlineCount?: number | null;
}

/**
 * In-repo curated fallback list. Intentionally empty — see the module
 * header: shipping hardcoded issuers would imply endorsement and go stale.
 * The fallback mechanism still applies to any `curatedAssets` a caller
 * passes, and an outage with an empty list degrades to a visible notice
 * with no results rather than silently showing nothing.
 */
export const CURATED_ASSETS: readonly CuratedAsset[] = [];

export type AssetSearchInvalidReason =
  "secret-key" | "confusable-code" | "invalid-code" | "invalid-issuer" | "malformed";

/**
 * A parsed search input. `invalid` never echoes the raw input back, so a
 * pasted secret key cannot leak into messages, logs, or URLs.
 */
export type AssetSearchQuery =
  | { kind: "empty" }
  | { kind: "code"; code: string }
  | { kind: "code-issuer"; code: string; issuer: string }
  | { kind: "issuer"; issuer: string }
  | { kind: "invalid"; reason: AssetSearchInvalidReason; message: string };

/** A discovered asset before ranking annotations are applied. */
export interface AssetCandidate {
  code: string;
  issuer: string;
  homeDomain: string | null;
  /** Horizon `num_accounts` where available; null when unknown. */
  trustlineCount: number | null;
  source: "horizon" | "curated";
}

/** A ranked, annotated search result. Identity is always code+issuer. */
export interface AssetSearchResult extends AssetCandidate {
  /** Issuer was in the caller-supplied pinned set. Not an endorsement. */
  pinned: boolean;
  /** Code matches the searched code exactly, case-sensitively. */
  exactCodeMatch: boolean;
  /**
   * Another issuer in the result set uses the same (or a confusable/case
   * variant of the) code and this result is not the pinned one. When no
   * issuer is pinned, every same-code result is flagged: the user must
   * verify the full issuer for any of them.
   */
  copycat: boolean;
  /** Code contains non-ASCII lookalike characters; display it escaped. */
  confusableCode: boolean;
}

export interface AssetSearchOutcome {
  query: AssetSearchQuery;
  results: AssetSearchResult[];
  /** Where results came from; `none` for empty/invalid queries. */
  source: "horizon" | "curated-fallback" | "none";
  /** User-visible notice: invalid input, outage fallback, cap, not-found. */
  notice: string | null;
  /** True when more matches exist than are shown (cap or page limit). */
  truncated: boolean;
  /** Distinct matches found before capping (a lower bound if truncated). */
  totalFound: number;
}

/** Structural subset of `fetch` so tests can inject a mock. */
export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> }
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

export interface SearchAssetsOptions {
  /** Injectable fetch; defaults to the global `fetch`. */
  fetchFn?: FetchLike;
  /** Horizon base URL; defaults to the configured network's Horizon. */
  horizonUrl?: string;
  /** Issuers the user has pinned. Invalid/secret-shaped entries are ignored. */
  pinnedIssuers?: Iterable<string>;
  /** Curated entries merged into results and used alone on outage. */
  curatedAssets?: readonly CuratedAsset[];
  /** Aborts the search; aborted searches reject instead of degrading. */
  signal?: AbortSignal;
  maxResults?: number;
  maxPages?: number;
  pageSize?: number;
}

const SECRET_KEY_MESSAGE =
  "That looks like a secret key (S…). Never paste a secret key into " +
  "search — it was not sent anywhere. Search by asset code or by the " +
  "public issuer address (G…) instead.";
const CONFUSABLE_MESSAGE =
  "Asset codes use plain ASCII letters and digits. Lookalike (non-ASCII) " +
  "characters are not accepted or converted into another code, because " +
  "they can disguise a different asset.";
const INVALID_CODE_MESSAGE =
  "Enter an asset code of 1-12 letters or digits, a CODE:ISSUER pair, " +
  "or a full issuer address (G…). Asset codes are case-sensitive.";
const INVALID_ISSUER_MESSAGE =
  "The issuer must be a full, valid Stellar account address " + "(G…, 56 characters).";
const MALFORMED_MESSAGE = "Use CODE, CODE:ISSUER, or a full issuer address (G…).";

/**
 * Shape check for a Stellar secret seed strkey (`S` + 55 base32 chars).
 * Deliberately shape-based, not checksum-based: even a mistyped secret
 * must be rejected locally and never sent to any source.
 */
export function looksLikeSecretKey(value: string): boolean {
  return /^[Ss][A-Za-z2-7]{55}$/.test(value.trim());
}

function containsSecretKey(input: string): boolean {
  return input.split(/[\s:]+/).some((token) => looksLikeSecretKey(token));
}

/** True if the code contains non-ASCII (potentially confusable) characters. */
export function hasUnicodeConfusable(code: string): boolean {
  return /[^\x00-\x7f]/.test(code);
}

// Lookalikes mapped to the ASCII letter they imitate. Used ONLY to group
// results for copycat warnings — never to normalise identity or queries.
const CONFUSABLE_MAP: Record<string, string> = {
  // Cyrillic
  А: "A",
  В: "B",
  Е: "E",
  К: "K",
  М: "M",
  Н: "H",
  О: "O",
  Р: "P",
  С: "C",
  Т: "T",
  Х: "X",
  а: "a",
  е: "e",
  о: "o",
  р: "p",
  с: "c",
  х: "x",
  у: "y",
  І: "I",
  і: "i",
  Ј: "J",
  Ѕ: "S",
  ѕ: "s",
  // Greek
  Α: "A",
  Β: "B",
  Ε: "E",
  Η: "H",
  Ι: "I",
  Κ: "K",
  Μ: "M",
  Ν: "N",
  Ο: "O",
  Ρ: "P",
  Τ: "T",
  Χ: "X",
  Ζ: "Z",
  ο: "o",
  ν: "v",
};

/**
 * The ASCII skeleton a code visually imitates (fullwidth and common
 * Cyrillic/Greek lookalikes folded, uppercased). For copycat grouping and
 * warnings only — two assets sharing a skeleton are still distinct assets
 * and are never merged.
 */
export function confusableSkeleton(code: string): string {
  let out = "";
  for (const ch of code) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0xff01 && cp <= 0xff5e) {
      out += String.fromCodePoint(cp - 0xfee0); // fullwidth → ASCII
    } else {
      out += CONFUSABLE_MAP[ch] ?? ch;
    }
  }
  return out.toUpperCase();
}

/**
 * A display-safe rendering of an asset code: plain ASCII codes pass
 * through; anything else is escaped as `\u{XXXX}` per character so a
 * lookalike can never render as the code it imitates.
 */
export function formatAssetCodeForDisplay(code: string): string {
  if (/^[A-Za-z0-9]{1,12}$/.test(code)) return code;
  return [...code]
    .map((ch) =>
      /[A-Za-z0-9]/.test(ch)
        ? ch
        : `\\u{${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}}`
    )
    .join("");
}

function invalidQuery(
  reason: AssetSearchInvalidReason,
  message: string
): AssetSearchQuery {
  return { kind: "invalid", reason, message };
}

function parseCodePart(code: string): AssetSearchQuery | null {
  if (hasUnicodeConfusable(code)) {
    return invalidQuery("confusable-code", CONFUSABLE_MESSAGE);
  }
  if (!isValidAssetCode(code)) {
    return invalidQuery("invalid-code", INVALID_CODE_MESSAGE);
  }
  return null;
}

/**
 * Parse raw search input into a query: an asset `CODE` (case preserved),
 * a pasted `CODE:ISSUER` pair, or a raw issuer `G…` address (lists that
 * issuer's assets). Secret-key-shaped input is rejected before anything
 * else and is never included in the result.
 */
export function parseAssetSearchQuery(input: string): AssetSearchQuery {
  const trimmed = input.trim();
  if (trimmed === "") return { kind: "empty" };
  if (containsSecretKey(trimmed)) {
    return invalidQuery("secret-key", SECRET_KEY_MESSAGE);
  }

  if (trimmed.includes(":")) {
    const parts = trimmed.split(":");
    if (parts.length !== 2) return invalidQuery("malformed", MALFORMED_MESSAGE);
    const [code, issuer] = parts.map((part) => part.trim());
    const codeError = parseCodePart(code);
    if (codeError) return codeError;
    if (!isValidIssuer(issuer)) {
      return invalidQuery("invalid-issuer", INVALID_ISSUER_MESSAGE);
    }
    return { kind: "code-issuer", code, issuer };
  }

  if (isValidAddress(trimmed)) return { kind: "issuer", issuer: trimmed };
  // Address-shaped but invalid (bad checksum, muxed, truncated G…, …):
  // say so instead of treating it as an asset code.
  if (/^[GMgm][A-Za-z2-7]{12,}$/.test(trimmed)) {
    return invalidQuery("invalid-issuer", INVALID_ISSUER_MESSAGE);
  }
  const codeError = parseCodePart(trimmed);
  if (codeError) return codeError;
  return { kind: "code", code: trimmed };
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function validPinnedSet(pinnedIssuers?: Iterable<string>): Set<string> {
  const pinned = new Set<string>();
  for (const issuer of pinnedIssuers ?? []) {
    // Secret-shaped or invalid pins are dropped, never sent anywhere.
    if (typeof issuer === "string" && isValidIssuer(issuer.trim())) {
      pinned.add(issuer.trim());
    }
  }
  return pinned;
}

/** Merge duplicate code+issuer candidates; Horizon data wins, gaps fill. */
function dedupeCandidates(candidates: AssetCandidate[]): AssetCandidate[] {
  const byKey = new Map<string, AssetCandidate>();
  for (const candidate of candidates) {
    const key = `${candidate.code}\0${candidate.issuer}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...candidate });
      continue;
    }
    const [primary, secondary] =
      existing.source === "horizon" ? [existing, candidate] : [candidate, existing];
    byKey.set(key, {
      ...primary,
      homeDomain: primary.homeDomain ?? secondary.homeDomain,
      trustlineCount: primary.trustlineCount ?? secondary.trustlineCount,
    });
  }
  return [...byKey.values()];
}

/**
 * Annotate (pinned / exact / copycat / confusable) and sort candidates by
 * the documented ranking policy. Pure and deterministic: the same set of
 * candidates always produces the same order, whatever order they arrived in.
 */
export function rankAssetResults(
  candidates: readonly AssetCandidate[],
  query: AssetSearchQuery,
  pinnedIssuers?: Iterable<string>
): AssetSearchResult[] {
  const pinned = validPinnedSet(pinnedIssuers);
  const queryCode =
    query.kind === "code" || query.kind === "code-issuer" ? query.code : null;

  const deduped = dedupeCandidates([...candidates]);
  // Copycat groups share a visual skeleton across distinct issuers.
  const issuersBySkeleton = new Map<string, Set<string>>();
  for (const candidate of deduped) {
    const skeleton = confusableSkeleton(candidate.code);
    const issuers = issuersBySkeleton.get(skeleton) ?? new Set<string>();
    issuers.add(candidate.issuer);
    issuersBySkeleton.set(skeleton, issuers);
  }

  const results: AssetSearchResult[] = deduped.map((candidate) => {
    const isPinned = pinned.has(candidate.issuer);
    const exactIssuer =
      query.kind === "code-issuer" &&
      candidate.code === query.code &&
      candidate.issuer === query.issuer;
    const sharedCode =
      (issuersBySkeleton.get(confusableSkeleton(candidate.code))?.size ?? 0) > 1;
    return {
      ...candidate,
      pinned: isPinned,
      exactCodeMatch: queryCode !== null && candidate.code === queryCode,
      copycat: sharedCode && !isPinned && !exactIssuer,
      confusableCode: hasUnicodeConfusable(candidate.code),
    };
  });

  results.sort((a, b) => {
    if (a.exactCodeMatch !== b.exactCodeMatch) return a.exactCodeMatch ? -1 : 1;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const countA = a.trustlineCount ?? -1;
    const countB = b.trustlineCount ?? -1;
    if (countA !== countB) return countB - countA;
    const domainA = a.homeDomain !== null;
    const domainB = b.homeDomain !== null;
    if (domainA !== domainB) return domainA ? -1 : 1;
    const byCode = compareCodeUnits(a.code, b.code);
    if (byCode !== 0) return byCode;
    return compareCodeUnits(a.issuer, b.issuer);
  });
  return results;
}

/**
 * Rank then cap. Because ranking puts exact+pinned first, capping can
 * never hide the exact match behind copycats, however the source ordered
 * or paginated them.
 */
export function capAssetResults(
  candidates: readonly AssetCandidate[],
  query: AssetSearchQuery,
  pinnedIssuers: Iterable<string> | undefined,
  maxResults: number
): { results: AssetSearchResult[]; truncated: boolean; totalFound: number } {
  const ranked = rankAssetResults(candidates, query, pinnedIssuers);
  const cap = Math.max(1, Math.floor(maxResults) || 1);
  return {
    results: ranked.slice(0, cap),
    truncated: ranked.length > cap,
    totalFound: ranked.length,
  };
}

function sanitizeHomeDomain(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Strip controls, zero-width and bidi-override characters that could
  // visually spoof the domain, then require a plain dotted hostname.
  const cleaned = value
    .replace(/[\u0000-\u0020\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .trim()
    .toLowerCase();
  if (cleaned.length === 0 || cleaned.length > 253) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(cleaned)) return null;
  return cleaned;
}

function parseTrustlineCount(record: Record<string, unknown>): number | null {
  const raw = record.num_accounts ?? record.num_trustlines ?? record.trustline_count;
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw)
        ? Number(raw)
        : NaN;
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function normalizeCandidate(
  code: unknown,
  issuer: unknown,
  homeDomain: unknown,
  trustlineCount: number | null,
  source: AssetCandidate["source"]
): AssetCandidate | null {
  if (typeof code !== "string" || typeof issuer !== "string") return null;
  if (!isValidIssuer(issuer)) return null;
  const codePoints = [...code].length;
  if (codePoints < 1 || codePoints > 12) return null;
  const plainCode = /^[A-Za-z0-9]+$/.test(code);
  // Non-ASCII codes cannot exist on Stellar; if a source returns one it is
  // kept, flagged confusable, and displayed escaped — never normalised.
  const confusableCode = hasUnicodeConfusable(code) && !/[\s\p{C}]/u.test(code);
  if (!plainCode && !confusableCode) return null;
  return {
    code,
    issuer,
    homeDomain: sanitizeHomeDomain(homeDomain),
    trustlineCount,
    source,
  };
}

function normalizeHorizonRecord(raw: unknown): AssetCandidate | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  return normalizeCandidate(
    record.asset_code ?? record.code,
    record.asset_issuer ?? record.issuer,
    record.home_domain ?? record.homeDomain,
    parseTrustlineCount(record),
    "horizon"
  );
}

function matchingCurated(
  curated: readonly CuratedAsset[],
  query: AssetSearchQuery
): AssetCandidate[] {
  const out: AssetCandidate[] = [];
  for (const entry of curated) {
    const candidate = normalizeCandidate(
      entry.code,
      entry.issuer,
      entry.homeDomain ?? null,
      typeof entry.trustlineCount === "number" &&
        Number.isFinite(entry.trustlineCount) &&
        entry.trustlineCount >= 0
        ? Math.floor(entry.trustlineCount)
        : null,
      "curated"
    );
    if (!candidate) continue;
    const matches =
      (query.kind === "code" && candidate.code === query.code) ||
      (query.kind === "code-issuer" &&
        candidate.code === query.code &&
        candidate.issuer === query.issuer) ||
      (query.kind === "issuer" && candidate.issuer === query.issuer);
    if (matches) out.push(candidate);
  }
  return out;
}

class HorizonUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HorizonUnavailableError";
  }
}

function abortError(): Error {
  const error = new Error("Asset search was cancelled.");
  error.name = "AbortError";
  return error;
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return (
    signal?.aborted === true ||
    (typeof error === "object" &&
      error !== null &&
      (error as { name?: unknown }).name === "AbortError")
  );
}

interface HorizonPage {
  candidates: AssetCandidate[];
  /** Raw record count, before malformed records are filtered out. */
  recordCount: number;
  nextUrl: string | null;
}

async function fetchAssetsPage(
  url: string,
  fetchFn: FetchLike,
  signal?: AbortSignal
): Promise<HorizonPage> {
  if (signal?.aborted) throw abortError();
  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await fetchFn(url, {
      signal,
      headers: { Accept: "application/json" },
    });
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    throw new HorizonUnavailableError("Horizon request failed.");
  }
  if (!response.ok) {
    throw new HorizonUnavailableError(`Horizon responded ${response.status}.`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    throw new HorizonUnavailableError("Horizon returned unreadable data.");
  }
  const embedded =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)._embedded
      : null;
  const records =
    typeof embedded === "object" && embedded !== null
      ? (embedded as Record<string, unknown>).records
      : null;
  if (!Array.isArray(records)) {
    throw new HorizonUnavailableError("Horizon returned an unexpected shape.");
  }
  const links =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)._links
      : null;
  const next =
    typeof links === "object" && links !== null
      ? (links as Record<string, unknown>).next
      : null;
  const nextHref =
    typeof next === "object" && next !== null
      ? (next as Record<string, unknown>).href
      : null;
  return {
    candidates: records
      .map(normalizeHorizonRecord)
      .filter((c): c is AssetCandidate => c !== null),
    recordCount: records.length,
    nextUrl: typeof nextHref === "string" ? nextHref : null,
  };
}

function assetsUrl(
  horizonBase: URL,
  params: { code?: string; issuer?: string },
  pageSize: number
): string {
  const url = new URL(`${horizonBase.pathname.replace(/\/$/, "")}/assets`, horizonBase);
  if (params.code !== undefined) url.searchParams.set("asset_code", params.code);
  if (params.issuer !== undefined) {
    url.searchParams.set("asset_issuer", params.issuer);
  }
  url.searchParams.set("limit", String(pageSize));
  return url.toString();
}

/**
 * Only follow pagination links that stay on the documented source: same
 * origin and the `/assets` path. Anything else stops pagination (results
 * so far are kept and marked truncated) — a query never leaves for a
 * host the response chose.
 */
function safeNextUrl(nextUrl: string | null, horizonBase: URL): string | null {
  if (!nextUrl) return null;
  try {
    const url = new URL(nextUrl, horizonBase);
    const expectedPath = `${horizonBase.pathname.replace(/\/$/, "")}/assets`;
    if (url.origin !== horizonBase.origin || url.pathname !== expectedPath) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function notFoundMessage(query: AssetSearchQuery): string {
  if (query.kind === "code-issuer") {
    return (
      `No asset ${query.code} issued by ${query.issuer} was found. ` +
      "Check the code's case and the full issuer address."
    );
  }
  if (query.kind === "issuer") {
    return "That issuer has no assets on this network.";
  }
  if (query.kind === "code") {
    return (
      `No asset with the exact code ${query.code} was found. ` +
      "Codes are case-sensitive."
    );
  }
  return "No matching assets were found.";
}

const defaultFetch: FetchLike = (url, init) => fetch(url, init);

/**
 * Search for assets by code, `CODE:ISSUER`, or raw issuer.
 *
 * Empty/invalid input (including secret keys) returns immediately without
 * any network call. Horizon outages degrade to curated-list-only results
 * with a visible notice. Cancellation via `signal` rejects with an
 * `AbortError` instead of degrading, so stale searches stay distinguishable
 * from outages. Throws only on abort or a malformed `horizonUrl` option.
 */
export async function searchAssets(
  input: string,
  options: SearchAssetsOptions = {}
): Promise<AssetSearchOutcome> {
  const query = parseAssetSearchQuery(input);
  if (query.kind === "empty" || query.kind === "invalid") {
    return {
      query,
      results: [],
      source: "none",
      notice: query.kind === "invalid" ? query.message : null,
      truncated: false,
      totalFound: 0,
    };
  }

  const fetchFn = options.fetchFn ?? defaultFetch;
  const horizonBase = new URL(options.horizonUrl ?? stellarConfig.horizonUrl);
  const pinned = validPinnedSet(options.pinnedIssuers);
  const curated = matchingCurated(options.curatedAssets ?? CURATED_ASSETS, query);
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? DEFAULT_MAX_PAGES) || 1);
  const pageSize = Math.min(
    200,
    Math.max(1, Math.floor(options.pageSize ?? DEFAULT_PAGE_SIZE) || 1)
  );
  const signal = options.signal;

  try {
    const params =
      query.kind === "code"
        ? { code: query.code }
        : query.kind === "issuer"
          ? { issuer: query.issuer }
          : { code: query.code, issuer: query.issuer };

    const candidates: AssetCandidate[] = [];
    const seenUrls = new Set<string>();
    let url: string | null = assetsUrl(horizonBase, params, pageSize);
    let pages = 0;
    let moreOnServer = false;
    while (url !== null) {
      if (pages >= maxPages || seenUrls.has(url)) {
        moreOnServer = true;
        break;
      }
      seenUrls.add(url);
      const page = await fetchAssetsPage(url, fetchFn, signal);
      pages += 1;
      candidates.push(...page.candidates);
      // Horizon includes a next link even on the last page; a short page
      // is the reliable exhaustion signal, and following the link anyway
      // would cost a second request for every ordinary search.
      if (page.recordCount < pageSize) break;
      const next = safeNextUrl(page.nextUrl, horizonBase);
      if (page.nextUrl !== null && next === null) moreOnServer = true;
      url = next;
    }

    // A pinned exact match must survive pagination caps even if Horizon
    // buried it behind hundreds of copycats: look pinned issuers up
    // directly by code+issuer (bounded, and only to the same source).
    if (query.kind === "code" && pinned.size > 0) {
      const lookups = [...pinned].slice(0, MAX_PINNED_LOOKUPS).map(async (issuer) => {
        try {
          const page = await fetchAssetsPage(
            assetsUrl(horizonBase, { code: query.code, issuer }, 1),
            fetchFn,
            signal
          );
          return page.candidates;
        } catch (error) {
          if (isAbort(error, signal)) throw error;
          return [] as AssetCandidate[]; // main results already succeeded
        }
      });
      for (const found of await Promise.all(lookups)) candidates.push(...found);
    }

    // Never trust the source to have filtered: a CODE:ISSUER query must
    // resolve to exactly that asset (or not-found), an issuer query to
    // that issuer's assets, and a code query to that code plus its case /
    // confusable variants (kept so they can be warned about).
    const relevant = candidates.filter((candidate) =>
      query.kind === "code-issuer"
        ? candidate.code === query.code && candidate.issuer === query.issuer
        : query.kind === "issuer"
          ? candidate.issuer === query.issuer
          : confusableSkeleton(candidate.code) === confusableSkeleton(query.code)
    );
    const capped = capAssetResults([...relevant, ...curated], query, pinned, maxResults);
    const truncated = capped.truncated || moreOnServer;
    return {
      query,
      results: capped.results,
      source: "horizon",
      notice: truncated
        ? `Showing ${capped.results.length} assets; more matches exist. ` +
          "Exact and pinned assets are shown first — paste CODE:ISSUER " +
          "to pinpoint one asset."
        : capped.results.length === 0
          ? notFoundMessage(query)
          : null,
      truncated,
      totalFound: capped.totalFound,
    };
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    if (!(error instanceof HorizonUnavailableError)) throw error;
    const capped = capAssetResults(curated, query, pinned, maxResults);
    return {
      query,
      results: capped.results,
      source: "curated-fallback",
      notice:
        "Asset discovery (Horizon) is unavailable right now. " +
        (curated.length > 0
          ? "Showing curated-list results only — verify the full issuer " +
            "before trusting any asset."
          : "No curated assets are configured, so there is nothing to " +
            "show until discovery is back."),
      truncated: capped.truncated,
      totalFound: capped.totalFound,
    };
  }
}

export interface DebouncedAssetSearcher {
  /**
   * Queue a search. A newer call supersedes any pending/in-flight one:
   * the superseded promise resolves `null` (stale) and its request is
   * aborted, so callers can simply ignore `null` outcomes.
   */
  search: (
    input: string,
    overrides?: Omit<SearchAssetsOptions, "signal">
  ) => Promise<AssetSearchOutcome | null>;
  /** Cancel any pending/in-flight search; its promise resolves `null`. */
  cancel: () => void;
}

/**
 * Debounced, cancellable wrapper around `searchAssets` (default
 * `SEARCH_DEBOUNCE_MS`). The component may equally debounce itself with
 * an `AbortController`; this helper keeps the stale-result rule testable
 * without a UI.
 */
export function createDebouncedAssetSearch(
  options: Omit<SearchAssetsOptions, "signal"> & { delayMs?: number } = {}
): DebouncedAssetSearcher {
  const { delayMs = SEARCH_DEBOUNCE_MS, ...baseOptions } = options;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let controller: AbortController | null = null;
  let pending: {
    resolve: (outcome: AssetSearchOutcome | null) => void;
    reject: (error: unknown) => void;
  } | null = null;

  const supersede = () => {
    generation += 1;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    controller?.abort();
    controller = null;
    pending?.resolve(null);
    pending = null;
  };

  return {
    search(input, overrides) {
      supersede();
      const gen = generation;
      return new Promise<AssetSearchOutcome | null>((resolve, reject) => {
        pending = { resolve, reject };
        timer = setTimeout(
          () => {
            timer = null;
            controller = new AbortController();
            searchAssets(input, {
              ...baseOptions,
              ...overrides,
              signal: controller.signal,
            }).then(
              (outcome) => {
                if (gen !== generation) return; // superseded; already null
                pending = null;
                resolve(outcome);
              },
              (error: unknown) => {
                if (gen !== generation) return;
                pending = null;
                // Our own abort (via cancel/supersede) is staleness, not
                // an error the caller should surface.
                if (isAbort(error)) resolve(null);
                else reject(error);
              }
            );
          },
          Math.max(0, delayMs)
        );
      });
    },
    cancel() {
      supersede();
    },
  };
}
