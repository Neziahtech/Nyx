// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AnchorFlow } from "../components/AnchorFlow";
import {
  anchorCapabilities,
  anchorDirectory,
  anchorFlowEnabled,
  anchorProtocols,
  checkAnchorPreconditions,
  findPendingMatch,
  isAnchorFlowFlagEnabled,
  nextAnnouncement,
  pendingBelongsToAccount,
  ANCHOR_FLOW_MIN_FEE_XLM,
} from "../lib/anchors/registry";
import { getIndicativeQuote, isQuoteExpired } from "../lib/anchors/sep38";
import { Sep6Client } from "../lib/anchors/sep6";
import {
  AnchorError,
  isTerminalAnchorStatus,
  loadPendingRecords,
  savePendingRecord,
  type AnchorConfig,
  type AnchorStorage,
  type PendingAnchorRecord,
} from "../lib/anchors/sep24";

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const hoisted = vi.hoisted(() => ({
  wallet: {
    publicKey: null as string | null,
    balances: [] as Array<{ assetCode: string; assetIssuer?: string; total: string }>,
    reserve: null as {
      baseReserveXlm: string;
      perEntryReserveXlm: string;
      subentryCount: number;
      totalReserved: string;
    } | null,
    notFunded: false,
    status: "ready" as "loading" | "ready" | "error",
    walletStatus: "unlocked" as string,
  },
  refresh: vi.fn(),
  friendlyError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

vi.mock("../components/WalletProvider", () => ({
  useWallet: () => ({
    ...hoisted.wallet,
    friendlyError: hoisted.friendlyError,
    refresh: hoisted.refresh,
  }),
}));

const clientKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11));
const serverKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 12));
const issuerKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 13));
const otherKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 14));
const ACCOUNT = clientKey.publicKey();
const OTHER = otherKey.publicKey();
const ISSUER = issuerKey.publicKey();
const NOW_MS = 1_800_000_000_000;

function exampleAnchor(overrides: Partial<AnchorConfig> = {}): AnchorConfig {
  return {
    id: "example-anchor",
    name: "Example Anchor",
    homeDomain: "anchor.example",
    webAuthEndpoint: "https://auth.anchor.example/auth",
    signingKey: serverKey.publicKey(),
    transferServerSep24: "https://transfer.anchor.example/sep24",
    sep6TransferServer: "https://transfer.anchor.example/sep6",
    quoteServer: "https://quote.anchor.example/sep38",
    assets: [{ code: "USDC", issuer: ISSUER }, { code: "XLM" }],
    ...overrides,
  };
}

const ANCHOR = exampleAnchor();

function memoryStorage(): AnchorStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function buttons(): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll("button"));
}

function buttonByText(text: string): HTMLButtonElement {
  const button = buttons().find((el) => el.textContent?.trim() === text);
  if (!button) {
    throw new Error(
      `button not found: ${text}; have: ${buttons()
        .map((b) => b.textContent?.trim())
        .join(" | ")}`
    );
  }
  return button;
}

function maybeButton(text: string): HTMLButtonElement | undefined {
  return buttons().find((el) => el.textContent?.trim() === text);
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
    await flush();
  });
}

async function setInput(id: string, value: string) {
  const el = container.querySelector(`#${id}`) as HTMLInputElement;
  if (!el) throw new Error(`input not found: ${id}`);
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
  });
}

interface FetchPlan {
  info?: unknown;
  quote?: unknown;
  startError?: string;
  startId?: string;
  status?: string;
  finalStatus?: string;
  failStartOnce?: boolean;
}

