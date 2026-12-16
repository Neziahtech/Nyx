import { describeHorizonReadError, horizonStatus } from "./stellar/retry";

/**
 * The one safe way to turn an unknown error into displayable text.
 *
 * Horizon/SDK errors can embed request payloads, and ad-hoc
 * `e instanceof Error ? e.message : ...` paths can carry a secret key, a
 * signed XDR, or a password field straight into the DOM or the console.
 * Every user-visible error surface (and every `console.error` of a caught
 * error) goes through here instead: known Horizon shapes map to the
 * plain-language messages in `lib/stellar/retry.ts`, app-thrown messages
 * pass through redacted and length-capped, and anything unrecognised
 * degrades to a generic message — never a stack trace, never a raw payload.
 *
 * UI-free and dependency-light (imports only the standalone retry module),
 * so it is unit-testable offline with hostile fixtures.
 */

const REDACTED = "[redacted]";

/** Display cap: enough for a plain-language sentence, not a Horizon payload. */
export const MAX_ERROR_MESSAGE_LENGTH = 300;

/**
 * Mask anything secret-shaped in `text`:
 *
 * - Stellar secret keys (`S…` StrKeys, full or truncated),
 * - password-like `key=value` / `key: value` / JSON pairs (password, secret,
 *   seed phrase, mnemonic, private key, token, api key, authorization) —
 *   the full value is masked, including multi-word values such as a seed
 *   phrase or a passphrase with spaces,
 * - bearer tokens,
 * - long base64 blobs (signed XDR and friends).
 *
 * Public keys (`G…`), 64-char hex transaction hashes, and amounts are
 * support-useful and stay readable.
 */
export function redactSensitive(text: string): string {
  // Protect support-useful identifiers from the blob mask below, then restore.
  const keep: string[] = [];
  const protect = (match: string): string => {
    keep.push(match);
    return `\u0000${keep.length - 1}\u0000`;
  };

  let out = text
    // Public keys and tx hashes first, so the generic masks cannot eat them.
    .replace(/\bG[A-Z2-7]{55}\b/g, protect)
    .replace(/\b[0-9a-fA-F]{64}\b/g, protect);

  out = out
    // Bearer tokens before the key=value pass (the value has no `=`/`:`).
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
    // Labeled secrets: password=…, "secret": "…", seed phrase: …, etc.
    // A quoted value ends at its closing quote; an unquoted value is masked
    // to the end of the line (stopping only at a closing brace/bracket), so
    // every word of a multi-word seed phrase or passphrase is masked rather
    // than just the first. Over-masking trailing prose on that line is the
    // safe side to err on — there is no way to tell where such a value ends.
    .replace(
      /("?(?:seed[\s_-]?phrase|recovery[\s_-]?phrase|private[\s_-]?key|secret[\s_-]?key|api[\s_-]?key|access[\s_-]?token|password|passphrase|passwd|pwd|secret|seed|mnemonic|token|auth(?:orization)?)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\r\n}\]]+)/gi,
      `$1${REDACTED}`
    )
    // Stellar secret StrKeys: full 56-char form, plus truncated leaks
    // (an S followed by a long base32 run is never displayable text).
    .replace(/\bS[A-Z2-7]{55}\b/g, REDACTED)
    .replace(/\bS[A-Z2-7]{20,}\b/g, REDACTED)
    // Long base64/base64url blobs: signed XDR, encrypted keystore payloads.
    // 40+ chars with no spaces is not a word a user needs to read.
    .replace(/[A-Za-z0-9+/=_-]{40,}/g, REDACTED);

  return out.replace(/\u0000(\d+)\u0000/g, (_, index: string) => keep[Number(index)]);
}

/** Redact `text`, trim it, and cap it at the display length. */
function redactAndCap(text: string): string {
  const cleaned = redactSensitive(text).trim();
  return cleaned.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${cleaned.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1)}…`
    : cleaned;
}

/** Result codes Horizon attaches to a rejected submission, when present. */
function horizonResultCodes(error: unknown): string[] {
  const codes = (
    error as {
      extras?: {
        result_codes?: { transaction?: unknown; operations?: unknown };
      };
    }
  )?.extras?.result_codes;
  const operations = Array.isArray(codes?.operations) ? codes.operations : [];
  return [codes?.transaction, ...operations].filter(
    (code): code is string => typeof code === "string" && /^[a-z_]+$/.test(code)
  );
}

/** Walk `cause` chains (bounded, cycle-safe) looking for a Horizon shape. */
function findHorizonShape(error: unknown): unknown {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current != null && !seen.has(current); depth += 1) {
    seen.add(current);
    if (
      horizonStatus(current) !== undefined ||
      (current as { name?: string })?.name === "HorizonTimeoutError" ||
      horizonResultCodes(current).length > 0
    ) {
      return current;
    }
    current = (current as { cause?: unknown })?.cause;
  }
  return undefined;
}

/**
 * Turn an unknown caught value into a message that is safe to render or log.
 *
 * @param error Whatever was caught — Error, Horizon error object, string,
 *   or anything else a dependency felt like throwing.
 * @param fallback Shown when nothing displayable can be derived.
 */
export function friendlyErrorMessage(
  error: unknown,
  fallback = "Something went wrong. Please try again."
): string {
  const horizon = findHorizonShape(error);
  if (horizon !== undefined) {
    const codes = horizonResultCodes(horizon);
    if (codes.length > 0) {
      // A raw submission rejection reached the UI. The result codes are
      // safe, support-useful identifiers; the payload around them is not.
      return redactAndCap(
        `The network rejected the transaction (${codes.join(", ")}). Review the details and try again.`
      );
    }
    // describeHorizonReadError passes a HorizonTimeoutError's own message
    // through, and that message is not guaranteed app-authored — a hostile
    // or wrapped timeout error could embed a secret or a huge payload.
    // Redact and cap it like every other path before it reaches the UI.
    return redactAndCap(describeHorizonReadError(horizon)) || fallback;
  }

  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return redactAndCap(message) || fallback;
}
