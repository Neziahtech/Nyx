import {
  Account,
  Asset,
  Contract,
  Keypair,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

import type { Balance } from "./account";
import { isValidAddress } from "./validation";

/**
 * Read-only StreamPay companion: look up a payment stream, compute exactly
 * how much has accrued and how much is claimable, and check whether the
 * connected Nyx account could claim it.
 *
 * Deliberately UI-free and signing-free. Nyx never builds, simulates for
 * submission, signs, or submits a claim transaction from here — claiming
 * stays in StreamPay until maintainers implement the ADR in
 * `docs/architecture.md`. The only network access is read-only Soroban RPC
 * simulation of view functions, behind an injectable transport so tests run
 * offline against fixtures.
 *
 * Amounts are `bigint` stroops end to end and formatted with exact decimal
 * places. Accrual mirrors the StreamPay contract's own math
 * (`streamed_at` in the streaming-payments contract): linear over the
 * half-open window `[start_time, end_time)`,
 * `floor(deposit * elapsed / duration)`, with elapsed clamped to the window
 * and frozen at the pause point while a stream is paused.
 */

/** Lifecycle status as stored by the StreamPay contract. */
export type StreamStatus = "active" | "cancelled" | "depleted";

/**
 * Display phase: the stored status refined by where "now" sits in the
 * stream window. A stream whose window has fully elapsed but which still
 * holds unclaimed funds is `completed`, not `depleted` — `depleted` is the
 * contract's terminal "fully streamed and fully withdrawn" state.
 */
export type StreamPhase =
  "not-started" | "active" | "paused" | "completed" | "cancelled" | "depleted";

/** The asset a stream pays out in. `issuer` is null only for native XLM. */
export interface StreamAsset {
  /** Asset code, e.g. "XLM" or "USDC". */
  code: string;
  /** Issuer address for issued assets; null for native XLM. */
  issuer: string | null;
  /** Stellar Asset Contract id the stream's token address points at. */
  contractId: string;
  /** Decimal places of the token (7 for classic Stellar assets). */
  decimals: number;
}

/** One StreamPay stream, decoded into Nyx terms. Amounts are stroops. */
export interface StreamRecord {
  id: bigint;
  sender: string;
  recipient: string;
  asset: StreamAsset;
  /** Total funded (deposit + top-ups), in stroops. */
  totalStroops: bigint;
  /** Total already paid to the recipient (withdrawals + cancel payout). */
  claimedStroops: bigint;
  /** Window start, unix seconds. Nothing accrues before this. */
  startTime: number;
  /** Window end, unix seconds. The full total has accrued at/after this. */
  endTime: number;
  status: StreamStatus;
  /**
   * Freeze point while paused, unix seconds. Three states, kept distinct:
   * a number means paused at that time; null means the data source knows
   * the stream is not paused; undefined means the source cannot tell. The
   * current contract keeps the freeze point in separate storage with no
   * public getter, so the RPC transport reports undefined — never null,
   * which would claim "not paused" from data we cannot see. When the
   * state is unknown, accrual/claimable may read high for a paused stream
   * and the UI must say so beside the figure.
   */
  pausedAt: number | null | undefined;
  /** Whether the recipient may also cancel and reclaim accrued funds. */
  cancelable: boolean;
}

/** A stream plus the ledger moment the figures are stated as-of. */
export interface StreamSnapshot {
  stream: StreamRecord;
  /**
   * Ledger close time (unix seconds) the snapshot was read at. Accrual is
   * always computed as-of this stated time — never the browser clock, and
   * never ticking — so clock skew cannot inflate a claimable figure.
   */
  asOfLedgerTime: number;
  /** Ledger sequence the snapshot was read at, when the source exposes it. */
  asOfLedgerSequence?: number;
}

/**
 * Injectable data access for streams. Implementations return null when no
 * stream with that id exists, and throw on transport/RPC failure — a
 * failure must never be reported as a stream full of zeroes.
 */
export interface StreamTransport {
  fetchStream(id: bigint): Promise<StreamSnapshot | null>;
}

/** The pasted reference could not be parsed as a stream id at all. */
export class InvalidStreamReferenceError extends Error {
  constructor(input: string) {
    super(
      `"${input.trim().slice(0, 64)}" is not a stream id. Paste the numeric ` +
        "stream id from StreamPay (optionally as contractId:streamId)."
    );
    this.name = "InvalidStreamReferenceError";
  }
}

/** The reference names a different StreamPay contract than the configured one. */
export class WrongStreamContractError extends Error {
  constructor(referenceContractId: string) {
    super(
      `That reference points at contract ${referenceContractId}, which is not ` +
        "the StreamPay contract Nyx is configured to read. Check the reference " +
        "and try again."
    );
    this.name = "WrongStreamContractError";
  }
}

/** No stream with that id exists on the configured contract. */
export class StreamNotFoundError extends Error {
  constructor(id: bigint) {
    super(
      `No stream #${id.toString()} exists on the configured StreamPay ` +
        "contract. Check the id and try again."
    );
    this.name = "StreamNotFoundError";
  }
}

/** The stream could not be read (RPC/Horizon failure, malformed reply). */
export class StreamLookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamLookupError";
  }
}