function makeFetch(plan: FetchPlan = {}) {
  let startCalls = 0;
  const calls: string[] = [];
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
    if (url.endsWith("/sep24/info")) {
      return jsonResponse(
        plan.info ?? {
          deposit: { USDC: { enabled: true, min_amount: "1", max_amount: "1000" } },
          withdraw: { USDC: { enabled: true, min_amount: "1" } },
        }
      );
    }
    if (url.endsWith("/quote")) {
      return jsonResponse(
        plan.quote ?? {
          id: "q-1",
          price: "1.00",
          sell_amount: "10.00",
          buy_amount: "10.00",
          expires_at: new Date(NOW_MS + 60_000).toISOString(),
        }
      );
    }
    if (url.endsWith("/transactions/deposit/interactive")) {
      startCalls += 1;
      if (plan.failStartOnce && startCalls === 1) {
        return jsonResponse({ error: "Anchor is temporarily down." }, 503);
      }
      if (plan.startError) return jsonResponse({ error: plan.startError }, 400);
      return jsonResponse({
        type: "interactive_customer_info_needed",
        id: plan.startId ?? "tx-1",
        url: "https://transfer.anchor.example/sep24/interactive?session=1",
      });
    }
    if (url.endsWith("/transactions/deposit") && method === "POST") {
      return jsonResponse({
        id: plan.startId ?? "api-1",
        status: plan.status ?? "pending_user_transfer_start",
      });
    }
    if (url.includes("/transaction?id=")) {
      return jsonResponse({
        transaction: {
          id: plan.startId ?? "api-1",
          status: plan.finalStatus ?? "completed",
        },
      });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  return { fetchFn: fetchFn as unknown as typeof fetch, calls, fetchMock: fetchFn };
}

function baseDeps(fetchFn: typeof fetch, storage: AnchorStorage) {
  return {
    fetchFn,
    storage,
    getToken: async () => "aaa.bbb.ccc",
    now: () => NOW_MS,
  };
}

beforeEach(() => {
  hoisted.wallet = {
    publicKey: ACCOUNT,
    balances: [
      { assetCode: "native", total: "100" },
      { assetCode: "USDC", assetIssuer: ISSUER, total: "5" },
    ],
    reserve: {
      baseReserveXlm: "1",
      perEntryReserveXlm: "0.5",
      subentryCount: 1,
      totalReserved: "1.5000000",
    },
    notFunded: false,
    status: "ready",
    walletStatus: "unlocked",
  };
  hoisted.refresh.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});

async function renderFlow(
  props: {
    anchors?: readonly AnchorConfig[];
    deps?: ReturnType<typeof baseDeps>;
    launchDeps?: {
      openWindow?: (url: string) => Window | null;
      navigate?: (url: string) => void;
    };
  } = {}
) {
  const storage = memoryStorage();
  const { fetchFn } = makeFetch();
  const deps = props.deps ?? baseDeps(fetchFn, storage);
  await act(async () => {
    root.render(
      <AnchorFlow
        anchors={props.anchors ?? [ANCHOR]}
        deps={deps}
        launchDeps={props.launchDeps ?? { openWindow: () => null, navigate: vi.fn() }}
      />
    );
    await flush();
  });
  return { storage };
}

describe("anchor registry helpers", () => {
  it("derives neutral capabilities from config, with no partner names", () => {
    expect(anchorCapabilities(ANCHOR)).toEqual({ sep24: true, sep6: true, sep38: true });
    expect(
      anchorCapabilities(
        exampleAnchor({ sep6TransferServer: undefined, quoteServer: undefined })
      )
    ).toEqual({ sep24: true, sep6: false, sep38: false });
    expect(anchorProtocols(ANCHOR)).toEqual(["sep24", "sep6"]);
    const dir = anchorDirectory("testnet", [ANCHOR]);
    expect(dir).toHaveLength(1);
    expect(dir[0].summary).toContain("SEP-24");
    expect(dir[0].summary).toContain("SEP-6");
    expect(dir[0].summary).toContain("USDC");
    expect(anchorDirectory("mainnet", [ANCHOR])).toHaveLength(1);
    const testnetOnly = exampleAnchor({ network: "testnet" });
    expect(anchorDirectory("mainnet", [testnetOnly])).toEqual([]);
  });

  it("handles the feature flag with a testnet-safe default", () => {
    expect(isAnchorFlowFlagEnabled(undefined)).toBe(true);
    expect(isAnchorFlowFlagEnabled("on")).toBe(true);
    expect(isAnchorFlowFlagEnabled("off")).toBe(false);
    expect(isAnchorFlowFlagEnabled("false")).toBe(false);
    expect(anchorFlowEnabled()).toBe(true);
  });

  it("finds a duplicate pending start per anchor + asset + direction + account", () => {
    const record: PendingAnchorRecord = {
      id: "tx-p",
      anchorId: ANCHOR.id,
      anchorName: ANCHOR.name,
      assetCode: "USDC",
      direction: "deposit",
      account: ACCOUNT,
      createdAt: new Date(NOW_MS).toISOString(),
      state: "pending",
    };
    const base = {
      anchorId: ANCHOR.id,
      assetCode: "USDC",
      direction: "deposit" as const,
      account: ACCOUNT,
    };
    expect(findPendingMatch([record], base)?.id).toBe("tx-p");
    expect(
      findPendingMatch([record], { ...base, direction: "withdraw" })
    ).toBeUndefined();
    expect(findPendingMatch([record], { ...base, assetCode: "XLM" })).toBeUndefined();
    expect(findPendingMatch([record], { ...base, account: OTHER })).toBeUndefined();
    expect(findPendingMatch([{ ...record, state: "returned" }], base)).toBeUndefined();
    expect(pendingBelongsToAccount(record, ACCOUNT)).toBe(true);
    expect(pendingBelongsToAccount(record, OTHER)).toBe(false);
  });

  it("explains trustline and reserve blockers before authentication", () => {
    const reserve = {
      baseReserveXlm: "1",
      perEntryReserveXlm: "0.5",
      subentryCount: 0,
      totalReserved: "1.0000000",
    };
    const missing = checkAnchorPreconditions({
      asset: { code: "USDC", issuer: ISSUER },
      direction: "deposit",
      balances: [{ assetCode: "native", total: "100" }],
      reserve,
      notFunded: false,
      accountReady: true,
    });
    expect(missing.map((i) => i.code)).toEqual(["trustline-missing"]);
    expect(missing[0].action).toBe("trustlines");
    expect(missing[0].message).toContain("USDC");

    const lowReserve = checkAnchorPreconditions({
      asset: { code: "XLM" },
      direction: "withdraw",
      balances: [{ assetCode: "native", total: "1.005" }],
      reserve,
      notFunded: false,
      accountReady: true,
    });
    expect(lowReserve.map((i) => i.code)).toEqual(["reserve-low"]);
    expect(lowReserve[0].action).toBe("receive");
    expect(lowReserve[0].message).toContain(ANCHOR_FLOW_MIN_FEE_XLM);

    const unfunded = checkAnchorPreconditions({
      asset: { code: "XLM" },
      direction: "deposit",
      balances: [],
      reserve: null,
      notFunded: true,
      accountReady: true,
    });
    expect(unfunded.map((i) => i.code)).toEqual(["unfunded"]);

    // Not ready yet: no blockers are claimed before data loads.
    expect(
      checkAnchorPreconditions({
        asset: { code: "USDC", issuer: ISSUER },
        direction: "deposit",
        balances: [],
        reserve: null,
        notFunded: true,
        accountReady: false,
      })
    ).toEqual([]);
  });

  it("throttles repeated announcements but never drops a stage change", () => {
    let state = { text: "", lastAt: 0 };
    const first = nextAnnouncement(state, "Step 1", 1000, true);
    expect(first).toMatchObject({ text: "Step 1", changed: true, lastAt: 1000 });
    state = { text: first.text, lastAt: first.lastAt };
    // Repeated poll result within the window is dropped.
    const dropped = nextAnnouncement(state, "pending", 2000, false, 5000);
    expect(dropped.changed).toBe(false);
    // Forced stage change always announces.
    const forced = nextAnnouncement(state, "Step 2", 2000, true, 5000);
    expect(forced).toMatchObject({ text: "Step 2", changed: true });
    state = { text: forced.text, lastAt: forced.lastAt };
    // Same text again is never announced.
    expect(nextAnnouncement(state, "Step 2", 10_000, true, 5000).changed).toBe(false);
    // After the window, the pending status is announced.
    const later = nextAnnouncement(state, "completed", 7000, false, 5000);
    expect(later).toMatchObject({ text: "completed", changed: true });
  });

  it("classifies anchor transaction statuses", () => {
    expect(isTerminalAnchorStatus("completed")).toBe(true);
    expect(isTerminalAnchorStatus("error")).toBe(true);
    expect(isTerminalAnchorStatus("pending_user_transfer_start")).toBe(false);
    expect(isTerminalAnchorStatus(undefined)).toBe(false);
  });
});

describe("SEP-38 indicative quotes", () => {
  it("requests an indicative quote from the allowlisted quote server only", async () => {
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://quote.anchor.example/sep38/quote");
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      expect(body.buy_asset).toBe(`stellar:USDC:${ISSUER}`);
      expect(body.sell_asset).toBe("iso4217:USD");
      expect(body.buy_amount).toBe("10");
      return jsonResponse({
        id: "q-1",
        price: "1.00",
        sell_amount: "10.00",
        buy_amount: "10.00",
        expires_at: new Date(NOW_MS + 60_000).toISOString(),
      });
    });
    const quote = await getIndicativeQuote(
      ANCHOR,
      { direction: "deposit", asset: { code: "USDC", issuer: ISSUER }, amount: "10" },
      { fetchFn: fetchFn as unknown as typeof fetch, now: () => NOW_MS }
    );
    expect(quote).toMatchObject({
      id: "q-1",
      price: "1.00",
      sellAmount: "10.00",
      buyAmount: "10.00",
    });
    expect(isQuoteExpired(quote, NOW_MS)).toBe(false);
    expect(isQuoteExpired(quote, NOW_MS + 120_000)).toBe(true);
  });

  it("fails with safe text when the quote server is missing or returns junk", async () => {
    await expect(
      getIndicativeQuote(
        exampleAnchor({ quoteServer: undefined }),
        { direction: "deposit", asset: { code: "USDC", issuer: ISSUER }, amount: "10" },
        { fetchFn: (async () => jsonResponse({})) as unknown as typeof fetch }
      )
    ).rejects.toThrow(/does not offer SEP-38 quotes/);

    await expect(
      getIndicativeQuote(
        ANCHOR,
        { direction: "deposit", asset: { code: "USDC", issuer: ISSUER }, amount: "10" },
        {
          fetchFn: (async () =>
            jsonResponse({
              price: "1",
              sell_amount: "junk",
              buy_amount: "1",
            })) as unknown as typeof fetch,
        }
      )
    ).rejects.toThrow(AnchorError);
  });
});

