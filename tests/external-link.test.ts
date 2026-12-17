import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { isAllowedExternalHref } from "../components/ui/ExternalLink";
import { explorerAccountUrl, explorerTxUrl, stellarConfig } from "../lib/stellar/config";

describe("ExternalLink allowlist", () => {
  it("allows configured explorer and Friendbot origins", () => {
    expect(isAllowedExternalHref(explorerTxUrl("abc123"))).toBe(true);
    expect(isAllowedExternalHref(explorerAccountUrl("GABC"))).toBe(true);
    if (stellarConfig.friendbotUrl) {
      expect(isAllowedExternalHref(`${stellarConfig.friendbotUrl}/?addr=GABC`)).toBe(
        true
      );
    }
  });

  it("rejects non-allowlisted origins, http://, javascript:, and malformed hrefs", () => {
    expect(isAllowedExternalHref("https://evil.example.com/phish")).toBe(false);
    expect(isAllowedExternalHref("http://stellar.expert/explorer/testnet")).toBe(false);
    expect(isAllowedExternalHref("javascript:alert(1)")).toBe(false);
    expect(isAllowedExternalHref("not a url")).toBe(false);
    expect(isAllowedExternalHref("")).toBe(false);
  });

  it("migrates all external anchors in components to ExternalLink", () => {
    const files = [
      "components/BalanceList.tsx",
      "components/HistoryList.tsx",
      "components/NetworkBanner.tsx",
      "components/ReceiveCard.tsx",
      "components/SendForm.tsx",
    ];
    for (const file of files) {
      const src = readFileSync(resolve(process.cwd(), file), "utf8");
      expect(src, `${file} should use ExternalLink`).toContain("ExternalLink");
      expect(src, `${file} should not hand-write target="_blank"`).not.toContain(
        'target="_blank"'
      );
    }
  });
});
