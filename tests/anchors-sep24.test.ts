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
  anchorsForNetwork,
  validateAnchorConfig,
  AnchorError,
  PENDING_RECORD_MAX_AGE_MS,
  PENDING_STORAGE_KEY,
  Sep24Client,
  assertAllowedInteractiveUrl,
  assertAmountWithinInfo,
  dismissPendingRecord,
  findResumablePending,
  launchInteractiveUrl,
  loadPendingRecords,
  markPendingReturned,
  parseAnchorCallback,
  parseReturnParams,
  savePendingRecord,
  shouldAcceptAnchorCallback,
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
  it("contains only the maintainer-approved SDF practice test anchor", () => {
    expect(ANCHOR_ALLOWLIST).toHaveLength(1);
    const [anchor] = ANCHOR_ALLOWLIST;
    expect(anchor.homeDomain).toBe("testanchor.stellar.org");
    expect(anchor.webAuthEndpoint).toBe("https://testanchor.stellar.org/auth");
    expect(anchor.transferServerSep24).toBe("https://testanchor.stellar.org/sep24");
    expect(anchor.signingKey).toBe(
      "GCHLHDBOKG2JWMJQBTLSL5XG6NO7ESXI2TAQKZXCXWXB5WI2X6W233PR"
    );
    expect(anchor.assets).toEqual([
      {
        code: "SRT",
        issuer: "GCDNJUBQSX7AJWLJACMJ7I4BC3Z47BQUTMHEICZLE6MU4KQBRYG5JY6B",
      },
    ]);
    expect(anchor.network).toBe("testnet");
    expect(anchor.practice).toBe(true);
    expect(() => validateAnchorConfig(anchor)).not.toThrow();
  });

  it("enables the practice anchor on testnet only, never mainnet", () => {
    expect(anchorsForNetwork("testnet")).toHaveLength(1);
    expect(anchorsForNetwork("mainnet")).toEqual([]);
  });
});

