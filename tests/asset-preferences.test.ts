import { describe, expect, it } from "vitest";

import {
  applyHideZero,
  assetKeyOf,
  createAssetPreferenceStore,
  orderBalances,
  parseStoredPreferences,
  type PreferenceBackend,
} from "../lib/assets/preferences";

const ISSUER_A = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const ISSUER_B = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const ACCOUNT_1 = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ";
const ACCOUNT_2 = ISSUER_B;

const xlm = { assetCode: "native", total: "100" };
const usdc = { assetCode: "USDC", assetIssuer: ISSUER_A, total: "5" };
const usdcCopycat = { assetCode: "USDC", assetIssuer: ISSUER_B, total: "1" };
const eurc = { assetCode: "EURC", assetIssuer: ISSUER_A, total: "0" };
const zed = { assetCode: "ZED", assetIssuer: ISSUER_A, total: "0.0000000" };

function memoryBackend(): PreferenceBackend & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
  };
}

const ctx = { network: "testnet", publicKey: ACCOUNT_1 };

describe("orderBalances", () => {
  it("puts XLM first, then issued assets by code then issuer", () => {
    const out = orderBalances([zed, usdcCopycat, usdc, xlm, eurc], []);
    expect(out.map(assetKeyOf)).toEqual([
      "native",
      `EURC:${ISSUER_A}`,
      `USDC:${ISSUER_B}`, // same code: issuer breaks the tie (GAAA… < GBBD…)
      `USDC:${ISSUER_A}`,
      `ZED:${ISSUER_A}`,
    ]);
  });

  it("puts pinned assets first in pin order, before XLM", () => {
    const out = orderBalances(
      [xlm, eurc, usdc, zed],
      [`ZED:${ISSUER_A}`, `USDC:${ISSUER_A}`]
    );
    expect(out.map((b) => b.assetCode)).toEqual(["ZED", "USDC", "native", "EURC"]);
  });

  it("can pin XLM and keeps it in its pin position", () => {
    const out = orderBalances([xlm, eurc, usdc], [`USDC:${ISSUER_A}`, "native"]);
    expect(out.map((b) => b.assetCode)).toEqual(["USDC", "native", "EURC"]);
  });

  it("ignores stale pins for assets no longer held", () => {
    const out = orderBalances([xlm, usdc], [`GONE:${ISSUER_A}`, `USDC:${ISSUER_A}`]);
    expect(out.map((b) => b.assetCode)).toEqual(["USDC", "native"]);
  });

  it("does not pin a copycat with the same code but another issuer", () => {
    const out = orderBalances([xlm, usdcCopycat, usdc], [`USDC:${ISSUER_A}`]);
    expect(out.map(assetKeyOf)).toEqual([
      `USDC:${ISSUER_A}`,
      "native",
      `USDC:${ISSUER_B}`,
    ]);
  });

  it("is deterministic regardless of input order and does not mutate input", () => {
    const input = [zed, xlm, usdc, eurc];
    const copy = [...input];
    const a = orderBalances(input, []);
    const b = orderBalances([...input].reverse(), []);
    expect(a.map(assetKeyOf)).toEqual(b.map(assetKeyOf));
    expect(input).toEqual(copy);
  });
});

describe("applyHideZero", () => {
  it("returns everything when off", () => {
    const r = applyHideZero([xlm, eurc], { pinned: [], hideZero: false });
    expect(r.visible).toHaveLength(2);
    expect(r.hiddenCount).toBe(0);
  });

  it("hides zero balances (including 0.0000000) and reports the count", () => {
    const r = applyHideZero([xlm, usdc, eurc, zed], { pinned: [], hideZero: true });
    expect(r.visible.map((b) => b.assetCode)).toEqual(["native", "USDC"]);
    expect(r.hiddenCount).toBe(2);
  });

  it("never hides XLM, even at zero, or a pinned asset", () => {
    const r = applyHideZero([{ ...xlm, total: "0" }, eurc, zed], {
      pinned: [`EURC:${ISSUER_A}`],
      hideZero: true,
    });
    expect(r.visible.map((b) => b.assetCode)).toEqual(["native", "EURC"]);
    expect(r.hiddenCount).toBe(1);
  });
});

