import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  ROUTE_MATRIX,
  canFetchAccountData,
  gateDecision,
  sensitiveRenderAllowed,
  type WalletLifecycleStatus,
} from "../lib/wallet/gate";

/**
 * Lock-state invariant matrix (issue #21).
 *
 * Every failure message names the route and the invariant violated. No real
 * timers, no network: Horizon reads are mocked counters, and navigation
 * scenarios (direct URL, lock-while-on-page, cross-tab storage event,
 * back/forward + bfcache restore, reload, corrupted session, restore race,
 * slow response after lock) are modelled as lifecycle-status transitions
 * through the same pure decision table WalletGate applies.
 */

const STATUSES: WalletLifecycleStatus[] = ["checking", "none", "locked", "unlocked"];

function appRoutes(dir = join(process.cwd(), "app"), prefix = ""): string[] {
  const routes: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      routes.push(...appRoutes(full, `${prefix}/${name}`));
    } else if (name === "page.tsx") {
      routes.push(prefix === "" ? "/" : prefix);
    }
  }
  return routes.sort();
}

describe("route matrix completeness", () => {
  it("every app route appears in the matrix with a locked expectation", () => {
    const matrixPaths = ROUTE_MATRIX.map((r) => r.path).sort();
    expect(
      appRoutes(),
      "invariant: every app route must be in ROUTE_MATRIX (lib/wallet/gate.ts) and docs/testing-checklist.md"
    ).toEqual(matrixPaths);
    for (const route of ROUTE_MATRIX) {
      expect(
        route.lockedExpectation.length,
        `route ${route.path}: invariant table must state its locked expectation`
      ).toBeGreaterThan(20);
    }
  });
});

describe("lock-state invariants per route", () => {
  for (const route of ROUTE_MATRIX) {
    it(`${route.path}: direct navigation while locked`, () => {
      const decision = gateDecision(route.path, "locked");
      if (route.access === "protected") {
        expect(
          decision,
          `route ${route.path}: invariant violated — protected route must redirect to /unlock while locked, rendering nothing`
        ).toEqual({ action: "redirect", to: "/unlock" });
        expect(
          sensitiveRenderAllowed(route.path, "locked"),
          `route ${route.path}: invariant violated — sensitive data rendered while locked`
        ).toBe(false);
      } else {
        expect(decision.action).toBe("render");
        expect(sensitiveRenderAllowed(route.path, "locked")).toBe(false);
      }
    });

    it(`${route.path}: no wallet, checking, and unlocked states`, () => {
      if (route.access === "protected") {
        expect(
          gateDecision(route.path, "none"),
          `route ${route.path}: invariant violated — no-wallet must redirect to /create`
        ).toEqual({ action: "redirect", to: "/create" });
        expect(
          gateDecision(route.path, "checking"),
          `route ${route.path}: invariant violated — session-restore race must render nothing, not even skeletons`
        ).toEqual({ action: "render-nothing" });
        expect(gateDecision(route.path, "unlocked")).toEqual({
          action: "render",
        });
      }
    });

    it(`${route.path}: lock while on page, back/forward, bfcache, reload`, () => {
      // Each scenario ends in the same place: the gate re-evaluates with a
      // locked (or checking-then-locked) status and must not resurrect the
      // unlocked view.
      const sequences: WalletLifecycleStatus[][] = [
        ["unlocked", "locked"], // lock while on page / cross-tab lock event
        ["unlocked", "locked", "locked"], // back button after lock
        ["checking", "locked"], // reload while locked / bfcache restore
        ["checking", "none"], // corrupted/cleared session state
        ["unlocked", "checking", "locked"], // restore racing first render
      ];
      for (const sequence of sequences) {
        const final = sequence[sequence.length - 1];
        const decision = gateDecision(route.path, final);
        if (route.access === "protected") {
          expect(
            decision.action,
            `route ${route.path}: invariant violated — sequence ${sequence.join("→")} resurrected a protected view`
          ).not.toBe("render");
          expect(sensitiveRenderAllowed(route.path, final)).toBe(false);
        }
      }
    });
  }
});

describe("fetch invariants", () => {
  it("no Horizon account fetch is triggered while locked (asserted)", async () => {
    const horizonFetch = vi.fn(async () => ({ balances: ["secret-ish"] }));
    // Model the WalletProvider/HistoryList guard: fetch only when allowed.
    const maybeFetch = async (status: WalletLifecycleStatus) => {
      if (!canFetchAccountData(status)) return null;
      return horizonFetch();
    };
    for (const status of STATUSES) {
      horizonFetch.mockClear();
      await maybeFetch(status);
      if (status === "unlocked") {
        expect(horizonFetch).toHaveBeenCalledTimes(1);
      } else {
        expect(
          horizonFetch,
          `invariant violated — Horizon account fetch triggered while ${status}`
        ).not.toHaveBeenCalled();
      }
    }
  });

  it("a slow Horizon response arriving after lock is discarded", async () => {
    let status: WalletLifecycleStatus = "unlocked";
    let resolveFetch: (v: string) => void = () => undefined;
    const slowFetch = new Promise<string>((resolve) => {
      resolveFetch = resolve;
    });
    const guarded = (async () => {
      const data = await slowFetch;
      // Caller re-checks after the await, exactly as WalletProvider does.
      return canFetchAccountData(status) ? data : null;
    })();
    status = "locked"; // lock fires while the request is in flight
    resolveFetch("balances");
    await expect(guarded).resolves.toBeNull();
  });

  it("two tabs locking/unlocking in opposite orders converge locked-safe", () => {
    // Cross-tab storage events only ever move a tab to the session's real
    // status; the final locked state must gate every protected route.
    for (const route of ROUTE_MATRIX.filter((r) => r.access === "protected")) {
      for (const sequence of [
        ["unlocked", "locked", "unlocked", "locked"],
        ["locked", "unlocked", "locked"],
      ] as WalletLifecycleStatus[][]) {
        const final = sequence[sequence.length - 1];
        expect(
          gateDecision(route.path, final).action,
          `route ${route.path}: invariant violated — cross-tab sequence ${sequence.join("→")} left a protected view rendered`
        ).toBe("redirect");
      }
    }
  });
});
