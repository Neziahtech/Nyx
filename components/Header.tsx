"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";

import { useWallet } from "./WalletProvider";
import { Button } from "./ui/Button";
import { Badge } from "./ui/Badge";
import { Dialog } from "./ui/Dialog";
import { stellarConfig } from "../lib/stellar/config";

const TABS = [
  { href: "/", label: "Dashboard" },
  { href: "/send", label: "Send" },
  { href: "/receive", label: "Receive" },
  { href: "/streams", label: "Streams" },
  { href: "/trustlines", label: "Trustlines" },
  { href: "/contracts", label: "Contracts" },
  { href: "/anchors", label: "Anchors" },
];

/**
 * Top bar: Nyx wordmark, tab navigation, network badge, and the session
 * controls. "Lock" keeps the wallet but clears the key from memory;
 * "Log out" erases the stored wallet and requires confirming you hold the
 * secret key backup, because it is otherwise unrecoverable.
 */
export function Header() {
  const pathname = usePathname();
  const router = useRouter();
  const { publicKey, walletStatus, watcherState, lock, logout } = useWallet();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [lastWalletStatus, setLastWalletStatus] = useState(walletStatus);

  // Auto-lock must fully close and reset the dialog, not just hide it.
  // Otherwise unlocking would reopen it with the box already ticked.
  if (walletStatus !== lastWalletStatus) {
    setLastWalletStatus(walletStatus);
    if (walletStatus !== "unlocked") {
      setConfirmOpen(false);
      setAcknowledged(false);
    }
  }

  const isCreate = pathname === "/create" || pathname === "/unlock";

  const closeConfirm = useCallback(() => {
    setConfirmOpen(false);
    setAcknowledged(false);
  }, []);

  const doLogout = () => {
    if (!acknowledged) return;
    logout();
    closeConfirm();
    router.replace("/create");
  };

  return (
    <header className="border-b border-blush-200 bg-white">
      <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-4 px-4 py-3">
        <div className="flex items-center gap-6">
          <Link href="/" className="text-xl font-bold tracking-tight text-blush-500">
            Nyx
          </Link>
          {!isCreate && (
            <nav className="hidden items-center gap-1 sm:flex">
              {TABS.map((tab) => (
                <Link
                  key={tab.href}
                  href={tab.href}
                  className={`rounded-xl px-3 py-1.5 text-sm transition-colors ${
                    pathname === tab.href
                      ? "bg-blush-100 font-medium text-blush-600"
                      : "text-dim hover:text-ink"
                  }`}
                >
                  {tab.label}
                </Link>
              ))}
            </nav>
          )}
        </div>
        <div className="flex items-center gap-3">
          {publicKey && watcherState && (
            <span role="status" aria-live="polite" title="Live payment updates">
              <Badge
                tone={
                  watcherState === "live"
                    ? "success"
                    : watcherState === "offline"
                      ? "danger"
                      : "neutral"
                }
              >
                {watcherState === "live"
                  ? "Live"
                  : watcherState === "reconnecting"
                    ? "Reconnecting"
                    : "Offline"}
              </Badge>
            </span>
          )}
          <span className="rounded-full bg-blush-100 px-2.5 py-0.5 text-xs font-medium text-blush-600">
            {stellarConfig.name}
          </span>
          {publicKey && (
            <div className="flex items-center gap-2">
              <span className="max-w-[10rem] truncate font-mono text-xs text-dim">
                {publicKey.slice(0, 6)}…{publicKey.slice(-6)}
              </span>
              <Button variant="ghost" onClick={lock}>
                Lock
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  setAcknowledged(false);
                  setConfirmOpen(true);
                }}
              >
                Log out
              </Button>
            </div>
          )}
        </div>
      </div>
      {!isCreate && walletStatus === "unlocked" && (
        <nav className="flex items-center gap-1 border-t border-blush-200 px-4 py-2 sm:hidden">
          {TABS.map((tab) => (
            <Link
              key={tab.href}
              href={tab.href}
              className={`rounded-xl px-3 py-1.5 text-sm ${
                pathname === tab.href
                  ? "bg-blush-100 font-medium text-blush-600"
                  : "text-dim"
              }`}
            >
              {tab.label}
            </Link>
          ))}
        </nav>
      )}

      <Dialog
        open={confirmOpen && walletStatus === "unlocked"}
        onClose={closeConfirm}
        labelledBy="logout-dialog-title"
        describedBy="logout-dialog-summary"
      >
        <h2 id="logout-dialog-title" className="text-base font-semibold text-ink">
          Log out and delete this wallet?
        </h2>
        <div id="logout-dialog-summary" className="mt-2 space-y-2 text-sm text-ink">
          <p>
            Account{" "}
            <span className="font-mono text-xs">
              {publicKey ? `${publicKey.slice(0, 6)}\u2026${publicKey.slice(-6)}` : ""}
            </span>
          </p>
          <p>
            Log out deletes the encrypted wallet stored in this browser. Your funds stay
            on-chain, but only your secret-key backup can restore access to them. There is
            no password recovery.
          </p>
          <p>
            Lock is different: it keeps the stored wallet in this browser and only clears
            the key from memory, so your password can unlock it again.
          </p>
          <p className="font-medium text-danger">
            If you do not have the secret key saved somewhere safe, cancel now and back it
            up first.
          </p>
        </div>
        <label className="mt-4 flex items-start gap-2 text-sm text-ink">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(e) => setAcknowledged(e.target.checked)}
            className="mt-0.5 accent-blush-500"
          />
          I understand this deletes the wallet from this browser, and I have my secret-key
          backup saved somewhere safe.
        </label>
        <div className="mt-5 flex justify-end gap-3">
          <Button variant="secondary" onClick={closeConfirm}>
            Cancel
          </Button>
          <Button variant="danger" disabled={!acknowledged} onClick={doLogout}>
            Delete wallet and log out
          </Button>
        </div>
      </Dialog>
    </header>
  );
}