/** Largest stream id the contract can hold (u64). */
export const MAX_STREAM_ID = 18_446_744_073_709_551_615n;

/**
 * Largest token `decimals` value Nyx will format with. Classic Stellar
 * assets use 7; 18 leaves generous headroom for contract tokens while
 * keeping a contract-controlled reply from freezing amount formatting
 * with an absurd scale.
 */
export const MAX_TOKEN_DECIMALS = 18;

/** A parsed stream reference: the id, plus a contract id if one was pasted. */
export interface StreamReference {
  streamId: bigint;
  contractId?: string;
}

/**
 * Parse what the user pasted: a bare numeric stream id (`42`), or a
 * contract-qualified reference (`C…contract:42`). Anything else — floats,
 * hex, negatives, empty, out of u64 range — is rejected, never coerced.
 *
 * @throws {InvalidStreamReferenceError} On malformed input.
 */
export function parseStreamReference(input: string): StreamReference {
  const trimmed = input.trim();
  const qualified = /^([A-Z2-7]{56}):(\d+)$/.exec(trimmed);
  if (qualified) {
    const [, contractId, digits] = qualified;
    if (!StrKey.isValidContract(contractId)) {
      throw new InvalidStreamReferenceError(input);
    }
    return { streamId: parseStreamIdDigits(digits, input), contractId };
  }
  if (!/^\d+$/.test(trimmed)) throw new InvalidStreamReferenceError(input);
  return { streamId: parseStreamIdDigits(trimmed, input) };
}

function parseStreamIdDigits(digits: string, originalInput: string): bigint {
  const id = BigInt(digits);
  if (id > MAX_STREAM_ID) throw new InvalidStreamReferenceError(originalInput);
  return id;
}

/**
 * Seconds of the stream window elapsed at `asOfSeconds`, clamped to
 * `[0, duration]` exactly as the contract clamps it: nothing before start,
 * the full duration at/after end.
 */
export function elapsedSeconds(stream: StreamRecord, asOfSeconds: number): number {
  const duration = stream.endTime - stream.startTime;
  if (duration <= 0) return 0;
  const effectiveNow =
    typeof stream.pausedAt === "number"
      ? Math.min(asOfSeconds, stream.pausedAt)
      : asOfSeconds;
  if (effectiveNow <= stream.startTime) return 0;
  if (effectiveNow >= stream.endTime) return duration;
  return effectiveNow - stream.startTime;
}

/**
 * Amount accrued (streamed-so-far) as-of `asOfSeconds`, in stroops.
 *
 * Mirrors the contract: `floor(total * elapsed / duration)`, capped at the
 * total. Cancelled streams are terminal — the remaining funds were split
 * at cancellation and the recipient's share is already inside
 * `claimedStroops` — so streamed-so-far is reported as that settled amount
 * rather than a hypothetical accrual past the cancellation.
 */
export function accruedStroops(stream: StreamRecord, asOfSeconds: number): bigint {
  if (stream.status === "cancelled") return stream.claimedStroops;
  if (stream.status === "depleted") return stream.totalStroops;
  const duration = stream.endTime - stream.startTime;
  if (duration <= 0 || stream.totalStroops <= 0n) return 0n;
  const elapsed = BigInt(elapsedSeconds(stream, asOfSeconds));
  if (elapsed === 0n) return 0n;
  const accrued = (stream.totalStroops * elapsed) / BigInt(duration);
  return accrued > stream.totalStroops ? stream.totalStroops : accrued;
}

