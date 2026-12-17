import { AnchorFlow } from "../../components/AnchorFlow";

/**
 * Anchors page: SEP-24 interactive deposit/withdraw through a reviewed,
 * allowlisted anchor. The allowlist ships empty, so AnchorFlow honestly
 * reports that no anchor is configured until a maintainer adds one.
 */
export default function AnchorsPage() {
  return <AnchorFlow />;
}
