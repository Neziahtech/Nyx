/**
 * Route lock-state invariants (issue #21).
 *
 * The pure decision table behind `components/WalletGate.tsx`, extracted so
 * the invariant matrix can be unit-tested without a DOM or session
 * internals (which stay maintainer-only). WalletGate renders exactly what
 * this module decides; if a route ever violates an invariant, that is a
 * bug to file with reproduction, not a session-internals patch.
 */

export type WalletLifecycleStatus = "checking" | "none" | "locked" | "unlocked";

export interface RouteInvariant {
  path: string;
  access: "public" | "protected";
  /** Expected behaviour while locked / with no wallet / while checking. */
  lockedExpectation: string;
}

/**
 * Every app route and its locked-state expectation. New routes must be
 * added here and to docs/testing-checklist.md; a test enumerates
 * the app page files and fails if a route is missing from this matrix.
 */
export const ROUTE_MATRIX: RouteInvariant[] = [
  {
    path: "/",
    access: "protected",
    lockedExpectation:
      "Renders nothing (no balances/history/address, not even skeletons) and redirects to /unlock (or /create with no wallet). No Horizon account fetch.",
  },
  {
    path: "/send",
    access: "protected",
    lockedExpectation:
      "Renders nothing (no send form, balances, or address) and redirects to /unlock (or /create). No Horizon account fetch.",
  },
  {
    path: "/receive",
    access: "protected",
    lockedExpectation:
      "Renders nothing (no address/QR) and redirects to /unlock (or /create). No Horizon account fetch.",
  },
  {
    path: "/streams",
    access: "protected",
    lockedExpectation:
      "Renders nothing and redirects to /unlock (or /create). No Horizon/RPC account fetch.",
  },
  {
    path: "/trustlines",
    access: "protected",
    lockedExpectation:
      "Renders nothing (no trustline balances) and redirects to /unlock (or /create). No Horizon account fetch.",
  },
  {
    path: "/contracts",
    access: "protected",
    lockedExpectation:
      "Renders nothing and redirects to /unlock (or /create). No simulation/RPC fetch while locked.",
  },
  {
    path: "/anchors",
    access: "protected",
    lockedExpectation:
      "Renders nothing and redirects to /unlock (or /create). No anchor/Horizon fetch while locked.",
  },
  {
    path: "/status",
    access: "protected",
    lockedExpectation:
      "Renders nothing and redirects to /unlock (or /create); backup verification requires an unlocked session.",
  },
  {
    path: "/create",
    access: "public",
    lockedExpectation:
      "Renders the setup flow (create/import). Shows no existing wallet balances/history; replacing a stored wallet is warned about explicitly.",
  },
  {
    path: "/unlock",
    access: "public",
    lockedExpectation:
      "Renders the unlock form with only the stored account's short address. No balances/history and no Horizon account fetch before unlock.",
  },
];

export const PUBLIC_PATHS = ROUTE_MATRIX.filter((r) => r.access === "public").map(
  (r) => r.path
);

export type GateDecision =
  | { action: "render" }
  | { action: "render-nothing" }
  | { action: "redirect"; to: "/create" | "/unlock" };

/**
 * What WalletGate must do for a route + lifecycle status.
 *
 * - Public routes always render.
 * - Protected routes render only when unlocked.
 * - While checking (session restore racing first render) protected routes
 *   render nothing — no skeleton may leak sensitive data.
 * - Locked → /unlock, no wallet → /create; children never render.
 */
export function gateDecision(
  pathname: string,
  status: WalletLifecycleStatus
): GateDecision {
  if (PUBLIC_PATHS.includes(pathname)) return { action: "render" };
  if (status === "unlocked") return { action: "render" };
  if (status === "checking") return { action: "render-nothing" };
  return { action: "redirect", to: status === "none" ? "/create" : "/unlock" };
}

/** Sensitive wallet data may render only on a protected route when unlocked. */
export function sensitiveRenderAllowed(
  pathname: string,
  status: WalletLifecycleStatus
): boolean {
  return !PUBLIC_PATHS.includes(pathname) && status === "unlocked";
}

/**
 * Horizon account data may be fetched only while unlocked. A slow response
 * arriving after lock must be discarded by callers checking this again.
 */
export function canFetchAccountData(status: WalletLifecycleStatus): boolean {
  return status === "unlocked";
}
