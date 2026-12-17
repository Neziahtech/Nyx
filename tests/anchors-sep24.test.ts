import {
  Account,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";

import {
  AnchorAuthError,
  authenticateWithAnchor,
  validateChallengeTx,
} from "../lib/anchors/auth";
import {
  ANCHOR_ALLOWLIST,
  AnchorError,
  Sep24Client,
  assertAllowedInteractiveUrl,
  assertAmountWithinInfo,
  dismissPendingRecord,
  launchInteractiveUrl,
  loadPendingRecords,
  markPendingReturned,
  parseAnchorCallback,
  parseReturnParams,
  savePendingRecord,
  updatePendingStatus,
  type AnchorConfig,
  type AnchorStorage,
  type PendingAnchorRecord,
} from "../lib/anchors/sep24";

/**
 * SEP-24 / SEP-10 tests (issue #57). Everything is mocked or injected:
 * fetch, signer, and storage never touch the network, a real wallet, or
 * localStorage, and the anchor fixture is a generic example domain — no
 * partner is named.
 */

const clientKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const serverKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2));
const issuerKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3));
const otherKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4));
const ACCOUNT = clientKey.publicKey();

const config: AnchorConfig = {
  id: "example-anchor",
  name: "Example Anchor",
  homeDomain: "anchor.example",
  webAuthEndpoint: "https://auth.anchor.example/auth",
  signingKey: serverKey.publicKey(),
  transferServerSep24: "https://transfer.anchor.example/sep24",
  assets: [{ code: "USDC", issuer: issuerKey.publicKey() }, { code: "XLM" }],
};

const NOW_MS = 1_800_000_000_000;
const NOW_S = Math.floor(NOW_MS / 1000);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function memoryStorage(): AnchorStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

interface ChallengeOptions {
  source?: Keypair;
  signer?: Keypair;
  homeDomain?: string;
  clientAccount?: string;
  minTime?: number;
  maxTime?: number;
  webAuthDomain?: string | null;
  extraClientDomain?: boolean;
  nonce?: string;
}

function buildChallenge(opts: ChallengeOptions = {}): string {
  const source = opts.source ?? serverKey;
  const builder = new TransactionBuilder(new Account(source.publicKey(), "-1"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.manageData({
        name: `${opts.homeDomain ?? config.homeDomain} auth`,
        value: opts.nonce ?? Buffer.alloc(48, 7).toString("base64"),
        source: opts.clientAccount ?? ACCOUNT,
      })
    )
    .setTimebounds(opts.minTime ?? NOW_S - 10, opts.maxTime ?? NOW_S + 300);
  if (opts.webAuthDomain !== null) {
    builder.addOperation(
      Operation.manageData({
        name: "web_auth_domain",
        value: opts.webAuthDomain ?? "auth.anchor.example",
        source: source.publicKey(),
      })
    );
  }
  if (opts.extraClientDomain) {
    builder.addOperation(
      Operation.manageData({
        name: "client_domain",
        value: "wallet.example",
        source: otherKey.publicKey(),
      })
    );
  }
  const tx = builder.build();
  tx.sign(opts.signer ?? source);
  return tx.toXdr();
}

const signAsClient = (xdr: string): string => {
  const tx = new Transaction(xdr, Networks.TESTNET);
  tx.sign(clientKey);
  return tx.toXdr();
};

describe("allowlist default", () => {
  it("ships empty: no anchor is configured or named by default", () => {
    expect(ANCHOR_ALLOWLIST).toEqual([]);
  });
});

describe("SEP-10 authentication", () => {
  it("validates the challenge, signs via the injected signer, and returns the JWT", async () => {
    const challenge = buildChallenge();
    const sign = vi.fn(signAsClient);
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        expect(url).toContain(`account=${ACCOUNT}`);
        expect(url).toContain("home_domain=anchor.example");
        return jsonResponse({
          transaction: challenge,
          network_passphrase: Networks.TESTNET,
        });
      }
      const body = JSON.parse(String(init.body)) as { transaction: string };
      const posted = new Transaction(body.transaction, Networks.TESTNET);
      // Server signature plus the client's, added by the signer.
      expect(posted.signatures).toHaveLength(2);
      return jsonResponse({ token: "aaa.bbb.ccc" });
    });

    const token = await authenticateWithAnchor(config, ACCOUNT, {
      fetchFn: fetchFn as unknown as typeof fetch,
      sign,
      now: () => NOW_MS,
    });
    expect(token).toBe("aaa.bbb.ccc");
    expect(sign).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["wrong home domain", { homeDomain: "evil.example" }],
    ["wrong source account", { source: otherKey }],
    ["challenge for another account", { clientAccount: otherKey.publicKey() }],
    ["expired challenge", { minTime: NOW_S - 600, maxTime: NOW_S - 10 }],
    ["wrong web_auth_domain", { webAuthDomain: "auth.evil.example" }],
    ["missing web_auth_domain", { webAuthDomain: null }],
    ["unexpected client_domain", { extraClientDomain: true }],
    ["bad server signature", { signer: otherKey }],
    ["malformed nonce", { nonce: "short" }],
  ] as Array<[string, ChallengeOptions]>)("refuses to sign: %s", async (_label, opts) => {
    const challenge = buildChallenge(opts);
    expect(() =>
      validateChallengeTx(challenge, config, ACCOUNT, { now: () => NOW_MS })
    ).toThrow(AnchorAuthError);

    const sign = vi.fn(signAsClient);
    const fetchFn = vi.fn(async () =>
      jsonResponse({ transaction: challenge, network_passphrase: Networks.TESTNET })
    );
    await expect(
      authenticateWithAnchor(config, ACCOUNT, {
        fetchFn: fetchFn as unknown as typeof fetch,
        sign,
        now: () => NOW_MS,
      })
    ).rejects.toThrow(/Nothing was signed/);
    expect(sign).not.toHaveBeenCalled();
  });

  it("refuses a challenge for a different network before signing", async () => {
    const sign = vi.fn(signAsClient);
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        transaction: buildChallenge(),
        network_passphrase: Networks.PUBLIC,
      })
    );
    await expect(
      authenticateWithAnchor(config, ACCOUNT, {
        fetchFn: fetchFn as unknown as typeof fetch,
        sign,
        now: () => NOW_MS,
      })
    ).rejects.toThrow(/different network/);
    expect(sign).not.toHaveBeenCalled();
  });

  it("surfaces anchor errors as safe text", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ error: "<script>alert(1)</script> nope" }, 400)
    );
    await expect(
      authenticateWithAnchor(config, ACCOUNT, {
        fetchFn: fetchFn as unknown as typeof fetch,
        sign: signAsClient,
        now: () => NOW_MS,
      })
    ).rejects.toThrow(/script.*nope/);
    await expect(
      authenticateWithAnchor(config, ACCOUNT, {
        fetchFn: fetchFn as unknown as typeof fetch,
        sign: signAsClient,
        now: () => NOW_MS,
      })
    ).rejects.not.toThrow(/</);
  });
});

