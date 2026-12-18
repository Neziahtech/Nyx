/**
 * Connectivity state for the wallet: browser online/offline events plus a
 * Horizon reachability/latency probe against the configured Horizon URL only.
 *
 * The state machine is pure and takes its clock, timers and probe as inputs so
 * the debounce and polling rules can be tested without a browser or network.
 * Nothing here touches secrets; the only request it ever makes is a `GET` on
 * the configured Horizon root, and callers stop the monitor on lock or when
 * the tab is hidden.
 */

/** Time budget for one Horizon root probe, in milliseconds. */
export const PROBE_TIMEOUT_MS = 8_000;

/** Probe latency above this counts as a slow (degraded) connection. */
export const SLOW_THRESHOLD_MS = 3_000;

/** Wait this long before committing a changed state, to ignore brief blips. */
export const TRANSITION_DEBOUNCE_MS = 1_000;

/** Probe cadence while the wallet is unlocked and visible. */
export const PROBE_INTERVAL_ONLINE_MS = 30_000;
export const PROBE_INTERVAL_DEGRADED_MS = 15_000;
export const PROBE_INTERVAL_OFFLINE_MS = 15_000;

export type ConnectivityState = "online" | "offline" | "degraded";

export type ConnectivityReason =
  | "browser-offline"
  | "horizon-unreachable"
  | "horizon-timeout"
  | "horizon-http-error"
  | "captive-portal"
  | "slow";

export interface ConnectivitySnapshot {
  state: ConnectivityState;
  reason: ConnectivityReason | null;
  browserOnline: boolean;
  latencyMs: number | null;
  checkedAt: number | null;
  probing: boolean;
}

/** Starting state before the first probe has run. */
export const INITIAL_SNAPSHOT: ConnectivitySnapshot = {
  state: "online",
  reason: null,
  browserOnline: true,
  latencyMs: null,
  checkedAt: null,
  probing: false,
};

/** Raw result of one Horizon probe. */
export type ProbeOutcome =
  | { ok: true; status: number; latencyMs: number; validHorizon: boolean }
  | {
      ok: false;
      kind: "timeout" | "network" | "http";
      status?: number;
      latencyMs: number;
    };

/** Map one probe result and browser online state to a connectivity state. */
export function classifyProbeOutcome(
  outcome: ProbeOutcome,
  browserOnline: boolean
): { state: ConnectivityState; reason: ConnectivityReason | null } {
  if (!browserOnline) return { state: "offline", reason: "browser-offline" };
  if (!outcome.ok) {
    if (outcome.kind === "timeout") {
      return { state: "degraded", reason: "horizon-timeout" };
    }
    if (outcome.kind === "http") {
      return { state: "degraded", reason: "horizon-http-error" };
    }
    return { state: "degraded", reason: "horizon-unreachable" };
  }
  if (outcome.status < 200 || outcome.status >= 300) {
    return { state: "degraded", reason: "horizon-http-error" };
  }
  if (!outcome.validHorizon) {
    // Something answered 200 but without Horizon's ledger shape. A captive
    // portal or proxy page is the usual cause; never treat it as online.
    return { state: "degraded", reason: "captive-portal" };
  }
  if (outcome.latencyMs > SLOW_THRESHOLD_MS) {
    return { state: "degraded", reason: "slow" };
  }
  return { state: "online", reason: null };
}

export interface ProbeOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Probe the configured Horizon root: one request, explicit timeout, JSON
 * shape check. Rejects captive portals that answer 200 with unrelated HTML.
 */
export async function probeHorizon(
  horizonUrl: string,
  options: ProbeOptions = {}
): Promise<ProbeOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const url = `${horizonUrl.replace(/\/+$/, "")}/`;
  const startedAt = now();

  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = setTimeout(() => controller?.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: controller?.signal ?? undefined,
      cache: "no-store",
    });
    const latencyMs = now() - startedAt;
    if (!response.ok) {
      return { ok: false, kind: "http", status: response.status, latencyMs };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError") throw e;
      body = null;
    }
    const ledger = (body as { history_latest_ledger?: unknown } | null)
      ?.history_latest_ledger;
    return {
      ok: true,
      status: response.status,
      latencyMs,
      validHorizon: typeof ledger === "number",
    };
  } catch (e) {
    const latencyMs = now() - startedAt;
    const name = (e as { name?: string })?.name;
    if (name === "AbortError" || name === "TimeoutError") {
      return { ok: false, kind: "timeout", latencyMs };
    }
    return { ok: false, kind: "network", latencyMs };
  } finally {
    clearTimeout(timer);
  }
}

