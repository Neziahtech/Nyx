"use client";

import { useEffect, useRef } from "react";

import { useWallet } from "./WalletProvider";

/**
 * Registers one or more sensitive-field clearers (e.g. password, confirm
 * password, one-time secret display state) so they are scrubbed when:
 * - the document becomes hidden (`visibilitychange` -> `document.visibilityState === "hidden"`),
 * - the page is hidden/unloaded (`pagehide`), or
 * - the wallet transitions to a locked/uninitialized state (`walletStatus === "locked"` or `"none"`).
 *
 * Clearing never submits a form or triggers unlock/create; it only resets
 * local React state via the provided callbacks.
 */
export function useSensitiveField(clear: () => void): void {
  const clearRef = useRef(clear);
  useEffect(() => {
    clearRef.current = clear;
  }, [clear]);

  const { walletStatus } = useWallet();
  const prevStatusRef = useRef(walletStatus);

  // Clear when the wallet locks or is logged out.
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = walletStatus;
    if ((walletStatus === "locked" || walletStatus === "none") && prev !== walletStatus) {
      clearRef.current();
    }
  }, [walletStatus]);

  // Clear when the tab is backgrounded or the page is hidden (including bfcache).
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        clearRef.current();
      }
    };
    const onPageHide = () => {
      clearRef.current();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, []);
}
