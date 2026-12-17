import { TrustlineManager } from "../../components/TrustlineManager";
import { OpenOffers } from "../../components/OpenOffers";

/** Trustlines page: view, add, and remove trustlines for custom assets. */
export default function TrustlinesPage() {
  return (
    <div className="flex flex-col gap-5">
      <TrustlineManager />
      <OpenOffers />
    </div>
  );
}