/** Plain-language label for the connectivity state (also used for aria-live). */
export function describeConnectivity(snapshot: ConnectivitySnapshot): string {
  if (snapshot.state === "online") return "Online";
  if (snapshot.state === "offline") return "Offline";
  switch (snapshot.reason) {
    case "slow":
      return "Degraded — slow connection";
    case "horizon-timeout":
      return "Degraded — Stellar is slow to answer";
    case "captive-portal":
      return "Degraded — a portal or proxy is answering instead of Stellar";
    case "horizon-http-error":
      return "Degraded — Stellar answered with an error";
    default:
      return "Degraded — cannot reach Stellar";
  }
}

export type SubmissionLevel = "ok" | "warn" | "block";

export interface SubmissionGuidance {
  level: SubmissionLevel;
  /** Null when level is "ok". */
  message: string | null;
}

/**
 * Whether it is safe to send or change trustlines right now.
 * Slow connections warn but stay usable; offline or unreachable Horizon block.
 */
export function connectivityGuidance(snapshot: ConnectivitySnapshot): SubmissionGuidance {
  if (snapshot.state === "online") return { level: "ok", message: null };
  if (snapshot.state === "degraded" && snapshot.reason === "slow") {
    return {
      level: "warn",
      message:
        "Your connection to Stellar is slow. Submitting may take longer or time out — if it does, check your activity before trying again.",
    };
  }
  if (snapshot.state === "offline") {
    return {
      level: "block",
      message:
        "You are offline, so Nyx cannot send transactions. Reconnect, then try again.",
    };
  }
  return {
    level: "block",
    message:
      "Nyx cannot reach Stellar Horizon right now, so sending is blocked. Check your connection and try again.",
  };
}

export interface ConnectivityMonitorOptions {
  probe: () => Promise<ProbeOutcome>;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancelSchedule?: (handle: unknown) => void;
  onChange?: (snapshot: ConnectivitySnapshot) => void;
  debounceMs?: number;
  intervals?: { online: number; degraded: number; offline: number };
}

type TimerHandle = ReturnType<typeof setTimeout> | unknown;

/**
 * Debounced connectivity monitor with a single probe in flight at a time.
 * Call `start()` when the wallet is unlocked and visible, and `stop()` on lock,
 * unmount or when the tab is hidden: `stop()` cancels timers and ignores any
 * probe result still in flight.
 */
export class ConnectivityMonitor {
  private readonly probe: () => Promise<ProbeOutcome>;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly cancelSchedule: (handle: unknown) => void;
  private readonly onChange?: (snapshot: ConnectivitySnapshot) => void;
  private readonly debounceMs: number;
  private readonly intervals: { online: number; degraded: number; offline: number };

  private committed: ConnectivitySnapshot = INITIAL_SNAPSHOT;
  private candidate: ConnectivitySnapshot | null = null;
  private debounceHandle: TimerHandle | null = null;
  private probeHandle: TimerHandle | null = null;
  private running = false;
  private probeInFlight = false;
  private probeToken = 0;
  private browserOnline = true;

