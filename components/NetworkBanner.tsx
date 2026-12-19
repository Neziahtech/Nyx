import Link from "next/link";

import { stellarConfig } from "../lib/stellar/config";
import { SiteOrigin } from "./VerifySite";

/**
 * Always-visible network banner.
 *
 * A public testnet wallet gets opened by people who paste real secret keys and
 * expect real balances, so the network is stated on every screen — including
 * `/create` and `/unlock`, which is where the wrong key gets imported. This is
 * deliberately outside `WalletGate` so it also renders while locked.
 *
 * Server component: the network comes from build-time config and never
 * changes at runtime.
 */
export function NetworkBanner() {
  const isTestnet = stellarConfig.name === "testnet";

  return (
    <div
      className={`border-b px-4 py-1.5 text-center text-xs ${
        isTestnet
          ? "border-blush-200 bg-blush-100 text-ink"
          : "border-danger/30 bg-danger/10 text-danger"
      }`}
    >
      <span className="font-semibold uppercase tracking-wide">{stellarConfig.name}</span>
      <span className="mx-2 text-dim" aria-hidden="true">
        ·
      </span>
      {isTestnet ? (
        <span>
          Funds here have no value. Never import a secret key that holds real assets.
        </span>
      ) : (
        <span>
          Real funds. Transactions are irreversible — double-check every address.
        </span>
      )}
      <span className="mx-2 text-dim" aria-hidden="true">
        ·
      </span>
      <SiteOrigin />
      <span className="mx-2 text-dim" aria-hidden="true">
        ·
      </span>
      <a
        className="font-medium text-blush-500 hover:text-blush-600"
        href={stellarConfig.explorerBaseUrl}
        target="_blank"
        rel="noreferrer"
      >
        Explorer
      </a>
      {stellarConfig.friendbotUrl && (
        <>
          <span className="mx-2 text-dim" aria-hidden="true">
            ·
          </span>
          <a
            className="font-medium text-blush-500 hover:text-blush-600"
            href={stellarConfig.friendbotUrl}
            target="_blank"
            rel="noreferrer"
          >
            Friendbot
          </a>
        </>
      )}
      <span className="mx-2 text-dim" aria-hidden="true">
        ·
      </span>
      <Link className="font-medium text-blush-500 hover:text-blush-600" href="/status">
        Status
      </Link>
    </div>
  );
}
