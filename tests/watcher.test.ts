import { afterEach, describe, expect, it, vi } from "vitest";

import {
  computeBackoffDelay,
  createHorizonTransport,
  CursorExpiredError,
  deriveOperationIndex,
  eventDedupeKey,
  MAX_CATCH_UP_EVENTS,
  memoryCursorStore,
  normalizeHorizonOperation,
  PaymentWatcher,
  SHOWING_LATEST_MESSAGE,
  WatcherRegistry,
  type AuthoritativeSnapshot,
  type EventsPage,
  type WatcherEvent,
  type WatcherTransport,
} from "../lib/stellar/watcher";

const ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OTHER = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

function paymentEvent(overrides: Partial<WatcherEvent> = {}): WatcherEvent {
  const pagingToken = overrides.pagingToken ?? "101";
  const txHash = overrides.txHash ?? "HASH1";
  return {
    id: pagingToken,
    pagingToken,
    txHash,
    opIndex: 0,
    kind: "payment",
    from: OTHER,
    to: ADDRESS,
    assetCode: "native",
    amount: "10.0000000",
    createdAt: "2026-12-17T00:00:00Z",
    successful: true,
    ...overrides,
  };
}

interface FakeTransportOptions {
  snapshot?: AuthoritativeSnapshot;
  pages?: EventsPage[];
  snapshotError?: unknown;
  eventsError?: unknown;
  fetchAuthoritative?: WatcherTransport["fetchAuthoritative"];
  fetchEventsAfter?: WatcherTransport["fetchEventsAfter"];
}

function fakeTransport(options: FakeTransportOptions = {}) {
  const snapshot: AuthoritativeSnapshot = options.snapshot ?? {
    cursor: "100",
    balances: [{ assetCode: "native", total: "100.0000000" }],
  };
  const pages = [...(options.pages ?? [])];
  const calls = {
    authoritative: 0,
    events: 0,
    cursors: [] as string[],
    closed: 0,
  };
  const transport: WatcherTransport = {
    fetchAuthoritative:
      options.fetchAuthoritative ??
      vi.fn(async () => {
        calls.authoritative += 1;
        if (options.snapshotError) throw options.snapshotError;
        return snapshot;
      }),
    fetchEventsAfter:
      options.fetchEventsAfter ??
      vi.fn(async ({ cursor }) => {
        calls.events += 1;
        calls.cursors.push(cursor);
        if (options.eventsError) throw options.eventsError;
        return pages.shift() ?? { events: [], nextCursor: cursor, hasMore: false };
      }),
    close: () => {
      calls.closed += 1;
    },
  };
  return { transport, calls, snapshot };
}

