"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Transaction } from "@stellar/stellar-sdk";

import {
  loadAccount,
  getBalances,
  getReserveInfo,
  AccountNotFundedError,
  type AccountRecord,
  type Balance,
  type ReserveInfo,
} from "../lib/stellar/account";
import { submitSignedTransaction } from "../lib/stellar/payments";
import {
  getPublicKey as sessionPublicKey,
  isUnlocked,
  lockSession,
  signTransactionXdr,
  startSessionWatchers,
  subscribeSession,
} from "../lib/wallet/session";
import { logoutWallet, walletStored } from "../lib/wallet/wallet";
import {
  clearWalletLockedAt,
  loadWalletLockedAt,
  recordWalletLockedAt,
} from "../lib/wallet/storage";
import { clearSendDraft, SEND_DRAFT_LOCK_GRACE_MS } from "../lib/stellar/draft";
import { friendlyErrorMessage } from "../lib/errors";

/**
 * Where the self-custody wallet is in its lifecycle, independent of the
 * Horizon account state. The gate in `WalletGate` routes on this value.
 */
type WalletStatus = "checking" | "none" | "locked" | "unlocked";

/** Horizon/account state shown on the dashboard once unlocked. */
type AccountStatus = "loading" | "ready" | "error";

/** Shared wallet session: keystore presence, unlock state, balances, signing. */
interface WalletContextValue {
  /** The unlocked wallet's G-address, or null while locked/unstored. */
  publicKey: string | null;
  walletStatus: WalletStatus;
  account: AccountRecord | null;
  balances: Balance[];
  reserve: ReserveInfo | null;
  /** The account has no on-chain record yet (needs funding). */
  notFunded: boolean;
  status: AccountStatus;
  fetchedAt: number | null;
  /** Plain-language, redacted error for the UI (see lib/errors.ts). */
  error: string | null;
  /** True when a send draft was cleared because the wallet stayed locked past grace. */
  draftLockExpired: boolean;
  clearDraftLockExpired: () => void;
  /** Lock the session now; the gate routes to /unlock. */
  lock: () => void;
  /** Erase the stored wallet and lock. UI must confirm the backup first. */
  logout: () => void;
  refresh: (key?: string) => Promise<void>;
  /** Sign with the in-memory key and submit; returns the transaction hash. */
  signAndSubmit: (tx: Transaction) => Promise<string>;
  friendlyError: (e: unknown) => string;
}

const WalletContext = createContext<WalletContextValue | null>(null);

