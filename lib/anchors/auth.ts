import { Keypair, Transaction } from "@stellar/stellar-sdk";

import { redactSensitive } from "../errors";
import { stellarConfig } from "../stellar/config";
import { isValidAddress } from "../stellar/validation";
import { signTransactionXdr } from "../wallet/session";

/**
 * SEP-10 web authentication for anchors (issue #57).
 *
 * Nyx is a client only: the anchor's WEB_AUTH_ENDPOINT issues a challenge
 * transaction, Nyx validates it field-by-field, signs it through the
 * existing unlocked-session path (`signTransactionXdr` — secret keys stay
 * confined to `lib/wallet/`), and exchanges the signed challenge for a JWT.
 * The token is returned to the caller and never persisted.
 *
 * Nothing here trusts the anchor: the endpoint, home domain, and server
 * signing key all come from a reviewed allowlist entry (see
 * `AnchorConfig` in `./sep24`), never from user input or from a
 * stellar.toml fetched at runtime. A challenge that does not match the
 * allowlisted values exactly is refused *before* signing — signing an
 * attacker-supplied transaction is the whole attack this module prevents.
 */

/** The SEP-10 slice of an allowlisted anchor configuration. */
export interface Sep10AnchorConfig {
  /** Anchor home domain, e.g. "anchor.example". Matched against the challenge. */
  homeDomain: string;
  /** WEB_AUTH_ENDPOINT from the anchor's stellar.toml, allowlisted by review. */
  webAuthEndpoint: string;
  /** SIGNING_KEY from the anchor's stellar.toml: the challenge tx source. */
  signingKey: string;
}

/** Signs an unsigned XDR and returns the signed XDR. Defaults to the session. */
export type ChallengeSigner = (xdr: string) => string | Promise<string>;

/** Injectable dependencies, so tests never touch the network or a real key. */
export interface Sep10Deps {
  fetchFn?: typeof fetch;
  sign?: ChallengeSigner;
  /** Expected network passphrase; defaults to the configured network. */
  networkPassphrase?: string;
  /** Clock override (ms since epoch) for timebounds checks in tests. */
  now?: () => number;
  signal?: AbortSignal;
}

/** Anchor/auth failure with a message that is safe to render as text. */
export class AnchorAuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(safeAnchorText(message));
    this.name = "AnchorAuthError";
    this.code = code;
  }
}

/**
 * Make anchor-supplied text safe to display: strip markup/control
 * characters, redact secret-shaped values, and cap the length. Anchor
 * error strings are untrusted input and are only ever rendered as text.
 */
