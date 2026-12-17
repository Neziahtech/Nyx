import { isValidAddress, isValidMemo, isValidMuxedAddress } from "./validation";

/**
 * SEP-0002 federated address resolution (`name*domain`), UI-free.
 *
 * Federation trades a human-readable name for trust in a domain: whoever
 * controls the domain's `stellar.toml` and federation server decides which
 * account a name resolves to. A compromised or lookalike domain therefore
 * resolves to an attacker's account, so this module is deliberately strict
 * and the UI must show a confirmation panel before any payment detail from
 * a resolution is trusted:
 *
 * - The domain part is validated as a plain DNS hostname. Non-ASCII
 *   (homograph) domains, embedded credentials, ports, IP literals, and
 *   underscores are rejected outright — see docs/security.md for the policy.
 * - `stellar.toml` is fetched over HTTPS from the exact domain typed.
 *   Redirects are followed manually, hop by hop: every hop must stay on
 *   HTTPS and on the expected host, so an intermediate cross-host or
 *   plain-HTTP hop that redirects back is still rejected and the answer
 *   stays bound to that domain. A redirect the browser will not expose
 *   for inspection (opaque redirect) is rejected rather than trusted.
 * - Only the single `FEDERATION_SERVER` key is extracted, with a strict
 *   line parser. Nyx does not run a general TOML parser over remote input
 *   (the SDK's transitive `toml` dependency carries a prototype-pollution
 *   advisory; see docs/security.md), and duplicate or malformed keys are
 *   rejected rather than guessed at.
 * - The federation answer is validated before it is returned: account id
 *   StrKey checksum, memo type/value, and — when the server echoes
 *   `stellar_address` — that it matches the name and domain that were
 *   queried. Muxed (M…) accounts and non-text memos are rejected with a
 *   specific message, never truncated or silently dropped: the send
 *   builder only attaches text memos, and dropping a required memo can
 *   lose funds at exchanges/anchors.
 * - Resolutions are cached briefly with explicit freshness
 *   (`resolvedAt`/`expiresAt`); expiry forces re-resolution instead of
 *   indefinite trust, and callers re-resolve on entering review and block
 *   if the result changed since confirmation.
 *
 * Every failure throws a {@link FederationError} with a specific,
 * non-technical message. Nothing here ever falls back to treating the
 * input as a raw address.
 */

/** How long a resolution may be trusted before it must be re-fetched. */
export const FEDERATION_CACHE_TTL_MS = 60_000;

/** Timeout budget for each federation HTTP request (toml, then query).
 * Covers the whole request: every redirect hop and reading the body to
 * completion, so a slow-drip body cannot hang a lookup past the budget. */
export const FEDERATION_TIMEOUT_MS = 10_000;

/** Most redirect hops followed per request; every hop is re-validated. */
export const MAX_FEDERATION_REDIRECTS = 5;

/** Most resolutions kept in the in-memory cache (oldest evicted first). */
export const MAX_FEDERATION_CACHE_ENTRIES = 32;

/** Size cap for a remote `stellar.toml`; real ones are a few KB. */
export const MAX_STELLAR_TOML_BYTES = 64 * 1024;

/** Size cap for a federation server JSON answer. */
export const MAX_FEDERATION_RESPONSE_BYTES = 16 * 1024;

/** Longest federation name Nyx accepts (SEP-0002 sets no limit). */
export const MAX_FEDERATION_NAME_LENGTH = 128;

/** Machine-readable reason a resolution failed; `message` is user-facing. */
export type FederationErrorCode =
  | "invalid-address"
  | "invalid-domain"
  | "homograph-domain"
  | "no-toml"
  | "toml-unreachable"
  | "toml-malformed"
  | "no-federation-endpoint"
  | "insecure-endpoint"
  | "insecure-redirect"
  | "wrong-domain"
  | "name-not-found"
  | "federation-unreachable"
  | "invalid-payload"
  | "invalid-account"
  | "muxed-account"
  | "unsupported-memo"
  | "oversized-memo"
  | "binding-mismatch";

