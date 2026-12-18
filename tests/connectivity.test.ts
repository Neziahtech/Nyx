import { describe, expect, it, vi } from "vitest";

import {
  classifyProbeOutcome,
  connectivityGuidance,
  ConnectivityMonitor,
  describeConnectivity,
  probeHorizon,
  PROBE_INTERVAL_ONLINE_MS,
  SLOW_THRESHOLD_MS,
  TRANSITION_DEBOUNCE_MS,
  type ConnectivitySnapshot,
  type ProbeOutcome,
} from "../lib/connectivity";

interface ScheduledTask {
  at: number;
  fn: () => void;
}

function makeScheduler() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<number, ScheduledTask>();
  return {
    now: () => now,
    schedule: (fn: () => void, ms: number) => {
      const id = nextId++;
      tasks.set(id, { at: now + ms, fn });
      return id;
    },
    cancel: (handle: unknown) => {
      tasks.delete(handle as number);
    },
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...tasks.entries()]
          .filter(([, task]) => task.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        tasks.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await flush();
      }
      now = target;
      await flush();
    },
    pending: () => tasks.size,
  };
}

async function flush() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

function makeFetchResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe("classifyProbeOutcome", () => {
  it("marks a fast, valid Horizon answer as online", () => {
    expect(
      classifyProbeOutcome(
        { ok: true, status: 200, latencyMs: 100, validHorizon: true },
        true
      )
    ).toEqual({ state: "online", reason: null });
  });

  it("marks a slow but valid answer as degraded slow", () => {
    expect(
      classifyProbeOutcome(
        {
          ok: true,
          status: 200,
          latencyMs: SLOW_THRESHOLD_MS + 1,
          validHorizon: true,
        },
        true
      )
    ).toEqual({ state: "degraded", reason: "slow" });
  });

  it("rejects a captive portal that answers 200 without Horizon shape", () => {
    expect(
      classifyProbeOutcome(
        { ok: true, status: 200, latencyMs: 50, validHorizon: false },
        true
      )
    ).toEqual({ state: "degraded", reason: "captive-portal" });
  });

  it("treats browser offline as offline even if a probe succeeded", () => {
    expect(
      classifyProbeOutcome(
        { ok: true, status: 200, latencyMs: 10, validHorizon: true },
        false
      )
    ).toEqual({ state: "offline", reason: "browser-offline" });
  });

  it("maps probe failures to degraded reasons", () => {
    expect(
      classifyProbeOutcome({ ok: false, kind: "timeout", latencyMs: 8000 }, true)
    ).toEqual({ state: "degraded", reason: "horizon-timeout" });
    expect(
      classifyProbeOutcome({ ok: false, kind: "http", status: 503, latencyMs: 20 }, true)
    ).toEqual({ state: "degraded", reason: "horizon-http-error" });
    expect(
      classifyProbeOutcome({ ok: false, kind: "network", latencyMs: 20 }, true)
    ).toEqual({ state: "degraded", reason: "horizon-unreachable" });
  });

  it("treats a non-2xx ok status as a Horizon HTTP error", () => {
    expect(
      classifyProbeOutcome(
        { ok: true, status: 404, latencyMs: 10, validHorizon: false },
        true
      )
    ).toEqual({ state: "degraded", reason: "horizon-http-error" });
  });
});