export function safeAnchorText(text: string, maxLength = 300): string {
  const cleaned = redactSensitive(text.replace(/[<>\u0000-\u001f\u007f]/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

/** https everywhere; plain http only for loopback (local test anchors). */
export function isSafeAnchorUrl(url: URL): boolean {
  if (url.protocol === "https:") return true;
  return (
    url.protocol === "http:" &&
    (url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]")
  );
}

function parseEndpoint(raw: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AnchorAuthError(
      "invalid_config",
      `The anchor ${label} is not a valid URL.`
    );
  }
  if (!isSafeAnchorUrl(url) || url.username || url.password) {
    throw new AnchorAuthError(
      "invalid_config",
      `The anchor ${label} must be an https URL without embedded credentials.`
    );
  }
  return url;
}

/** Validate the SEP-10 slice of an allowlist entry; returns parsed endpoint. */
export function validateSep10Config(config: Sep10AnchorConfig): URL {
  if (
    !/^[a-z0-9.-]+$/i.test(config.homeDomain.trim()) ||
    config.homeDomain.includes("..")
  ) {
    throw new AnchorAuthError("invalid_config", "The anchor home domain is not valid.");
  }
  if (!isValidAddress(config.signingKey)) {
    throw new AnchorAuthError(
      "invalid_config",
      "The anchor signing key is not a valid Stellar account."
    );
  }
  return parseEndpoint(config.webAuthEndpoint, "web auth endpoint");
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new AnchorAuthError(
      "invalid_response",
      "The anchor returned a response Nyx could not read."
    );
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new AnchorAuthError(
      "invalid_response",
      "The anchor returned a response Nyx could not read."
    );
  }
  return body as Record<string, unknown>;
}

function anchorErrorFrom(
  body: Record<string, unknown>,
  fallback: string
): AnchorAuthError {
  const raw = typeof body.error === "string" ? body.error : "";
  const message = safeAnchorText(raw);
  return new AnchorAuthError("anchor_error", message || fallback);
}

/**
 * Validate a SEP-10 challenge transaction before it is signed.
 *
 * Checks (SEP-10 "Challenge transaction" + client verification steps):
 * source is the allowlisted signing key, sequence is 0, no memo, timebounds
 * cover now, first operation is the `<home_domain> auth` ManageData from the
 * client account carrying a base64 nonce, any further operations are
 * server-sourced ManageData (`web_auth_domain` must match the endpoint
 * host; `client_domain` is refused because Nyx does not send one), and the
 * single existing signature verifies against the signing key.
 *
 * @throws {AnchorAuthError} On any mismatch. Never sign on failure.
 */
export function validateChallengeTx(
  xdr: string,
  config: Sep10AnchorConfig,
  account: string,
  deps: Pick<Sep10Deps, "networkPassphrase" | "now"> = {}
): Transaction {
  const endpoint = validateSep10Config(config);
  if (!isValidAddress(account)) {
    throw new AnchorAuthError("invalid_account", "Unlock a valid wallet account first.");
  }
  const passphrase = deps.networkPassphrase ?? stellarConfig.networkPassphrase;
  let tx: Transaction;
  try {
    tx = new Transaction(xdr, passphrase);
  } catch {
    throw new AnchorAuthError(
      "invalid_challenge",
      "The anchor sent an authentication challenge Nyx could not parse. Nothing was signed."
    );
  }
  const refuse = (detail: string): never => {
    throw new AnchorAuthError(
      "invalid_challenge",
      `The anchor's authentication challenge failed verification (${detail}). Nothing was signed.`
    );
  };

  if (tx.source !== config.signingKey) refuse("unexpected source account");
  if (tx.sequence !== "0") refuse("sequence is not 0");
  if (tx.memo.type !== "none") refuse("unexpected memo");

  const nowSeconds = Math.floor((deps.now?.() ?? Date.now()) / 1000);
  const minTime = Number(tx.timeBounds?.minTime ?? 0);
  const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
  if (!maxTime || nowSeconds > maxTime) refuse("challenge has expired");
  // Small clock-skew allowance on the start bound only; expiry is strict.
  if (minTime && nowSeconds + 60 < minTime) refuse("challenge is not yet valid");

  type ManageDataOp = Extract<(typeof tx.operations)[number], { type: "manageData" }>;
  const operations = tx.operations as ManageDataOp[];
  if (operations.length === 0) refuse("no operations");
  const [first, ...rest] = operations;
  if (first.type !== "manageData") refuse("first operation is not ManageData");
  if (first.source !== account) refuse("first operation is not from your account");
  if (first.name !== `${config.homeDomain} auth`) refuse("unexpected home domain");
  const nonce = first.value ? new TextDecoder().decode(first.value) : "";
  // SEP-10 nonce: base64-encoded 48 random bytes => 64 base64 characters.
  if (!/^[A-Za-z0-9+/]{64}$/.test(nonce) && !/^[A-Za-z0-9+/]{63}=$/.test(nonce)) {
    refuse("malformed challenge nonce");
  }

  let sawWebAuthDomain = false;
  for (const op of rest) {
    if (op.type !== "manageData") refuse("unexpected extra operation");
    if (op.name === "client_domain") {
      refuse("unexpected client_domain operation");
    }
    if (op.source !== config.signingKey) refuse("extra operation is not from the anchor");
    if (op.name === "web_auth_domain") {
      sawWebAuthDomain = true;
      if (!op.value || new TextDecoder().decode(op.value) !== endpoint.hostname) {
        refuse("web_auth_domain does not match the allowlisted endpoint");
      }
    }
  }
  // SEP-10 servers must include web_auth_domain; its absence means we cannot
  // bind this challenge to the endpoint we are about to POST it back to.
  if (!sawWebAuthDomain) refuse("missing web_auth_domain operation");

  if (tx.signatures.length !== 1) refuse("expected exactly one server signature");
  const serverKey = Keypair.fromPublicKey(config.signingKey);
  const [signature] = tx.signatures;
  let verified = false;
  try {
    verified = serverKey.verify(tx.hash(), signature.signature);
  } catch {
    verified = false;
  }
  if (!verified) refuse("server signature does not verify");

  return tx;
}

/**
 * Run SEP-10 for `account` against an allowlisted anchor and return the JWT.
 *
 * GET challenge -> validate -> sign via the session (or injected signer) ->
 * POST signed challenge -> token. The token is never stored by this module.
 */
export async function authenticateWithAnchor(
  config: Sep10AnchorConfig,
  account: string,
  deps: Sep10Deps = {}
): Promise<string> {
  const endpoint = validateSep10Config(config);
  if (!isValidAddress(account)) {
    throw new AnchorAuthError("invalid_account", "Unlock a valid wallet account first.");
  }
  const fetchFn = deps.fetchFn ?? fetch;
  const passphrase = deps.networkPassphrase ?? stellarConfig.networkPassphrase;

  const challengeUrl = new URL(endpoint.toString());
  challengeUrl.searchParams.set("account", account);
  challengeUrl.searchParams.set("home_domain", config.homeDomain);

  let challengeResponse: Response;
  try {
    challengeResponse = await fetchFn(challengeUrl.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      // Never follow a redirect away from the allowlisted auth endpoint.
      redirect: "error",
      signal: deps.signal,
    });
  } catch {
    throw new AnchorAuthError(
      "network",
      "Nyx could not reach the anchor to start authentication. Check your connection and try again."
    );
  }
  const challengeBody = await readJson(challengeResponse);
  if (!challengeResponse.ok) {
    throw anchorErrorFrom(challengeBody, "The anchor refused to start authentication.");
  }
  const challengeXdr =
    typeof challengeBody.transaction === "string" ? challengeBody.transaction : "";
  if (!challengeXdr) {
    throw new AnchorAuthError(
      "invalid_response",
      "The anchor did not return an authentication challenge."
    );
  }
  const returnedPassphrase =
    typeof challengeBody.network_passphrase === "string"
      ? challengeBody.network_passphrase
      : "";
  if (returnedPassphrase && returnedPassphrase !== passphrase) {
    throw new AnchorAuthError(
      "invalid_challenge",
      "The anchor's authentication challenge is for a different network. Nothing was signed."
    );
  }

  // Validate before signing, always — even though the signer is the session.
  validateChallengeTx(challengeXdr, config, account, deps);
  const sign = deps.sign ?? signTransactionXdr;
  const signedXdr = await sign(challengeXdr);
  if (typeof signedXdr !== "string" || !signedXdr) {
    throw new AnchorAuthError("signing_failed", "Signing the anchor challenge failed.");
  }

  let tokenResponse: Response;
  try {
    tokenResponse = await fetchFn(endpoint.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ transaction: signedXdr }),
      // The signed challenge must only ever go to the allowlisted endpoint.
      redirect: "error",
      signal: deps.signal,
    });
  } catch {
    throw new AnchorAuthError(
      "network",
      "Nyx could not reach the anchor to finish authentication. Check your connection and try again."
    );
  }
  const tokenBody = await readJson(tokenResponse);
  if (!tokenResponse.ok) {
    throw anchorErrorFrom(tokenBody, "The anchor rejected the signed challenge.");
  }
  const token = typeof tokenBody.token === "string" ? tokenBody.token.trim() : "";
  // Shape check only (three base64url segments); the anchor verifies its own
  // JWT on each SEP-24 call, Nyx never trusts claims inside it.
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) {
    throw new AnchorAuthError(
      "invalid_response",
      "The anchor did not return a valid authentication token."
    );
  }
  return token;
}