/** A federation failure with a specific, non-technical user message. */
export class FederationError extends Error {
  readonly code: FederationErrorCode;

  constructor(code: FederationErrorCode, message: string) {
    super(message);
    this.name = "FederationError";
    this.code = code;
  }
}

/** A validated federation resolution, with explicit freshness. */
export interface FederationResolution {
  /** Normalized `name*domain` that was resolved (domain lowercased). */
  federatedAddress: string;
  /** The name part, exactly as typed. */
  name: string;
  /** The domain part, lowercased — the identity the user must confirm. */
  domain: string;
  /** Resolved G-address, StrKey-checksum validated. */
  accountId: string;
  /**
   * Required text memo from federation, when the server demands one.
   * Only text memos are returned; id/hash memos are rejected during
   * resolution because the send builder cannot attach them.
   */
  memo?: string;
  /** When this resolution was fetched (ms since epoch). */
  resolvedAt: number;
  /** When this resolution stops being trustworthy (ms since epoch). */
  expiresAt: number;
}

export interface ResolveFederatedAddressOptions {
  /** Fetch implementation; injectable for tests. Defaults to global fetch. */
  fetchFn?: typeof fetch;
  /** Clock; injectable for tests. Defaults to Date.now. */
  now?: () => number;
  /** Per-request timeout in ms. Defaults to FEDERATION_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Bypass the cache and re-resolve even if a fresh entry exists. */
  forceRefresh?: boolean;
}

/** Whether `input` should be treated as a federation attempt (contains `*`). */
export function isFederatedAddress(input: string): boolean {
  return input.trim().includes("*");
}

const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * Parse and strictly validate a `name*domain` federated address.
 *
 * @throws {FederationError} With a specific message for every rejection:
 *   missing/extra `*`, empty or over-long name, whitespace/control
 *   characters, non-ASCII (homograph) domain, embedded credentials or
 *   ports, IP literals, and malformed DNS labels.
 */
export function parseFederatedAddress(input: string): { name: string; domain: string } {
  const trimmed = input.trim();
  const parts = trimmed.split("*");
  if (parts.length !== 2) {
    throw new FederationError(
      "invalid-address",
      "That doesn't look like a federated address. Use the form name*domain, or paste a G… account address."
    );
  }
  const [name, rawDomain] = parts;

  if (
    name.length === 0 ||
    name.length > MAX_FEDERATION_NAME_LENGTH ||
    // Printable ASCII only: no whitespace, controls, or lookalike tricks
    // in the part the user reads as "who" they are paying.
    !/^[\x21-\x7e]+$/.test(name)
  ) {
    throw new FederationError(
      "invalid-address",
      "The name part of that federated address isn't valid. Check it for spaces or stray characters."
    );
  }

  // Homograph policy: reject non-ASCII domains outright rather than warn.
  // A lookalike domain is the core federation spoof, and the punycode
  // (xn--…) form of a genuine international domain still works.
  if (/[^\x00-\x7f]/.test(rawDomain)) {
    throw new FederationError(
      "homograph-domain",
      "That domain contains lookalike characters Nyx can't verify. Check the exact domain spelling — a single swapped letter sends funds to someone else."
    );
  }

  const domain = rawDomain.toLowerCase().replace(/\.$/, "");
  const labels = domain.split(".");
  const tld = labels[labels.length - 1] ?? "";
  const validDomain =
    domain.length > 0 &&
    domain.length <= 253 &&
    labels.length >= 2 &&
    labels.every(
      (label) => label.length >= 1 && label.length <= 63 && DOMAIN_LABEL.test(label)
    ) &&
    // A real TLD (or punycode TLD); this also rejects IPv4 literals.
    (/^[a-z]{2,}$/.test(tld) || tld.startsWith("xn--"));
  if (!validDomain) {
    throw new FederationError(
      "invalid-domain",
      "The domain part of that address isn't a valid domain. Federation domains can't contain ports, passwords, spaces, or underscores — check for typos."
    );
  }

  return { name, domain };
}

