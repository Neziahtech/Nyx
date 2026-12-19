import { RecentTrades } from "../../components/RecentTrades";
import { TrustlineManager } from "../../components/TrustlineManager";

/**
 * Trustlines page: view, add, and remove trustlines for custom assets, plus
 * a read-only view of recent DEX trades for pairs the account trusts.
 */
export default function TrustlinesPage() {
  return (
    <div className="flex flex-col gap-5">
      <TrustlineManager />
      <RecentTrades />
    </div>
  );
}
