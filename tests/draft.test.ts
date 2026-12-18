import { StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import {
  canTransitionSendFlow,
  checkDestinationAccount,
  clearSendDraft,
  hasDraftAssetTrustline,
  isEmptySendDraft,
  loadSendDraft,
  parseSendDraft,
  saveSendDraft,
  SEND_DRAFT_LOCK_GRACE_MS,
  SEND_DRAFT_MAX_AGE_MS,
  SEND_DRAFT_SCHEMA_VERSION,
  SEND_DRAFT_STORAGE_KEY,
  serializeSendDraft,
  transitionSendFlow,
  type SendDraftInput,
  type SendFlowPhase,
} from "../lib/stellar/draft";
import { parseAmountToStroops, stroopsToAmount } from "../lib/stellar/validation";
import type { NonSecretStorage } from "../lib/wallet/storage";

const ACCOUNT = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));
const OTHER_ACCOUNT = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(2));
const DEST = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(3));
const ISSUER = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(4));
const SECRET_LIKE = StrKey.encodeEd25519SecretSeed(new Uint8Array(32).fill(9));

const NOW = 1_800_000_000_000;

function memoryStorage(): NonSecretStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

function baseInput(overrides: Partial<SendDraftInput> = {}): SendDraftInput {
  return {
    network: "testnet",
    account: ACCOUNT,
    destination: DEST,
    assetCode: "native",
    amount: "25.5",
    memoType: "text",
    memoValue: "hello nyx",
    tabId: "tab-1",
    ...overrides,
  };
}

describe("send flow state machine", () => {
  it("allows the documented legal transitions", () => {
    expect(transitionSendFlow("editing", { type: "RESTORE_DRAFT" })).toEqual({
      ok: true,
      next: "editing",
    });
    expect(
      transitionSendFlow("editing", { type: "ENTER_REVIEW", canEnterReview: true })
    ).toEqual({
      ok: true,
      next: "reviewing",
    });
    expect(transitionSendFlow("reviewing", { type: "BACK_TO_EDIT" })).toEqual({
      ok: true,
      next: "editing",
    });
    expect(
      transitionSendFlow("reviewing", { type: "START_SUBMIT", canSubmit: true })
    ).toEqual({
      ok: true,
      next: "submitting",
    });
    expect(transitionSendFlow("submitting", { type: "SUBMIT_SUCCEEDED" })).toEqual({
      ok: true,
      next: "confirmed",
    });
    expect(transitionSendFlow("submitting", { type: "SUBMIT_FAILED" })).toEqual({
      ok: true,
      next: "failed",
    });
    expect(transitionSendFlow("failed", { type: "RETRY_REVIEW" })).toEqual({
      ok: true,
      next: "reviewing",
    });
    expect(transitionSendFlow("failed", { type: "BACK_TO_EDIT" })).toEqual({
      ok: true,
      next: "editing",
    });
    expect(transitionSendFlow("confirmed", { type: "RESET" })).toEqual({
      ok: true,
      next: "editing",
    });
  });

  it("blocks guarded transitions when validation or lock guards fail", () => {
    expect(
      transitionSendFlow("editing", { type: "ENTER_REVIEW", canEnterReview: false })
    ).toMatchObject({ ok: false, next: "editing" });
    expect(
      transitionSendFlow("reviewing", { type: "START_SUBMIT", canSubmit: false })
    ).toMatchObject({ ok: false, next: "reviewing" });
    expect(
      transitionSendFlow("failed", { type: "START_SUBMIT", canSubmit: false })
    ).toMatchObject({ ok: false, next: "failed" });
    expect(
      transitionSendFlow("failed", { type: "START_SUBMIT", canSubmit: true })
    ).toMatchObject({ ok: false, next: "failed" });
  });

  it("forbids illegal jumps across all phases", () => {
    const illegal: Array<[SendFlowPhase, Parameters<typeof transitionSendFlow>[1]]> = [
      ["editing", { type: "START_SUBMIT", canSubmit: true }],
      ["editing", { type: "SUBMIT_SUCCEEDED" }],
      ["editing", { type: "SUBMIT_FAILED" }],
      ["reviewing", { type: "SUBMIT_SUCCEEDED" }],
      ["reviewing", { type: "ENTER_REVIEW", canEnterReview: true }],
      ["submitting", { type: "EDIT" }],
      ["submitting", { type: "BACK_TO_EDIT" }],
      ["submitting", { type: "START_SUBMIT", canSubmit: true }],
      ["submitting", { type: "DISCARD_DRAFT" }],
      ["confirmed", { type: "START_SUBMIT", canSubmit: true }],
      ["confirmed", { type: "BACK_TO_EDIT" }],
    ];
    for (const [phase, event] of illegal) {
      expect(canTransitionSendFlow(phase, event)).toBe(false);
    }
  });
});

