import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const guide = readFileSync(join(process.cwd(), "docs/i18n.md"), "utf8");

function doNotTranslateSection(): string {
  const start = guide.indexOf("## Do not translate");
  const end = guide.indexOf("## Glossary", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return guide.slice(start, end);
}

describe("i18n glossary do-not-translate list", () => {
  const protectedTerms = [
    "`XLM`",
    "`Stellar`",
    "`Nyx`",
    "`Horizon`",
    "`Friendbot`",
    "`Soroban`",
    "`testnet`",
    "`mainnet`",
    "`{amount}`",
    "`{minutes}`",
    "`{address}`",
  ];

  it.each(protectedTerms)("keeps %s verbatim in the section", (term) => {
    expect(doNotTranslateSection()).toContain(term);
  });

  it("keeps both network names in the same warning", () => {
    const section = doNotTranslateSection();
    expect(section).toContain("`testnet` and `mainnet`");
  });
});
