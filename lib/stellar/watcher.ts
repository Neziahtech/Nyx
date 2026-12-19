/**
 * Live incoming-payment watcher: a UI-free, read-only subscription to the
 * account's Horizon operations with exact cursor resume, dedupe, backoff, and
 * reconciliation against an authoritative account snapshot.
 *
 * Why cursor polling instead of Horizon's SSE stream: browsers cannot attach
 * headers to `EventSource`, the SDK's browser stream has opaque reconnect
 * semantics, and a cursor-based poll gives us the same data through the same
 * timeout/abort policy as every other read. Polls are slow (5s when visible
 * and unlocked) and never retry submissions — nothing here signs or submits.
 *
 * Behavior contract:
 * - Cursor persists per network + address and is advanced only after events
 *   are deduped by `transaction_hash` + operation index (or paging token).
 * - Replayed/duplicate events never emit twice and never double-count the
 *   BigInt stroop incoming totals.
 * - `reconnecting` on transient failure, `offline` when the browser reports
 *   no connection; exponential backoff with jitter, capped.
 * - Pauses while the tab is hidden (the caller also stops the watcher on
 *   lock). Resume catches up from the cursor, capped by
 *   `MAX_CATCH_UP_EVENTS`; past the cap it shows the latest authoritative
 *   state with a "showing latest" notice instead of replaying forever.
 * - A cursor Horizon rejects/expires resets explicitly to a fresh
 *   authoritative snapshot with a visible notice.
 * - Periodic reconciliation fetches the authoritative account snapshot and
 *   heals missed events from the cursor; it never trusts the stream alone.
 */

import { toStroops } from "./validation";

export type ConnectionState = "live" | "reconnecting" | "offline";

export type WatcherNoticeKind = "showing-latest" | "cursor-reset";

export interface WatcherNotice {
  kind: WatcherNoticeKind;
  message: string;
}

export type WatcherEventKind = "payment" | "trustline" | "account-merge" | "other";

export interface WatcherBalance {
  assetCode: string;
  assetIssuer?: string;
  total: string;
  limit?: string;
}

/** One normalized account operation from the watcher transport. */
export interface WatcherEvent {
  /** Paging token (unique per operation), used as the history id. */
  id: string;
  pagingToken: string;
  txHash: string;
  /** Operation index inside the transaction; part of the dedupe key. */
  opIndex: number;
  kind: WatcherEventKind;
  direction?: "sent" | "received";
  from?: string;
  to?: string;
  assetCode?: string;
  assetIssuer?: string;
  amount?: string;
  createdAt: string;
  memo?: string;
  successful: boolean;
}

export interface AuthoritativeSnapshot {
  /** Newest account operation cursor, or null when the account has none. */
  cursor: string | null;
  balances: WatcherBalance[];
}

