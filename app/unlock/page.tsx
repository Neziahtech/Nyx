"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "../../components/ui/Button";
import { Card, CardTitle } from "../../components/ui/Card";
import { FormErrorSummary } from "../../components/ui/FormErrorSummary";
import { Input } from "../../components/ui/Input";
import { useWallet } from "../../components/WalletProvider";
import { INACTIVITY_TIMEOUT_MS } from "../../lib/wallet/session";
import {
  KeystoreMissingError,
  storedPublicKey,
  unlockWithPassword,
} from "../../lib/wallet/wallet";
import { KeystoreCorruptedError } from "../../lib/wallet/storage";
import { WalletPasswordError } from "../../lib/wallet/keystore";
import { friendlyErrorMessage } from "../../lib/errors";

/**
 * Unlock screen: decrypts the stored wallet blob with the user's password
 * and opens an in-memory session. A wrong password and damaged data show
 * the same generic message. If no wallet exists here, the user is sent to
 * /create.
 */
export default function UnlockPage() {
  const router = useRouter();
  const { friendlyError } = useWallet();

  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [corrupted, setCorrupted] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [submitCount, setSubmitCount] = useState(0);
  const errorSummaryRef = useRef<HTMLDivElement>(null);

  // Read the stored wallet's identity (never its key material) on mount.
  useEffect(() => {
    try {
      const stored = storedPublicKey();
      if (stored === null) {
        router.replace("/create");
        return;
      }
      // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing from localStorage (external system) on mount
      setPublicKey(stored);
    } catch (e) {
      if (e instanceof KeystoreCorruptedError || e instanceof KeystoreMissingError) {
        setCorrupted(true);
        return;
      }
      console.error(friendlyErrorMessage(e));
      setError(friendlyError(e));
    }
  }, [router, friendlyError]);

  const minutes = Math.round(INACTIVITY_TIMEOUT_MS / 60_000);

  useEffect(() => {
    if (submitCount > 0) {
      errorSummaryRef.current?.focus();
    }
  }, [submitCount]);

  const submit = async () => {
    if (busy) return;
    if (!password) {
      setError("Enter your wallet password.");
      setSubmitCount((c) => c + 1);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await unlockWithPassword(password);
      setPassword("");
      router.replace("/");
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      // WalletPasswordError already carries a generic, non-revealing message.
      setError(
        e instanceof WalletPasswordError
          ? e.message
          : e instanceof KeystoreCorruptedError || e instanceof KeystoreMissingError
            ? e.message
            : friendlyError(e)
      );
      setSubmitCount((c) => c + 1);
    } finally {
      setBusy(false);
    }
  };

  if (corrupted) {
    return (
      <Card className="mx-auto max-w-md">
        <CardTitle>Wallet data unreadable</CardTitle>
        <p className="text-sm text-ink">
          The stored wallet data is damaged and cannot be decrypted. If you have your
          secret key backed up, you can create or import a fresh wallet — this replaces
          the damaged data.
        </p>
        <div className="mt-4">
          <Button onClick={() => router.replace("/create")}>Set up a wallet</Button>
        </div>
      </Card>
    );
  }

  return (
    <Card className="mx-auto max-w-md">
      <CardTitle>Unlock your wallet</CardTitle>
      {publicKey && (
        <p className="text-sm text-dim">
          Stored account:{" "}
          <span className="font-mono text-xs text-ink">
            {publicKey.slice(0, 8)}…{publicKey.slice(-8)}
          </span>
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        noValidate
        className="mt-4 flex flex-col gap-4"
      >
        <FormErrorSummary
          ref={errorSummaryRef}
          errors={error ? [{ fieldId: "unlock-password", message: error }] : []}
        />
        <Input
          id="unlock-password"
          label="Password"
          type="password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            if (error) setError(null);
          }}
          error={error ?? undefined}
          hint="Enter the password you chose when creating or importing this wallet."
          required
          autoComplete="current-password"
          autoFocus
        />
        <div>
          <Button type="submit" disabled={busy}>
            {busy ? "Unlocking…" : "Unlock"}
          </Button>
        </div>
        <p className="text-xs text-dim">
          The key stays in memory only while unlocked and locks itself after {minutes}{" "}
          minutes of inactivity or when this tab closes. Password recovery does not exist
          — your secret key backup is the only way back in.
        </p>
      </form>
    </Card>
  );
}
