"use client";

import { useEffect, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";

import { useWallet } from "./WalletProvider";
import { gateDecision } from "../lib/wallet/gate";

/**
 * Client-side redirect rules for the self-custody wallet: no wallet stored
 * -> /create, wallet stored but locked -> /unlock. Protected pages render
 * nothing until the session is unlocked, so their components can assume a
 * public key exists. localStorage is browser-only, so this must be a client
 * component; middleware cannot see the keystore blob.
 *
 * The decision table lives in `lib/wallet/gate.ts` (issue #21) so the
 * route-by-route lock invariants are unit-tested; this component only
 * applies the decision.
 */
export function WalletGate({ children }: { children: ReactNode }) {
  const { walletStatus } = useWallet();
  const pathname = usePathname();
  const router = useRouter();
  const decision = gateDecision(pathname, walletStatus);

  const redirectTo = decision.action === "redirect" ? decision.to : null;
  useEffect(() => {
    if (redirectTo) router.replace(redirectTo);
  }, [redirectTo, router]);

  if (decision.action !== "render") {
    // Being redirected (or still checking); render nothing rather than a
    // flash of protected data, including loading skeletons.
    return null;
  }
  return <>{children}</>;
}
