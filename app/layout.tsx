import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { Inter } from "next/font/google";

import "./globals.css";
import { BottomNav } from "../components/BottomNav";
import { Header } from "../components/Header";
import { NetworkBanner } from "../components/NetworkBanner";
import { WalletGate } from "../components/WalletGate";
import { WalletProvider } from "../components/WalletProvider";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter" });

/**
 * The commit this build came from. Read as a literal so Next inlines it into
 * the bundle; set by the Netlify build command, "local" elsewhere.
 */
const BUILD_COMMIT = process.env.NEXT_PUBLIC_COMMIT_SHA ?? "local";

// viewport-fit=cover lets the bottom navigation respect the device
// safe-area inset (issue #144) instead of sitting under the home indicator.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export const metadata: Metadata = {
  title: "Nyx — Stellar wallet",
  description:
    "A soft, clean Stellar wallet: send and receive XLM and custom assets on testnet.",
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en" className={inter.variable}>
      <body className="flex min-h-screen flex-col font-sans">
        <WalletProvider>
          {/* Outside the gate: the network must be visible even while locked
              and on /create, where a key gets imported. */}
          <NetworkBanner />
          <WalletGate>
            <Header />
            <main className="mx-auto w-full max-w-3xl px-4 pb-28 pt-8 sm:pb-16">{children}</main>
            <BottomNav />
          </WalletGate>
        </WalletProvider>
        <footer className="mx-auto mt-auto w-full max-w-3xl px-4 pb-24 text-center text-xs text-dim sm:pb-8">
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