function watcherWith(
  transport: WatcherTransport,
  extra: Partial<ConstructorParameters<typeof PaymentWatcher>[0]> = {}
) {
  const events: WatcherEvent[][] = [];
  const states: string[] = [];
  const notices: (string | null)[] = [];
  const snapshots: AuthoritativeSnapshot[] = [];
  const store = extra.cursorStore ?? memoryCursorStore();
  const watcher = new PaymentWatcher({
    address: ADDRESS,
    network: "testnet",
    transport,
    cursorStore: store,
    random: () => 0.5,
    now: () => 1_000,
    callbacks: {
      onEvents: (batch) => events.push(batch),
      onState: (state) => states.push(state),
      onNotice: (notice) => notices.push(notice?.message ?? null),
      onReconcile: (snapshot) => snapshots.push(snapshot),
    },
    ...extra,
  });
  return { watcher, events, states, notices, snapshots, store };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("eventDedupeKey", () => {
  it("uses transaction hash plus operation index", () => {
    expect(eventDedupeKey(paymentEvent({ txHash: "ABC", opIndex: 2 }))).toBe("ABC:2");
  });

  it("falls back to the paging token when the index is missing", () => {
    const event = paymentEvent({ txHash: "ABC", opIndex: NaN, pagingToken: "tok-9" });
    expect(eventDedupeKey(event)).toBe("ABC:tok-9");
  });
});

describe("computeBackoffDelay", () => {
  it("doubles per attempt and applies deterministic jitter", () => {
    expect(computeBackoffDelay(1, () => 0.5)).toBe(1_000);
    expect(computeBackoffDelay(2, () => 0.5)).toBe(2_000);
    expect(computeBackoffDelay(3, () => 0.5)).toBe(4_000);
    expect(computeBackoffDelay(4, () => 0.5)).toBe(8_000);
  });

  it("caps the delay and varies within the jitter band", () => {
    expect(computeBackoffDelay(10, () => 0.5)).toBe(30_000);
    expect(computeBackoffDelay(10, () => 1)).toBe(30_000);
    // Same attempt, different random values -> different delays (jitter).
    const low = computeBackoffDelay(3, () => 0);
    const high = computeBackoffDelay(3, () => 1);
    expect(low).toBe(2_000);
    expect(high).toBe(6_000);
    expect(low).not.toBe(high);
  });
});

describe("PaymentWatcher lifecycle", () => {
  it("baselines at the latest snapshot and does not replay old history", async () => {
    const { transport, calls } = fakeTransport({
      snapshot: { cursor: "100", balances: [{ assetCode: "native", total: "50" }] },
    });
    const { watcher, events, states, snapshots } = watcherWith(transport);

    await watcher.start();

    expect(events).toEqual([]);
    expect(calls.authoritative).toBe(1);
    expect(calls.events).toBe(0);
    expect(watcher.getCursor()).toBe("100");
    expect(states).toContain("live");
    expect(snapshots).toHaveLength(1);
    watcher.stop();
  });

  it("emits a new incoming payment once and updates exact BigInt totals", async () => {
    const event = paymentEvent({ amount: "0.0000007" });
    const { transport } = fakeTransport({
      pages: [{ events: [event], nextCursor: "101", hasMore: false }],
    });
    const store = memoryCursorStore({
      [`nyx.watcher.cursor.v1:testnet:${ADDRESS}`]: "100",
    });
    const { watcher, events } = watcherWith(transport, { cursorStore: store });
    await watcher.start();

    expect(events).toHaveLength(1);
    expect(events[0][0].id).toBe("101");
    expect(watcher.getIncomingTotals()).toEqual({ native: "7" });
    expect(store.get("testnet", ADDRESS)).toBe("101");
    watcher.stop();
  });

  it("deduplicates replayed events from Horizon and never double-counts", async () => {
    const first = paymentEvent({ pagingToken: "101", txHash: "HASH1", amount: "5" });
    const duplicate = paymentEvent({ pagingToken: "101", txHash: "HASH1", amount: "5" });
    const second = paymentEvent({
      pagingToken: "102",
      txHash: "HASH1",
      opIndex: 1,
      amount: "2.5",
    });
    const { transport } = fakeTransport({
      pages: [
        { events: [first, duplicate], nextCursor: "101", hasMore: false },
        { events: [duplicate, second], nextCursor: "102", hasMore: false },
      ],
    });
    const store = memoryCursorStore({
      [`nyx.watcher.cursor.v1:testnet:${ADDRESS}`]: "100",
    });
    const { watcher, events } = watcherWith(transport, { cursorStore: store });

    await watcher.start();
    await watcher.pollNow();

    expect(events).toHaveLength(2);
    expect(events[0].map((e) => e.id)).toEqual(["101"]);
    expect(events[1].map((e) => e.id)).toEqual(["102"]);
    expect(watcher.getIncomingTotals()).toEqual({ native: "75000000" });
    watcher.stop();
  });

  it("resumes from a persisted cursor without re-emitting seen events", async () => {
    const store = memoryCursorStore({
      [`nyx.watcher.cursor.v1:testnet:${ADDRESS}`]: "200",
    });
    const next = paymentEvent({ pagingToken: "201", txHash: "HASH9", amount: "1" });
    const { transport, calls } = fakeTransport({
      snapshot: { cursor: "201", balances: [{ assetCode: "native", total: "10" }] },
      pages: [{ events: [next], nextCursor: "201", hasMore: false }],
    });
    const { watcher, events } = watcherWith(transport, { cursorStore: store });

    await watcher.start();

    expect(calls.cursors[0]).toBe("200");
    expect(events).toHaveLength(1);
    expect(events[0][0].id).toBe("201");
    watcher.stop();
  });

  it("tears down cleanly: stop ignores an in-flight response", async () => {
    let resolvePage: (page: EventsPage) => void = () => {};
    const pending = new Promise<EventsPage>((resolve) => {
      resolvePage = resolve;
    });
    const store = memoryCursorStore({
      [`nyx.watcher.cursor.v1:testnet:${ADDRESS}`]: "100",
    });
    const transport: WatcherTransport = {
      fetchAuthoritative: async () => ({ cursor: "100", balances: [] }),
      fetchEventsAfter: () => pending,
    };
    const { watcher, events, states } = watcherWith(transport, {
      cursorStore: store,
    });
    const started = watcher.start();
    watcher.stop();
    resolvePage({
      events: [paymentEvent({ pagingToken: "101" })],
      nextCursor: "101",
      hasMore: false,
    });
    await started;

    expect(events).toEqual([]);
    expect(states).not.toContain("live");
    expect(watcher.isRunning()).toBe(false);
  });

  it("re-baselines after a pause during the initial baseline", async () => {
    let resolveAuth: (value: AuthoritativeSnapshot) => void = () => {};
    const pending = new Promise<AuthoritativeSnapshot>((resolve) => {
      resolveAuth = resolve;
    });
    const transport: WatcherTransport = {
      fetchAuthoritative: vi.fn(() => pending),
      fetchEventsAfter: vi.fn(async () => ({
        events: [],
        nextCursor: "0",
        hasMore: false,
      })),
    };
    const store = memoryCursorStore(); // no stored cursor -> needs baseline
    const { watcher, events } = watcherWith(transport, { cursorStore: store });

    const started = watcher.start();
    // Pause while the baseline fetch is still in flight.
    watcher.pause();
    resolveAuth({ cursor: "100", balances: [{ assetCode: "native", total: "50" }] });
    await started;

    expect(watcher.isRunning()).toBe(true);
    expect(events).toEqual([]);
    expect(watcher.getCursor()).toBeNull();

    // Resume must re-baseline instead of polling from a null/"0" cursor.
    watcher.resume();
    // Let the resumed runCycle microtask settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(watcher.getCursor()).toBe("100");
    expect(events).toEqual([]);
    watcher.stop();
  });

  it("pauses while hidden and catches up on resume", async () => {
    vi.useFakeTimers();
    const store = memoryCursorStore({
      [`nyx.watcher.cursor.v1:testnet:${ADDRESS}`]: "100",
    });
    const incoming = paymentEvent({ pagingToken: "101", txHash: "HASH2" });
    let eventCalls = 0;
    const transport: WatcherTransport = {
      fetchAuthoritative: async () => ({ cursor: "100", balances: [] }),
      fetchEventsAfter: async ({ cursor }) => {
        eventCalls += 1;
        return eventCalls === 1
          ? { events: [], nextCursor: cursor, hasMore: false }
          : { events: [incoming], nextCursor: "101", hasMore: false };
      },
    };
    const { watcher, events } = watcherWith(transport, {
      cursorStore: store,
      pollIntervalMs: 5_000,
      reconcileIntervalMs: 60_000,
    });

    await watcher.start();
    expect(events).toHaveLength(0);
    const callsAfterStart = eventCalls;

    watcher.pause();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(eventCalls).toBe(callsAfterStart);

    watcher.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toHaveLength(1);
    expect(events[0][0].id).toBe("101");
    watcher.stop();
  });

  it("enters reconnecting with jittered backoff on failure, then recovers live", async () => {
    vi.useFakeTimers();
    let fail = true;
    const incoming = paymentEvent({ pagingToken: "105", txHash: "HASH5" });
    const store = memoryCursorStore({
      [`nyx.watcher.cursor.v1:testnet:${ADDRESS}`]: "100",
    });
    const transport: WatcherTransport = {
      fetchAuthoritative: async () => ({
        cursor: "100",
        balances: [{ assetCode: "native", total: "1" }],
      }),
      fetchEventsAfter: vi.fn(async ({ cursor }) => {
        if (fail)
          throw Object.assign(new Error("HTTP 503"), { response: { status: 503 } });
        return { events: [incoming], nextCursor: "105", hasMore: false };
      }),
    };
    const { watcher, states, events } = watcherWith(transport, {
      cursorStore: store,
      random: () => 0.5,
      pollIntervalMs: 1_000,
      reconcileIntervalMs: 60_000,
    });

    await watcher.start();
    expect(states[states.length - 1]).toBe("reconnecting");

    // Advance past the first backoff (base 1000ms * jitter 1.0).
    fail = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(states[states.length - 1]).toBe("live");
    expect(events).toHaveLength(1);
    watcher.stop();
  });

  it("reports offline when the browser has no connection", async () => {
    const store = memoryCursorStore({
      [`nyx.watcher.cursor.v1:testnet:${ADDRESS}`]: "100",
    });
    const { transport, calls } = fakeTransport();
    const { watcher, states } = watcherWith(transport, {
      cursorStore: store,
      isOnline: () => false,
    });
    await watcher.start();
    expect(states[states.length - 1]).toBe("offline");
    expect(calls.events).toBe(0);
    watcher.stop();
  });
});

describe("PaymentWatcher reconciliation and recovery", () => {
  it("heals missed events against the authoritative snapshot", async () => {
    const store = memoryCursorStore({
      [`nyx.watcher.cursor.v1:testnet:${ADDRESS}`]: "100",
    });
    const missed = paymentEvent({ pagingToken: "150", txHash: "HASH150" });
    let authoritativeCalls = 0;
    const transport: WatcherTransport = {
      fetchAuthoritative: async () => {
        authoritativeCalls += 1;
        return {
          cursor: authoritativeCalls === 1 ? "100" : "150",
          balances: [{ assetCode: "native", total: "20" }],
        };
      },
      fetchEventsAfter: async ({ cursor }) =>
        cursor === "100" && authoritativeCalls > 1
          ? { events: [missed], nextCursor: "150", hasMore: false }
          : { events: [], nextCursor: cursor, hasMore: false },
    };
    const { watcher, events, snapshots } = watcherWith(transport, {
      cursorStore: store,
      reconcileIntervalMs: 60_000,
    });

    await watcher.start();
    expect(events).toHaveLength(0);

    await watcher.reconcileNow();
    expect(events).toHaveLength(1);
    expect(events[0][0].id).toBe("150");
    expect(snapshots[snapshots.length - 1].balances[0].total).toBe("20");
    expect(watcher.getCursor()).toBe("150");
    watcher.stop();
  });

  it("pages through more than 20 missed events during reconcile", async () => {
    const store = memoryCursorStore({
      [`nyx.watcher.cursor.v1:testnet:${ADDRESS}`]: "100",
    });
    const missed = Array.from({ length: 31 }, (_, i) =>
      paymentEvent({
        pagingToken: String(101 + i),
        txHash: `HASH${i}`,
        opIndex: 0,
      })
    );
    let authoritativeCalls = 0;
    const transport: WatcherTransport = {
      fetchAuthoritative: async () => {
        authoritativeCalls += 1;
        return {
          cursor: authoritativeCalls === 1 ? "100" : "131",
          balances: [{ assetCode: "native", total: "20" }],
        };
      },
      fetchEventsAfter: async ({ cursor }) => {
        if (authoritativeCalls <= 1) {
          return { events: [], nextCursor: cursor, hasMore: false };
        }
        if (cursor === "100") {
          return { events: missed.slice(0, 20), nextCursor: "120", hasMore: true };
        }
        if (cursor === "120") {
          return { events: missed.slice(20), nextCursor: "131", hasMore: false };
        }
        return { events: [], nextCursor: cursor, hasMore: false };
      },
    };
    const { watcher, events } = watcherWith(transport, {
      cursorStore: store,
      reconcileIntervalMs: 60_000,
    });

    await watcher.start();
    expect(events).toHaveLength(0);

    await watcher.reconcileNow();
    expect(events).toHaveLength(1);
    expect(events[0]).toHaveLength(31);
    expect(watcher.getCursor()).toBe("131");
    watcher.stop();
  });

  it("falls back explicitly to a fresh fetch when the cursor expired", async () => {
    const store = memoryCursorStore({
      [`nyx.watcher.cursor.v1:testnet:${ADDRESS}`]: "1",
    });
    let authoritative = 0;
    const transport: WatcherTransport = {
      fetchAuthoritative: async () => {
        authoritative += 1;
        return { cursor: "900", balances: [{ assetCode: "native", total: "99" }] };
      },
      fetchEventsAfter: async () => {
        throw new CursorExpiredError();
      },
    };
    const { watcher, notices, snapshots } = watcherWith(transport, {
      cursorStore: store,
    });

    await watcher.start();

    expect(notices.some((n) => n && n.includes("cursor expired"))).toBe(true);
    expect(watcher.getCursor()).toBe("900");
    expect(snapshots[snapshots.length - 1].balances[0].total).toBe("99");
    expect(authoritative).toBeGreaterThanOrEqual(1);
    watcher.stop();
  });

  it("caps long catch-up and shows latest with a notice", async () => {
    const store = memoryCursorStore({
      [`nyx.watcher.cursor.v1:testnet:${ADDRESS}`]: "100",
    });
    const many = Array.from({ length: MAX_CATCH_UP_EVENTS }, (_, i) =>
      paymentEvent({
        pagingToken: String(101 + i),
        txHash: `HASH${i}`,
        opIndex: 0,
      })
    );
    const page: EventsPage = { events: many, nextCursor: "200", hasMore: true };
    const transport: WatcherTransport = {
      fetchAuthoritative: async () => ({
        cursor: "999",
        balances: [{ assetCode: "native", total: "1234" }],
      }),
      fetchEventsAfter: async () => page,
    };
    const { watcher, events, notices, snapshots } = watcherWith(transport, {
      cursorStore: store,
      maxCatchUpEvents: MAX_CATCH_UP_EVENTS,
    });

    await watcher.start();

    expect(events).toEqual([]);
    expect(watcher.getCursor()).toBe("999");
    expect(notices).toContain(SHOWING_LATEST_MESSAGE(MAX_CATCH_UP_EVENTS));
    expect(notices.some((n) => n && n.includes("Showing latest"))).toBe(true);
    expect(snapshots[snapshots.length - 1].balances[0].total).toBe("1234");
    watcher.stop();
  });

  it("handles trustline and account-merge events as non-payment kinds", async () => {
    const store = memoryCursorStore({
      [`nyx.watcher.cursor.v1:testnet:${ADDRESS}`]: "100",
    });
    const trustline = paymentEvent({
      pagingToken: "101",
      txHash: "HASH_TL",
      kind: "trustline",
      amount: undefined,
    });
    const merge = paymentEvent({
      pagingToken: "102",
      txHash: "HASH_MERGE",
      kind: "account-merge",
      amount: undefined,
      to: ADDRESS,
    });
    const { transport } = fakeTransport({
      snapshot: { cursor: "102", balances: [] },
      pages: [{ events: [trustline, merge], nextCursor: "102", hasMore: false }],
    });
    const { watcher, events } = watcherWith(transport, { cursorStore: store });

    await watcher.start();
    await watcher.pollNow();

    expect(events).toHaveLength(1);
    expect(events[0].map((e) => e.kind)).toEqual(["trustline", "account-merge"]);
    // Non-payment operations never change the payment totals.
    expect(watcher.getIncomingTotals()).toEqual({});
    watcher.stop();
  });
});

describe("WatcherRegistry", () => {
  it("keeps one subscription per account+network across route changes", async () => {
    const { transport, calls } = fakeTransport();
    const registry = new WatcherRegistry();
    const options = {
      address: ADDRESS,
      network: "testnet",
      transport,
      cursorStore: memoryCursorStore(),
    };

    const first = registry.acquire(options);
    const second = registry.acquire(options);
    expect(first.watcher).toBe(second.watcher);
    expect(registry.activeCount()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.authoritative).toBe(1);

    first.release();
    expect(registry.activeCount()).toBe(1);
    expect(first.watcher.isRunning()).toBe(true);

    second.release();
    expect(registry.activeCount()).toBe(0);
    expect(first.watcher.isRunning()).toBe(false);
    expect(calls.closed).toBe(1);

    // Different network is a separate subscription.
    const mainnet = registry.acquire({ ...options, network: "mainnet" });
    expect(registry.activeCount()).toBe(1);
    expect(mainnet.watcher).not.toBe(first.watcher);
    registry.stopAll();
    expect(registry.activeCount()).toBe(0);
  });
});

describe("Horizon transport helpers", () => {
  it("derives operation index from operation_index or a TOID paging token", () => {
    expect(deriveOperationIndex({ operation_index: 3 })).toBe(3);
    // TOID low 12 bits: 2 -> operation index 2.
    expect(deriveOperationIndex({ paging_token: String((5n << 32n) | 2n) })).toBe(2);
    expect(deriveOperationIndex({ paging_token: "not-a-toid" })).toBe(0);
  });

  it("normalizes payments, trustlines, and merges", () => {
    const payment = normalizeHorizonOperation({
      id: "123",
      paging_token: "123",
      transaction_hash: "TX1",
      type: "payment",
      from: OTHER,
      to: ADDRESS,
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: OTHER,
      amount: "2.5000000",
      created_at: "2026-12-17T00:00:00Z",
      transaction_successful: true,
    });
    expect(payment).toMatchObject({
      id: "123",
      txHash: "TX1",
      kind: "payment",
      assetCode: "USDC",
      assetIssuer: OTHER,
      amount: "2.5000000",
      successful: true,
    });

    const trustline = normalizeHorizonOperation({
      id: "124",
      paging_token: "124",
      transaction_hash: "TX2",
      type: "change_trust",
      asset_type: "credit_alphanum4",
      asset_code: "TEST",
      asset_issuer: OTHER,
      transaction_successful: false,
    });
    expect(trustline?.kind).toBe("trustline");
    expect(trustline?.successful).toBe(false);

    const merge = normalizeHorizonOperation({
      id: "125",
      paging_token: "125",
      transaction_hash: "TX3",
      type: "account_merge",
      account: OTHER,
      into: ADDRESS,
      transaction_successful: true,
    });
    expect(merge?.kind).toBe("account-merge");
    expect(merge?.to).toBe(ADDRESS);
  });

  it("maps per-type amount and asset fields", () => {
    const created = normalizeHorizonOperation({
      id: "201",
      paging_token: "201",
      transaction_hash: "TXC",
      type: "create_account",
      funder: OTHER,
      account: ADDRESS,
      starting_balance: "10.0000000",
      created_at: "2026-12-17T00:00:00Z",
      transaction_successful: true,
    });
    expect(created).toMatchObject({
      kind: "payment",
      from: OTHER,
      to: ADDRESS,
      assetCode: "native",
      amount: "10.0000000",
    });

    const pathReceive = normalizeHorizonOperation({
      id: "202",
      paging_token: "202",
      transaction_hash: "TXP",
      type: "path_payment_strict_receive",
      from: OTHER,
      to: ADDRESS,
      source_amount: "1.0000000",
      source_asset_type: "credit_alphanum4",
      source_asset_code: "USDC",
      source_asset_issuer: OTHER,
      dest_amount: "2.5000000",
      dest_asset_type: "native",
      created_at: "2026-12-17T00:00:00Z",
      transaction_successful: true,
    });
    expect(pathReceive).toMatchObject({
      kind: "payment",
      assetCode: "native",
      amount: "2.5000000",
    });

    const merge = normalizeHorizonOperation({
      id: "203",
      paging_token: "203",
      transaction_hash: "TXM",
      type: "account_merge",
      account: OTHER,
      into: ADDRESS,
      transaction_successful: true,
    });
    expect(merge?.kind).toBe("account-merge");
    expect(merge?.amount).toBeUndefined();
  });

  it("maps invalid/expired cursor statuses to CursorExpiredError", async () => {
    const fetchFn = vi.fn(async () => new Response("bad cursor", { status: 410 }));
    const transport = createHorizonTransport({
      horizonUrl: "https://horizon.example",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await expect(
      transport.fetchEventsAfter({ address: ADDRESS, cursor: "old" })
    ).rejects.toBeInstanceOf(CursorExpiredError);
  });

  it("parses account balances and latest cursor from Horizon", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/accounts/${ADDRESS}`)) {
        return new Response(
          JSON.stringify({
            balances: [
              { asset_type: "native", balance: "42.0000000" },
              {
                asset_type: "credit_alphanum4",
                balance: "5.0000000",
                asset_code: "USDC",
                asset_issuer: OTHER,
                limit: "100.0000000",
              },
              { asset_type: "liquidity_pool", balance: "9.0000000" },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          _embedded: {
            records: [{ paging_token: "777", transaction_hash: "TX7", type: "payment" }],
          },
        }),
        { status: 200 }
      );
    });
    const transport = createHorizonTransport({
      horizonUrl: "https://horizon.example",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const snapshot = await transport.fetchAuthoritative({ address: ADDRESS });
    expect(snapshot.cursor).toBe("777");
    expect(snapshot.balances).toEqual([
      { assetCode: "native", total: "42.0000000" },
      {
        assetCode: "USDC",
        assetIssuer: OTHER,
        total: "5.0000000",
        limit: "100.0000000",
      },
    ]);
  });
});
