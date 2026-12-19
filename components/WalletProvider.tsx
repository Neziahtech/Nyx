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
import { fetchNetworkReserveParams } from "../lib/stellar/reserves";
import {
  getPublicKey as sessionPublicKey,
  isUnlocked,
  lockSession,
  signTransactionXdr,
  startSessionWatchers,
  subscribeSession,
} from "../lib/wallet/session";
import { logoutWallet, walletStored } from "../lib/wallet/wallet";
import { friendlyErrorMessage } from "../lib/errors";
import {
  clearAccountLabel as clearStoredAccountLabel,
  loadAccountLabel,
  saveAccountLabel,
} from "../lib/account-label";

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
  /** Optional device-local nickname, always alongside the public address. */
  accountLabel: string | null;
  setAccountLabel: (label: string) => void;
  clearAccountLabel: () => void;
  /** The account has no on-chain record yet (needs funding). */
  notFunded: boolean;
  status: AccountStatus;
  fetchedAt: number | null;
  /** Plain-language, redacted error for the UI (see lib/errors.ts). */
  error: string | null;
  /** Live watcher connection state, or null while not subscribed. */
  watcherState: ConnectionState | null;
  /** Visible "showing latest"/cursor-reset notice from the watcher. */
  watcherNotice: string | null;
  /** Newly observed payment/account events, deduped, newest last. */
  liveEvents: WatcherEvent[];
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
  const [accountLabel, setAccountLabelState] = useState<string | null>(null);
  const [account, setAccount] = useState<AccountRecord | null>(null);
  const [balances, setBalances] = useState<Balance[]>([]);
  const [reserve, setReserve] = useState<ReserveInfo | null>(null);
  const [notFunded, setNotFunded] = useState(false);
  const [status, setStatus] = useState<AccountStatus>("loading");
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [watcherState, setWatcherState] = useState<ConnectionState | null>(null);
  const [watcherNotice, setWatcherNotice] = useState<string | null>(null);
  const [liveEvents, setLiveEvents] = useState<WatcherEvent[]>([]);
  const keyRef = useRef<string | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
        const [loaded, reserveParams] = await Promise.all([
          loadAccount(address),
          fetchNetworkReserveParams(),
        ]);
        const reserveInfo = getReserveInfo(loaded, reserveParams);
        setAccount(loaded);
        setBalances(getBalances(loaded, reserveInfo.breakdown));
        setReserve(reserveInfo);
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
        // A failed refresh must not leave the previous fetch time
        // labelling stale data as fresh.
        setFetchedAt(null);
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
    setWatcherState(null);
    setWatcherNotice(null);
    setLiveEvents([]);
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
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
    const next = readWalletStatus();
    setWalletStatus(next);
    if (next === "unlocked") {
      const key = sessionPublicKey();
      if (key) {
        setPublicKey(key);
        setAccountLabelState(loadAccountLabel(key));
        keyRef.current = key;
        void refresh(key);
      }
    } else {
      setPublicKey(null);
      setAccountLabelState(null);
      keyRef.current = null;
      clearAccountState();
    }
  }, [clearAccountState, readWalletStatus, refresh]);

  // Live incoming-payment watcher: one subscription per account+network,
  // paused while the tab is hidden, stopped on lock/unmount/account change.
  useEffect(() => {
    if (walletStatus !== "unlocked" || !publicKey) return;
    const address = publicKey;
    const scheduleRefresh = () => {
      if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        if (keyRef.current === address) void refresh(address);
      }, 300);
    };
    const handle = watcherRegistry.acquire({
      address,
      network: stellarConfig.name,
      transport: createHorizonTransport({ horizonUrl: stellarConfig.horizonUrl }),
      cursorStore: createLocalStorageCursorStore(),
      callbacks: {
        onEvents: (events) => {
          if (keyRef.current !== address) return;
          setLiveEvents((prev) => mergeLiveEvents(prev, events));
          scheduleRefresh();
        },
        onState: (state) => {
          if (keyRef.current === address) setWatcherState(state);
        },
        onNotice: (notice) => {
          if (keyRef.current === address) setWatcherNotice(notice?.message ?? null);
        },
        onReconcile: () => {
          if (keyRef.current === address) scheduleRefresh();
        },
      },
    });
    const onVisibility = () => {
      handle.setPaused(typeof document !== "undefined" && document.hidden);
    };
    const onOnline = () => {
      if (keyRef.current === address) void handle.watcher.pollNow();
    };
    if (typeof document !== "undefined") {
      if (document.hidden) handle.setPaused(true);
      document.addEventListener("visibilitychange", onVisibility);
    }
    if (typeof window !== "undefined") window.addEventListener("online", onOnline);
    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      handle.release();
    };
  }, [walletStatus, publicKey, refresh]);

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

  const lock = useCallback(() => {
    lockSession();
  }, []);

  const logout = useCallback(() => {
    const address = publicKey;
    logoutWallet();
    // Do not leave the watcher cursor (keyed per account) in a shared browser
    // profile after logout.
    if (address) {
      createLocalStorageCursorStore().remove(stellarConfig.name, address);
    }
    setWalletStatus("none");
    setPublicKey(null);
    setAccountLabelState(null);
    clearStoredAccountLabel();
    clearAccountState();
  }, [clearAccountState, publicKey]);

  const setAccountLabel = useCallback((label: string) => {
    const key = keyRef.current;
    if (!key) return;
    setAccountLabelState(saveAccountLabel(key, label));
  }, []);

  const clearAccountLabel = useCallback(() => {
    clearStoredAccountLabel();
    setAccountLabelState(null);
  }, []);

  const signAndSubmit = useCallback(async (tx: Transaction): Promise<string> => {
    // Throws WalletLockedError if the session auto-locked mid-form; the gate
    // then routes to /unlock.
    const signedXdr = signTransactionXdr(tx.toXdr());
    return submitSignedTransaction(signedXdr);
  }, []);

  const value = useMemo(
    () => ({
      publicKey,
      accountLabel,
      setAccountLabel,
      clearAccountLabel,
      walletStatus,
      account,
      balances,
      reserve,
      notFunded,
      status,
      fetchedAt,
      error,
      watcherState,
      watcherNotice,
      liveEvents,
      lock,
      logout,
      refresh,
      signAndSubmit,
      friendlyError,
    }),
    [
      publicKey,
      accountLabel,
      setAccountLabel,
      clearAccountLabel,
      walletStatus,
      account,
      balances,
      reserve,
      notFunded,
      status,
      fetchedAt,
      error,
      watcherState,
      watcherNotice,
      liveEvents,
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