describe("probeHorizon", () => {
  it("requests only the configured Horizon root with JSON accept header", async () => {
    const fetchImpl = vi.fn(async () => makeFetchResponse({ history_latest_ledger: 42 }));
    const outcome = await probeHorizon("https://horizon.example.org/", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => 1000,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://horizon.example.org/");
    expect((init.headers as Record<string, string>).Accept).toBe("application/json");
    expect(outcome).toMatchObject({ ok: true, status: 200, validHorizon: true });
  });

  it("reports a valid answer without history_latest_ledger as invalid", async () => {
    const outcome = await probeHorizon("https://horizon.example.org", {
      fetchImpl: (async () =>
        makeFetchResponse({ hello: "portal" })) as unknown as typeof fetch,
      now: () => 0,
    });
    expect(outcome).toMatchObject({ ok: true, status: 200, validHorizon: false });
  });

  it("reports non-JSON (HTML portal) bodies as invalid, not online", async () => {
    const outcome = await probeHorizon("https://horizon.example.org", {
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError("Unexpected token <");
          },
        }) as unknown as Response) as unknown as typeof fetch,
      now: () => 0,
    });
    expect(outcome).toMatchObject({ ok: true, validHorizon: false });
  });

  it("returns an http failure for non-2xx responses", async () => {
    const outcome = await probeHorizon("https://horizon.example.org", {
      fetchImpl: (async () => makeFetchResponse({}, 503)) as unknown as typeof fetch,
      now: () => 0,
    });
    expect(outcome).toMatchObject({ ok: false, kind: "http", status: 503 });
  });

  it("returns network failure when fetch rejects", async () => {
    const outcome = await probeHorizon("https://horizon.example.org", {
      fetchImpl: (async () => {
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch,
      now: () => 0,
    });
    expect(outcome).toMatchObject({ ok: false, kind: "network" });
  });

  it("returns timeout when the probe outlives its budget", async () => {
    vi.useFakeTimers();
    try {
      let seenSignal: AbortSignal | undefined;
      const pending = probeHorizon("https://horizon.example.org", {
        timeoutMs: 100,
        fetchImpl: ((_url: string, init: RequestInit) => {
          seenSignal = init.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
            );
          });
        }) as unknown as typeof fetch,
      });
      await vi.advanceTimersByTimeAsync(100);
      const outcome = await pending;
      expect(seenSignal?.aborted).toBe(true);
      expect(outcome).toMatchObject({ ok: false, kind: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ConnectivityMonitor", () => {
  function setup(probe: () => Promise<ProbeOutcome>) {
    const scheduler = makeScheduler();
    const states: ConnectivitySnapshot[] = [];
    const monitor = new ConnectivityMonitor({
      probe,
      now: scheduler.now,
      schedule: scheduler.schedule,
      cancelSchedule: scheduler.cancel,
      onChange: (snapshot) => states.push(snapshot),
    });
    return { monitor, scheduler, states };
  }

  it("probes on start and becomes online", async () => {
    const probe = vi.fn(async (): Promise<ProbeOutcome> => ({
      ok: true,
      status: 200,
      latencyMs: 50,
      validHorizon: true,
    }));
    const { monitor, scheduler, states } = setup(probe);
    monitor.start();
    await flush();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(monitor.getSnapshot().state).toBe("online");
    expect(states.at(-1)?.state).toBe("online");
    // Polling continues on the online cadence.
    expect(scheduler.pending()).toBeGreaterThan(0);
    await scheduler.advance(PROBE_INTERVAL_ONLINE_MS);
    expect(probe).toHaveBeenCalledTimes(2);
    monitor.stop();
  });

  it("ignores an offline blip shorter than the debounce window", async () => {
    const probe = vi.fn(async (): Promise<ProbeOutcome> => ({
      ok: true,
      status: 200,
      latencyMs: 50,
      validHorizon: true,
    }));
    const { monitor, scheduler, states } = setup(probe);
    monitor.start();
    await flush();
    const before = states.length;

    monitor.setBrowserOnline(false);
    await scheduler.advance(TRANSITION_DEBOUNCE_MS - 1);
    monitor.setBrowserOnline(true);
    await flush();
    await scheduler.advance(TRANSITION_DEBOUNCE_MS);

    expect(monitor.getSnapshot().state).toBe("online");
    expect(states.slice(before).some((s) => s.state === "offline")).toBe(false);
    monitor.stop();
  });

  it("commits offline after a sustained offline event", async () => {
    const probe = vi.fn(async (): Promise<ProbeOutcome> => ({
      ok: true,
      status: 200,
      latencyMs: 50,
      validHorizon: true,
    }));
    const { monitor, scheduler } = setup(probe);
    monitor.start();
    await flush();

    monitor.setBrowserOnline(false);
    await scheduler.advance(TRANSITION_DEBOUNCE_MS);
    expect(monitor.getSnapshot().state).toBe("offline");
    expect(monitor.getSnapshot().reason).toBe("browser-offline");

    // Recovery probes again and returns to online after the debounce window.
    monitor.setBrowserOnline(true);
    await flush();
    await scheduler.advance(TRANSITION_DEBOUNCE_MS);
    expect(monitor.getSnapshot().state).toBe("online");
    monitor.stop();
  });

  it("does not flap on rapid online/offline toggling", async () => {
    const probe = vi.fn(async (): Promise<ProbeOutcome> => ({
      ok: true,
      status: 200,
      latencyMs: 50,
      validHorizon: true,
    }));
    const { monitor, scheduler, states } = setup(probe);
    monitor.start();
    await flush();
    const transitions: string[] = [];
    const original = monitor.getSnapshot.bind(monitor);
    for (let i = 0; i < 5; i += 1) {
      monitor.setBrowserOnline(false);
      await scheduler.advance(10);
      monitor.setBrowserOnline(true);
      await scheduler.advance(10);
    }
    await scheduler.advance(TRANSITION_DEBOUNCE_MS);

    // A toggle every 10ms never lasts long enough to commit offline.
    for (const snapshot of states) transitions.push(snapshot.state);
    expect(monitor.getSnapshot().state).toBe("online");
    expect(transitions).not.toContain("offline");
    expect(original().state).toBe("online");
    monitor.stop();
  });

  it("becomes degraded when Horizon is unreachable and recovers on the next good probe", async () => {
    let outcome: ProbeOutcome = { ok: false, kind: "network", latencyMs: 10 };
    const probe = vi.fn(async () => outcome);
    const { monitor, scheduler } = setup(probe);
    monitor.start();
    await flush();
    await scheduler.advance(TRANSITION_DEBOUNCE_MS);
    expect(monitor.getSnapshot().state).toBe("degraded");
    expect(monitor.getSnapshot().reason).toBe("horizon-unreachable");

    outcome = { ok: true, status: 200, latencyMs: 40, validHorizon: true };
    monitor.checkNow();
    await flush();
    expect(monitor.getSnapshot().state).toBe("online");
    monitor.stop();
  });

  it("checkNow probes immediately and never runs two probes at once", async () => {
    let resolveProbe: ((o: ProbeOutcome) => void) | null = null;
    const probe = vi.fn(
      () =>
        new Promise<ProbeOutcome>((resolve) => {
          resolveProbe = resolve;
        })
    );
    const { monitor, scheduler } = setup(probe);
    monitor.start();
    expect(probe).toHaveBeenCalledTimes(1);
    monitor.checkNow();
    monitor.checkNow();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(monitor.getSnapshot().probing).toBe(true);

    resolveProbe!({ ok: true, status: 200, latencyMs: 20, validHorizon: true });
    await flush();
    expect(monitor.getSnapshot().state).toBe("online");
    expect(monitor.getSnapshot().probing).toBe(false);

    monitor.checkNow();
    expect(probe).toHaveBeenCalledTimes(2);
    resolveProbe!({ ok: true, status: 200, latencyMs: 20, validHorizon: true });
    await flush();
    monitor.stop();
    scheduler.pending();
  });

  it("stop cancels timers and ignores an in-flight probe result", async () => {
    let resolveProbe: ((o: ProbeOutcome) => void) | null = null;
    const probe = vi.fn(
      () =>
        new Promise<ProbeOutcome>((resolve) => {
          resolveProbe = resolve;
        })
    );
    const { monitor, scheduler, states } = setup(probe);
    monitor.start();
    await flush();
    expect(scheduler.pending()).toBe(0);

    monitor.stop();
    resolveProbe!({ ok: false, kind: "network", latencyMs: 10 });
    await flush();
    await scheduler.advance(PROBE_INTERVAL_ONLINE_MS * 2);

    expect(probe).toHaveBeenCalledTimes(1);
    expect(states).toHaveLength(1);
    expect(monitor.getSnapshot().state).toBe("online");
  });

  it("stops probing while offline and resumes when back online", async () => {
    const probe = vi.fn(async (): Promise<ProbeOutcome> => ({
      ok: true,
      status: 200,
      latencyMs: 20,
      validHorizon: true,
    }));
    const { monitor, scheduler } = setup(probe);
    monitor.start();
    await flush();
    monitor.setBrowserOnline(false);
    await scheduler.advance(TRANSITION_DEBOUNCE_MS);
    const callsWhileOffline = probe.mock.calls.length;
    await scheduler.advance(60_000);
    expect(probe.mock.calls.length).toBe(callsWhileOffline);

    monitor.setBrowserOnline(true);
    await flush();
    expect(probe.mock.calls.length).toBe(callsWhileOffline + 1);
    monitor.stop();
  });
});

describe("connectivityGuidance", () => {
  const base: ConnectivitySnapshot = {
    state: "online",
    reason: null,
    browserOnline: true,
    latencyMs: 50,
    checkedAt: 0,
    probing: false,
  };

  it("allows submissions when online", () => {
    expect(connectivityGuidance(base)).toEqual({ level: "ok", message: null });
  });

  it("warns but allows when Horizon is slow", () => {
    const guidance = connectivityGuidance({ ...base, state: "degraded", reason: "slow" });
    expect(guidance.level).toBe("warn");
    expect(guidance.message).toMatch(/slow/i);
  });

  it("blocks when offline or Horizon is unreachable", () => {
    expect(
      connectivityGuidance({ ...base, state: "offline", reason: "browser-offline" }).level
    ).toBe("block");
    expect(
      connectivityGuidance({ ...base, state: "degraded", reason: "horizon-unreachable" })
        .level
    ).toBe("block");
    expect(
      connectivityGuidance({ ...base, state: "degraded", reason: "captive-portal" }).level
    ).toBe("block");
  });
});

describe("describeConnectivity", () => {
  it("returns a plain label for every state", () => {
    const base: ConnectivitySnapshot = {
      state: "online",
      reason: null,
      browserOnline: true,
      latencyMs: null,
      checkedAt: null,
      probing: false,
    };
    expect(describeConnectivity(base)).toBe("Online");
    expect(
      describeConnectivity({ ...base, state: "offline", reason: "browser-offline" })
    ).toBe("Offline");
    expect(
      describeConnectivity({ ...base, state: "degraded", reason: "slow" })
    ).toContain("slow");
    expect(
      describeConnectivity({ ...base, state: "degraded", reason: "captive-portal" })
    ).toContain("portal");
  });
});
