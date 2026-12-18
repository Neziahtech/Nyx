import { describe, expect, it, vi } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";

vi.mock("../lib/stellar/client", () => ({
  horizon: {
    accounts: () => ({ accountId: () => ({ call: vi.fn() }) }),
  },
  withTimeout: (promise: Promise<unknown>) => promise,
  MIN_REFRESH_INTERVAL_MS: 10_000,
  HORIZON_TIMEOUT_MS: 15_000,
}));

import {
  accountSummaryFilename,
  buildAccountSummary,
  serializeAccountSummary,
  type AccountSummaryInput,
} from "../lib/account-summary";

const PUBLIC_KEY = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));
const ISSUER = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(2));
const OTHER_ISSUER = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(3));
const SECRET = StrKey.encodeEd25519SecretSeed(new Uint8Array(32).fill(9));

const base: AccountSummaryInput = {
  network: "testnet",
  publicKey: PUBLIC_KEY,
  label: "  main wallet  ",
  funded: true,
  balances: [
    { assetCode: "native", total: "100.1234567" },
    {
      assetCode: "USDC",
      assetIssuer: ISSUER,
      total: "0.0000001",
      limit: "922337203685.4775807",
    },
    { assetCode: "USDC", assetIssuer: OTHER_ISSUER, total: "5", limit: "10" },
  ],
  reserve: {
    baseReserveXlm: "1",
    perEntryReserveXlm: "0.5",
    subentryCount: 2,
    totalReserved: "2.0000000",
  },
  balancesAsOf: "2026-12-17T16:00:00.000Z",
  exportedAt: "2026-12-17T16:05:00.000Z",
  buildCommit: "abc1234",
};

describe("buildAccountSummary", () => {
  it("builds a versioned document with exact decimal strings", () => {
    const summary = buildAccountSummary(base);
    expect(summary.schemaVersion).toBe(1);
    expect(summary.label).toBe("main wallet");
    expect(summary.balances[0]).toEqual({
      code: "XLM",
      issuer: null,
      total: "100.1234567",
      spendable: "98.1234567",
      reserve: "2.0000000",
    });
    expect(summary.balances[1].total).toBe("0.0000001");
    expect(summary.trustlines).toHaveLength(2);
    expect(summary.trustlines.map((t) => t.issuer)).toEqual([ISSUER, OTHER_ISSUER]);
    expect(summary.balancesAsOf).toBe("2026-12-17T16:00:00.000Z");
    expect(JSON.parse(serializeAccountSummary(summary))).toEqual(summary);
  });

  it("never copies hostile extra fields into the output", () => {
    const hostile = {
      ...base,
      secretKey: SECRET,
      password: "hunter2",
      keystore: { ciphertext: "abc", salt: "def" },
      session: { seed: SECRET },
      balances: base.balances.map((b) => ({ ...b, secret: SECRET })),
    } as unknown as AccountSummaryInput;
    const json = serializeAccountSummary(buildAccountSummary(hostile));
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain("hunter2");
    expect(json).not.toMatch(/secret|password|keystore|ciphertext|seed/i);
  });

  it("exports an honest empty state for an unfunded account", () => {
    const summary = buildAccountSummary({
      ...base,
      funded: false,
      balances: base.balances,
      balancesAsOf: null,
    });
    expect(summary.funded).toBe(false);
    expect(summary.balances).toEqual([]);
    expect(summary.trustlines).toEqual([]);
    expect(summary.reserve).toBeNull();
    expect(summary.balancesAsOf).toBeNull();
  });

  it("handles many trustlines and same code from different issuers", () => {
    const balances = [
      { assetCode: "native", total: "10" },
      ...Array.from({ length: 60 }, (_, i) => ({
        assetCode: "TOK",
        assetIssuer: StrKey.encodeEd25519PublicKey(
          new Uint8Array(32).fill((i % 250) + 1)
        ),
        total: "1.0000000",
        limit: "100",
      })),
    ];
    const summary = buildAccountSummary({ ...base, balances });
    expect(summary.trustlines).toHaveLength(60);
  });

  it("refuses invalid amounts instead of rounding or fabricating", () => {
    expect(() =>
      buildAccountSummary({
        ...base,
        balances: [{ assetCode: "native", total: "1.12345678" }],
      })
    ).toThrow(/exact decimal/);
    expect(() => buildAccountSummary({ ...base, publicKey: SECRET })).toThrow(
      /public key/
    );
  });

  it("omits a local build commit and names the file safely", () => {
    expect(buildAccountSummary({ ...base, buildCommit: "local" }).buildCommit).toBeNull();
    const name = accountSummaryFilename("testnet", PUBLIC_KEY);
    expect(name).toContain("testnet");
    expect(name).not.toContain(PUBLIC_KEY);
    expect(name).not.toContain(SECRET);
    expect(name.endsWith(".json")).toBe(true);
  });
});
