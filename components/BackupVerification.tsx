"use client";

import { useEffect, useRef, useState } from "react";

import { Button } from "./ui/Button";
import { Input } from "./ui/Input";
import { useWallet } from "./WalletProvider";
import {
  MAX_BACKUP_VERIFICATION_ATTEMPTS,
  matchesCreatedSecret,
  secretMatchesPublicKey,
} from "../lib/wallet/backup";

/**
 * Guided backup verification (issue #29).
 *
 * The user re-types their secret key from their offline backup into a
 * masked field. The input is compared in memory only — never logged,
 * persisted, or transmitted — and is cleared on lock, navigation/unmount,
 * success, and exhausted attempts. Paste is disabled so verification
 * proves the backup itself was recorded, not copied from the screen
 * (documented policy; see docs/testing-checklist.md). This component never
 * displays the secret: the create flow's existing backup step remains the
 * only secret-display surface.
 */
export function BackupVerification({
  mode,
  createdSecret,
  publicKey,
  onVerified,
  onSkip,
  onRestart,
}: {
  mode: "create" | "later";
  /** Create mode only: the secret the backup step just showed. */
  createdSecret?: string;
  /** Later mode: the stored wallet's G-address to match against. */
  publicKey?: string;
  onVerified: () => void;
  /** Create mode: explicit skip, recorded as unverified by the caller. */
  onSkip?: () => void;
  /** Create mode: abandon this wallet and restart creation safely. */
  onRestart?: () => void;
}) {
  const { walletStatus } = useWallet();
  const [value, setValue] = useState("");
  const [attempts, setAttempts] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [pasteNotice, setPasteNotice] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const exhausted = attempts >= MAX_BACKUP_VERIFICATION_ATTEMPTS;

  // Clear the secret input on lock and on unmount/navigation.
  useEffect(() => {
    if (walletStatus === "locked" || walletStatus === "none") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clearing secret input on lock (security)
      setValue("");
    }
  }, [walletStatus]);
  useEffect(() => () => setValue(""), []);

  const verify = () => {
    if (exhausted || value.trim().length === 0) return;
    const ok =
      mode === "create" && createdSecret
        ? matchesCreatedSecret(value, createdSecret)
        : publicKey
          ? secretMatchesPublicKey(value, publicKey)
          : false;
    setValue("");
    if (ok) {
      setError(null);
      onVerified();
      return;
    }
    const next = attempts + 1;
    setAttempts(next);
    setError(
      next >= MAX_BACKUP_VERIFICATION_ATTEMPTS
        ? "That still does not match. Verification is paused so a guessing attempt cannot continue — check your written backup carefully, then restart verification."
        : `That does not match your backup. Check each character and try again (${MAX_BACKUP_VERIFICATION_ATTEMPTS - next} attempt${MAX_BACKUP_VERIFICATION_ATTEMPTS - next === 1 ? "" : "s"} left).`
    );
    inputRef.current?.focus();
  };

  const restartVerification = () => {
    setAttempts(0);
    setError(null);
    setValue("");
    inputRef.current?.focus();
  };

  return (
    <div>
      <p className="text-sm text-ink">
        {mode === "create"
          ? "Prove your backup works: type the secret key from where you saved it (not from this screen). If you cannot reproduce it now, you would not be able to recover this wallet later."
          : "Type the secret key from your offline backup to confirm it still recovers this wallet. Nyx compares it in memory only and never stores or sends it."}
      </p>
      <p className="mt-2 text-xs text-dim">
        Store your backup offline, on paper or metal — not in a screenshot, photo, or
        cloud note. Nyx and anyone claiming to be Nyx support will{" "}
        <span className="font-medium text-ink">never</span> ask for your secret key. Only
        ever type it into Nyx itself, on a device you trust.
      </p>
      <div className="mt-4">
        <Input
          ref={inputRef}
          label="Secret key from your backup"
          type="password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onPaste={(e) => {
            // Policy: no paste, so this proves the recorded backup.
            e.preventDefault();
            setPasteNotice(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") verify();
          }}
          error={error ?? undefined}
          hint={
            pasteNotice
              ? "Paste is disabled here on purpose — type it from your written backup."
              : "Masked as you type. Cleared when you lock or leave this screen."
          }
          autoComplete="off"
          spellCheck={false}
          disabled={exhausted}
          aria-describedby="backup-verification-status"
        />
      </div>
      <p id="backup-verification-status" aria-live="polite" className="sr-only">
        {error ?? ""}
      </p>
      <div className="mt-4 flex flex-wrap gap-3">
        {!exhausted ? (
          <Button onClick={verify} disabled={value.trim().length === 0}>
            Verify backup
          </Button>
        ) : (
          <Button variant="secondary" onClick={restartVerification}>
            Restart verification
          </Button>
        )}
        {mode === "create" && onRestart && (
          <Button variant="ghost" onClick={onRestart}>
            Start over with a new wallet
          </Button>
        )}
        {mode === "create" && onSkip && (
          <Button variant="ghost" onClick={onSkip}>
            Skip for now (backup stays unverified)
          </Button>
        )}
      </div>
      {mode === "create" && (
        <p className="mt-2 text-xs text-dim">
          Skipping is allowed, but Nyx will keep showing an unverified-backup reminder
          until you verify. Failed attempts never lock you out of the wallet you just
          created — they only block marking the backup verified.
        </p>
      )}
    </div>
  );
}