describe("SEP-10 authentication", () => {
  it("validates the challenge, signs via the injected signer, and returns the JWT", async () => {
    const challenge = buildChallenge();
    const sign = vi.fn(signAsClient);
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      // Both SEP-10 fetches refuse redirects away from the allowlisted endpoint.
      expect(init?.redirect).toBe("error");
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
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://transfer.anchor.example/sep24/info");
      expect(init?.redirect).toBe("error");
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
      expect(init?.redirect).toBe("error");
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
    expect(session).toMatchObject({
      id: "tx-123",
      resumed: false,
      amount: "25.5",
      memo: "hello",
    });
    const pending = loadPendingRecords([config], storage, NOW_MS);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: "tx-123",
      anchorId: config.id,
      assetCode: "USDC",
      assetIssuer: issuerKey.publicKey(),
      direction: "deposit",
      account: ACCOUNT,
      amount: "25.5",
      memo: "hello",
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
    expect(resumed.amount).toBeUndefined();
    expect(resumed.memo).toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const pending = loadPendingRecords([config], storage, NOW_MS);
    expect(pending).toHaveLength(1);
    // "Not specified" is persisted explicitly, distinct from legacy unknown.
    expect(pending[0]).toMatchObject({ amount: null, memo: null });
  });

  it("silently resumes only when amount and memo match exactly", async () => {
    const storage = memoryStorage();
    savePendingRecord(
      {
        id: "tx-old",
        anchorId: config.id,
        anchorName: config.name,
        assetCode: "USDC",
        assetIssuer: issuerKey.publicKey(),
        direction: "deposit",
        account: ACCOUNT,
        amount: "25.5",
        memo: "hello",
        createdAt: new Date(NOW_MS).toISOString(),
        state: "pending",
        interactiveUrl: "https://transfer.anchor.example/sep24/interactive?s=old",
      },
      [config],
      storage,
      NOW_MS
    );
    let seq = 0;
    const fetchFn = vi.fn(async () => {
      seq += 1;
      return jsonResponse({
        type: "interactive_customer_info_needed",
        id: `tx-new-${seq}`,
        url: `https://transfer.anchor.example/sep24/interactive?s=new-${seq}`,
      });
    });
    const client = new Sep24Client(config, {
      fetchFn: fetchFn as unknown as typeof fetch,
      getToken: async () => "aaa.bbb.ccc",
      storage,
      now: () => NOW_MS,
    });
    const base = { direction: "deposit" as const, assetCode: "USDC", account: ACCOUNT };

    // Same amount as an exact decimal (25.50 === 25.5) and same memo: resume,
    // carrying the stored figures for the interstitial. No new session.
    const resumed = await client.start({ ...base, amount: "25.50", memo: "hello" });
    expect(resumed).toMatchObject({
      id: "tx-old",
      resumed: true,
      amount: "25.5",
      memo: "hello",
    });
    expect(fetchFn).not.toHaveBeenCalled();

    // Any difference — amount, memo (even trailing space), or omitting one
    // the stored session has — starts a new session instead of silently
    // relaunching the old one under different figures.
    await expect(
      client.start({ ...base, amount: "30", memo: "hello" })
    ).resolves.toMatchObject({ id: "tx-new-1", resumed: false, amount: "30" });
    await expect(
      client.start({ ...base, amount: "25.5", memo: "hello " })
    ).resolves.toMatchObject({ id: "tx-new-2", resumed: false, memo: "hello " });
    await expect(client.start({ ...base, memo: "hello" })).resolves.toMatchObject({
      id: "tx-new-3",
      resumed: false,
    });
    await expect(client.start({ ...base, amount: "25.5" })).resolves.toMatchObject({
      id: "tx-new-4",
      resumed: false,
    });
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it("never silently resumes a legacy record with unknown amount/memo", () => {
    const legacy: PendingAnchorRecord = {
      id: "tx-legacy",
      anchorId: config.id,
      anchorName: config.name,
      assetCode: "USDC",
      direction: "deposit",
      account: ACCOUNT,
      // No amount/memo keys: written before they were persisted.
      createdAt: new Date(NOW_MS).toISOString(),
      state: "pending",
      interactiveUrl: "https://transfer.anchor.example/sep24/interactive?s=legacy",
    };
    const base = { direction: "deposit" as const, assetCode: "USDC", account: ACCOUNT };
    expect(findResumablePending([legacy], config, base)).toBeUndefined();
    expect(
      findResumablePending([legacy], config, { ...base, amount: "1", memo: "x" })
    ).toBeUndefined();

    // Explicitly-unspecified (null) matches only an unspecified request.
    const unspecified = { ...legacy, id: "tx-none", amount: null, memo: null };
    expect(findResumablePending([unspecified], config, base)?.id).toBe("tx-none");
    expect(
      findResumablePending([unspecified], config, { ...base, amount: "1" })
    ).toBeUndefined();
    expect(
      findResumablePending([unspecified], config, { ...base, memo: "x" })
    ).toBeUndefined();
  });

  it("checks transaction status without following redirects", async () => {
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toContain("/transaction?id=tx-123");
      expect(init?.redirect).toBe("error");
      return jsonResponse({ transaction: { id: "tx-123", status: "incomplete" } });
    });
    const client = new Sep24Client(config, {
      fetchFn: fetchFn as unknown as typeof fetch,
      getToken: async () => "aaa.bbb.ccc",
      storage: memoryStorage(),
    });
    await expect(client.transactionStatus("tx-123", ACCOUNT)).resolves.toMatchObject({
      id: "tx-123",
      status: "incomplete",
    });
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
    savePendingRecord(record, [config], storage, NOW_MS);
    savePendingRecord({ ...record, status: "incomplete" }, [config], storage, NOW_MS);
    expect(loadPendingRecords([config], storage, NOW_MS)).toHaveLength(1);

    // Return deletes the stored interactive URL in the same write.
    const returned = markPendingReturned("tx-1", "completed", [config], storage, NOW_MS);
    expect(returned[0]).toMatchObject({ state: "returned", status: "completed" });
    expect(returned[0].interactiveUrl).toBeUndefined();
    expect(storage.map.get(PENDING_STORAGE_KEY)).not.toContain("interactive?s=1");

    savePendingRecord(record, [config], storage, NOW_MS);
    const inProgress = updatePendingStatus(
      "tx-1",
      "incomplete",
      [config],
      storage,
      NOW_MS
    );
    expect(inProgress[0]).toMatchObject({ state: "pending", status: "incomplete" });
    // Still pending: the URL stays so the session can be resumed.
    expect(inProgress[0].interactiveUrl).toContain("interactive?s=1");
    const terminal = updatePendingStatus("tx-1", "completed", [config], storage, NOW_MS);
    expect(terminal[0]).toMatchObject({ state: "returned", status: "completed" });
    // Terminal status deletes the stored interactive URL too.
    expect(terminal[0].interactiveUrl).toBeUndefined();
    expect(storage.map.get(PENDING_STORAGE_KEY)).not.toContain("interactive?s=1");

    expect(dismissPendingRecord("tx-1", [config], storage, NOW_MS)).toEqual([]);
    expect(loadPendingRecords([config], storage, NOW_MS)).toEqual([]);
  });

  it("scrubs interactive URLs from returned/terminal records on load, persistently", () => {
    const storage = memoryStorage();
    storage.setItem(
      PENDING_STORAGE_KEY,
      JSON.stringify([
        {
          ...record,
          id: "tx-returned",
          state: "returned",
          status: "completed",
          interactiveUrl: "https://transfer.anchor.example/sep24/interactive?s=secret1",
        },
        {
          ...record,
          id: "tx-terminal",
          state: "pending",
          status: "error",
          interactiveUrl: "https://transfer.anchor.example/sep24/interactive?s=secret2",
        },
        {
          ...record,
          id: "tx-live",
          state: "pending",
          status: "incomplete",
          interactiveUrl: "https://transfer.anchor.example/sep24/interactive?s=keepme",
        },
      ])
    );
    const loaded = loadPendingRecords([config], storage, NOW_MS);
    expect(loaded.find((r) => r.id === "tx-returned")?.interactiveUrl).toBeUndefined();
    const terminal = loaded.find((r) => r.id === "tx-terminal");
    expect(terminal).toMatchObject({ state: "returned", status: "error" });
    expect(terminal?.interactiveUrl).toBeUndefined();
    expect(loaded.find((r) => r.id === "tx-live")?.interactiveUrl).toContain("keepme");
    // The scrub is written back, not just applied in memory.
    const raw = storage.map.get(PENDING_STORAGE_KEY) ?? "";
    expect(raw).not.toContain("secret1");
    expect(raw).not.toContain("secret2");
    expect(raw).toContain("keepme");
  });

  it("expires records at the max age and prunes them from storage", () => {
    const storage = memoryStorage();
    const at = (ms: number) => new Date(ms).toISOString();
    storage.setItem(
      PENDING_STORAGE_KEY,
      JSON.stringify([
        {
          ...record,
          id: "tx-expired",
          createdAt: at(NOW_MS - PENDING_RECORD_MAX_AGE_MS),
        },
        {
          ...record,
          id: "tx-returned-old",
          state: "returned",
          createdAt: at(NOW_MS - PENDING_RECORD_MAX_AGE_MS - 1000),
        },
        {
          ...record,
          id: "tx-fresh",
          createdAt: at(NOW_MS - PENDING_RECORD_MAX_AGE_MS + 1000),
        },
      ])
    );
    const loaded = loadPendingRecords([config], storage, NOW_MS);
    expect(loaded.map((r) => r.id)).toEqual(["tx-fresh"]);
    const raw = storage.map.get(PENDING_STORAGE_KEY) ?? "";
    expect(raw).not.toContain("tx-expired");
    expect(raw).not.toContain("tx-returned-old");
    expect(raw).toContain("tx-fresh");
  });

  it("drops malformed entries and strips URLs whose origin no longer matches", () => {
    const storage = memoryStorage();
    storage.setItem(
      PENDING_STORAGE_KEY,
      JSON.stringify([
        { nope: true },
        { ...record, id: "tx-2", interactiveUrl: "https://evil.example/x" },
        record,
        record,
      ])
    );
    const loaded = loadPendingRecords([config], storage, NOW_MS);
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

  it("ignores callbacks whose tx id matches no active/pending session", () => {
    const pendingRecord: PendingAnchorRecord = {
      id: "tx-pending",
      anchorId: config.id,
      anchorName: config.name,
      assetCode: "USDC",
      direction: "deposit",
      account: ACCOUNT,
      amount: null,
      memo: null,
      createdAt: new Date(NOW_MS).toISOString(),
      state: "pending",
      interactiveUrl: "https://transfer.anchor.example/sep24/interactive?s=p",
    };
    const records: PendingAnchorRecord[] = [
      pendingRecord,
      {
        ...pendingRecord,
        id: "tx-returned",
        state: "returned",
        interactiveUrl: undefined,
      },
      { ...pendingRecord, id: "tx-other-anchor", anchorId: "other-anchor" },
    ];
    const cb = (id: string) => ({ id, status: "completed" });

    // Active session and still-pending record for this anchor: accept.
    expect(shouldAcceptAnchorCallback(cb("tx-active"), "tx-active", [], config.id)).toBe(
      true
    );
    expect(shouldAcceptAnchorCallback(cb("tx-pending"), null, records, config.id)).toBe(
      true
    );
    expect(
      shouldAcceptAnchorCallback(cb("tx-pending"), "tx-active", records, config.id)
    ).toBe(true);

    // No active session and no matching pending record: ignore, even though
    // origin/window checks already passed. Already-returned and
    // other-anchor ids are likewise not this anchor's live session.
    expect(shouldAcceptAnchorCallback(cb("tx-unknown"), null, records, config.id)).toBe(
      false
    );
    expect(shouldAcceptAnchorCallback(cb("tx-unknown"), undefined, [], config.id)).toBe(
      false
    );
    expect(shouldAcceptAnchorCallback(cb("tx-returned"), null, records, config.id)).toBe(
      false
    );
    expect(
      shouldAcceptAnchorCallback(cb("tx-other-anchor"), null, records, config.id)
    ).toBe(false);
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
