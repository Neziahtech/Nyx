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
 * - `stellar.toml` is fetched over HTTPS from the exact domain typed, and
 *   redirects to plain HTTP or to a different host are rejected, so the
 *   answer is bound to that domain.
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

/** Timeout budget for each federation HTTP request (toml, then query). */
export const FEDERATION_TIMEOUT_MS = 10_000;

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
 * GET `url` with a timeout, a body size cap, and redirect binding: the
 * final URL must stay on HTTPS and on `expectedHost`, so a toml or
 * federation answer can never be silently served by another domain or
 * downgraded to plain HTTP.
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
  let response: Response;
  try {
    response = await options.fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json, text/plain, */*" },
      redirect: "follow",
      signal: controller.signal,
    });
  } catch (error) {
    if ((error as { name?: string })?.name === "AbortError") {
      throw new FederationError(
        "federation-unreachable",
        `${domain} took too long to answer the lookup. Check your connection and try again.`
      );
    }
    throw unreachable();
  } finally {
    clearTimeout(timer);
  }

  // response.url is the final URL after redirects in browsers and Node.
  const finalUrl = response.url || url;
  let parsedFinal: URL;
  try {
    parsedFinal = new URL(finalUrl);
  } catch {
    throw unreachable();
  }
  if (parsedFinal.protocol !== "https:") {
    throw new FederationError(
      "insecure-redirect",
      `${domain} tried to send the lookup over an insecure connection. Nyx blocked it.`
    );
  }
  if (parsedFinal.hostname.toLowerCase() !== expectedHost.toLowerCase()) {
    throw new FederationError(
      "wrong-domain",
      `The lookup for ${domain} was redirected to a different domain (${parsedFinal.hostname}). Nyx blocked it — check the address carefully.`
    );
  }

  const declared = Number(response.headers?.get?.("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) throw unreachable();

  let text: string;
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
    text = new TextDecoder().decode(merged);
  } else {
    text = await response.text();
    if (new TextEncoder().encode(text).length > maxBytes) throw unreachable();
  }

  return { status: response.status, text };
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
    const cached = resolutionCache.get(federatedAddress);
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
  resolutionCache.set(federatedAddress, resolution);
  return resolution;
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