export function WalletProvider({ children }: { children: ReactNode }) {
  const [walletStatus, setWalletStatus] = useState<WalletStatus>("checking");
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [account, setAccount] = useState<AccountRecord | null>(null);
  const [balances, setBalances] = useState<Balance[]>([]);
  const [reserve, setReserve] = useState<ReserveInfo | null>(null);
  const [notFunded, setNotFunded] = useState(false);
  const [status, setStatus] = useState<AccountStatus>("loading");
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draftLockExpired, setDraftLockExpired] = useState(false);
  const keyRef = useRef<string | null>(null);
  const prevWalletStatusRef = useRef<WalletStatus>("checking");
  // eslint-disable-next-line react-hooks/refs -- mirror of publicKey for use inside callbacks
  keyRef.current = publicKey;

  // One safe path for every screen: known Horizon shapes map to plain
  // language, app messages pass through redacted, unknowns go generic.
  // WalletLockedError's message is app-authored and passes through as-is.
  const friendlyError = useCallback((e: unknown): string => friendlyErrorMessage(e), []);

  /** Recompute lifecycle status from the keystore + session singletons. */
  const readWalletStatus = useCallback((): WalletStatus => {
    if (!walletStored()) return "none";
    if (!isUnlocked()) return "locked";
    return "unlocked";
  }, []);

  const refresh = useCallback(
    async (key?: string) => {
      const address = key ?? keyRef.current;
      if (!address) return;
      setStatus("loading");
      setError(null);
      try {
        const loaded = await loadAccount(address);
        setAccount(loaded);
        setBalances(getBalances(loaded));
        setReserve(getReserveInfo(loaded));
        setNotFunded(false);
        setFetchedAt(Date.now());
        setStatus("ready");
      } catch (e) {
        if (e instanceof AccountNotFundedError) {
          setAccount(null);
          setBalances([]);
          setReserve(null);
          setNotFunded(true);
          setFetchedAt(null);
          setStatus("ready");
          return;
        }
        console.error(friendlyErrorMessage(e));
        setError(friendlyError(e));
        // Keep the previous fetch time so the UI can show it as a stale
        // timestamp next to the error and retry button. Lock/logout clears
        // it via clearAccountState so it never leaks across sessions.
        setStatus("error");
      }
    },
    [friendlyError]
  );

  const clearAccountState = useCallback(() => {
    setAccount(null);
    setBalances([]);
    setReserve(null);
    setNotFunded(false);
    setError(null);
    // Lock/logout (both route through here) must not leave a fetch time
    // behind for the next session to inherit as "fresh".
    setFetchedAt(null);
  }, []);

  /**
   * Sync React state with the session singletons. Runs on mount, on every
   * lock/unlock transition (including the inactivity auto-lock), and after
   * unlock navigations.
   */
  const syncFromSession = useCallback(() => {
    const prev = prevWalletStatusRef.current;
    const next = readWalletStatus();
    prevWalletStatusRef.current = next;
    setWalletStatus(next);
    if (next === "unlocked") {
      const lockedAt = loadWalletLockedAt();
      if (lockedAt !== null) {
        clearWalletLockedAt();
        if (Date.now() - lockedAt > SEND_DRAFT_LOCK_GRACE_MS) {
          clearSendDraft();
          setDraftLockExpired(true);
        }
      }
      const key = sessionPublicKey();
      if (key) {
        setPublicKey(key);
        keyRef.current = key;
        void refresh(key);
      }
    } else {
      if (prev === "unlocked" && next === "locked") {
        recordWalletLockedAt();
      }
      setPublicKey(null);
      keyRef.current = null;
      clearAccountState();
    }
  }, [clearAccountState, readWalletStatus, refresh]);

  // Initial read + subscriptions. Key material never passes through here;
  // only the public address and lock state do.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial sync from the session singleton (external system)
    syncFromSession();
    const stopListener = subscribeSession(syncFromSession);
    const stopWatchers = startSessionWatchers();
    return () => {
      stopListener();
      stopWatchers();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const clearDraftLockExpired = useCallback(() => {
    setDraftLockExpired(false);
  }, []);

  const lock = useCallback(() => {
    recordWalletLockedAt();
    lockSession();
  }, []);

  const logout = useCallback(() => {
    clearSendDraft();
    clearWalletLockedAt();
    setDraftLockExpired(false);
    logoutWallet();
    setWalletStatus("none");
    setPublicKey(null);
    clearAccountState();
  }, [clearAccountState]);

  const signAndSubmit = useCallback(async (tx: Transaction): Promise<string> => {
    // Throws WalletLockedError if the session auto-locked mid-form; the gate
    // then routes to /unlock.
    const signedXdr = signTransactionXdr(tx.toXdr());
    return submitSignedTransaction(signedXdr);
  }, []);

  const value = useMemo(
    () => ({
      publicKey,
      walletStatus,
      account,
      balances,
      reserve,
      notFunded,
      status,
      fetchedAt,
      error,
      draftLockExpired,
      clearDraftLockExpired,
      lock,
      logout,
      refresh,
      signAndSubmit,
      friendlyError,
    }),
    [
      publicKey,
      walletStatus,
      account,
      balances,
      reserve,
      notFunded,
      status,
      fetchedAt,
      error,
      draftLockExpired,
      clearDraftLockExpired,
      lock,
      logout,
      refresh,
      signAndSubmit,
      friendlyError,
    ]
  );

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

/** Access the shared wallet session. Must be used under WalletProvider. */
export function useWallet(): WalletContextValue {
  const ctx = useContext(WalletContext);
  if (!ctx) throw new Error("useWallet must be used within WalletProvider.");
  return ctx;
}