export interface EventsPage {
  events: WatcherEvent[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** Injectable transport: tests use a fake, production uses Horizon REST. */
export interface WatcherTransport {
  fetchAuthoritative(params: {
    address: string;
    signal?: AbortSignal;
  }): Promise<AuthoritativeSnapshot>;
  fetchEventsAfter(params: {
    address: string;
    cursor: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<EventsPage>;
  close?(): void;
}

/** The cursor is invalid or too old for Horizon; fall back to a fresh fetch. */
export class CursorExpiredError extends Error {
  constructor() {
    super("The payment update cursor is no longer valid on Horizon.");
    this.name = "CursorExpiredError";
  }
}

export interface CursorStore {
  get(network: string, address: string): string | null;
  set(network: string, address: string, cursor: string): void;
  remove(network: string, address: string): void;
}

const CURSOR_KEY_PREFIX = "nyx.watcher.cursor.v1";

function cursorKey(network: string, address: string): string {
  return `${CURSOR_KEY_PREFIX}:${network}:${address}`;
}

export function memoryCursorStore(initial?: Record<string, string>): CursorStore {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    get: (network, address) => map.get(cursorKey(network, address)) ?? null,
    set: (network, address, cursor) => {
      map.set(cursorKey(network, address), cursor);
    },
    remove: (network, address) => {
      map.delete(cursorKey(network, address));
    },
  };
}

/** localStorage-backed cursor store; no-ops safely where storage is absent. */
export function createLocalStorageCursorStore(): CursorStore {
  const storage = (): Storage | null => {
    try {
      return typeof window !== "undefined" ? window.localStorage : null;
    } catch {
      return null;
    }
  };
  return {
    get: (network, address) => {
      try {
        return storage()?.getItem(cursorKey(network, address)) ?? null;
      } catch {
        return null;
      }
    },
    set: (network, address, cursor) => {
      try {
        storage()?.setItem(cursorKey(network, address), cursor);
      } catch {
        // Storage full or blocked: the in-memory cursor still works.
      }
    },
    remove: (network, address) => {
      try {
        storage()?.removeItem(cursorKey(network, address));
      } catch {
        // Ignore storage failures.
      }
    },
  };
}

export const WATCHER_POLL_INTERVAL_MS = 5_000;
export const WATCHER_RECONCILE_INTERVAL_MS = 30_000;
/** Maximum operations replayed on resume/catch-up before "showing latest". */
export const MAX_CATCH_UP_EVENTS = 50;
/** Hard page cap so a misbehaving transport cannot loop forever. */
export const MAX_CATCH_UP_PAGES = 10;
export const WATCHER_BACKOFF_BASE_MS = 1_000;
export const WATCHER_BACKOFF_MAX_MS = 30_000;
export const EVENT_PAGE_LIMIT = 20;

/** Stable dedupe key: transaction hash + operation index, paging token fallback. */
export function eventDedupeKey(event: WatcherEvent): string {
  const op =
    Number.isInteger(event.opIndex) && event.opIndex >= 0
      ? String(event.opIndex)
      : event.pagingToken || event.id;
  const tx = event.txHash || event.pagingToken || event.id;
  return `${tx}:${op}`;
}

/**
 * Bounded exponential backoff with jitter. Mirrors `lib/stellar/retry.ts`
 * (double per attempt) but applies 50–150% jitter so reconnecting clients do
 * not synchronize, and caps at `maxMs`. `random` is injectable for tests.
 */
export function computeBackoffDelay(
  attempt: number,
  random: () => number = Math.random,
  options: { baseMs?: number; maxMs?: number } = {}
): number {
  const baseMs = options.baseMs ?? WATCHER_BACKOFF_BASE_MS;
  const maxMs = options.maxMs ?? WATCHER_BACKOFF_MAX_MS;
  const exponent = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const sample = Math.min(1, Math.max(0, random()));
  const jitter = 0.5 + sample; // 0.5 .. 1.5
  return Math.min(maxMs, Math.round(exponent * jitter));
}

export const SHOWING_LATEST_MESSAGE = (maxEvents: number) =>
  `Showing latest — more than ${maxEvents} updates happened while away.`;
export const CURSOR_RESET_MESSAGE =
  "Your update cursor expired, so Nyx refreshed from the latest account state.";

export interface WatcherCallbacks {
  onEvents?: (events: WatcherEvent[]) => void;
  onState?: (state: ConnectionState) => void;
  onNotice?: (notice: WatcherNotice | null) => void;
  onReconcile?: (snapshot: AuthoritativeSnapshot) => void;
}

export interface WatcherTimers {
  setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface WatcherOptions {
  address: string;
  network: string;
  transport: WatcherTransport;
  cursorStore?: CursorStore;
  callbacks?: WatcherCallbacks;
  pollIntervalMs?: number;
  reconcileIntervalMs?: number;
  maxCatchUpEvents?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  random?: () => number;
  now?: () => number;
  isOnline?: () => boolean;
  timers?: WatcherTimers;
}

function defaultIsOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine !== false;
}

function cursorIsAhead(candidate: string | null, current: string | null): boolean {
  if (!candidate) return false;
  if (!current) return true;
  if (candidate === current) return false;
  if (/^\d+$/.test(candidate) && /^\d+$/.test(current)) {
    return BigInt(candidate) > BigInt(current);
  }
  return true;
}

/** One read-only watcher per account+network; UI-free and disposable. */
export class PaymentWatcher {
  readonly address: string;
  readonly network: string;
  private readonly transport: WatcherTransport;
  private readonly cursorStore: CursorStore;
  private readonly pollIntervalMs: number;
  private readonly reconcileIntervalMs: number;
  private readonly maxCatchUpEvents: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly isOnline: () => boolean;
  private readonly timers: WatcherTimers;

  private callbacks: WatcherCallbacks;
  private state: ConnectionState = "offline";
  private stateEmitted = false;
  private cursor: string | null = null;
  private baselined = false;
  private running = false;
  private paused = false;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;
  private generation = 0;
  private lastReconcileAt = 0;
  private readonly seenKeys = new Set<string>();
  private readonly seenTokens = new Set<string>();
  private readonly incomingTotals = new Map<string, bigint>();

  constructor(options: WatcherOptions) {
    this.address = options.address;
    this.network = options.network;
    this.transport = options.transport;
    this.cursorStore = options.cursorStore ?? memoryCursorStore();
    this.pollIntervalMs = options.pollIntervalMs ?? WATCHER_POLL_INTERVAL_MS;
    this.reconcileIntervalMs =
      options.reconcileIntervalMs ?? WATCHER_RECONCILE_INTERVAL_MS;
    this.maxCatchUpEvents = options.maxCatchUpEvents ?? MAX_CATCH_UP_EVENTS;
    this.backoffBaseMs = options.backoffBaseMs ?? WATCHER_BACKOFF_BASE_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? WATCHER_BACKOFF_MAX_MS;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => Date.now());
    this.isOnline = options.isOnline ?? defaultIsOnline;
    this.timers = options.timers ?? {
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: (handle) => clearTimeout(handle),
    };
    this.callbacks = options.callbacks ?? {};
  }

  getState(): ConnectionState {
    return this.state;
  }

  getCursor(): string | null {
    return this.cursor;
  }

  isRunning(): boolean {
    return this.running;
  }

  isPaused(): boolean {
    return this.paused;
  }

  /** Incoming successful payment totals by asset, exact BigInt stroops. */
  getIncomingTotals(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [asset, total] of this.incomingTotals) out[asset] = total.toString();
    return out;
  }

  setCallbacks(callbacks: WatcherCallbacks): void {
    this.callbacks = callbacks;
  }

  /** Start polling. Idempotent while running. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.cursor = this.cursorStore.get(this.network, this.address);
    // A stored cursor means we already have a baseline to resume from; only
    // a null cursor (fresh account) needs an authoritative baseline fetch.
    this.baselined = this.cursor !== null;
    this.lastReconcileAt = 0;
    await this.runCycle();
  }

  /** Stop everything and ignore any in-flight response. */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.paused = false;
    this.baselined = false;
    this.clearTimer();
    this.generation += 1;
    this.abortController?.abort();
    this.abortController = null;
    this.transport.close?.();
  }

