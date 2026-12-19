import { rpc, xdr } from "@stellar/stellar-sdk";

import { redactSensitive } from "../errors";
import { withTimeout } from "../stellar/client";
import { isValidContractId } from "../stellar/validation";
import { decodeScVal } from "./args";
import { sorobanRpcUrl } from "./rpc";

/**
 * Read-only Soroban contract event viewer (issue #131).
 *
 * The transport interface is raw JSON-RPC shaped (topic/value as base64
 * XDR strings), so tests inject fixtures and production uses the SDK RPC
 * `_getEvents` method. Decoding is isolated per topic and per value: a
 * malformed ScVal is shown as raw base64 with an explicit "could not
 * decode" label, never dropped and never breaking other events.
 *
 * Nothing here signs or submits anything.
 */

export interface RawEvent {
  type?: string;
  ledger?: number;
  ledgerClosedAt?: string;
  contractId?: string;
  id?: string;
  pagingToken?: string;
  /** Base64 XDR ScVal per topic segment. */
  topic?: string[];
  /** Base64 XDR ScVal value. */
  value?: string;
  inSuccessfulContractCall?: boolean;
  txHash?: string;
}

export interface EventsFilter {
  type?: "contract" | "system" | "diagnostic";
  contractIds?: string[];
  topics?: string[][];
}

export interface GetEventsRequest {
  startLedger?: number;
  endLedger?: number;
  cursor?: string;
  limit?: number;
  filters: EventsFilter[];
}

export interface GetEventsResponse {
  events?: RawEvent[];
  cursor?: string;
  latestLedger?: number;
  oldestLedger?: number;
  latestLedgerCloseTime?: string;
  oldestLedgerCloseTime?: string;
}

/** Injectable RPC transport for reading events. */
export interface EventsRpcTransport {
  getEvents(request: GetEventsRequest): Promise<GetEventsResponse>;
}

/** Production transport: the public Soroban RPC `getEvents` (raw shape). */
export function defaultEventsTransport(): EventsRpcTransport {
  const server = new rpc.Server(sorobanRpcUrl());
  return {
    getEvents: async (request) => {
      const response = await withTimeout(
        server._getEvents(request as unknown as rpc.Api.GetEventsRequest)
      );
      return response as unknown as GetEventsResponse;
    },
  };
}

export type EventErrorCode =
  | "invalid-contract-id"
  | "invalid-query"
  | "start-ledger-too-old"
  | "rate-limited"
  | "unavailable"
  | "rpc-error";

/** Failure with a plain-language message. Never contains secrets. */
export class EventQueryError extends Error {
  readonly code: EventErrorCode;
  /** Extra guidance, e.g. the oldest ledger the server still keeps. */
  readonly guidance?: string;
  readonly oldestLedger?: number;

  constructor(
    code: EventErrorCode,
    message: string,
    extra: { guidance?: string; oldestLedger?: number } = {}
  ) {
    super(message);
    this.name = "EventQueryError";
    this.code = code;
    this.guidance = extra.guidance;
    this.oldestLedger = extra.oldestLedger;
  }
}

export interface EventQuery {
  /** One or more contract ids; each must be a valid C-address. */
  contractIds: string[];
  /** Optional topic text. Matches a decoded topic segment (contains, case-insensitive). */
  topicText?: string;
  startLedger?: number;
  endLedger?: number;
  limit?: number;
}

export const MAX_EVENTS_PAGE_SIZE = 100;
export const DEFAULT_EVENTS_PAGE_SIZE = 20;
export const EVENTS_RETRY_ATTEMPTS = 3;
export const EVENTS_RETRY_BASE_DELAY_MS = 600;

const SYMBOL_PATTERN = /^[A-Za-z0-9_]{1,32}$/;

