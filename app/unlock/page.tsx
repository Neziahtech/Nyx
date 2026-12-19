"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { VerifySiteNotice } from "../../components/VerifySite";
import { Button } from "../../components/ui/Button";
import { Card, CardTitle } from "../../components/ui/Card";
import { Input } from "../../components/ui/Input";
import { useWallet } from "../../components/WalletProvider";
import { INACTIVITY_TIMEOUT_MS } from "../../lib/wallet/session";
import { KeystoreMissingError, unlockWithPassword } from "../../lib/wallet/wallet";
import {
  KeystoreCorruptedError,
  inspectStoredWallet,
  type DamagedKeystoreReason,
  type StoredWalletState,
} from "../../lib/wallet/storage";
import { WalletPasswordError } from "../../lib/wallet/keystore";
import { friendlyErrorMessage } from "../../lib/errors";
import { lockReasonCopy } from "../../lib/auto-lock-ui";

/** What the unlock screen should render for the current storage state. */
type ViewState =
  | { kind: "checking" }
  | { kind: "locked"; publicKey: string }
  | { kind: "damaged"; reason: DamagedKeystoreReason }
  | { kind: "unavailable" };

function damagedCopy(reason: DamagedKeystoreReason): string {
  if (reason === "newer-version") {
    return "This browser holds a wallet saved by a newer version of Nyx. This build cannot read it. Open the same site with the newer build to unlock it.";
  }
  if (reason === "unsupported-version") {
    return "This browser holds wallet data in a schema version this build does not support. It cannot be unlocked here.";
  }
  return "The stored wallet data is damaged and cannot be decrypted. This is not an empty browser profile — Nyx has not deleted anything.";
}

/**
 * Unlock screen: decrypts the stored wallet blob with the user's password
 * and opens an in-memory session. A wrong password and tampered data show
 * the same generic message. "No wallet", "locked wallet", "damaged wallet",
 * and "storage unavailable" are distinct states; damaged data is never
 * erased unless the user explicitly confirms replacing it.
 */
export default function UnlockPage() {
  const router = useRouter();
  const { friendlyError, lockReason } = useWallet();

  const [view, setView] = useState<ViewState>({ kind: "checking" });
  const [replaceAcknowledged, setReplaceAcknowledged] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Read the stored wallet's identity (never its key material) on mount.
  useEffect(() => {
    try {
      const stored: StoredWalletState = inspectStoredWallet();
      if (stored.state === "missing") {
        router.replace("/create");
        return;
      }
      if (stored.state === "damaged") {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing from localStorage (external system) on mount
        setView({ kind: "damaged", reason: stored.reason });
        return;
      }
      if (stored.state === "unavailable") {
        setView({ kind: "unavailable" });
        return;
      }
      setView({ kind: "locked", publicKey: stored.keystore.publicKey });
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      // Unknown storage access failure: do not crash or treat as no wallet.
      setView({ kind: "unavailable" });
    }
  }, [router]);

  const minutes = Math.round(INACTIVITY_TIMEOUT_MS / 60_000);
  const lockedCopy = lockReason ? lockReasonCopy(lockReason, minutes) : null;

  const submit = async () => {
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      await unlockWithPassword(password);
      setPassword("");
      router.replace("/");
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      if (e instanceof KeystoreCorruptedError) {
        const stored = inspectStoredWallet();
        setView(
          stored.state === "damaged"
            ? { kind: "damaged", reason: stored.reason }
            : { kind: "damaged", reason: "invalid-shape" }
        );
        return;
      }
      // WalletPasswordError already carries a generic, non-revealing message.
      setError(
        e instanceof WalletPasswordError
          ? e.message
          : e instanceof KeystoreMissingError
            ? e.message
            : friendlyError(e)
      );
    } finally {
      setBusy(false);
    }
  };

  if (view.kind === "checking") {
    return (
      <Card className="mx-auto max-w-md">
        <p role="status" className="text-sm text-dim">
          Checking stored wallet…
        </p>
      </Card>
    );
  }

  if (view.kind === "unavailable") {
    return (
      <Card className="mx-auto max-w-md">
        <CardTitle>Wallet storage is unavailable</CardTitle>
        <p className="text-sm text-ink">
          This browser is blocking site storage, so Nyx cannot read or save a wallet. This
          is different from having no wallet: allow site storage for this origin, or leave
          private browsing, then reload.
        </p>
        <div className="mt-4">
          <Button onClick={() => window.location.reload()}>Reload</Button>
        </div>
      </Card>
    );
  }

  if (view.kind === "damaged") {
    return (
      <Card className="mx-auto max-w-md">
        <CardTitle>Wallet data is damaged</CardTitle>
        <div className="space-y-3 text-sm text-ink">
          <p role="status">{damagedCopy(view.reason)}</p>
          <p>
            Your funds stay on-chain and are not affected by local storage damage. Nyx
            cannot decrypt damaged data or recover your password.
          </p>
          <ul className="list-disc space-y-2 pl-5 text-dim">
            <li>
              <span className="text-ink">If you saved your secret key:</span> import it
              into a new wallet. That replaces the damaged data in this browser.
            </li>
            <li>
              <span className="text-ink">If you did not save your secret key:</span> do
              not erase this browser profile. Keep it and ask for recovery help first.
            </li>
          </ul>
        </div>
        <label className="mt-4 flex items-start gap-2 text-sm text-ink">
          <input
            type="checkbox"
            checked={replaceAcknowledged}
            onChange={(e) => setReplaceAcknowledged(e.target.checked)}
            className="mt-0.5 accent-blush-500"
          />
          I understand that setting up a new wallet replaces the damaged data in this
          browser, and I have my secret key backup if I need it.
        </label>
        <div className="mt-4">
          <Button
            onClick={() => router.replace("/create")}
            disabled={!replaceAcknowledged}
          >
            Replace damaged data and set up a wallet
          </Button>
        </div>
      </Card>
    );
  }

  const { publicKey } = view;
  return (
    <div className="mx-auto flex max-w-md flex-col gap-4">
      <Card>
        <CardTitle>Unlock your wallet</CardTitle>
        {lockedCopy && (
          <div
            role="status"
            className="mb-4 rounded-xl border border-blush-200 bg-blush-50 px-3 py-2 text-xs text-ink"
          >
            <p className="font-medium">{lockedCopy.title}</p>
            <p className="mt-1 text-dim">{lockedCopy.body}</p>
          </div>
        )}
        <p className="text-sm text-dim">
          Stored account:{" "}
          <span className="font-mono text-xs text-ink">
            {publicKey.slice(0, 8)}…{publicKey.slice(-8)}
          </span>
        </p>
        <div className="mt-4 flex flex-col gap-4">
          <Input
            label="Password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            autoFocus
            hint="Nyx asks for your password only here, to decrypt the wallet stored in this browser. Nyx support will never ask for your password or secret key."
          />
          {error && <p className="text-sm text-danger">{error}</p>}
          <div>
            <Button
              onClick={() => void submit()}
              disabled={busy || password.length === 0}
            >
              {busy ? "Unlocking…" : "Unlock"}
            </Button>
          </div>
          <p className="text-xs text-dim">
            The key stays in memory only while unlocked and locks itself after {minutes}{" "}
            minutes of inactivity or when this tab closes. Password recovery does not
            exist — your secret key backup is the only way back in.
          </p>
        </div>
      </Card>
      <VerifySiteNotice variant="unlock" />
    </div>
  );
}