  /** Pause (tab hidden or locked); in-flight work is discarded. */
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.clearTimer();
    this.generation += 1;
    this.abortController?.abort();
    this.abortController = null;
  }

  /** Resume and catch up from the persisted cursor before regular polls. */
  resume(): void {
    if (!this.running || !this.paused) return;
    this.paused = false;
    this.clearTimer();
    void this.runCycle();
  }

  setPaused(paused: boolean): void {
    if (paused) this.pause();
    else this.resume();
  }

  /** Force one cycle now (used by tests and the browser `online` event). */
  async pollNow(): Promise<void> {
    if (!this.running || this.paused) return;
    this.clearTimer();
    await this.runCycle();
  }

  /** Force reconciliation now (used by tests and after a manual refresh). */
  async reconcileNow(): Promise<void> {
    if (!this.running || this.paused) return;
    const gen = this.generation;
    try {
      await this.reconcile(gen);
    } catch (error) {
      if (gen !== this.generation || !this.running || this.paused) return;
      if (error instanceof CursorExpiredError) {
        try {
          await this.resetToLatest("cursor-reset", gen);
        } catch {
          this.handleFailure(gen);
        }
        return;
      }
      this.handleFailure(gen);
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.timers.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(delayMs: number, gen: number): void {
    if (!this.running || this.paused || gen !== this.generation) return;
    this.clearTimer();
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      void this.runCycle();
    }, delayMs);
  }

  private setState(next: ConnectionState, gen: number): void {
    if (gen !== this.generation || !this.running) return;
    if (this.state === next && this.stateEmitted) return;
    this.state = next;
    this.stateEmitted = true;
    this.callbacks.onState?.(next);
  }

  private emitEvents(events: WatcherEvent[], gen: number): void {
    if (events.length === 0 || gen !== this.generation || !this.running) return;
    this.callbacks.onEvents?.(events);
  }

  private emitNotice(notice: WatcherNotice | null, gen: number): void {
    if (gen !== this.generation || !this.running) return;
    this.callbacks.onNotice?.(notice);
  }

  private handleFailure(gen: number): void {
    if (gen !== this.generation || !this.running || this.paused) return;
    this.attempt += 1;
    const online = this.isOnline();
    this.setState(online ? "reconnecting" : "offline", gen);
    const delay = computeBackoffDelay(this.attempt, this.random, {
      baseMs: this.backoffBaseMs,
      maxMs: this.backoffMaxMs,
    });
    this.schedule(delay, gen);
  }

  private async runCycle(): Promise<void> {
    this.clearTimer();
    if (!this.running || this.paused) return;
    const gen = this.generation;
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;

    if (!this.isOnline()) {
      this.setState("offline", gen);
      this.attempt += 1;
      const delay = computeBackoffDelay(this.attempt, this.random, {
        baseMs: this.backoffBaseMs,
        maxMs: this.backoffMaxMs,
      });
      this.schedule(delay, gen);
      return;
    }

    try {
      if (!this.baselined) {
        // No stored cursor: baseline at the latest authoritative snapshot so
        // old history is not replayed as if it just arrived. If the account
        // has no operations yet the cursor stays null and the first new one
        // is emitted by the next poll.
        const snapshot = await this.transport.fetchAuthoritative({
          address: this.address,
          signal: controller.signal,
        });
        if (gen !== this.generation || !this.running || this.paused) return;
        this.baselined = true;
        if (snapshot.cursor) {
          this.cursor = snapshot.cursor;
          this.cursorStore.set(this.network, this.address, snapshot.cursor);
        }
        this.lastReconcileAt = this.now();
        this.callbacks.onReconcile?.(snapshot);
      } else {
        await this.pollFromCursor(gen, controller.signal);
        if (gen !== this.generation || !this.running || this.paused) return;
        if (
          this.lastReconcileAt === 0 ||
          this.now() - this.lastReconcileAt >= this.reconcileIntervalMs
        ) {
          await this.reconcile(gen, controller.signal);
        }
        if (gen !== this.generation || !this.running || this.paused) return;
      }
      // Successful read: live, backoff resets.
      this.attempt = 0;
      this.setState("live", gen);
      this.schedule(this.pollIntervalMs, gen);
    } catch (error) {
      if (gen !== this.generation || !this.running || this.paused) return;
      if (error instanceof CursorExpiredError) {
        try {
          await this.resetToLatest("cursor-reset", gen, controller.signal);
          if (gen !== this.generation || !this.running || this.paused) return;
          this.attempt = 0;
          this.setState("live", gen);
          this.schedule(this.pollIntervalMs, gen);
        } catch {
          this.handleFailure(gen);
        }
        return;
      }
      this.handleFailure(gen);
    }
  }

  /**
   * Collect unseen events from the given cursor, bounded by the catch-up
   * caps. Does not persist the cursor or record totals until committed, so a
   * truncated catch-up never leaks partial state.
   */
  private async collectFromCursor(
    startCursor: string,
    gen: number,
    signal?: AbortSignal
  ): Promise<{ events: WatcherEvent[]; nextCursor: string; truncated: boolean }> {
    const collected: WatcherEvent[] = [];
    const pendingKeys = new Set<string>();
    const pendingTokens = new Set<string>();
    let cursor = startCursor;
    let pages = 0;
    let truncated = false;

    for (;;) {
      const page = await this.transport.fetchEventsAfter({
        address: this.address,
        cursor,
        limit: EVENT_PAGE_LIMIT,
        signal,
      });
      if (gen !== this.generation || !this.running || this.paused) {
        return { events: [], nextCursor: cursor, truncated: false };
      }

      for (const event of page.events) {
        const key = eventDedupeKey(event);
        const token = event.pagingToken || event.id;
        if (
          this.seenKeys.has(key) ||
          pendingKeys.has(key) ||
          (token !== "" && (this.seenTokens.has(token) || pendingTokens.has(token)))
        ) {
          continue;
        }
        pendingKeys.add(key);
        if (token !== "") pendingTokens.add(token);
        collected.push(event);
      }

      const pageNext =
        page.nextCursor ?? page.events[page.events.length - 1]?.pagingToken ?? cursor;
      if (pageNext && pageNext !== cursor) cursor = pageNext;

      pages += 1;
      if (!page.hasMore) break;
      if (collected.length >= this.maxCatchUpEvents || pages >= MAX_CATCH_UP_PAGES) {
        truncated = true;
        break;
      }
    }

    return { events: collected, nextCursor: cursor, truncated };
  }

  /** Commit a completed catch-up: seen sets, cursor, totals, directions. */
  private commitCatchUp(events: WatcherEvent[], nextCursor: string): void {
    for (const event of events) {
      this.seenKeys.add(eventDedupeKey(event));
      const token = event.pagingToken || event.id;
      if (token !== "") this.seenTokens.add(token);
      this.recordEvent(event);
    }
    if (nextCursor && nextCursor !== this.cursor) {
      this.cursor = nextCursor;
      this.cursorStore.set(this.network, this.address, nextCursor);
    }
    this.applyDirections(events);
  }

  private async pollFromCursor(gen: number, signal: AbortSignal): Promise<void> {
    const { events, nextCursor, truncated } = await this.collectFromCursor(
      this.cursor ?? "0",
      gen,
      signal
    );
    if (gen !== this.generation || !this.running || this.paused) return;

    if (truncated) {
      // Too far behind: do not replay a partial, confusing stream. Jump to the
      // authoritative latest state and say so explicitly.
      await this.resetToLatest("showing-latest", gen, signal);
      return;
    }

    this.commitCatchUp(events, nextCursor);
    if (events.length > 0) {
      this.emitNotice(null, gen);
      this.emitEvents(events, gen);
    }
  }

  /**
   * Reconcile against an authoritative account snapshot. If Horizon is ahead
   * of our cursor, fetch missed events from the cursor and heal them before
   * reporting the snapshot.
   */
  private async reconcile(gen: number, signal?: AbortSignal): Promise<void> {
    const snapshot = await this.transport.fetchAuthoritative({
      address: this.address,
      signal,
    });
    if (gen !== this.generation || !this.running || this.paused) return;

    if (cursorIsAhead(snapshot.cursor, this.cursor)) {
      try {
        const { events, nextCursor, truncated } = await this.collectFromCursor(
          this.cursor ?? "0",
          gen,
          signal
        );
        if (gen !== this.generation || !this.running || this.paused) return;
        if (truncated) {
          await this.resetToLatest("showing-latest", gen, signal);
          return;
        }
        this.commitCatchUp(events, nextCursor);
        if (events.length > 0) {
          this.emitNotice(null, gen);
          this.emitEvents(events, gen);
        }
      } catch (error) {
        if (!(error instanceof CursorExpiredError)) throw error;
        await this.resetToLatest("cursor-reset", gen, signal);
        return;
      }
    }

    if (snapshot.cursor && cursorIsAhead(snapshot.cursor, this.cursor)) {
      this.cursor = snapshot.cursor;
      this.cursorStore.set(this.network, this.address, snapshot.cursor);
    }
    this.lastReconcileAt = this.now();
    this.callbacks.onReconcile?.(snapshot);
  }

  /** Explicit fallback: fresh authoritative fetch and a visible notice. */
  private async resetToLatest(
    reason: WatcherNoticeKind,
    gen: number,
    signal?: AbortSignal
  ): Promise<void> {
    const snapshot = await this.transport.fetchAuthoritative({
      address: this.address,
      signal,
    });
    if (gen !== this.generation || !this.running || this.paused) return;
    this.baselined = true;
    if (snapshot.cursor) {
      this.cursor = snapshot.cursor;
      this.cursorStore.set(this.network, this.address, snapshot.cursor);
    } else {
      this.cursor = null;
      this.cursorStore.remove(this.network, this.address);
    }
    this.lastReconcileAt = this.now();
    this.callbacks.onNotice?.({
      kind: reason,
      message:
        reason === "showing-latest"
          ? SHOWING_LATEST_MESSAGE(this.maxCatchUpEvents)
          : CURSOR_RESET_MESSAGE,
    });
    this.callbacks.onReconcile?.(snapshot);
  }

  private recordEvent(event: WatcherEvent): void {
    if (event.kind !== "payment" || !event.successful) return;
    if (event.to !== this.address || !event.amount) return;
    const asset = event.assetIssuer
      ? `${event.assetCode ?? "?"}:${event.assetIssuer}`
      : (event.assetCode ?? "native");
    let stroops: bigint;
    try {
      stroops = toStroops(event.amount);
    } catch {
      return;
    }
    this.incomingTotals.set(asset, (this.incomingTotals.get(asset) ?? 0n) + stroops);
  }

  private applyDirections(events: WatcherEvent[]): void {
    for (const event of events) {
      if (event.direction) continue;
      if (event.kind !== "payment") continue;
      if (event.from === this.address) event.direction = "sent";
      else if (event.to === this.address) event.direction = "received";
    }
  }
}

