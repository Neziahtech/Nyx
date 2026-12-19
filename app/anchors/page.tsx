import { AnchorFlow } from "../../components/AnchorFlow";
import { AnchorLedger } from "../../components/AnchorLedger";

/**
 * Anchors page: SEP-24 interactive deposit/withdraw through a reviewed,
 * allowlisted anchor (Stellar's practice test anchor, testnet only). AnchorFlow honestly
 * labels it as practice (no real cash) and reports honestly when no anchor is enabled on the configured network.
 */
export default function AnchorsPage() {
  return (
    <div className="flex flex-col gap-4">
      <AnchorFlow />
      <AnchorLedger />
    </div>
  );
}
