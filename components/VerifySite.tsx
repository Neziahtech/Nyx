"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

import { Card, CardTitle } from "./ui/Card";

/**
 * Anti-phishing cues (issue #23).
 *
 * In-page visual elements can be cloned pixel-for-pixel, so nothing here
 * claims to prove authenticity. These components show the current origin,
 * remind the user to check the browser address bar and use bookmarks or a
 * password manager bound to the origin, and state what Nyx will never ask
 * for. They never read the keystore or reveal account information.
 */

/** Show the current browser origin once mounted (SSR renders a neutral placeholder). */
export function SiteOrigin() {
  const [origin, setOrigin] = useState<string | null>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reading browser-only window.location.origin on mount
    setOrigin(window.location.origin);
  }, []);

  return (
    <span>
      <span className="font-medium">Site:</span>{" "}
      <span className="break-all font-mono">{origin ?? "checking…"}</span>
    </span>
  );
}

/** Reminder shown beside the unlock/create forms (never blocking either flow). */
export function VerifySiteNotice({ variant }: { variant: "unlock" | "create" }) {
  return (
    <aside
      aria-label="Verify this site before entering secrets"
      className="rounded-xl border border-blush-200 bg-white px-4 py-3 text-xs text-ink"
    >
      <p className="font-semibold">Check the site before you enter anything</p>
      <p className="mt-1 text-dim">
        You are on <SiteOrigin />. Open Nyx from the bookmark you saved, not from a link
        someone sent you. A password manager that fills only on this exact origin adds a
        second check.
      </p>
      {variant === "unlock" ? (
        <p className="mt-1 text-dim">
          Nyx asks for your password only on this unlock screen, to decrypt the wallet
          stored in this browser. Nyx support will never ask for your password or your
          secret key.
        </p>
      ) : (
        <p className="mt-1 text-dim">
          Nyx asks for a password here only to encrypt your wallet in this browser. It
          asks for your secret key only if you choose import on this page. Nyx support
          will never ask for your password or secret key by email, chat, or message.
        </p>
      )}
      <p className="mt-1 text-dim">
        If the address bar does not match the Nyx site you bookmarked, close this page.{" "}
        <Link
          href="/status#verify"
          className="font-medium text-blush-500 hover:text-blush-600"
        >
          How to verify Nyx
        </Link>
      </p>
    </aside>
  );
}

/** In-app help section on /status (public so it also works while locked). */
export function VerifySiteHelp() {
  return (
    <div id="verify">
      <Card>
        <CardTitle>Verify you are on the real Nyx</CardTitle>
        <p className="text-sm text-ink">
          An in-page logo, badge, or message cannot prove this site is genuine — a clone
          can copy every pixel. Check the browser and your habits instead:
        </p>
        <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-dim">
          <li>
            <span className="font-medium text-ink">Address bar and bookmarks:</span> check
            the origin shown above matches the Nyx address you saved. Open Nyx from a
            bookmark, not from a link in email, chat, or a shortened or redirected URL. If
            a link redirects, stop and check the address bar again after it lands.
          </li>
          <li>
            <span className="font-medium text-ink">Password manager:</span> save your Nyx
            password under this exact origin. A password manager can bind the entry to the
            origin and only autofill there. If autofill does not offer your Nyx password,
            treat that as a warning and check the address before typing it.
          </li>
          <li>
            <span className="font-medium text-ink">Installed app (PWA):</span> a browser
            install is tied to the origin it was installed from. If you installed Nyx as
            an app, check where it came from; remove any app installed from a link or a
            lookalike origin, then install it again from your bookmarked address.
          </li>
          <li>
            <span className="font-medium text-ink">What Nyx asks for:</span> your password
            only on the unlock or create screens, and your secret key only when you choose
            import on the create screen. Nyx support will never ask for your password or
            secret key by email, chat, or message.
          </li>
        </ul>

        <h3 className="mt-4 text-sm font-semibold text-ink">
          If you entered your password or secret key on a suspect site
        </h3>
        <p className="mt-1 text-sm text-dim">Stay calm and act in this order:</p>
        <ol className="mt-2 list-decimal space-y-2 pl-5 text-sm text-dim">
          <li>Do not reuse that password on your real Nyx wallet.</li>
          <li>
            From a clean device or browser profile, open Nyx from the address you know and
            create a fresh wallet with a new secret key.
          </li>
          <li>
            Move all assets from the old account to the new account right away. Anyone
            with the exposed key or password can move funds at any time.
          </li>
          <li>
            Treat the old secret key as burned. Changing the password does not rotate the
            key.
          </li>
          <li>
            Report the clone to the maintainers using{" "}
            <a
              className="font-medium text-blush-500 hover:text-blush-600"
              href="https://github.com/NoctraHQ/Nyx/security"
              target="_blank"
              rel="noreferrer"
            >
              GitHub private vulnerability reporting
            </a>
            . Include the lookalike address and a screenshot; never include your password
            or secret key.
          </li>
        </ol>

        <p className="mt-4 rounded-xl bg-blush-100 px-3 py-2 text-xs text-ink">
          Testnet note: this build targets testnet, where funds have no value. Testnet
          branding does not imply any mainnet safety guarantee.
        </p>
      </Card>
    </div>
  );
}