/**
 * Amount the recipient could claim as-of `asOfSeconds`, in stroops:
 * accrued minus already-claimed, floored at zero. Terminal streams
 * (cancelled/depleted) have nothing left to claim by definition.
 */
export function claimableStroops(stream: StreamRecord, asOfSeconds: number): bigint {
  if (stream.status !== "active") return 0n;
  const claimable = accruedStroops(stream, asOfSeconds) - stream.claimedStroops;
  return claimable > 0n ? claimable : 0n;
}

/** Where the stream sits in its lifecycle as-of `asOfSeconds`. */
export function streamPhase(stream: StreamRecord, asOfSeconds: number): StreamPhase {
  if (stream.status === "cancelled") return "cancelled";
  if (stream.status === "depleted") return "depleted";
  if (asOfSeconds < stream.startTime) return "not-started";
  if (typeof stream.pausedAt === "number" && asOfSeconds >= stream.pausedAt)
    return "paused";
  if (asOfSeconds >= stream.endTime) return "completed";
  return "active";
}

/**
 * Format stroops with exactly `decimals` decimal places (7 for classic
 * Stellar assets): `formatStroops(1n)` is `"0.0000001"`, never a float
 * approximation and never trimmed, so boundary amounts read exactly.
 */
export function formatStroops(stroops: bigint, decimals = 7): string {
  // Decimals come from a contract-controlled RPC reply; an absurd value
  // must never reach the padding below and freeze formatting.
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_TOKEN_DECIMALS) {
    throw new RangeError(
      `Token decimals must be an integer between 0 and ${MAX_TOKEN_DECIMALS}.`
    );
  }
  const negative = stroops < 0n;
  const absolute = negative ? -stroops : stroops;
  const scale = 10n ** BigInt(decimals);
  const whole = absolute / scale;
  const frac = (absolute % scale).toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${whole.toString()}.${frac}`;
}

/** Everything the panel renders for one looked-up stream. */
export interface StreamView {
  stream: StreamRecord;
  phase: StreamPhase;
  /** Streamed-so-far as-of the snapshot, stroops. */
  accruedStroops: bigint;
  /** Claimable-now as-of the snapshot, stroops. */
  claimableStroops: bigint;
  asOfLedgerTime: number;
  asOfLedgerSequence?: number;
  /**
   * True when the data source cannot tell whether the stream is paused
   * and the figures could therefore read high. The UI must warn beside
   * the claimable figure whenever this is set — an "active" phase with
   * unknown pause state is not a promise the stream is running.
   */
  pauseStateUnknown: boolean;
}

/**
 * Whether pause state is unknown in a way that could inflate the figures:
 * the source does not expose it, the stream is not terminal, and its
 * window has started (before start nothing has accrued either way).
 */
export function isPauseStateUnknown(stream: StreamRecord, asOfSeconds: number): boolean {
  return (
    stream.pausedAt === undefined &&
    stream.status === "active" &&
    asOfSeconds >= stream.startTime
  );
}

/**
 * Resolve a pasted reference into a display-ready view through the given
 * transport. Errors are the typed ones above — malformed reference, wrong
 * contract, not found, or lookup failure — so the UI can show a recoverable
 * error state instead of zeroes presented as fact.
 */
export async function fetchStreamView(
  transport: StreamTransport,
  referenceInput: string,
  options: { configuredContractId?: string | null } = {}
): Promise<StreamView> {
  const reference = parseStreamReference(referenceInput);
  if (
    reference.contractId &&
    options.configuredContractId &&
    reference.contractId !== options.configuredContractId
  ) {
    throw new WrongStreamContractError(reference.contractId);
  }

  let snapshot: StreamSnapshot | null;
  try {
    snapshot = await transport.fetchStream(reference.streamId);
  } catch (error) {
    if (error instanceof StreamLookupError) throw error;
    throw new StreamLookupError(
      "Could not read the stream from the network. Check your connection and try again."
    );
  }
  if (snapshot === null) throw new StreamNotFoundError(reference.streamId);

  const { stream, asOfLedgerTime, asOfLedgerSequence } = snapshot;
  return {
    stream,
    phase: streamPhase(stream, asOfLedgerTime),
    accruedStroops: accruedStroops(stream, asOfLedgerTime),
    claimableStroops: claimableStroops(stream, asOfLedgerTime),
    asOfLedgerTime,
    asOfLedgerSequence,
    pauseStateUnknown: isPauseStateUnknown(stream, asOfLedgerTime),
  };
}

/** One line of the claim-readiness checklist. */
export interface ReadinessCheck {
  id: "recipient" | "trustline" | "claimable";
  /**
   * `pass` — satisfied; `blocked` — a definite blocker; `unknown` — cannot
   * be verified from what Nyx currently knows (never rendered as a pass).
   */
  state: "pass" | "blocked" | "unknown";
  message: string;
  /** True when the fix lives on the trustlines page (UI links there). */
  trustlinesLink?: boolean;
}

export interface ClaimReadiness {
  /** True only when every check passes. */
  ready: boolean;
  checks: ReadinessCheck[];
}

/**
 * Claim-readiness checklist for the connected account: it must be the
 * stream recipient, hold a trustline for the stream asset (or the asset is
 * XLM), and have something claimable. Viewing someone else's stream never
 * suggests the connected account can claim it — the recipient check blocks
 * first and the claimable figure is always described as the recipient's.
 */
export function evaluateClaimReadiness(params: {
  view: StreamView;
  /** Connected Nyx account, or null when locked/no wallet. */
  connectedAccount: string | null;
  /** Connected account balances, or null when not loaded yet. */
  balances: Balance[] | null;
}): ClaimReadiness {
  const { view, connectedAccount, balances } = params;
  const { stream } = view;
  const checks: ReadinessCheck[] = [];

  if (!connectedAccount) {
    checks.push({
      id: "recipient",
      state: "unknown",
      message: "Unlock your Nyx wallet to check whether this stream pays you.",
    });
  } else if (connectedAccount === stream.recipient) {
    checks.push({
      id: "recipient",
      state: "pass",
      message: "This stream pays your connected account.",
    });
  } else {
    checks.push({
      id: "recipient",
      state: "blocked",
      message:
        `This stream pays ${stream.recipient}, not your connected account. ` +
        "Only the recipient can claim it.",
    });
  }

  const { asset } = stream;
  if (asset.issuer !== null && asset.issuer === asset.contractId) {
    // Unverified contract token: its symbol/name are contract-controlled
    // and did not check out as the SAC for a classic asset, so no
    // trustline can cover it and it must never pass as XLM/USDC/etc.
    checks.push({
      id: "trustline",
      state: "blocked",
      message:
        `This stream pays a contract token (${asset.contractId}), not a ` +
        "verified classic Stellar asset, so Nyx cannot confirm a trustline " +
        "covers it. Treat the token symbol as unverified.",
    });
  } else if (asset.issuer === null) {
    checks.push({
      id: "trustline",
      state: "pass",
      message: "The stream pays XLM, which needs no trustline.",
    });
  } else if (!connectedAccount || balances === null) {
    checks.push({
      id: "trustline",
      state: "unknown",
      message: `Trustline for ${asset.code} (issuer ${asset.issuer}) not checked yet.`,
    });
  } else if (
    balances.some((b) => b.assetCode === asset.code && b.assetIssuer === asset.issuer)
  ) {
    checks.push({
      id: "trustline",
      state: "pass",
      message: `You hold a trustline for ${asset.code} from issuer ${asset.issuer}.`,
    });
  } else {
    const sameCode = balances.find((b) => b.assetCode === asset.code);
    checks.push({
      id: "trustline",
      state: "blocked",
      trustlinesLink: true,
      message: sameCode
        ? `You trust a different ${asset.code} (issuer ${sameCode.assetIssuer ?? "unknown"}). ` +
          `This stream pays ${asset.code} from issuer ${asset.issuer} — add that trustline to receive it.`
        : `You have no trustline for ${asset.code} (issuer ${asset.issuer}). ` +
          "Add one before claiming, or the payment cannot land.",
    });
  }

  const claimable = view.claimableStroops;
  if (claimable > 0n) {
    checks.push({
      id: "claimable",
      state: "pass",
      message:
        `${formatStroops(claimable, asset.decimals)} ${asset.code} is claimable ` +
        "by the recipient as of the stated ledger time." +
        (view.pauseStateUnknown
          ? " Pause state is unknown from the contract, so this figure may " +
            "read high if the stream is paused."
          : ""),
    });
  } else {
    checks.push({
      id: "claimable",
      state: "blocked",
      message: claimableBlockerMessage(view),
    });
  }

  return { ready: checks.every((c) => c.state === "pass"), checks };
}

function claimableBlockerMessage(view: StreamView): string {
  switch (view.phase) {
    case "not-started":
      return "Nothing is claimable yet — the stream has not started.";
    case "cancelled":
      return "Nothing is claimable — the stream was cancelled and settled.";
    case "depleted":
      return "Nothing is claimable — the stream is fully claimed.";
    case "completed":
      return "Nothing is claimable — everything streamed has already been claimed.";
    case "paused":
      return "Nothing is claimable right now — the stream is paused and its accrued amount is already claimed.";
    case "active":
      return "Nothing is claimable yet — accrual has not passed the amount already claimed.";
  }
}

/**
 * Optional StreamPay companion configuration, parsed from raw env values.
 * Testnet-only by design: on mainnet the panel stays disabled until
 * maintainers decide otherwise (see the ADR in docs/architecture.md).
 */
export interface StreamPayConfig {
  /** StreamPay contract id to read, or null when not configured. */
  contractId: string | null;
  /** StreamPay app URL for the claim deep-link, or null when unset. */
  appUrl: string | null;
}

/**
 * Parse `NEXT_PUBLIC_STREAMPAY_CONTRACT_ID` / `NEXT_PUBLIC_STREAMPAY_APP_URL`
 * style values. Unset means "not configured" (the panel explains itself);
 * set-but-malformed fails fast, matching `lib/env.ts`'s philosophy.
 *
 * @throws {StreamLookupError} If a value is present but malformed.
 */
export function parseStreamPayConfig(source: {
  contractId?: string;
  appUrl?: string;
}): StreamPayConfig {
  const rawContractId = source.contractId?.trim();
  let contractId: string | null = null;
  if (rawContractId) {
    if (!StrKey.isValidContract(rawContractId)) {
      throw new StreamLookupError(
        "NEXT_PUBLIC_STREAMPAY_CONTRACT_ID is set but is not a valid contract id (C…)."
      );
    }
    contractId = rawContractId;
  }

  const rawAppUrl = source.appUrl?.trim();
  let appUrl: string | null = null;
  if (rawAppUrl) {
    let parsed: URL;
    try {
      parsed = new URL(rawAppUrl);
    } catch {
      throw new StreamLookupError(
        "NEXT_PUBLIC_STREAMPAY_APP_URL is set but is not a valid URL."
      );
    }
    if (parsed.protocol !== "https:") {
      throw new StreamLookupError("NEXT_PUBLIC_STREAMPAY_APP_URL must be an https URL.");
    }
    appUrl = parsed.toString();
  }

  return { contractId, appUrl };
}

/** Deep-link to claim in StreamPay, when the app URL is configured. */
export function streamPayClaimUrl(
  config: StreamPayConfig,
  streamId: bigint
): string | null {
  if (!config.appUrl) return null;
  const base = config.appUrl.replace(/\/+$/, "");
  return `${base}/streams/${streamId.toString()}`;
}

/**
 * Production transport: read-only Soroban RPC simulation of the contract's
 * `get_stream` view function, plus token metadata (`symbol`, `decimals`,
 * `name`) from the stream's Stellar Asset Contract. Simulation here is a
 * read, never a step toward submission — no transaction is built for
 * signing and nothing is sent to the network for inclusion.
 */
export function createRpcStreamTransport(params: {
  rpcUrl: string;
  contractId: string;
  networkPassphrase: string;
  /** Simulation source account; defaults to a throwaway keypair. */
  sourceAccount?: string;
}): StreamTransport {
  const server = new rpc.Server(params.rpcUrl);
  const source = params.sourceAccount ?? Keypair.random().publicKey();

  async function simulate(
    contractId: string,
    method: string,
    args: xdr.ScVal[]
  ): Promise<xdr.ScVal> {
    const tx = new TransactionBuilder(
      // Sequence is irrelevant for simulation; nothing is ever submitted.
      new Account(source, "0"),
      { fee: "100", networkPassphrase: params.networkPassphrase }
    )
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const response = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(response)) {
      throw new StreamLookupError(
        "The StreamPay contract could not answer that lookup. The stream may not exist, or the contract may have changed."
      );
    }
    const retval = response.result?.retval;
    if (!retval) {
      throw new StreamLookupError("The StreamPay contract returned an empty reply.");
    }
    return retval;
  }

  return {
    async fetchStream(id: bigint): Promise<StreamSnapshot | null> {
      let raw: unknown;
      try {
        const retval = await simulate(params.contractId, "get_stream", [
          nativeToScVal(id, { type: "u64" }),
        ]);
        raw = scValToNative(retval);
      } catch (error) {
        if (error instanceof StreamLookupError) {
          // get_stream errors (rather than returning null) for unknown ids,
          // so a simulation error here most likely means "no such stream".
          // Surface it as not-found only when the contract says so is
          // impossible to distinguish reliably — keep it a lookup error so
          // the UI never presents a guess as fact.
          throw error;
        }
        throw new StreamLookupError(
          "Could not reach the Stellar network to read the stream. Check your connection and try again."
        );
      }

      const fields = asRecord(raw);
      const tokenContractId = asString(fields.token, "token");
      const asset = await fetchAssetMetadata(
        simulate,
        tokenContractId,
        params.networkPassphrase
      );

      const latest = await server.getLatestLedger().catch(() => null);
      // No browser-time fallback: without a ledger time the figures have
      // no honest as-of moment, so this throws a lookup error instead.
      const { asOfLedgerTime, asOfLedgerSequence } = resolveAsOfLedger(latest);

      return {
        stream: {
          id: asBigInt(fields.id, "id"),
          sender: asAddress(fields.sender, "sender"),
          recipient: asAddress(fields.recipient, "recipient"),
          asset,
          totalStroops: asBigInt(fields.deposit, "deposit"),
          claimedStroops: asBigInt(fields.withdrawn, "withdrawn"),
          startTime: Number(asBigInt(fields.start_time, "start_time")),
          endTime: Number(asBigInt(fields.end_time, "end_time")),
          status: asStatus(fields.status),
          // No public getter for the pause freeze point on the current
          // contract: report unknown (undefined), never "not paused"
          // (null). The view flags this and the panel warns beside the
          // claimable figure that it may read high if paused.
          pausedAt: undefined,
          cancelable: fields.cancelable === true,
        },
        asOfLedgerTime,
        asOfLedgerSequence,
      };
    },
  };
}

/**
 * Resolve the as-of ledger moment from a latest-ledger reply. There is
 * deliberately no fallback: if the latest ledger cannot be read, the
 * figures would have no honest stated time, so this throws rather than
 * substituting browser time and labelling it ledger time.
 *
 * @throws {StreamLookupError} When the reply is missing or malformed.
 */
export function resolveAsOfLedger(
  latest: { closeTime?: unknown; sequence?: unknown } | null
): { asOfLedgerTime: number; asOfLedgerSequence?: number } {
  const closeTime = latest?.closeTime;
  const asOfLedgerTime =
    typeof closeTime === "number"
      ? closeTime
      : typeof closeTime === "string" && /^\d+$/.test(closeTime)
        ? Number(closeTime)
        : NaN;
  if (!Number.isFinite(asOfLedgerTime) || asOfLedgerTime <= 0) {
    throw new StreamLookupError(
      "Could not read the latest ledger time, so the stream figures would " +
        "have no stated as-of time. Try again in a moment."
    );
  }
  const sequence = latest?.sequence;
  return {
    asOfLedgerTime,
    asOfLedgerSequence:
      typeof sequence === "number" && Number.isFinite(sequence) ? sequence : undefined,
  };
}

type SimulateFn = (
  contractId: string,
  method: string,
  args: xdr.ScVal[]
) => Promise<xdr.ScVal>;

/**
 * Validate a contract-reported `decimals` value: an integer in
 * `[0, MAX_TOKEN_DECIMALS]`. Anything else — huge, negative, fractional,
 * non-numeric — is a malformed reply, never a scale to format with.
 *
 * @throws {StreamLookupError} On an out-of-range or non-integer value.
 */
export function validateTokenDecimals(raw: unknown): number {
  const value =
    typeof raw === "bigint"
      ? raw <= BigInt(MAX_TOKEN_DECIMALS) && raw >= 0n
        ? Number(raw)
        : NaN
      : typeof raw === "number"
        ? raw
        : NaN;
  if (!Number.isInteger(value) || value < 0 || value > MAX_TOKEN_DECIMALS) {
    throw new StreamLookupError(
      "The stream's token reported an invalid decimals value, so its " +
        "amounts cannot be shown safely."
    );
  }
  return value;
}

/**
 * Resolve a token contract to code + issuer, verifying identity instead
 * of trusting contract-controlled metadata. `name()`/`symbol()` are
 * whatever the token contract chooses to return, so a custom token can
 * claim to be `native` or `USDC:<issuer>`; it is only labelled XLM or a
 * classic asset when its contract id is exactly the deterministic
 * Stellar Asset Contract id for that asset on this network passphrase.
 * Anything else falls back to labelling by contract id (`issuer` set to
 * the contract id), which the trustline check blocks rather than
 * pretending a same-code trustline covers it.
 *
 * @throws {StreamLookupError} On an invalid `decimals` value.
 */
export function resolveStreamAsset(params: {
  tokenContractId: string;
  symbol: string;
  name: string;
  decimals: unknown;
  networkPassphrase: string;
}): StreamAsset {
  const { tokenContractId, symbol, name, networkPassphrase } = params;
  const decimals = validateTokenDecimals(params.decimals);

  if (tokenContractId === Asset.native().contractId(networkPassphrase)) {
    return { code: "XLM", issuer: null, contractId: tokenContractId, decimals };
  }
  const separator = name.lastIndexOf(":");
  if (separator > 0) {
    const code = name.slice(0, separator);
    const issuer = name.slice(separator + 1);
    if (isValidAddress(issuer)) {
      let sacId: string | null = null;
      try {
        sacId = new Asset(code, issuer).contractId(networkPassphrase);
      } catch {
        sacId = null; // Malformed asset code in name(): not a classic asset.
      }
      if (sacId === tokenContractId) {
        return { code, issuer, contractId: tokenContractId, decimals };
      }
    }
  }
  // Unverified token: label by symbol + contract id, never as the classic
  // asset it may be impersonating. A spoofed "native" symbol is not shown
  // as-is either — it is not XLM.
  return {
    code: symbol === "native" ? "token" : symbol,
    issuer: tokenContractId,
    contractId: tokenContractId,
    decimals,
  };
}

/**
 * Fetch token metadata (`symbol`, `decimals`, `name`) and resolve it to a
 * verified asset identity via {@link resolveStreamAsset}.
 */
async function fetchAssetMetadata(
  simulate: SimulateFn,
  tokenContractId: string,
  networkPassphrase: string
): Promise<StreamAsset> {
  const [symbolRaw, decimalsRaw, nameRaw] = await Promise.all([
    simulate(tokenContractId, "symbol", []),
    simulate(tokenContractId, "decimals", []),
    simulate(tokenContractId, "name", []).catch(() => null),
  ]);
  return resolveStreamAsset({
    tokenContractId,
    symbol: String(scValToNative(symbolRaw)),
    name: nameRaw ? String(scValToNative(nameRaw)) : "",
    decimals: scValToNative(decimalsRaw),
    networkPassphrase,
  });
}

function asRecord(raw: unknown): Record<string, unknown> {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  throw new StreamLookupError(
    "The StreamPay contract returned an unexpected reply shape."
  );
}

function asString(value: unknown, field: string): string {
  if (typeof value === "string" && value !== "") return value;
  throw new StreamLookupError(`The StreamPay reply is missing the stream's ${field}.`);
}

function asAddress(value: unknown, field: string): string {
  const address = asString(value, field);
  // Contract addresses (C…) are valid stream parties in principle; account
  // addresses (G…) are the norm. Accept either strkey form.
  if (!isValidAddress(address) && !StrKey.isValidContract(address)) {
    throw new StreamLookupError(`The StreamPay reply has an invalid ${field} address.`);
  }
  return address;
}

function asBigInt(value: unknown, field: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  throw new StreamLookupError(`The StreamPay reply is missing the stream's ${field}.`);
}

function asStatus(value: unknown): StreamStatus {
  // Soroban unit-variant enums decode as the variant name, a one-element
  // array, or a { tag } object depending on SDK version — accept all three.
  const tag =
    typeof value === "string"
      ? value
      : Array.isArray(value) && typeof value[0] === "string"
        ? value[0]
        : value !== null && typeof value === "object" && "tag" in value
          ? String((value as { tag: unknown }).tag)
          : "";
  switch (tag) {
    case "Active":
      return "active";
    case "Cancelled":
      return "cancelled";
    case "Depleted":
      return "depleted";
    default:
      throw new StreamLookupError(
        `The StreamPay reply has an unknown stream status ("${tag || "missing"}").`
      );
  }
}