function validateQuery(query: EventQuery): {
  contractIds: string[];
  topicText: string;
  startLedger?: number;
  endLedger?: number;
  limit: number;
} {
  const contractIds = query.contractIds.map((id) => id.trim()).filter(Boolean);
  if (contractIds.length === 0) {
    throw new EventQueryError(
      "invalid-contract-id",
      "Enter a contract id to view its events."
    );
  }
  for (const id of contractIds) {
    if (!isValidContractId(id)) {
      throw new EventQueryError(
        "invalid-contract-id",
        "Enter a valid contract id (starts with C, 56 characters, checksum included)."
      );
    }
  }
  const { startLedger, endLedger } = query;
  if (startLedger !== undefined && (!Number.isInteger(startLedger) || startLedger < 1)) {
    throw new EventQueryError(
      "invalid-query",
      "Start ledger must be a whole number of 1 or more."
    );
  }
  if (endLedger !== undefined && (!Number.isInteger(endLedger) || endLedger < 1)) {
    throw new EventQueryError(
      "invalid-query",
      "End ledger must be a whole number of 1 or more."
    );
  }
  if (startLedger !== undefined && endLedger !== undefined && endLedger < startLedger) {
    throw new EventQueryError(
      "invalid-query",
      "End ledger must not be lower than the start ledger."
    );
  }
  const limit = Math.min(
    MAX_EVENTS_PAGE_SIZE,
    Math.max(1, Math.floor(query.limit ?? DEFAULT_EVENTS_PAGE_SIZE))
  );
  return {
    contractIds,
    topicText: (query.topicText ?? "").trim(),
    startLedger,
    endLedger,
    limit,
  };
}

/** One decoded topic or value part. */
export interface DecodedPart {
  typeLabel: string;
  display: string;
  /** Raw base64 XDR when it could not be decoded. */
  raw?: string;
  decoded: boolean;
}

export interface DecodedEvent {
  id: string;
  /** RPC event type (contract, system, diagnostic), when reported. */
  type?: string;
  /** Dedupe key: event id, else paging token, else ledger/tx/index. */
  key: string;
  ledger: number;
  closedAt?: string;
  contractId: string;
  txHash?: string;
  pagingToken?: string;
  topics: DecodedPart[];
  value: DecodedPart;
  /** True when any topic or the value could not be decoded. */
  undecodable: boolean;
}

function decodePart(rawValue: string | undefined): DecodedPart {
  const raw = typeof rawValue === "string" ? rawValue : "";
  if (!raw) {
    return {
      typeLabel: "unknown",
      display: "could not decode (raw base64): (missing)",
      raw: "",
      decoded: false,
    };
  }
  try {
    const scVal = xdr.ScVal.fromXDR(raw, "base64");
    const decoded = decodeScVal(scVal);
    if (decoded.display.startsWith("(could not decode this")) {
      return {
        typeLabel: decoded.typeLabel,
        display: `could not decode (raw base64): ${raw}`,
        raw,
        decoded: false,
      };
    }
    return { typeLabel: decoded.typeLabel, display: decoded.display, raw, decoded: true };
  } catch {
    return {
      typeLabel: "unknown",
      display: `could not decode (raw base64): ${raw}`,
      raw,
      decoded: false,
    };
  }
}

/** Decode one raw event. Never throws; undecodable parts stay visible raw. */
export function decodeEvent(raw: RawEvent, fallbackIndex = 0): DecodedEvent {
  const ledger =
    typeof raw.ledger === "number" && Number.isFinite(raw.ledger) ? raw.ledger : 0;
  const topics = Array.isArray(raw.topic)
    ? raw.topic.map((part) => decodePart(part))
    : [];
  const value = decodePart(raw.value);
  const id =
    typeof raw.id === "string" && raw.id
      ? raw.id
      : typeof raw.pagingToken === "string" && raw.pagingToken
        ? `token:${raw.pagingToken}`
        : `${ledger}:${raw.txHash ?? "unknown"}:${fallbackIndex}`;
  return {
    id,
    key: id,
    type: typeof raw.type === "string" ? raw.type : undefined,
    ledger,
    closedAt: typeof raw.ledgerClosedAt === "string" ? raw.ledgerClosedAt : undefined,
    contractId: typeof raw.contractId === "string" ? raw.contractId : "",
    txHash: typeof raw.txHash === "string" ? raw.txHash : undefined,
    pagingToken: typeof raw.pagingToken === "string" ? raw.pagingToken : undefined,
    topics,
    value,
    undecodable: topics.some((part) => !part.decoded) || !value.decoded,
  };
}

function matchesTopic(event: DecodedEvent, topicText: string): boolean {
  if (!topicText) return true;
  const needle = topicText.toLowerCase();
  return event.topics.some(
    (part) =>
      (part.decoded && part.display.toLowerCase().includes(needle)) ||
      (!part.decoded && (part.raw ?? "").toLowerCase().includes(needle))
  );
}

function isRateLimitError(error: unknown): boolean {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  if (status === 429) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /rate.?limit|too many requests|\b429\b/i.test(message);
}

function isStartLedgerTooOld(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    /startLedger/i.test(message) &&
    /(too old|older|out of range|outside|less than|before|minimum|retention|expired)/i.test(
      message
    )
  );
}

