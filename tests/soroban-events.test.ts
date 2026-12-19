import { nativeToScVal, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";

import {
  createEventPager,
  describeEmptyEventState,
  describeFreshness,
  EventQueryError,
  type EventsRpcTransport,
  type GetEventsRequest,
  type GetEventsResponse,
  type RawEvent,
} from "../lib/soroban/events";

const CONTRACT = StrKey.encodeContract(new Uint8Array(32));

const symbol = (value: string) =>
  nativeToScVal(value, { type: "symbol" }).toXDR("base64");
const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" }).toXDR("base64");

function event(overrides: Partial<RawEvent> & { id: string }): RawEvent {
  return {
    type: "contract",
    ledger: 100,
    ledgerClosedAt: "2026-12-19T10:00:00Z",
    contractId: CONTRACT,
    topic: [symbol("transfer")],
    value: i128(1n),
    txHash: "a".repeat(64),
    ...overrides,
  };
}

function transportOf(
  pages: Array<GetEventsResponse | Error>,
  requests: GetEventsRequest[] = []
): EventsRpcTransport {
  let index = 0;
  return {
    getEvents: vi.fn(async (request: GetEventsRequest) => {
      requests.push(request);
      const page = pages[index];
      index += 1;
      if (page instanceof Error) throw page;
      if (!page) return { events: [], cursor: undefined };
      return page;
    }),
  };
}

const noSleep = async () => {};

describe("event paging", () => {
  it("appends pages without duplicates and terminates cleanly", async () => {
    const transport = transportOf([
      {
        events: [event({ id: "a" }), event({ id: "b" })],
        cursor: "c1",
        latestLedger: 120,
        oldestLedger: 50,
        latestLedgerCloseTime: "2026-12-19T10:00:00Z",
      },
      {
        events: [event({ id: "b" }), event({ id: "c" })],
        cursor: "c2",
        latestLedger: 120,
      },
      { events: [], cursor: "c3", latestLedger: 120 },
    ]);
    const pager = createEventPager({ contractIds: [CONTRACT] }, transport, {
      sleep: noSleep,
    });

    const first = await pager.next();
    expect(first.events.map((e) => e.id)).toEqual(["a", "b"]);
    expect(first.hasMore).toBe(true);

    const second = await pager.next();
    expect(second.events.map((e) => e.id)).toEqual(["c"]);
    expect(first.nextCursor).toBe("c1");
    expect(second.nextCursor).toBe("c2");

    const third = await pager.next();
    expect(third.events).toEqual([]);
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();
    expect(pager.done).toBe(true);

    const fourth = await pager.next();
    expect(fourth.events).toEqual([]);
    expect(transport.getEvents).toHaveBeenCalledTimes(3);
  });

  it("sends the cursor on later requests and stops when the server omits one", async () => {
    const requests: GetEventsRequest[] = [];
    const transport = transportOf(
      [
        { events: [event({ id: "a" })], cursor: "cursor-1" },
        { events: [event({ id: "b" })] },
      ],
      requests
    );
    const pager = createEventPager(
      { contractIds: [CONTRACT], startLedger: 90, limit: 10 },
      transport,
      { sleep: noSleep }
    );
    await pager.next();
    await pager.next();
    expect(requests[0]).toMatchObject({ startLedger: 90, limit: 10 });
    expect(requests[0].cursor).toBeUndefined();
    expect(requests[1]).toMatchObject({ cursor: "cursor-1", limit: 10 });
    expect(requests[1].startLedger).toBeUndefined();
    expect(pager.done).toBe(true);
  });

  it("rejects an invalid contract id before any RPC request", async () => {
    const transport = transportOf([]);
    expect(() => createEventPager({ contractIds: ["C".repeat(56)] }, transport)).toThrow(
      EventQueryError
    );
    expect(() => createEventPager({ contractIds: [] }, transport)).toThrow(
      /contract id/i
    );
    expect(transport.getEvents).not.toHaveBeenCalled();
  });
});

describe("event decoding", () => {
  it("keeps an undecodable event raw and leaves other events intact", async () => {
    const transport = transportOf([
      {
        events: [
          event({ id: "broken", topic: ["not-base64!!"], value: "also-not-base64" }),
          event({ id: "fine", value: i128(9007199254740993n) }),
        ],
        cursor: undefined,
      },
    ]);
    const page = await createEventPager({ contractIds: [CONTRACT] }, transport, {
      sleep: noSleep,
    }).next();

    const broken = page.events.find((e) => e.id === "broken")!;
    expect(broken.undecodable).toBe(true);
    expect(broken.topics[0].decoded).toBe(false);
    expect(broken.topics[0].display).toContain(
      "could not decode (raw base64): not-base64!!"
    );
    expect(broken.value.decoded).toBe(false);

    const fine = page.events.find((e) => e.id === "fine")!;
    expect(fine.undecodable).toBe(false);
    expect(fine.value.display).toBe("9007199254740993");
  });

  it("formats i128 values beyond float53 exactly", async () => {
    const transport = transportOf([
      {
        events: [event({ id: "big", value: i128(123456789012345678901234567890n) })],
      },
    ]);
    const page = await createEventPager({ contractIds: [CONTRACT] }, transport, {
      sleep: noSleep,
    }).next();
    expect(page.events[0].value.display).toBe("123456789012345678901234567890");
    expect(page.events[0].value.typeLabel).toBe("i128");
  });

  it("filters by topic text server-side for symbols and client-side otherwise", async () => {
    const requests: GetEventsRequest[] = [];
    const transport = transportOf(
      [
        {
          events: [
            event({ id: "transfer-1", topic: [symbol("transfer")] }),
            event({ id: "mint-1", topic: [symbol("mint")] }),
          ],
        },
        {
          events: [
            event({
              id: "text-2",
              topic: [nativeToScVal("hello world", { type: "string" }).toXDR("base64")],
            }),
            event({ id: "mint-2", topic: [symbol("mint")] }),
          ],
        },
      ],
      requests
    );

    const symbolPage = await createEventPager(
      { contractIds: [CONTRACT], topicText: "transfer" },
      transport,
      { sleep: noSleep }
    ).next();
    expect(requests[0].filters[0].topics?.[0]?.[0]).toBe(symbol("transfer"));
    expect(symbolPage.events.map((e) => e.id)).toEqual(["transfer-1"]);

    const textPage = await createEventPager(
      { contractIds: [CONTRACT], topicText: "hello w" },
      transport,
      { sleep: noSleep }
    ).next();
    expect(requests[1].filters[0].topics).toBeUndefined();
    expect(textPage.events.map((e) => e.id)).toEqual(["text-2"]);
  });
});

describe("event retention and failures", () => {
  it("maps a start ledger below the server retention window to guidance", async () => {
    const transport = transportOf([{ events: [], oldestLedger: 500, latestLedger: 900 }]);
    const attempt = createEventPager(
      { contractIds: [CONTRACT], startLedger: 10 },
      transport,
      { sleep: noSleep }
    ).next();

    await expect(attempt).rejects.toMatchObject({
      code: "start-ledger-too-old",
      oldestLedger: 500,
    });
    await expect(attempt).rejects.toThrow(/retention window/);
    await attempt.catch((error: EventQueryError) => {
      expect(error.guidance).toContain("500 or later");
    });
  });

  it("maps a startLedger-too-old RPC error message to the same guidance", async () => {
    const transport = transportOf([
      new Error("startLedger 10 is before the oldest ledger in the retention window"),
    ]);
    await expect(
      createEventPager({ contractIds: [CONTRACT], startLedger: 10 }, transport, {
        sleep: noSleep,
      }).next()
    ).rejects.toMatchObject({ code: "start-ledger-too-old" });
  });

  it("backs off a bounded number of times on rate limiting, then surfaces the state", async () => {
    const sleeps: number[] = [];
    const transport = transportOf([
      new Error("429 Too Many Requests"),
      new Error("429 Too Many Requests"),
      new Error("429 Too Many Requests"),
      { events: [] },
    ]);
    const attempt = createEventPager({ contractIds: [CONTRACT] }, transport, {
      sleep: async (ms) => void sleeps.push(ms),
      retryBaseDelayMs: 100,
    }).next();

    await expect(attempt).rejects.toMatchObject({ code: "rate-limited" });
    expect(transport.getEvents).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([100, 200]);
  });

  it("does not retry a non-transient RPC error", async () => {
    const transport = transportOf([new Error("invalid filter format")]);
    await expect(
      createEventPager({ contractIds: [CONTRACT] }, transport, { sleep: noSleep }).next()
    ).rejects.toMatchObject({ code: "rpc-error" });
    expect(transport.getEvents).toHaveBeenCalledTimes(1);
  });

  it("describes an empty range with retention guidance", () => {
    const text = describeEmptyEventState(CONTRACT, 42);
    expect(text).toContain(CONTRACT);
    expect(text).toContain("ledger 42");
    expect(text).toMatch(/retention window/i);
    expect(text).toMatch(/newer start ledger/i);
  });

  it("describes freshness from the latest ledger time", () => {
    const now = Date.parse("2026-12-19T10:03:00Z");
    const text = describeFreshness("2026-12-19T10:00:00Z", 12345, now);
    expect(text).toContain("latest ledger 12345");
    expect(text).toContain("2026-12-19 10:00:00 UTC");
    expect(text).toContain("3 minutes ago");
    expect(describeFreshness(undefined, undefined, now)).toContain(
      "ledger time not reported"
    );
  });
});