describe("SEP-6 API client", () => {
  it("starts an API transfer, persists the record, and checks status", async () => {
    const storage = memoryStorage();
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/transactions/withdraw")) {
        expect(init?.method).toBe("POST");
        expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer t");
        const form = new URLSearchParams(String(init?.body));
        expect(form.get("asset_code")).toBe("USDC");
        expect(form.get("amount")).toBe("2");
        return jsonResponse({ id: "api-9", status: "pending_user_transfer_start" });
      }
      expect(url).toContain("/sep6/transaction?id=api-9");
      return jsonResponse({ transaction: { id: "api-9", status: "completed" } });
    });
    const client = new Sep6Client(ANCHOR, {
      fetchFn: fetchFn as unknown as typeof fetch,
      getToken: async () => "t",
      storage,
      now: () => NOW_MS,
    });
    const started = await client.start({
      direction: "withdraw",
      assetCode: "USDC",
      account: ACCOUNT,
      amount: "2",
    });
    expect(started.transaction).toMatchObject({
      id: "api-9",
      status: "pending_user_transfer_start",
    });
    const pending = loadPendingRecords([ANCHOR], storage, NOW_MS);
    expect(pending[0]).toMatchObject({
      id: "api-9",
      protocol: "sep6",
      anchorId: ANCHOR.id,
      assetCode: "USDC",
      direction: "withdraw",
      account: ACCOUNT,
      state: "pending",
    });
    expect(pending[0].interactiveUrl).toBeUndefined();

    const status = await client.transactionStatus("api-9", ACCOUNT);
    expect(status.status).toBe("completed");

    await expect(
      new Sep6Client(exampleAnchor({ sep6TransferServer: undefined })).start({
        direction: "deposit",
        assetCode: "USDC",
        account: ACCOUNT,
      })
    ).rejects.toThrow(/SEP-6/);
  });
});