/** Handle returned by the registry; release is idempotent/ref-counted. */
export interface WatcherHandle {
  readonly watcher: PaymentWatcher;
  readonly key: string;
  setPaused(paused: boolean): void;
  release(): void;
}

/**
 * One subscription per account+network, shared across route changes. A second
 * acquire for the same key reuses the running watcher and adds a reference;
 * release stops it only when the last reference is gone.
 */
export class WatcherRegistry {
  private readonly entries = new Map<string, { watcher: PaymentWatcher; refs: number }>();

  acquire(options: WatcherOptions): WatcherHandle {
    const key = `${options.network}:${options.address}`;
    let entry = this.entries.get(key);
    if (!entry) {
      const watcher = new PaymentWatcher(options);
      entry = { watcher, refs: 0 };
      this.entries.set(key, entry);
      void watcher.start();
    } else if (options.callbacks) {
      entry.watcher.setCallbacks(options.callbacks);
    }
    entry.refs += 1;
    let released = false;
    const current = entry;
    return {
      key,
      watcher: current.watcher,
      setPaused: (paused: boolean) => current.watcher.setPaused(paused),
      release: () => {
        if (released) return;
        released = true;
        current.refs -= 1;
        if (current.refs <= 0) {
          current.watcher.stop();
          this.entries.delete(key);
        }
      },
    };
  }