describe("parseStoredPreferences", () => {
  const defaults = { pinned: [], hideZero: false };

  it("falls back to defaults for missing, corrupt, or wrong-version data", () => {
    expect(parseStoredPreferences(null)).toEqual(defaults);
    expect(parseStoredPreferences("{not json")).toEqual(defaults);
    expect(parseStoredPreferences("null")).toEqual(defaults);
    expect(parseStoredPreferences("[]")).toEqual(defaults);
    expect(
      parseStoredPreferences(JSON.stringify({ version: 2, pinned: [], hideZero: true }))
    ).toEqual(defaults);
    expect(
      parseStoredPreferences(JSON.stringify({ version: 1, pinned: "x", hideZero: true }))
    ).toEqual(defaults);
    expect(
      parseStoredPreferences(JSON.stringify({ version: 1, pinned: [], hideZero: "yes" }))
    ).toEqual(defaults);
  });

  it("drops malformed, duplicate, and code-only pins but keeps valid ones", () => {
    const raw = JSON.stringify({
      version: 1,
      hideZero: true,
      pinned: [
        `USDC:${ISSUER_A}`,
        `USDC:${ISSUER_A}`,
        "USDC",
        "USDC:notanissuer",
        42,
        "native",
      ],
    });
    expect(parseStoredPreferences(raw)).toEqual({
      pinned: [`USDC:${ISSUER_A}`, "native"],
      hideZero: true,
    });
  });
});

describe("asset preference store", () => {
  it("persists pins and hide-zero across a reload (new store, same backend)", () => {
    const backend = memoryBackend();
    const first = createAssetPreferenceStore(backend);
    first.togglePin(ctx, `USDC:${ISSUER_A}`);
    first.setHideZero(ctx, true);

    const reloaded = createAssetPreferenceStore(backend);
    expect(reloaded.get(ctx)).toEqual({ pinned: [`USDC:${ISSUER_A}`], hideZero: true });
  });

  it("toggling a pin twice unpins and keeps pin order", () => {
    const store = createAssetPreferenceStore(memoryBackend());
    store.togglePin(ctx, `ZED:${ISSUER_A}`);
    store.togglePin(ctx, `USDC:${ISSUER_A}`);
    expect(store.get(ctx).pinned).toEqual([`ZED:${ISSUER_A}`, `USDC:${ISSUER_A}`]);
    store.togglePin(ctx, `ZED:${ISSUER_A}`);
    expect(store.get(ctx).pinned).toEqual([`USDC:${ISSUER_A}`]);
  });

  it("rejects pins that are not a native or CODE:ISSUER key", () => {
    const store = createAssetPreferenceStore(memoryBackend());
    store.togglePin(ctx, "USDC");
    store.togglePin(ctx, "../../secret");
    expect(store.get(ctx).pinned).toEqual([]);
  });

  it("scopes by account and network so pins never leak across contexts", () => {
    const backend = memoryBackend();
    const store = createAssetPreferenceStore(backend);
    store.togglePin(ctx, `USDC:${ISSUER_A}`);
    store.setHideZero(ctx, true);

    expect(store.get({ network: "testnet", publicKey: ACCOUNT_2 })).toEqual({
      pinned: [],
      hideZero: false,
    });
    expect(store.get({ network: "mainnet", publicKey: ACCOUNT_1 })).toEqual({
      pinned: [],
      hideZero: false,
    });
    expect(store.get(ctx).pinned).toHaveLength(1);
  });

  it("recovers from corrupted stored data without throwing", () => {
    const backend = memoryBackend();
    backend.data.set(`nyx.assetprefs.v1:testnet:${ACCOUNT_1}`, "{{{garbage");
    const store = createAssetPreferenceStore(backend);
    expect(store.get(ctx)).toEqual({ pinned: [], hideZero: false });
    store.setHideZero(ctx, true); // overwrites the bad value
    expect(createAssetPreferenceStore(backend).get(ctx).hideZero).toBe(true);
  });

  it("degrades to session-only when storage throws (quota/private mode)", () => {
    const blocked: PreferenceBackend = {
      getItem() {
        throw new Error("SecurityError");
      },
      setItem() {
        throw new Error("QuotaExceededError");
      },
    };
    const store = createAssetPreferenceStore(blocked);
    expect(store.get(ctx)).toEqual({ pinned: [], hideZero: false });
    store.togglePin(ctx, `USDC:${ISSUER_A}`);
    expect(store.get(ctx).pinned).toEqual([`USDC:${ISSUER_A}`]);
  });

  it("works with no backend at all (SSR)", () => {
    const store = createAssetPreferenceStore(null);
    store.setHideZero(ctx, true);
    expect(store.get(ctx).hideZero).toBe(true);
  });

  it("returns a stable reference until a write, and notifies subscribers", () => {
    const store = createAssetPreferenceStore(memoryBackend());
    const before = store.get(ctx);
    expect(store.get(ctx)).toBe(before);
    let calls = 0;
    const off = store.subscribe(() => calls++);
    store.setHideZero(ctx, true);
    expect(calls).toBe(1);
    expect(store.get(ctx)).not.toBe(before);
    off();
    store.setHideZero(ctx, false);
    expect(calls).toBe(1);
  });

  it("never writes secret-shaped data", () => {
    const backend = memoryBackend();
    const store = createAssetPreferenceStore(backend);
    store.togglePin(ctx, `USDC:${ISSUER_A}`);
    store.setHideZero(ctx, true);
    for (const value of backend.data.values()) {
      expect(value).not.toMatch(/\bS[A-Z2-7]{55}\b/);
    }
  });
});