/** Whether a resolution is still inside its trust window. */
export function isResolutionFresh(
  resolution: FederationResolution,
  nowMs: number = Date.now()
): boolean {
  return nowMs < resolution.expiresAt;
}

/**
 * Whether two resolutions of (presumably) the same federated address
 * disagree on where funds would go — account or required memo. The UI
 * blocks submission and demands re-confirmation when this is true.
 */
export function resolutionChanged(
  confirmed: FederationResolution,
  fresh: FederationResolution
): boolean {
  return confirmed.accountId !== fresh.accountId || confirmed.memo !== fresh.memo;
}

const resolutionCache = new Map<string, FederationResolution>();

/** Drop every cached resolution (tests, and after a changed-result block). */
export function clearFederationCache(): void {
  resolutionCache.clear();
}

/**
 * Cache lookup returning a defensive copy: callers must never be able to
 * mutate the shared cached object (a mutated accountId/memo would poison
 * every later lookup of the same name until expiry).
 */
function cacheGet(key: string): FederationResolution | undefined {
  const cached = resolutionCache.get(key);
  if (!cached) return undefined;
  // Refresh recency so eviction drops the least recently used entry.
  resolutionCache.delete(key);
  resolutionCache.set(key, cached);
  return { ...cached };
}

/** Store a defensive copy, evicting oldest entries past the bound. */
function cacheSet(key: string, resolution: FederationResolution): void {
  resolutionCache.delete(key);
  resolutionCache.set(key, { ...resolution });
  while (resolutionCache.size > MAX_FEDERATION_CACHE_ENTRIES) {
    const oldest = resolutionCache.keys().next().value;
    if (oldest === undefined) break;
    resolutionCache.delete(oldest);
  }
}

/**
 * Extract the top-level `FEDERATION_SERVER` value from `stellar.toml` text.
 *
 * Deliberately not a general TOML parser: only that one key, only before
 * the first `[section]`, only as a quoted string. Anything ambiguous —
 * duplicate keys, unquoted values, trailing junk — is malformed, because
 * guessing at a hostile file is how lookups get redirected.
 *
 * @returns The endpoint URL string, or null when the key is absent.
 * @throws {FederationError} `toml-malformed` on a present-but-broken key.
 */
export function extractFederationServer(tomlText: string, domain: string): string | null {
  const malformed = () =>
    new FederationError(
      "toml-malformed",
      `${domain}'s Stellar configuration file is malformed, so Nyx won't trust a lookup from it.`
    );

  let found: string | null = null;
  for (const rawLine of tomlText.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[")) break; // only top-level keys count
    const match = /^FEDERATION_SERVER\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    if (found !== null) throw malformed(); // duplicate key: ambiguous
    found = parseTomlString(match[1].trim(), malformed);
  }
  return found;
}

/** Parse one TOML basic ("…") or literal ('…') string, strictly. */
function parseTomlString(rest: string, malformed: () => FederationError): string {
  const quote = rest[0];
  if (quote !== '"' && quote !== "'") throw malformed();

  let value = "";
  let i = 1;
  for (; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === quote) break;
    if (quote === '"' && ch === "\\") {
      const esc = rest[i + 1];
      const simple: Record<string, string> = {
        '"': '"',
        "\\": "\\",
        b: "\b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
      };
      if (esc !== undefined && esc in simple) {
        value += simple[esc];
        i += 1;
        continue;
      }
      if (esc === "u" && /^[0-9a-fA-F]{4}$/.test(rest.slice(i + 2, i + 6))) {
        value += String.fromCharCode(parseInt(rest.slice(i + 2, i + 6), 16));
        i += 5;
        continue;
      }
      throw malformed();
    }
    if (ch < " " || ch === "\x7f") throw malformed(); // raw control char
    value += ch;
  }
  if (i >= rest.length) throw malformed(); // unterminated string

  const tail = rest.slice(i + 1).trim();
  if (tail !== "" && !tail.startsWith("#")) throw malformed();
  return value;
}