function tooOldError(
  startLedger: number | undefined,
  oldestLedger?: number
): EventQueryError {
  const startText =
    startLedger !== undefined ? `Start ledger ${startLedger} is` : "That start ledger is";
  const oldestText =
    oldestLedger !== undefined
      ? ` The RPC server still keeps events from ledger ${oldestLedger} onward.`
      : "";
  return new EventQueryError(
    "start-ledger-too-old",
    `${startText} older than the RPC server's retention window.${oldestText}`,
    {
      guidance:
        oldestLedger !== undefined
          ? `Use a start ledger of ${oldestLedger} or later, or leave it empty to start from the newest ledger.`
          : "Use a newer start ledger, or leave it empty to start from the newest ledger.",
      oldestLedger,
    }
  );
}

function describeRpcError(error: unknown): EventQueryError {
  if (error instanceof EventQueryError) return error;
  const message = error instanceof Error ? redactSensitive(error.message) : "";
  const capped = message.length > 300 ? `${message.slice(0, 297)}…` : message;
  if (
    /timeout|timed out|fetch failed|network|ECONN|ENOTFOUND|unreachable/i.test(message)
  ) {
    return new EventQueryError(
      "unavailable",
      "The Soroban RPC service is unavailable or timed out. Check your connection and try again."
    );
  }
  return new EventQueryError(
    "rpc-error",
    capped
      ? `The Soroban RPC server could not return events: ${capped}`
      : "The Soroban RPC server could not return events. Try again."
  );
}

async function requestWithBackoff(
  transport: EventsRpcTransport,
  request: GetEventsRequest,
  deps: { sleep: (ms: number) => Promise<void>; baseDelayMs: number; attempts: number }
): Promise<GetEventsResponse> {
  let lastError: unknown;
  for (let attempt = 0; attempt < deps.attempts; attempt += 1) {
    try {
      return await transport.getEvents(request);
    } catch (error) {
      lastError = error;
      const isLast = attempt === deps.attempts - 1;
      if (isLast || !isRateLimitError(error)) break;
      await deps.sleep(deps.baseDelayMs * 2 ** attempt);
    }
  }
  if (isRateLimitError(lastError)) {
    throw new EventQueryError(
      "rate-limited",
      "The Soroban RPC service is rate-limiting this viewer right now. Wait a few seconds, then load more.",
      {
        guidance:
          "Nyx stopped retrying to avoid sending more requests. Try again shortly.",
      }
    );
  }
  if (isStartLedgerTooOld(lastError)) {
    throw tooOldError(request.startLedger);
  }
  throw describeRpcError(lastError);
}

export interface EventPage {
  events: DecodedEvent[];
  nextCursor: string | null;
  hasMore: boolean;
  latestLedger?: number;
  oldestLedger?: number;
  latestLedgerCloseTime?: string;
  oldestLedgerCloseTime?: string;
  /** New events added by this page after de-duplication and topic filter. */
  added: number;
}

export interface EventPager {
  /** Fetch and append the next page. Safe to call again after a failure. */
  next(): Promise<EventPage>;
  readonly done: boolean;
  readonly seenCount: number;
}

