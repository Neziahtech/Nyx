"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { useWallet } from "./WalletProvider";

const DESTINATIONS = [
  { href: "/", label: "Dashboard", icon: "M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3z" },
  { href: "/send", label: "Send", icon: "M12 3l7 7h-4v11h-6V10H5z" },
  { href: "/receive", label: "Receive", icon: "M12 21l-7-7h4V3h6v11h4z" },
  {
    href: "/trustlines",
    label: "Trustlines",
    icon: "M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1.7-1.7",
  },
];

/**
 * Thumb-reach navigation for small screens (issue #144). Rendered only
 * inside the unlocked app shell — never on /create or /unlock, and hidden
 * at the `sm` breakpoint where the header nav takes over. It yields while
 * a form field is focused so the software keyboard and sticky confirm
 * actions are never covered.
 */
export function BottomNav() {
  const pathname = usePathname();
  const { walletStatus } = useWallet();
  const [fieldFocused, setFieldFocused] = useState(false);

  useEffect(() => {
    const isField = (el: EventTarget | null) =>
      el instanceof HTMLElement &&
      (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT");
    const onFocusIn = (e: FocusEvent) => setFieldFocused(isField(e.target));
    const onFocusOut = () => setFieldFocused(false);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, []);

  if (walletStatus !== "unlocked") return null;
  if (pathname === "/create" || pathname === "/unlock") return null;
  if (fieldFocused) return null;

  return (
    <nav
      aria-label="Quick navigation"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-blush-200 bg-white pb-[env(safe-area-inset-bottom)] sm:hidden"
    >
      <ul className="mx-auto flex w-full max-w-3xl items-stretch">
        {DESTINATIONS.map((dest) => {
          const active = pathname === dest.href;
          return (
            <li key={dest.href} className="flex-1">
              <Link
                href={dest.href}
                aria-current={active ? "page" : undefined}
                className={`flex min-h-[44px] flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-xs ${
                  active ? "font-semibold text-blush-600" : "text-dim"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`h-0.5 w-8 rounded-full ${active ? "bg-blush-500" : "bg-transparent"}`}
                />
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  className="h-5 w-5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d={dest.icon} />
                </svg>
                {dest.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
