import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Docs consistency check for issue #28 (ADR 0003). The ADR is docs-only, so
 * this test guards its acceptance traceability: every required area, key
 * file inventory entry, edge case, migration topic, and follow-up split is
 * present. It does not test production code.
 */

const ADR_PATH = join(process.cwd(), "docs/adr/0003-multi-account-model.md");
const adr = readFileSync(ADR_PATH, "utf8");

describe("ADR 0003 multi-account model", () => {
  it("has decision, alternatives, migration outline, and sign-off sections", () => {
    expect(adr).toContain("## 1. Single-account assumption inventory");
    expect(adr).toContain("## 2. Decisions");
    expect(adr).toContain("Alternatives rejected");
    expect(adr).toContain("## 3. Storage and schema migration proposal");
    expect(adr).toContain("### 3.2 Migration from v1");
    expect(adr).toContain("### 3.3 Rollback and downgrade");
    expect(adr).toContain("## 5. Edge-case decisions");
    expect(adr).toContain("## 8. Maintainer sign-off");
    expect(adr).toContain("Pending");
  });

  it("inventories every required single-account file", () => {
    const requiredFiles = [
      "lib/wallet/storage.ts",
      "lib/wallet/keystore.ts",
      "lib/wallet/session.ts",
      "lib/wallet/wallet.ts",
      "components/WalletProvider.tsx",
      "components/WalletGate.tsx",
      "components/Header.tsx",
      "components/BalanceList.tsx",
      "components/HistoryList.tsx",
      "components/SendForm.tsx",
      "components/ReceiveCard.tsx",
      "components/TrustlineManager.tsx",
      "app/page.tsx",
      "app/send/page.tsx",
      "app/receive/page.tsx",
      "app/trustlines/page.tsx",
      "app/unlock/page.tsx",
      "app/create/page.tsx",
      "app/status/page.tsx",
    ];
    for (const file of requiredFiles) {
      expect(adr, `missing inventory entry for ${file}`).toContain(`\`${file}\``);
    }
  });

  it("decides lock semantics, wrong-account send prevention, and label rules", () => {
    expect(adr).toContain("One password unlocks all accounts");
    expect(adr).toContain("### 2.4 Lock, unlock, logout, and deletion semantics");
    expect(adr).toContain("### 2.5 Wrong-account send prevention");
    expect(adr).toContain("Wrong-account send");
    expect(adr).toContain("Duplicate labels");
    expect(adr).toContain("lookalike Unicode");
    expect(adr).toContain("fingerprint");
    expect(adr).toContain("NFKC");
  });

  it("covers every edge case named in the issue", () => {
    expect(adr).toContain("Switching account with a half-filled send form");
    expect(adr).toContain("Two accounts with identical labels");
    expect(adr).toContain("Deleting the currently selected account");
    expect(adr).toContain("One account unfunded while another funded");
  });

  it("splits follow-up work into maintainer-only and UI issues with complexity", () => {
    expect(adr).toContain("Maintainer-only (keystore/session/storage)");
    expect(adr).toContain("UI (can follow the interfaces");
    expect(adr).toContain("| M1");
    expect(adr).toContain("| U1");
    expect(adr).toContain("High");
    expect(adr).toContain("Medium");
  });

  it("keeps recovery docs aligned with migration and overwrite rules", () => {
    const recovery = readFileSync(join(process.cwd(), "docs/recovery.md"), "utf8");
    expect(recovery).toContain("Never silently overwrite");
    expect(recovery).toContain("Restore-from-backup");
    expect(recovery).toContain("## Migration rehearsal");
  });
});