describe("send draft serialisation, parsing, and security invariants", () => {
  it("round-trips non-secret fields including issued assets and 7-decimal amounts", () => {
    const storage = memoryStorage();
    const saved = saveSendDraft(
      baseInput({
        assetCode: "USDC",
        assetIssuer: ISSUER,
        amount: "0.0000001",
      }),
      { storage, nowMs: NOW, revision: 3 }
    );
    expect(saved.ok).toBe(true);

    const loaded = loadSendDraft({
      network: "testnet",
      account: ACCOUNT,
      storage,
      nowMs: NOW + 10_000,
    });
    expect(loaded).toEqual({
      status: "restored",
      draft: {
        version: SEND_DRAFT_SCHEMA_VERSION,
        network: "testnet",
        account: ACCOUNT,
        destination: DEST,
        assetCode: "USDC",
        assetIssuer: ISSUER,
        amount: "0.0000001",
        memoType: "text",
        memoValue: "hello nyx",
        updatedAt: NOW,
        revision: 3,
        tabId: "tab-1",
      },
    });
  });

  it("round-trips amounts beyond Number.MAX_SAFE_INTEGER stroops without float precision loss", () => {
    const storage = memoryStorage();
    const largeAmount = "900719925.4775809";
    const saved = saveSendDraft(baseInput({ amount: largeAmount }), {
      storage,
      nowMs: NOW,
    });
    expect(saved.ok).toBe(true);
    const loaded = loadSendDraft({
      network: "testnet",
      account: ACCOUNT,
      storage,
      nowMs: NOW + 1000,
    });
    expect(loaded.status).toBe("restored");
    if (loaded.status === "restored") {
      expect(loaded.draft.amount).toBe(largeAmount);
      const stroops = parseAmountToStroops(loaded.draft.amount);
      expect(stroops).toBe(9_007_199_254_775_809n);
      expect(stroopsToAmount(stroops!)).toBe(largeAmount);
    }
  });

  it("rejects unsupported memo types (hash, return, id) from persistence instead of altering them", () => {
    for (const memoType of ["hash", "return", "id"]) {
      const res = serializeSendDraft(baseInput({ memoType, memoValue: "deadbeef" }), {
        nowMs: NOW,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe("unsupported-memo");
      }
    }

    const storage = memoryStorage();
    storage.setItem(
      SEND_DRAFT_STORAGE_KEY,
      JSON.stringify({
        version: SEND_DRAFT_SCHEMA_VERSION,
        network: "testnet",
        account: ACCOUNT,
        destination: DEST,
        assetCode: "native",
        amount: "10",
        memoType: "hash",
        memoValue: "abcd",
        updatedAt: NOW,
        revision: 1,
      })
    );
    const loaded = loadSendDraft({
      network: "testnet",
      account: ACCOUNT,
      storage,
      nowMs: NOW,
    });
    expect(loaded.status).toBe("discarded");
    if (loaded.status === "discarded") {
      expect(loaded.reason).toBe("unsupported-memo");
    }
    expect(storage.getItem(SEND_DRAFT_STORAGE_KEY)).toBeNull();
  });

  it("refuses to persist secret-shaped inputs and discards stored payloads with secret/XDR keys", () => {
    const res = serializeSendDraft(baseInput({ destination: SECRET_LIKE }), {
      nowMs: NOW,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("secret-rejected");

    const memoSecret = serializeSendDraft(baseInput({ memoValue: SECRET_LIKE }), {
      nowMs: NOW,
    });
    expect(memoSecret.ok).toBe(false);

    const storage = memoryStorage();
    storage.setItem(
      SEND_DRAFT_STORAGE_KEY,
      JSON.stringify({
        version: SEND_DRAFT_SCHEMA_VERSION,
        network: "testnet",
        account: ACCOUNT,
        destination: DEST,
        assetCode: "native",
        amount: "1",
        memoType: "none",
        memoValue: "",
        updatedAt: NOW,
        revision: 1,
        signedXdr: "AAAA...",
      })
    );
    const loaded = loadSendDraft({
      network: "testnet",
      account: ACCOUNT,
      storage,
      nowMs: NOW,
    });
    expect(loaded.status).toBe("discarded");
    if (loaded.status === "discarded") {
      expect(loaded.reason).toBe("secret-rejected");
    }
    expect(storage.getItem(SEND_DRAFT_STORAGE_KEY)).toBeNull();
  });

  it("discards expired, corrupt, wrong-version, wrong-network, and wrong-account drafts cleanly", () => {
    const storage = memoryStorage();

    // Corrupt JSON
    storage.setItem(SEND_DRAFT_STORAGE_KEY, "{broken");
    expect(
      loadSendDraft({ network: "testnet", account: ACCOUNT, storage, nowMs: NOW })
    ).toMatchObject({
      status: "discarded",
      reason: "corrupt",
    });
    expect(storage.getItem(SEND_DRAFT_STORAGE_KEY)).toBeNull();

    // Wrong version
    storage.setItem(
      SEND_DRAFT_STORAGE_KEY,
      JSON.stringify({
        ...baseInput(),
        version: SEND_DRAFT_SCHEMA_VERSION + 1,
        updatedAt: NOW,
        revision: 1,
      })
    );
    expect(
      loadSendDraft({ network: "testnet", account: ACCOUNT, storage, nowMs: NOW })
    ).toMatchObject({
      status: "discarded",
      reason: "wrong-version",
    });

    // Wrong network
    saveSendDraft(baseInput({ network: "testnet" }), { storage, nowMs: NOW });
    expect(
      loadSendDraft({ network: "mainnet", account: ACCOUNT, storage, nowMs: NOW })
    ).toMatchObject({
      status: "discarded",
      reason: "wrong-network",
    });

    // Wrong account
    saveSendDraft(baseInput({ account: ACCOUNT }), { storage, nowMs: NOW });
    expect(
      loadSendDraft({ network: "testnet", account: OTHER_ACCOUNT, storage, nowMs: NOW })
    ).toMatchObject({
      status: "discarded",
      reason: "wrong-account",
    });

    // Expired TTL
    saveSendDraft(baseInput(), { storage, nowMs: NOW });
    expect(
      loadSendDraft({
        network: "testnet",
        account: ACCOUNT,
        storage,
        nowMs: NOW + SEND_DRAFT_MAX_AGE_MS,
      })
    ).toMatchObject({
      status: "discarded",
      reason: "expired",
    });

    // Float amount instead of string
    const rawNumericAmount = JSON.stringify({
      version: SEND_DRAFT_SCHEMA_VERSION,
      network: "testnet",
      account: ACCOUNT,
      destination: DEST,
      assetCode: "native",
      amount: 12.5,
      memoType: "none",
      memoValue: "",
      updatedAt: NOW,
      revision: 1,
    });
    expect(
      parseSendDraft(rawNumericAmount, {
        network: "testnet",
        account: ACCOUNT,
        nowMs: NOW,
      })
    ).toMatchObject({
      status: "discarded",
      reason: "corrupt",
    });
  });

  it("enforces wallet lock grace window and clear helper", () => {
    const storage = memoryStorage();
    saveSendDraft(baseInput(), { storage, nowMs: NOW });

    // Within grace window: still restores
    const within = loadSendDraft({
      network: "testnet",
      account: ACCOUNT,
      storage,
      nowMs: NOW + SEND_DRAFT_LOCK_GRACE_MS,
      lockedAtMs: NOW,
    });
    expect(within.status).toBe("restored");

    // Beyond grace window: discarded
    const beyond = loadSendDraft({
      network: "testnet",
      account: ACCOUNT,
      storage,
      nowMs: NOW + SEND_DRAFT_LOCK_GRACE_MS + 1,
      lockedAtMs: NOW,
    });
    expect(beyond).toMatchObject({
      status: "discarded",
      reason: "lock-expired",
    });
    expect(storage.getItem(SEND_DRAFT_STORAGE_KEY)).toBeNull();

    saveSendDraft(baseInput(), { storage, nowMs: NOW });
    clearSendDraft(storage);
    expect(
      loadSendDraft({ network: "testnet", account: ACCOUNT, storage, nowMs: NOW })
    ).toEqual({
      status: "empty",
    });
  });

  it("detects empty drafts accurately", () => {
    expect(
      isEmptySendDraft({
        destination: "   ",
        assetCode: "native",
        amount: "",
        memoValue: "",
      })
    ).toBe(true);
    expect(
      isEmptySendDraft({
        destination: DEST,
        assetCode: "native",
        amount: "",
        memoValue: "",
      })
    ).toBe(false);
    expect(
      isEmptySendDraft({
        destination: "",
        assetCode: "USDC",
        amount: "",
        memoValue: "",
      })
    ).toBe(false);
  });
});

describe("read-only account and asset revalidation helpers", () => {
  it("checks whether drafted asset still has an active trustline", () => {
    const balances = [
      { assetCode: "native", total: "100.0000000" },
      { assetCode: "USDC", assetIssuer: ISSUER, total: "10.0000000" },
    ];
    expect(hasDraftAssetTrustline("native", undefined, balances)).toBe(true);
    expect(hasDraftAssetTrustline("USDC", ISSUER, balances)).toBe(true);
    expect(hasDraftAssetTrustline("USDC", OTHER_ACCOUNT, balances)).toBe(false);
    expect(hasDraftAssetTrustline("SRT", ISSUER, balances)).toBe(false);
  });

  it("reports missing (404/merged) vs existing vs network-error destination accounts", async () => {
    await expect(
      checkDestinationAccount(DEST, async () => ({ id: DEST }))
    ).resolves.toEqual({ status: "exists" });

    await expect(
      checkDestinationAccount(DEST, async () => {
        throw { response: { status: 404 } };
      })
    ).resolves.toMatchObject({ status: "missing" });

    await expect(
      checkDestinationAccount(DEST, async () => {
        throw new Error("timeout");
      })
    ).resolves.toMatchObject({ status: "error" });

    await expect(checkDestinationAccount("bad-address")).resolves.toMatchObject({
      status: "missing",
    });
  });
});