  constructor(options: ConnectivityMonitorOptions) {
    this.probe = options.probe;
    this.now = options.now ?? (() => Date.now());
    this.schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms) as unknown);
    this.cancelSchedule =
      options.cancelSchedule ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.onChange = options.onChange;
    this.debounceMs = options.debounceMs ?? TRANSITION_DEBOUNCE_MS;
    this.intervals = options.intervals ?? {
      online: PROBE_INTERVAL_ONLINE_MS,
      degraded: PROBE_INTERVAL_DEGRADED_MS,
      offline: PROBE_INTERVAL_OFFLINE_MS,
    };
  }

  getSnapshot(): ConnectivitySnapshot {
    return { ...this.committed, probing: this.probeInFlight };
  }

  /** Begin probing. Safe to call again after `stop()`. */
  start(): void {
    if (this.running) return;
    this.running = true;
    if (!this.browserOnline) {
      this.propose(this.offlineSnapshot(), true);
      return;
    }
    void this.runProbe();
  }

  /** Stop all timers and ignore any in-flight probe result. */
  stop(): void {
    this.running = false;
    this.probeToken += 1;
    this.probeInFlight = false;
    this.clearDebounce();
    this.clearProbeTimer();
    this.candidate = null;
  }

  /** Feed a browser online/offline event. */
  setBrowserOnline(online: boolean): void {
    if (this.browserOnline === online) return;
    this.browserOnline = online;
    if (!online) {
      // Drop any in-flight probe and pending recovery; offline is proposed and
      // debounced so a quick reconnect does not flash the offline banner.
      this.probeToken += 1;
      this.probeInFlight = false;
      this.clearProbeTimer();
      this.propose(this.offlineSnapshot());
      return;
    }
    // Back online: drop a pending offline proposal and probe right away.
    if (this.candidate?.state === "offline") {
      this.candidate = null;
      this.clearDebounce();
    }
    if (this.running) {
      this.clearProbeTimer();
      void this.runProbe();
    }
  }

  /** User-triggered check. Cancels debounce and probes now; no duplicate probes. */
  checkNow(): void {
    if (!this.running) return;
    if (!this.browserOnline) {
      this.propose(this.offlineSnapshot(), true);
      return;
    }
    this.clearProbeTimer();
    void this.runProbe(true);
  }

  private offlineSnapshot(): ConnectivitySnapshot {
    return {
      state: "offline",
      reason: "browser-offline",
      browserOnline: false,
      latencyMs: null,
      checkedAt: this.now(),
      probing: false,
    };
  }

  private async runProbe(immediate = false): Promise<void> {
    if (!this.running || !this.browserOnline || this.probeInFlight) return;
    this.probeInFlight = true;
    this.clearProbeTimer();
    const token = ++this.probeToken;
    this.emit();

    let outcome: ProbeOutcome;
    try {
      outcome = await this.probe();
    } catch {
      outcome = { ok: false, kind: "network", latencyMs: 0 };
    }
    if (!this.running || token !== this.probeToken) return;
    this.probeInFlight = false;

    const classified = classifyProbeOutcome(outcome, this.browserOnline);
    const latencyMs = outcome.latencyMs;
    this.propose(
      {
        state: classified.state,
        reason: classified.reason,
        browserOnline: this.browserOnline,
        latencyMs: Number.isFinite(latencyMs) ? latencyMs : null,
        checkedAt: this.now(),
        probing: false,
      },
      immediate
    );
    this.scheduleNextProbe();
  }

  private propose(snapshot: ConnectivitySnapshot, immediate = false): void {
    if (
      snapshot.state === this.committed.state &&
      snapshot.reason === this.committed.reason
    ) {
      // Same state: refresh metadata (latency, checkedAt) without debounce.
      this.candidate = null;
      this.clearDebounce();
      this.commit(snapshot);
      return;
    }
    this.candidate = snapshot;
    if (immediate) {
      this.candidate = null;
      this.clearDebounce();
      this.commit(snapshot);
      return;
    }
    if (this.debounceHandle !== null) return;
    this.debounceHandle = this.schedule(() => {
      this.debounceHandle = null;
      if (this.candidate && this.running) {
        const next = this.candidate;
        this.candidate = null;
        this.commit(next);
      }
    }, this.debounceMs);
  }

  private commit(snapshot: ConnectivitySnapshot): void {
    this.committed = { ...snapshot, probing: false };
    this.emit();
    this.scheduleNextProbe();
  }

  private emit(): void {
    if (this.onChange) this.onChange(this.getSnapshot());
  }

  private scheduleNextProbe(): void {
    if (!this.running || !this.browserOnline) return;
    if (this.probeHandle !== null) return;
    const delay =
      this.committed.state === "online"
        ? this.intervals.online
        : this.committed.state === "degraded"
          ? this.intervals.degraded
          : this.intervals.offline;
    this.probeHandle = this.schedule(() => {
      this.probeHandle = null;
      void this.runProbe();
    }, delay);
  }

  private clearDebounce(): void {
    if (this.debounceHandle !== null) {
      this.cancelSchedule(this.debounceHandle);
      this.debounceHandle = null;
    }
  }

  private clearProbeTimer(): void {
    if (this.probeHandle !== null) {
      this.cancelSchedule(this.probeHandle);
      this.probeHandle = null;
    }
  }
}
