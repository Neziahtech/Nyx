import { AnchorFlow } from "../../components/AnchorFlow";

/**
 * Anchors page: SEP-24 interactive deposit/withdraw through a reviewed,
 * allowlisted anchor (Stellar's practice test anchor, testnet only). AnchorFlow honestly
 * labels it as practice (no real cash) and reports honestly when no anchor is enabled on the configured network.
 */
export default function AnchorsPage() {
  return <AnchorFlow />;
}