interface BoundedResponse {
  status: number;
  text: string;
}

/**
 * GET `url` with a timeout, a body size cap, and per-hop redirect
 * binding.
 *
 * Redirects are followed manually (`redirect: "manual"`), never by the
 * fetch implementation: every hop — including intermediate ones that
 * redirect back — must stay on HTTPS and on `expectedHost`, so a toml or
 * federation answer can never be silently served by another domain or
 * downgraded to plain HTTP, even transiently. Browsers hide manual
 * redirects behind an opaque response with no readable `Location`; that
 * is rejected as unverifiable rather than trusted (fail closed — a
 * same-host redirecting endpoint therefore fails in the browser, which
 * is the safe side of the tradeoff for a payment lookup).
 *
 * One deadline covers the whole operation: all hops and reading the
 * body to completion. The timer stays armed while the body streams, so
 * a slow-drip body aborts at the budget instead of hanging the lookup,
 * and body read failures surface as typed {@link FederationError}s,
 * never raw.
 */
async function fetchBounded(
  url: string,
  expectedHost: string,
  domain: string,
  maxBytes: number,
  options: Required<Pick<ResolveFederatedAddressOptions, "fetchFn" | "timeoutMs">>,
  unreachable: () => FederationError
): Promise<BoundedResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const timeoutError = () =>
    new FederationError(
      "federation-unreachable",
      `${domain} took too long to answer the lookup. Check your connection and try again.`
    );
  const isAbort = (error: unknown) => (error as { name?: string })?.name === "AbortError";

  try {
    let current = url;
    for (let hop = 0; ; hop += 1) {
      // Validate before fetching: the initial URL and every redirect
      // target alike must be HTTPS on the expected host.
      let parsed: URL;
      try {
        parsed = new URL(current);
      } catch {
        throw unreachable();
      }
      if (parsed.protocol !== "https:") {
        throw new FederationError(
          "insecure-redirect",
          `${domain} tried to send the lookup over an insecure connection. Nyx blocked it.`
        );
      }
      if (parsed.hostname.toLowerCase() !== expectedHost.toLowerCase()) {
        throw new FederationError(
          "wrong-domain",
          `The lookup for ${domain} was redirected to a different domain (${parsed.hostname}). Nyx blocked it — check the address carefully.`
        );
      }

      let response: Response;
      try {
        response = await options.fetchFn(current, {
          method: "GET",
          headers: { Accept: "application/json, text/plain, */*" },
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (error) {
        throw isAbort(error) ? timeoutError() : unreachable();
      }

      // Opaque redirect: the browser received a redirect but will not
      // expose its target, so the hop cannot be verified. Fail closed.
      if (response.type === "opaqueredirect" || response.status === 0) {
        throw new FederationError(
          "insecure-redirect",
          `${domain} redirected the lookup in a way Nyx can't verify. Nyx blocked it — check the address carefully.`
        );
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get?.("location");
        // Discard the redirect body so the connection is not held open.
        await response.body?.cancel?.().catch(() => undefined);
        if (!location || hop >= MAX_FEDERATION_REDIRECTS) throw unreachable();
        try {
          current = new URL(location, current).toString();
        } catch {
          throw unreachable();
        }
        continue; // next hop is validated at the top of the loop
      }

      const declared = Number(response.headers?.get?.("content-length") ?? NaN);
      if (Number.isFinite(declared) && declared > maxBytes) throw unreachable();

      // Body consumption is inside the same deadline: the timer is only
      // cleared in the finally below, after the body is fully read.
      let text: string;
      try {
        text = await readBoundedBody(response, maxBytes, unreachable);
      } catch (error) {
        if (error instanceof FederationError) throw error;
        throw isAbort(error) ? timeoutError() : unreachable();
      }

      return { status: response.status, text };
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Read a response body fully, enforcing the size cap while streaming. */
async function readBoundedBody(
  response: Response,
  maxBytes: number,
  unreachable: () => FederationError
): Promise<string> {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw unreachable();
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }
  const text = await response.text();
  if (new TextEncoder().encode(text).length > maxBytes) throw unreachable();
  return text;
}

/**
 * Resolve a federated address to a validated account id (+ required memo).
 *
 * @throws {FederationError} For every failure class, with a specific
 *   non-technical message. Never falls back to a raw-address reading.
 */
export async function resolveFederatedAddress(
  address: string,
  options: ResolveFederatedAddressOptions = {}
): Promise<FederationResolution> {
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? FEDERATION_TIMEOUT_MS;

  const { name, domain } = parseFederatedAddress(address);
  const federatedAddress = `${name}*${domain}`;

  if (!options.forceRefresh) {
    const cached = cacheGet(federatedAddress);
    if (cached && isResolutionFresh(cached, now())) return cached;
    if (cached) resolutionCache.delete(federatedAddress);
  }

  // 1. stellar.toml from the exact domain typed, HTTPS only.
  const toml = await fetchBounded(
    `https://${domain}/.well-known/stellar.toml`,
    domain,
    domain,
    MAX_STELLAR_TOML_BYTES,
    { fetchFn, timeoutMs },
    () =>
      new FederationError(
        "toml-unreachable",
        `Couldn't reach ${domain} to look up that name. Check your connection and try again.`
      )
  );
  if (toml.status === 404) {
    throw new FederationError(
      "no-toml",
      `${domain} doesn't publish a Stellar configuration file, so Nyx can't look up that name.`
    );
  }
  if (toml.status < 200 || toml.status >= 300) {
    throw new FederationError(
      "toml-unreachable",
      `${domain} returned an error when Nyx asked for its Stellar configuration. Try again in a moment.`
    );
  }

  const endpointValue = extractFederationServer(toml.text, domain);
  if (endpointValue === null) {
    throw new FederationError(
      "no-federation-endpoint",
      `${domain} doesn't offer federation lookups, so that name can't be resolved.`
    );
  }

  let endpoint: URL;
  try {
    endpoint = new URL(endpointValue);
  } catch {
    throw new FederationError(
      "toml-malformed",
      `${domain}'s Stellar configuration file is malformed, so Nyx won't trust a lookup from it.`
    );
  }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) {
    throw new FederationError(
      "insecure-endpoint",
      `${domain}'s lookup service isn't on a secure connection. Nyx blocked it.`
    );
  }
  // The endpoint host gets the same identity bar as the typed domain: a
  // toml pointing federation at localhost or an IP literal would aim the
  // wallet's fetch at the user's own machine/network and has no domain
  // identity to confirm. Reject rather than fetch.
  if (isIpOrLocalhost(endpoint.hostname)) {
    throw new FederationError(
      "insecure-endpoint",
      `${domain}'s lookup service points at a local or numeric address Nyx can't verify. Nyx blocked it.`
    );
  }
  endpoint.hash = "";

  // 2. SEP-0002 name query against the advertised endpoint.
  const query = `q=${encodeURIComponent(federatedAddress)}&type=name`;
  const queryUrl = `${endpoint.toString()}${endpoint.search ? "&" : "?"}${query}`;
  const answer = await fetchBounded(
    queryUrl,
    endpoint.hostname,
    domain,
    MAX_FEDERATION_RESPONSE_BYTES,
    { fetchFn, timeoutMs },
    () =>
      new FederationError(
        "federation-unreachable",
        `Couldn't reach ${domain}'s lookup service. Check your connection and try again.`
      )
  );
  if (answer.status === 404) {
    throw new FederationError(
      "name-not-found",
      `${domain} doesn't know the name "${name}". Check the spelling.`
    );
  }
  if (answer.status < 200 || answer.status >= 300) {
    throw new FederationError(
      "federation-unreachable",
      `${domain}'s lookup service returned an error. Try again in a moment.`
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(answer.text);
  } catch {
    throw invalidPayload(domain);
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw invalidPayload(domain);
  }
  const record = payload as Record<string, unknown>;

  // Domain binding: when the server echoes the address it answered for,
  // it must be the name and domain that were queried.
  if (record.stellar_address !== undefined) {
    let echoed: { name: string; domain: string } | null = null;
    if (typeof record.stellar_address === "string") {
      try {
        echoed = parseFederatedAddress(record.stellar_address);
      } catch {
        echoed = null;
      }
    }
    if (!echoed || echoed.name !== name || echoed.domain !== domain) {
      throw new FederationError(
        "binding-mismatch",
        `The lookup answer didn't match the domain you entered. Nyx blocked it — check the address carefully.`
      );
    }
  }

  const accountId = record.account_id;
  if (typeof accountId !== "string" || accountId !== accountId.trim()) {
    throw invalidPayload(domain);
  }
  if (isValidMuxedAddress(accountId)) {
    throw new FederationError(
      "muxed-account",
      `${domain} returned a muxed (M…) address, which Nyx doesn't support yet. Ask the recipient for their G… address and memo instead — Nyx won't shorten a muxed address, because that can send funds to the wrong account.`
    );
  }
  if (!isValidAddress(accountId)) {
    throw new FederationError(
      "invalid-account",
      `${domain} returned an account address that failed validation. Nyx won't send to it.`
    );
  }

  const memo = validateFederationMemo(record, domain);

  const resolvedAt = now();
  const resolution: FederationResolution = {
    federatedAddress,
    name,
    domain,
    accountId,
    ...(memo !== undefined ? { memo } : {}),
    resolvedAt,
    expiresAt: resolvedAt + FEDERATION_CACHE_TTL_MS,
  };
  cacheSet(federatedAddress, resolution);
  // Return a copy so mutating the result cannot poison the cache entry.
  return { ...resolution };
}

/**
 * Whether a hostname is localhost (or a subdomain of it) or an IP
 * literal. URL parsing normalizes IPv4 forms (including hex/octal/
 * integer spellings) to dotted-quad and IPv6 to bracketed form, so the
 * checks below see canonical shapes.
 */
function isIpOrLocalhost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.startsWith("[")) return true; // IPv6 literal
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host); // IPv4 literal
}

function invalidPayload(domain: string): FederationError {
  return new FederationError(
    "invalid-payload",
    `${domain}'s lookup service returned an answer Nyx couldn't validate. Nyx won't send based on it.`
  );
}

/**
 * Validate the memo half of a federation answer. Only a text memo within
 * the protocol's 28-byte limit is returnable; everything else is a hard
 * stop, because sending without a required memo can lose the funds.
 */
function validateFederationMemo(
  record: Record<string, unknown>,
  domain: string
): string | undefined {
  const memoType = record.memo_type;
  const memo = record.memo;

  if (memoType === undefined && memo === undefined) return undefined;
  if (memoType === undefined || typeof memoType !== "string") {
    throw invalidPayload(domain);
  }
  if (memoType === "id" || memoType === "hash") {
    throw new FederationError(
      "unsupported-memo",
      `${domain} requires a ${memoType === "id" ? "numeric ID" : "hash"} memo, which Nyx can't attach yet. Sending without it could lose the funds, so Nyx blocked the payment.`
    );
  }
  if (memoType !== "text") throw invalidPayload(domain);
  if (typeof memo !== "string" || memo === "") throw invalidPayload(domain);
  if (!isValidMemo(memo)) {
    throw new FederationError(
      "oversized-memo",
      `${domain} requires a memo longer than Stellar allows (28 bytes), so this payment can't be made safely.`
    );
  }
  return memo;
}