describe("AnchorFlow UI", () => {
  it("shows neutral anchor choice, testnet preview, step indicator, and blocks before auth when the trustline is missing", async () => {
    hoisted.wallet.balances = [{ assetCode: "native", total: "100" }];
    const { storage } = await renderFlow();
    expect(container.textContent).toContain("Example Anchor");
    expect(container.textContent).toContain("Testnet preview");
    expect(container.textContent).toContain("SEP-38 quotes (draft)");
    expect(container.querySelector('nav[aria-label="Anchor flow steps"]')).not.toBeNull();
    expect(container.textContent).toMatch(/trustline for USDC/i);
    const link = Array.from(container.querySelectorAll("a")).find(
      (a) => a.getAttribute("href") === "/trustlines"
    );
    expect(link).toBeTruthy();
    const start = buttons().find((b) => b.textContent?.includes("Start deposit"));
    expect(start?.disabled).toBe(true);
    // /info loaded, no auth/start request made.
    expect(storage.map.size).toBe(0);
    expect(container.textContent).not.toContain("You are leaving Nyx");
  });

  it("explains a low reserve blocker before authentication", async () => {
    hoisted.wallet.balances = [
      { assetCode: "native", total: "1.005" },
      { assetCode: "USDC", assetIssuer: ISSUER, total: "5" },
    ];
    await renderFlow();
    await click(buttonByText("Withdraw"));
    expect(container.textContent).toMatch(/XLM spendable after reserves/i);
    const link = Array.from(container.querySelectorAll("a")).find(
      (a) => a.getAttribute("href") === "/receive"
    );
    expect(link).toBeTruthy();
    const start = buttons().find((b) => b.textContent?.includes("Start withdraw"));
    expect(start?.disabled).toBe(true);
  });

  it("runs the SEP-24 journey with an indicative quote, keeps the tx id on back, and guards duplicates", async () => {
    const storage = memoryStorage();
    const { fetchFn, calls } = makeFetch({ startId: "tx-happy" });
    const deps = baseDeps(fetchFn, storage);
    await renderFlow({ deps });

    await setInput("anchor-amount", "10");
    await click(buttonByText("Get indicative quote"));
    expect(container.textContent).toContain("Indicative quote (SEP-38 draft)");
    expect(container.textContent).toContain("Indicative only");
    expect(container.textContent).toContain("10.00");
    expect(calls.some((c) => c.includes("/sep38/quote"))).toBe(true);

    await click(buttonByText("Start deposit via Example Anchor"));
    expect(container.textContent).toContain("You are leaving Nyx");
    expect(container.textContent).toContain("tx-happy");
    expect(storage.map.size).toBe(1);
    expect(loadPendingRecords([ANCHOR], storage, NOW_MS)[0]).toMatchObject({
      id: "tx-happy",
      account: ACCOUNT,
      amount: "10",
      state: "pending",
    });

    // Back keeps the created transaction id and blocks a duplicate start.
    await click(buttonByText("Back"));
    expect(container.textContent).toMatch(/already have a pending deposit/i);
    expect(container.textContent).toContain("tx-happy");
    const start = buttons().find((b) => b.textContent?.includes("Start deposit"));
    expect(start?.disabled).toBe(true);
    expect(buttonByText("Resume").disabled).toBe(false);

    // Resume returns to the interstitial with the same id.
    await click(buttonByText("Resume"));
    expect(container.textContent).toContain("You are leaving Nyx");
    expect(container.textContent).toContain("tx-happy");

    // Dismiss removes the local record.
    await click(buttonByText("Not now"));
    await click(buttonByText("Dismiss"));
    expect(loadPendingRecords([ANCHOR], storage, NOW_MS)).toEqual([]);
    expect(container.textContent).not.toContain("tx-happy");
  });

  it("submits via the SEP-6 API path and tracks its status without a second session", async () => {
    const storage = memoryStorage();
    const { fetchFn } = makeFetch({
      startId: "api-77",
      status: "pending_user_transfer_start",
    });
    const deps = baseDeps(fetchFn, storage);
    hoisted.wallet.balances = [
      { assetCode: "native", total: "100" },
      { assetCode: "USDC", assetIssuer: ISSUER, total: "5" },
    ];
    await renderFlow({ deps });
    await click(buttonByText("API (SEP-6)"));
    await click(buttonByText("Start deposit via Example Anchor"));
    expect(container.textContent).toContain("Transfer submitted to Example Anchor");
    expect(container.textContent).toContain("api-77");
    expect(container.textContent).toContain("pending_user_transfer_start");
    const stored = loadPendingRecords([ANCHOR], storage, NOW_MS)[0];
    expect(stored).toMatchObject({ id: "api-77", protocol: "sep6", state: "pending" });

    // Check status makes one status request and updates the record.
    const statusButton = buttons().find(
      (b) => b.textContent?.trim() === "Check status" && !b.disabled
    );
    expect(statusButton).toBeTruthy();
    await click(statusButton!);
    const updated = loadPendingRecords([ANCHOR], storage, NOW_MS)[0];
    expect(updated).toMatchObject({
      id: "api-77",
      state: "returned",
      status: "completed",
    });
    expect(updated.interactiveUrl).toBeUndefined();
  });

  it("recovers pending transactions on reload and never resumes another account's record", async () => {
    const storage = memoryStorage();
    savePendingRecord(
      {
        id: "tx-mine",
        anchorId: ANCHOR.id,
        anchorName: ANCHOR.name,
        assetCode: "USDC",
        assetIssuer: ISSUER,
        direction: "deposit",
        account: ACCOUNT,
        amount: "3",
        memo: null,
        createdAt: new Date(NOW_MS).toISOString(),
        state: "pending",
        interactiveUrl: "https://transfer.anchor.example/sep24/interactive?s=mine",
      },
      [ANCHOR],
      storage,
      NOW_MS
    );
    savePendingRecord(
      {
        id: "tx-other",
        anchorId: ANCHOR.id,
        anchorName: ANCHOR.name,
        assetCode: "USDC",
        assetIssuer: ISSUER,
        direction: "deposit",
        account: OTHER,
        amount: "4",
        memo: null,
        createdAt: new Date(NOW_MS - 1000).toISOString(),
        state: "pending",
        interactiveUrl: "https://transfer.anchor.example/sep24/interactive?s=other",
      },
      [ANCHOR],
      storage,
      NOW_MS
    );
    const fetchFn = makeFetch().fetchFn;
    await renderFlow({ deps: baseDeps(fetchFn, storage) });

    expect(container.textContent).toContain("tx-mine");
    expect(container.textContent).toContain("tx-other");
    expect(container.textContent).toMatch(/different account/i);

    const items = Array.from(container.querySelectorAll("li")).filter((li) =>
      li.textContent?.includes("Transaction tx-")
    );
    const mine = items.find((li) => li.textContent?.includes("tx-mine"))!;
    const theirs = items.find((li) => li.textContent?.includes("tx-other"))!;
    const resumeMine = Array.from(mine.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Resume"
    )!;
    const resumeTheirs = Array.from(theirs.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Resume"
    )!;
    const checkTheirs = Array.from(theirs.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Check status"
    )!;
    expect(resumeMine.disabled).toBe(false);
    expect(resumeTheirs.disabled).toBe(true);
    expect(checkTheirs.disabled).toBe(true);

    await click(resumeMine);
    expect(container.textContent).toContain("You are leaving Nyx");
    expect(container.textContent).toContain("tx-mine");
  });

  it("shows an error when the anchor is down after the quote and recovers on retry", async () => {
    const storage = memoryStorage();
    const { fetchFn } = makeFetch({ failStartOnce: true, startId: "tx-retry" });
    await renderFlow({ deps: baseDeps(fetchFn, storage) });
    await click(buttonByText("Start deposit via Example Anchor"));
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toMatch(/temporarily down/i);
    // Back on the details step, nothing was saved.
    expect(container.textContent).not.toContain("You are leaving Nyx");
    expect(loadPendingRecords([ANCHOR], storage, NOW_MS)).toEqual([]);

    // Retry succeeds and creates exactly one session.
    await click(buttonByText("Start deposit via Example Anchor"));
    expect(container.textContent).toContain("You are leaving Nyx");
    expect(container.textContent).toContain("tx-retry");
    expect(loadPendingRecords([ANCHOR], storage, NOW_MS)).toHaveLength(1);
  });

  it("summarises validation errors with links to the fields and focuses the summary", async () => {
    const storage = memoryStorage();
    const { fetchFn } = makeFetch();
    await renderFlow({ deps: baseDeps(fetchFn, storage) });
    await setInput("anchor-amount", "0");
    await setInput("anchor-memo", "x".repeat(29));
    await click(buttonByText("Start deposit via Example Anchor"));

    const summary = container.querySelector('[role="alert"]');
    expect(summary?.textContent).toContain("Fix these before continuing");
    const links = Array.from(summary?.querySelectorAll("a") ?? []).map((a) =>
      a.getAttribute("href")
    );
    expect(links).toContain("#anchor-amount");
    expect(links).toContain("#anchor-memo");
    expect(document.activeElement).toBe(summary);
    // No session was created.
    expect(loadPendingRecords([ANCHOR], storage, NOW_MS)).toEqual([]);
  });

  it("resets the flow when the account changes but keeps the pending transaction tied to the original account", async () => {
    const storage = memoryStorage();
    const { fetchFn } = makeFetch({ startId: "tx-orig" });
    const deps = baseDeps(fetchFn, storage);
    await renderFlow({ deps });
    await click(buttonByText("Start deposit via Example Anchor"));
    expect(container.textContent).toContain("tx-orig");

    hoisted.wallet = { ...hoisted.wallet, publicKey: OTHER };
    await act(async () => {
      root.render(
        <AnchorFlow
          anchors={[ANCHOR]}
          deps={deps}
          launchDeps={{ openWindow: () => null, navigate: vi.fn() }}
        />
      );
      await flush();
    });

    expect(container.textContent).toContain("Deposit / withdraw with an anchor");
    expect(container.textContent).toContain("tx-orig");
    expect(container.textContent).toMatch(/different account/i);
    const item = Array.from(container.querySelectorAll("li")).find((li) =>
      li.textContent?.includes("Transaction tx-orig")
    )!;
    const resume = Array.from(item.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Resume"
    )!;
    expect(resume.disabled).toBe(true);
    // The stored record still belongs to the original account.
    expect(loadPendingRecords([ANCHOR], storage, NOW_MS)[0]).toMatchObject({
      id: "tx-orig",
      account: ACCOUNT,
    });
  });
});
