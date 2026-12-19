import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Inter } from "next/font/google";

import "./globals.css";
import { Header } from "../components/Header";
import { NetworkBanner } from "../components/NetworkBanner";
import { WalletGate } from "../components/WalletGate";
import { WalletProvider } from "../components/WalletProvider";
import { DISPLAY_PREFERENCES_SCRIPT } from "../lib/display-preferences";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter" });

/**
 * The commit this build came from. Read as a literal so Next inlines it into
 * the bundle; set by the Netlify build command, "local" elsewhere.
 */
const BUILD_COMMIT = process.env.NEXT_PUBLIC_COMMIT_SHA ?? "local";

export const metadata: Metadata = {
  title: "Nyx — Stellar wallet",
  description:
    "A soft, clean Stellar wallet: send and receive XLM and custom assets on testnet.",
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en" className={inter.variable} suppressHydrationWarning>
      <head>
        {/* Applies saved text size/density before first paint. */}
        <script dangerouslySetInnerHTML={{ __html: DISPLAY_PREFERENCES_SCRIPT }} />
      </head>
      <body className="flex min-h-screen flex-col font-sans">
        <WalletProvider>
          {/* Outside the gate: the network must be visible even while locked
              and on /create, where a key gets imported. */}
          <NetworkBanner />
          <WalletGate>
            <Header />
            <main className="mx-auto w-full min-w-0 max-w-3xl px-4 pb-16 pt-8">
              {children}
            </main>
          </WalletGate>
        </WalletProvider>
        <footer className="mx-auto mt-auto w-full max-w-3xl px-4 pb-8 text-center text-xs text-dim">
          Nyx · {process.env.NEXT_PUBLIC_STELLAR_NETWORK ?? "testnet"} · build{" "}
          <span className="font-mono">{BUILD_COMMIT}</span> ·{" "}
          <a className="underline hover:text-ink" href="/status">
            status
          </a>
        </footer>
      </body>
    </html>
  );
}
