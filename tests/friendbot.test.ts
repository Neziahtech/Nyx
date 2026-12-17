import { describe, expect, it, vi } from "vitest";

import {
  confirmFriendbotFunding,
  FRIENDBOT_MESSAGES,
  requestFriendbotFunding,
} from "../lib/stellar/friendbot";

const KEY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const URL = "https://friendbot.example";

function fetchReturning(status: number, body = "") {
  return vi.fn(async () => new Response(body, { status }));
}

describe("requestFriendbotFunding", () => {
  it("returns funded and asks for the right account", async () => {
    const fetchFn = fetchReturning(200, "{}");
    await expect(
      requestFriendbotFunding(KEY, { friendbotUrl: URL, fetchFn })
    ).resolves.toBe("funded");
    expect(fetchFn).toHaveBeenCalledWith(`${URL}?addr=${KEY}`);
  });

  it("tells already-funded apart from other failures", async () => {
    const fetchFn = fetchReturning(400, "account already exists");
    await expect(
      requestFriendbotFunding(KEY, { friendbotUrl: URL, fetchFn })
    ).resolves.toBe("already-funded");
  });

  it("returns rate-limited on 429", async () => {
    await expect(
      requestFriendbotFunding(KEY, {
        friendbotUrl: URL,
        fetchFn: fetchReturning(429),
      })
    ).resolves.toBe("rate-limited");
  });

  it("returns unreachable on network failure and odd statuses", async () => {
    const down = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(
      requestFriendbotFunding(KEY, { friendbotUrl: URL, fetchFn: down })
    ).resolves.toBe("unreachable");
    await expect(
      requestFriendbotFunding(KEY, {
        friendbotUrl: URL,
        fetchFn: fetchReturning(500, "boom"),
      })
    ).resolves.toBe("unreachable");
  });

  it("makes no request at all when friendbotUrl is null (mainnet)", async () => {
    const fetchFn = fetchReturning(200);
    await expect(
      requestFriendbotFunding(KEY, { friendbotUrl: null, fetchFn })
    ).resolves.toBe("unavailable");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("has a distinct message for every outcome", () => {
    const messages = Object.values(FRIENDBOT_MESSAGES);
    expect(new Set(messages).size).toBe(messages.length);
  });
});

describe("confirmFriendbotFunding", () => {
  it("hidden waits do not use up the polls", async () => {
    let hiddenChecks = 0;
    const refresh = vi.fn(async () => {});
    const wait = vi.fn(async () => {});
    const funded = await confirmFriendbotFunding({
      refresh,
      // Balance only appears on the last real refresh.
      isFunded: () => refresh.mock.calls.length >= 6,
      // Hidden for the first ten checks, then visible.
      isHidden: () => ++hiddenChecks <= 10,
      isActive: () => true,
      wait,
    });
    expect(funded).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(6);
  });

  it("stops at six real polls when the balance never shows", async () => {
    const refresh = vi.fn(async () => {});
    const funded = await confirmFriendbotFunding({
      refresh,
      isFunded: () => false,
      isHidden: () => false,
      isActive: () => true,
      wait: async () => {},
    });
    expect(funded).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(6);
  });

  it("stops polling when locked, even while hidden", async () => {
    let checks = 0;
    const refresh = vi.fn(async () => {});
    const funded = await confirmFriendbotFunding({
      refresh,
      isFunded: () => false,
      isHidden: () => true,
      // Active for two hidden waits, then the wallet locks.
      isActive: () => ++checks <= 2,
      wait: async () => {},
    });
    expect(funded).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });
});