describe("SEP-24 info and interactive start", () => {
  it("parses /info limits as exact decimal strings", async () => {
    const fetchFn = vi.fn(async (url: string) => {
      expect(url).toBe("https://transfer.anchor.example/sep24/info");
      return jsonResponse({
        deposit: {
          USDC: { enabled: true, min_amount: 1, max_amount: "1000.5", fee_fixed: 0 },
          XLM: { enabled: false },
        },
        withdraw: { USDC: { enabled: true, min_amount: "0.1" } },
      });
    });
    const client = new Sep24Client(config, {
      fetchFn: fetchFn as unknown as typeof fetch,
      storage: memoryStorage(),
    });
    const info = await client.info();
    expect(info.deposit.USDC).toMatchObject({
      enabled: true,
      minAmount: "1",
      maxAmount: "1000.5",
    });
    expect(info.deposit.XLM.enabled).toBe(false);
    expect(() => assertAmountWithinInfo("0.5", info.deposit.USDC, "USDC")).toThrow(
      /minimum/
    );
    expect(() =>
      assertAmountWithinInfo("1000.5000001", info.deposit.USDC, "USDC")
    ).toThrow(/maximum/);
    expect(() =>
      assertAmountWithinInfo("1000.5", info.deposit.USDC, "USDC")
    ).not.toThrow();
  });

  function startFetch(sessionBody: unknown, status = 200) {
    return vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(
        "https://transfer.anchor.example/sep24/transactions/deposit/interactive"
      );
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>).Authorization).toBe(
        "Bearer aaa.bbb.ccc"
      );
      const form = new URLSearchParams(String(init?.body));
      expect(form.get("asset_code")).toBe("USDC");
      expect(form.get("account")).toBe(ACCOUNT);
      expect(form.get("amount")).toBe("25.5");
      expect(form.get("memo")).toBe("hello");
      expect(form.get("memo_type")).toBe("text");
      return jsonResponse(sessionBody, status);
    });
  }

  it("starts a session, verifies the URL origin, and persists the tx id", async () => {
    const storage = memoryStorage();
    const fetchFn = startFetch({
      type: "interactive_customer_info_needed",
      id: "tx-123",
      url: "https://transfer.anchor.example/sep24/interactive?session=abc",
    });
    const client = new Sep24Client(config, {
      fetchFn: fetchFn as unknown as typeof fetch,
      getToken: async () => "aaa.bbb.ccc",
      storage,
      now: () => NOW_MS,
    });
    const session = await client.start({
      direction: "deposit",
      assetCode: "USDC",
      account: ACCOUNT,
      amount: "25.5",
      memo: "hello",
    });
    expect(session).toMatchObject({ id: "tx-123", resumed: false });
    const pending = loadPendingRecords([config], storage);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: "tx-123",
      anchorId: config.id,
      assetCode: "USDC",
      assetIssuer: issuerKey.publicKey(),
      direction: "deposit",
      account: ACCOUNT,
      state: "pending",
    });
  });

  it("rejects an interactive URL on a non-allowlisted origin", async () => {
    const fetchFn = startFetch({
      type: "interactive_customer_info_needed",
      id: "tx-evil",
      url: "https://evil.example/phish",
    });
    const client = new Sep24Client(config, {
      fetchFn: fetchFn as unknown as typeof fetch,
      getToken: async () => "aaa.bbb.ccc",
      storage: memoryStorage(),
    });
    await expect(
      client.start({
        direction: "deposit",
        assetCode: "USDC",
        account: ACCOUNT,
        amount: "25.5",
        memo: "hello",
      })
    ).rejects.toThrow(AnchorError);
    expect(() =>
      assertAllowedInteractiveUrl(config, "http://transfer.anchor.example/x")
    ).toThrow(/not allowlisted/);
    expect(() =>
      assertAllowedInteractiveUrl(
        config,
        "https://transfer.anchor.example@evil.example/x"
      )
    ).toThrow(AnchorError);
  });

  it("shows anchor error fields as safe text", async () => {
    const fetchFn = startFetch(
      { error: "interactive_customer_info_needed: <b>verify</b> first" },
      400
    );
    const client = new Sep24Client(config, {
      fetchFn: fetchFn as unknown as typeof fetch,
      getToken: async () => "aaa.bbb.ccc",
      storage: memoryStorage(),
    });
    const attempt = client.start({
      direction: "deposit",
      assetCode: "USDC",
      account: ACCOUNT,
      amount: "25.5",
      memo: "hello",
    });
    await expect(attempt).rejects.toThrow(/verify/);
    await expect(
      new Sep24Client(config, {
        fetchFn: startFetch(
          { error: "<img src=x onerror=alert(1)>" },
          400
        ) as unknown as typeof fetch,
        getToken: async () => "aaa.bbb.ccc",
        storage: memoryStorage(),
      }).start({
        direction: "deposit",
        assetCode: "USDC",
        account: ACCOUNT,
        amount: "25.5",
        memo: "hello",
      })
    ).rejects.not.toThrow(/</);
  });

  it("validates amount, memo, and allowlisted asset before any fetch", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({}));
    const client = new Sep24Client(config, {
      fetchFn: fetchFn as unknown as typeof fetch,
      getToken: async () => "aaa.bbb.ccc",
      storage: memoryStorage(),
    });
    const base = { direction: "deposit" as const, assetCode: "USDC", account: ACCOUNT };
    expect(() => client.start({ ...base, amount: "1.12345678" })).toThrow(/7 decimal/);
    expect(() => client.start({ ...base, amount: "0" })).toThrow(/positive/);
    expect(() => client.start({ ...base, memo: "x".repeat(29) })).toThrow(/28 bytes/);
    expect(() => client.start({ ...base, assetCode: "DOGE" })).toThrow(/not allowlisted/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("double-submit creates one session; a later start resumes it", async () => {
    const storage = memoryStorage();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchFn = vi.fn(async () => {
      await gate;
      return jsonResponse({
        type: "interactive_customer_info_needed",
        id: "tx-once",
        url: "https://transfer.anchor.example/sep24/interactive?session=once",
      });
    });
    const client = new Sep24Client(config, {
      fetchFn: fetchFn as unknown as typeof fetch,
      getToken: async () => "aaa.bbb.ccc",
      storage,
      now: () => NOW_MS,
    });
    const req = {
      direction: "withdraw" as const,
      assetCode: "USDC",
      account: ACCOUNT,
    };
    const first = client.start(req);
    const second = client.start(req);
    expect(second).toBe(first);
    release();
    await expect(first).resolves.toMatchObject({ id: "tx-once", resumed: false });
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Abandoned pending session: starting again resumes, never duplicates.
    const resumed = await client.start(req);
    expect(resumed).toMatchObject({ id: "tx-once", resumed: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(loadPendingRecords([config], storage)).toHaveLength(1);
  });
});

describe("pending persistence", () => {
  const record: PendingAnchorRecord = {
    id: "tx-1",
    anchorId: config.id,
    anchorName: config.name,
    assetCode: "USDC",
    assetIssuer: issuerKey.publicKey(),
    direction: "deposit",
    account: ACCOUNT,
    createdAt: new Date(NOW_MS).toISOString(),
    state: "pending",
    interactiveUrl: "https://transfer.anchor.example/sep24/interactive?s=1",
  };

  it("dedupes by id, survives reload, marks returned, and dismisses", () => {
    const storage = memoryStorage();
    savePendingRecord(record, [config], storage);
    savePendingRecord({ ...record, status: "incomplete" }, [config], storage);
    expect(loadPendingRecords([config], storage)).toHaveLength(1);

    const returned = markPendingReturned("tx-1", "completed", [config], storage);
    expect(returned[0]).toMatchObject({ state: "returned", status: "completed" });

    savePendingRecord(record, [config], storage);
    const inProgress = updatePendingStatus("tx-1", "incomplete", [config], storage);
    expect(inProgress[0]).toMatchObject({ state: "pending", status: "incomplete" });
    const terminal = updatePendingStatus("tx-1", "completed", [config], storage);
    expect(terminal[0]).toMatchObject({ state: "returned", status: "completed" });

    expect(dismissPendingRecord("tx-1", [config], storage)).toEqual([]);
    expect(loadPendingRecords([config], storage)).toEqual([]);
  });

  it("drops malformed entries and strips URLs whose origin no longer matches", () => {
    const storage = memoryStorage();
    storage.setItem(
      "nyx:anchors:sep24:pending:v1",
      JSON.stringify([
        { nope: true },
        { ...record, id: "tx-2", interactiveUrl: "https://evil.example/x" },
        record,
        record,
      ])
    );
    const loaded = loadPendingRecords([config], storage);
    expect(loaded.map((r) => r.id).sort()).toEqual(["tx-1", "tx-2"]);
    expect(loaded.find((r) => r.id === "tx-2")?.interactiveUrl).toBeUndefined();
    expect(loaded.find((r) => r.id === "tx-1")?.interactiveUrl).toContain(
      "transfer.anchor.example"
    );
  });
});

describe("callback handling", () => {
  const popup = { closed: false } as unknown as Window;

  it("accepts only the expected origin and exact popup window", () => {
    const data = { transaction: { id: "tx-9", status: "completed" } };
    expect(
      parseAnchorCallback(
        { origin: "https://transfer.anchor.example", source: popup, data },
        config,
        popup
      )
    ).toEqual({ id: "tx-9", status: "completed" });

    // Forged origin, wrong window, and no-window cases are all ignored.
    expect(
      parseAnchorCallback(
        { origin: "https://evil.example", source: popup, data },
        config,
        popup
      )
    ).toBeNull();
    expect(
      parseAnchorCallback(
        {
          origin: "https://transfer.anchor.example",
          source: { closed: false },
          data,
        },
        config,
        popup
      )
    ).toBeNull();
    expect(
      parseAnchorCallback(
        { origin: "https://transfer.anchor.example", source: popup, data },
        config,
        null
      )
    ).toBeNull();
    expect(
      parseAnchorCallback(
        {
          origin: "https://transfer.anchor.example",
          source: popup,
          data: { transaction: { id: "<script>" } },
        },
        config,
        popup
      )
    ).toBeNull();
  });

  it("parses same-tab return params", () => {
    expect(parseReturnParams("?anchor_tx_id=tx-9&status=completed")).toEqual({
      id: "tx-9",
      status: "completed",
    });
    expect(parseReturnParams("?anchor_tx_id=%3Cscript%3E")).toBeNull();
    expect(parseReturnParams("")).toBeNull();
  });
});

describe("launching", () => {
  const url = "https://transfer.anchor.example/sep24/interactive?s=1";

  it("opens a popup when allowed", () => {
    const popup = { closed: false, focus: vi.fn() } as unknown as Window;
    const navigate = vi.fn();
    const result = launchInteractiveUrl(config, url, {
      openWindow: () => popup,
      navigate,
    });
    expect(result).toEqual({ mode: "popup", window: popup });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("falls back to same-tab redirect when the popup is blocked", () => {
    const navigate = vi.fn();
    const result = launchInteractiveUrl(config, url, {
      openWindow: () => null,
      navigate,
    });
    expect(result).toEqual({ mode: "redirect" });
    expect(navigate).toHaveBeenCalledWith(url);
  });

  it("never opens a non-allowlisted URL", () => {
    const openWindow = vi.fn(() => null);
    expect(() =>
      launchInteractiveUrl(config, "https://evil.example/x", { openWindow })
    ).toThrow(AnchorError);
    expect(openWindow).not.toHaveBeenCalled();
  });
});