  activeCount(): number {
    return this.entries.size;
  }

  stopAll(): void {
    for (const entry of this.entries.values()) entry.watcher.stop();
    this.entries.clear();
  }
}

// ---------------------------------------------------------------------------
// Production transport (Horizon REST). UI-free and injectable for tests.
// ---------------------------------------------------------------------------

export interface HorizonTransportOptions {
  horizonUrl: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

/**
 * Operation index inside its transaction: prefer Horizon's explicit field,
 * otherwise decode the low 12 bits of the numeric TOID paging token.
 */
export function deriveOperationIndex(record: Record<string, unknown>): number {
  const explicit = record.operation_index;
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 0) {
    return explicit;
  }
  const token = firstString(record.paging_token, record.id) ?? "";
  if (/^\d+$/.test(token)) {
    try {
      return Number(BigInt(token) & 0xfffn);
    } catch {
      return 0;
    }
  }
  return 0;
}

/** Normalize one Horizon operation record; trustline/merge events included. */
export function normalizeHorizonOperation(raw: unknown): WatcherEvent | null {
  if (raw === null || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const type = firstString(record.type, record.type_contains) ?? "";
  const txHash = firstString(record.transaction_hash) ?? "";
  const pagingToken = firstString(record.paging_token, record.id) ?? "";
  if (!txHash && !pagingToken) return null;
  const opIndex = deriveOperationIndex(record);
  const id = pagingToken || `${txHash}:${opIndex}`;

  let kind: WatcherEventKind = "other";
  if (
    type === "payment" ||
    type === "create_account" ||
    type === "path_payment_strict_receive" ||
    type === "path_payment_strict_send" ||
    type.includes("payment")
  ) {
    kind = "payment";
  } else if (type === "change_trust" || type === "set_trust_line_flags") {
    kind = "trustline";
  } else if (type === "account_merge") {
    kind = "account-merge";
  }

  // Per-operation-type amount + asset fields. Horizon stores the transferred
  // value under different keys depending on the operation type, so map them
  // explicitly instead of reading only `amount` (which is undefined for
  // create_account / account_merge / path payments' received side).
  let amount: string | undefined;
  let assetCode: string | undefined;
  let assetIssuer: string | undefined;

  if (type === "create_account") {
    amount = firstString(record.starting_balance);
    assetCode = "native";
  } else if (
    type === "path_payment_strict_receive" ||
    type === "path_payment_strict_send"
  ) {
    // The received side is the destination amount/asset.
    amount = firstString(record.dest_amount, record.amount, record.source_amount);
    const destType = firstString(record.dest_asset_type);
    if (destType === "native") {
      assetCode = "native";
    } else {
      assetCode = firstString(record.dest_asset_code, record.asset_code);
      assetIssuer = firstString(record.dest_asset_issuer, record.asset_issuer);
    }
  } else {
    const assetType = firstString(record.asset_type);
    if (assetType === "native") {
      assetCode = "native";
    } else {
      assetCode = firstString(record.asset_code);
      assetIssuer = firstString(record.asset_issuer);
    }
    amount = firstString(record.amount);
  }

  const from =
    kind === "account-merge"
      ? firstString(record.account, record.source_account)
      : firstString(record.from, record.funder, record.source_account);
  const to =
    kind === "account-merge"
      ? firstString(record.into)
      : firstString(record.to, record.account);
  const memoRaw = firstString(record.memo);

  return {
    id,
    pagingToken: pagingToken || id,
    txHash: txHash || pagingToken,
    opIndex,
    kind,
    from,
    to,
    assetCode,
    assetIssuer,
    amount,
    createdAt: firstString(record.created_at) ?? "",
    memo: memoRaw && memoRaw !== "none" ? memoRaw : undefined,
    successful: record.transaction_successful !== false,
  };
}

function parseBalances(body: unknown): WatcherBalance[] {
  if (body === null || typeof body !== "object") return [];
  const balances = (body as { balances?: unknown }).balances;
  if (!Array.isArray(balances)) return [];
  const out: WatcherBalance[] = [];
  for (const raw of balances) {
    if (raw === null || typeof raw !== "object") continue;
    const b = raw as Record<string, unknown>;
    const assetType = firstString(b.asset_type);
    if (assetType === "liquidity_pool") continue;
    const total = firstString(b.balance);
    if (total === undefined) continue;
    if (assetType === "native") {
      out.push({ assetCode: "native", total });
    } else {
      out.push({
        assetCode: firstString(b.asset_code) ?? "?",
        assetIssuer: firstString(b.asset_issuer),
        total,
        limit: firstString(b.limit),
      });
    }
  }
  return out;
}

/** Production transport: Horizon REST over fetch with a bounded timeout. */
export function createHorizonTransport(
  options: HorizonTransportOptions
): WatcherTransport {
  const base = options.horizonUrl.replace(/\/+$/, "");
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let closed = false;

  async function getJson(path: string, signal?: AbortSignal): Promise<unknown> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchFn(`${base}${path}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (response.status === 400 || response.status === 410) {
        // Horizon rejects an invalid/expired cursor with 400/410.
        if (path.includes("cursor=")) throw new CursorExpiredError();
        throw new Error(`Horizon answered HTTP ${response.status}.`);
      }
      if (!response.ok) {
        const error = new Error(`Horizon answered HTTP ${response.status}.`) as Error & {
          response?: { status: number };
        };
        error.response = { status: response.status };
        throw error;
      }
      return (await response.json()) as unknown;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return {
    async fetchAuthoritative({ address, signal }): Promise<AuthoritativeSnapshot> {
      if (closed) throw new Error("Watcher transport closed.");
      let accountBody: unknown;
      try {
        accountBody = await getJson(`/accounts/${encodeURIComponent(address)}`, signal);
      } catch (error) {
        const status = (error as { response?: { status?: number } })?.response?.status;
        if (status === 404) {
          // Unfunded account: valid state, no operations yet.
          return { cursor: null, balances: [] };
        }
        throw error;
      }
      const balances = parseBalances(accountBody);

      let cursor: string | null = null;
      try {
        const ops = await getJson(
          `/accounts/${encodeURIComponent(address)}/operations?order=desc&limit=1`,
          signal
        );
        const records = operationRecords(ops);
        const first = records[0] as Record<string, unknown> | undefined;
        cursor = first ? (firstString(first.paging_token, first.id) ?? null) : null;
      } catch (error) {
        if (error instanceof CursorExpiredError) throw error;
        const status = (error as { response?: { status?: number } })?.response?.status;
        if (status !== 404) throw error;
      }
      return { cursor, balances };
    },

    async fetchEventsAfter({ address, cursor, limit = EVENT_PAGE_LIMIT, signal }) {
      if (closed) throw new Error("Watcher transport closed.");
      let body: unknown;
      try {
        body = await getJson(
          `/accounts/${encodeURIComponent(address)}/operations?order=asc&limit=${limit}&cursor=${encodeURIComponent(cursor)}`,
          signal
        );
      } catch (error) {
        const status = (error as { response?: { status?: number } })?.response?.status;
        if (status === 404) {
          // Unfunded account has no operations yet; treat as an empty page.
          return { events: [], nextCursor: cursor, hasMore: false };
        }
        throw error;
      }
      const records = operationRecords(body);
      const events: WatcherEvent[] = [];
      for (const record of records) {
        const event = normalizeHorizonOperation(record);
        if (event) events.push(event);
      }
      const last = records[records.length - 1] as Record<string, unknown> | undefined;
      const nextCursor =
        (last ? firstString(last.paging_token, last.id) : undefined) ?? cursor;
      return {
        events,
        nextCursor,
        hasMore: records.length >= limit,
      };
    },

    close() {
      closed = true;
    },
  };
}

function operationRecords(body: unknown): unknown[] {
  if (body === null || typeof body !== "object") return [];
  const embedded = (body as { _embedded?: { records?: unknown } })._embedded;
  return Array.isArray(embedded?.records) ? embedded.records : [];
}