export interface EventPagerDeps {
  sleep?: (ms: number) => Promise<void>;
  retryBaseDelayMs?: number;
  retryAttempts?: number;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Create a de-duplicating pager over `getEvents`. Each `next()` keeps its
 * cursor in step with the last successful page, skips event ids already
 * returned, and marks itself done when the RPC has no further cursor or
 * returns an empty page. A failed request leaves the cursor untouched so a
 * retry repeats the same page.
 */
export function createEventPager(
  query: EventQuery,
  transport: EventsRpcTransport = defaultEventsTransport(),
  deps: EventPagerDeps = {}
): EventPager {
  const validated = validateQuery(query);
  const sleep = deps.sleep ?? defaultSleep;
  const retry = {
    sleep,
    baseDelayMs: deps.retryBaseDelayMs ?? EVENTS_RETRY_BASE_DELAY_MS,
    attempts: Math.max(1, deps.retryAttempts ?? EVENTS_RETRY_ATTEMPTS),
  };

  const seen = new Set<string>();
  let cursor: string | undefined;
  let started = false;
  let exhausted = false;
  let lastMeta: Pick<
    EventPage,
    "latestLedger" | "oldestLedger" | "latestLedgerCloseTime" | "oldestLedgerCloseTime"
  > = {};

  const serverTopic =
    validated.topicText && SYMBOL_PATTERN.test(validated.topicText)
      ? xdr.ScVal.scvSymbol(validated.topicText).toXDR("base64")
      : undefined;

  const filters: EventsFilter[] = [
    {
      type: "contract",
      contractIds: validated.contractIds,
      ...(serverTopic ? { topics: [[serverTopic]] } : {}),
    },
  ];

  return {
    get done() {
      return exhausted;
    },
    get seenCount() {
      return seen.size;
    },
    async next(): Promise<EventPage> {
      if (exhausted) {
        return { events: [], nextCursor: null, hasMore: false, added: 0, ...lastMeta };
      }
      const request: GetEventsRequest = cursor
        ? { cursor, limit: validated.limit, filters }
        : {
            ...(validated.startLedger !== undefined
              ? { startLedger: validated.startLedger }
              : {}),
            ...(validated.endLedger !== undefined
              ? { endLedger: validated.endLedger }
              : {}),
            limit: validated.limit,
            filters,
          };

      const response = await requestWithBackoff(transport, request, retry);

      const oldestLedger =
        typeof response.oldestLedger === "number" ? response.oldestLedger : undefined;
      if (
        !cursor &&
        !started &&
        validated.startLedger !== undefined &&
        oldestLedger !== undefined &&
        validated.startLedger < oldestLedger
      ) {
        throw tooOldError(validated.startLedger, oldestLedger);
      }
      started = true;

      const rawEvents = Array.isArray(response.events) ? response.events : [];
      const pageKeys = new Set<string>();
      const events: DecodedEvent[] = [];
      rawEvents.forEach((raw, index) => {
        const event = decodeEvent(raw, index);
        if (seen.has(event.key) || pageKeys.has(event.key)) return;
        if (!matchesTopic(event, validated.topicText)) return;
        pageKeys.add(event.key);
        events.push(event);
      });
      for (const event of events) seen.add(event.key);

      const responseCursor =
        typeof response.cursor === "string" && response.cursor
          ? response.cursor
          : undefined;
      const nextCursor =
        rawEvents.length > 0 && responseCursor && responseCursor !== cursor
          ? responseCursor
          : null;
      if (nextCursor === null) exhausted = true;
      else cursor = nextCursor;

      lastMeta = {
        latestLedger:
          typeof response.latestLedger === "number" ? response.latestLedger : undefined,
        oldestLedger,
        latestLedgerCloseTime:
          typeof response.latestLedgerCloseTime === "string"
            ? response.latestLedgerCloseTime
            : undefined,
        oldestLedgerCloseTime:
          typeof response.oldestLedgerCloseTime === "string"
            ? response.oldestLedgerCloseTime
            : undefined,
      };

      return {
        events,
        nextCursor,
        hasMore: nextCursor !== null,
        added: events.length,
        ...lastMeta,
      };
    },
  };
}

/** Human-readable freshness line for the event list. */
export function describeFreshness(
  latestLedgerCloseTime: string | undefined,
  latestLedger: number | undefined,
  now: number = Date.now()
): string {
  const ledgerText =
    latestLedger !== undefined
      ? `latest ledger ${latestLedger}`
      : "latest ledger unknown";
  if (!latestLedgerCloseTime) return `${ledgerText} · ledger time not reported`;
  const closedMs = Date.parse(latestLedgerCloseTime);
  if (!Number.isFinite(closedMs)) return `${ledgerText} · ledger time not reported`;
  const closedIso =
    new Date(closedMs).toISOString().replace("T", " ").slice(0, 19) + " UTC";
  const ageSeconds = Math.max(0, Math.round((now - closedMs) / 1000));
  let age: string;
  if (ageSeconds < 60) age = ageSeconds <= 5 ? "just now" : `${ageSeconds} seconds ago`;
  else if (ageSeconds < 3600) {
    const minutes = Math.round(ageSeconds / 60);
    age = `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  } else {
    const hours = Math.round(ageSeconds / 3600);
    age = `${hours} hour${hours === 1 ? "" : "s"} ago`;
  }
  return `${ledgerText} · closed ${closedIso} (${age})`;
}

/** Plain-language empty state explaining RPC event retention. */
export function describeEmptyEventState(
  contractId: string,
  startLedger?: number
): string {
  const rangeText = startLedger !== undefined ? ` from ledger ${startLedger}` : "";
  return (
    `No events were returned for ${contractId}${rangeText}. ` +
    "Soroban RPC servers keep only recent ledgers: events older than the server's retention window are dropped and cannot be read back. " +
    "Check the contract id, try a newer start ledger, or leave the start ledger empty to start from the newest ledger."
  );
}
