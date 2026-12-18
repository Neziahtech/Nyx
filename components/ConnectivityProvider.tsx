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

import {
  ConnectivityMonitor,
  INITIAL_SNAPSHOT,
  probeHorizon,
  type ConnectivitySnapshot,
} from "../lib/connectivity";
import { stellarConfig } from "../lib/stellar/config";
import { useWallet } from "./WalletProvider";

interface ConnectivityContextValue {
  snapshot: ConnectivitySnapshot;
  /** True while the wallet is unlocked and probes are allowed to run. */
  active: boolean;
  /** User-triggered probe; does nothing while locked. */
  checkNow: () => void;
}

const DEFAULT_VALUE: ConnectivityContextValue = {
  snapshot: INITIAL_SNAPSHOT,
  active: false,
  checkNow: () => {},
};

const ConnectivityContext = createContext<ConnectivityContextValue>(DEFAULT_VALUE);

/**
 * Owns the connectivity monitor. Probing runs only while the wallet is
 * unlocked and the tab is visible, never makes third-party requests (only the
 * configured Horizon root is probed), and stops completely on lock or hiding.
 */
export function ConnectivityProvider({ children }: { children: ReactNode }) {
  const { walletStatus } = useWallet();
  const active = walletStatus === "unlocked";
  const [snapshot, setSnapshot] = useState<ConnectivitySnapshot>(INITIAL_SNAPSHOT);
  const monitorRef = useRef<ConnectivityMonitor | null>(null);

  useEffect(() => {
    if (!active) return;
    const monitor = new ConnectivityMonitor({
      probe: () => probeHorizon(stellarConfig.horizonUrl),
      onChange: setSnapshot,
    });
    monitorRef.current = monitor;

    const isVisible = () =>
      typeof document === "undefined" || document.visibilityState !== "hidden";

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      monitor.setBrowserOnline(false);
    }

    const onOnline = () => monitor.setBrowserOnline(true);
    const onOffline = () => monitor.setBrowserOnline(false);
    const onVisibility = () => {
      if (isVisible()) {
        monitor.start();
      } else {
        monitor.stop();
      }
    };

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    document.addEventListener("visibilitychange", onVisibility);
    if (isVisible()) monitor.start();

    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      document.removeEventListener("visibilitychange", onVisibility);
      monitor.stop();
      monitorRef.current = null;
      setSnapshot(INITIAL_SNAPSHOT);
    };
  }, [active]);

  const checkNow = useCallback(() => {
    monitorRef.current?.checkNow();
  }, []);

  const value = useMemo(
    () => ({ snapshot, active, checkNow }),
    [snapshot, active, checkNow]
  );

  return (
    <ConnectivityContext.Provider value={value}>{children}</ConnectivityContext.Provider>
  );
}

/** Access connectivity state. Returns a safe online default without a provider. */
export function useConnectivity(): ConnectivityContextValue {
  return useContext(ConnectivityContext);
}
