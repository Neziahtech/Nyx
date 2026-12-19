import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Module-boundary check (#156).
 *
 * Scans every import in `app/`, `components/`, `lib/`, and `tests/` and fails
 * when one crosses a boundary documented in docs/architecture.md
 * ("Module boundaries"). Dependency-free on purpose: a small comment- and
 * string-aware scanner instead of a parser package.
 *
 * Type-only imports (`import type …`, or braces where every specifier is
 * `type X`) are erased at compile time, so rules that guard runtime reach
 * (key material, the Stellar SDK in UI) ignore them. Rules that guard
 * layering (`lib/` stays UI-free) count them too: lib/ must not depend on
 * React even for types.
 */

const ROOT = path.resolve(__dirname, "..");
const SCAN_ROOTS = ["app", "components", "lib", "tests"];
const SOURCE_EXT = /\.(ts|tsx)$/;

/** Placeholder phase-2/3 directories; every lib/ rule must already cover them. */
const FUTURE_MODULE_ROOTS = ["lib/anchors/", "lib/bills/"];

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

interface Specifier {
  /** Imported name; "default" for a default import, "*" for a namespace/star. */
  name: string;
  isType: boolean;
}

interface ImportRef {
  /** The module string exactly as written. */
  specifier: string;
  /** Repo-relative path without extension for relative imports, else null. */
  resolved: string | null;
  /** True when the whole statement is erased at compile time. */
  typeOnly: boolean;
  specifiers: Specifier[];
  line: number;
}

/**
 * Strip comments, keeping every character offset and newline so indexes still
 * map to the original line numbers. Optionally blank the text of template
 * literals (expressions inside `${}` are kept) and of quoted strings, so code
 * quoted inside a string is never mistaken for an import.
 */
function stripSource(
  src: string,
  opts: { blankTemplates: boolean; blankStrings: boolean }
): string {
  const { blankTemplates, blankStrings } = opts;
  const out: string[] = [];
  type Mode = "code" | "line" | "block" | "single" | "double" | "template";
  let mode: Mode = "code";
  // Brace depth per open `${`, so `}` knows when it closes an expression.
  const exprStack: number[] = [];
  let braceDepth = 0;
  const blank = (c: string) => (c === "\n" ? "\n" : " ");

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const next = src[i + 1];
    switch (mode) {
      case "code":
        if (c === "/" && next === "/") {
          mode = "line";
          out.push("  ");
          i++;
        } else if (c === "/" && next === "*") {
          mode = "block";
          out.push("  ");
          i++;
        } else if (c === "'") {
          mode = "single";
          out.push(c);
        } else if (c === '"') {
          mode = "double";
          out.push(c);
        } else if (c === "`") {
          mode = "template";
          out.push(c);
        } else if (c === "{") {
          braceDepth++;
          out.push(c);
        } else if (c === "}") {
          if (exprStack.length > 0 && exprStack[exprStack.length - 1] === braceDepth) {
            exprStack.pop();
            mode = "template";
          } else {
            braceDepth--;
          }
          out.push(c);
        } else {
          out.push(c);
        }
        break;
      case "line":
        if (c === "\n") {
          mode = "code";
          out.push(c);
        } else {
          out.push(" ");
        }
        break;
      case "block":
        if (c === "*" && next === "/") {
          mode = "code";
          out.push("  ");
          i++;
        } else {
          out.push(blank(c));
        }
        break;
      case "single":
      case "double": {
        const quote = mode === "single" ? "'" : '"';
        if (c === "\\" && next !== undefined && next !== "\n") {
          out.push(blankStrings ? "  " : c + next);
          i++;
        } else if (c === quote || c === "\n") {
          // A newline ends a runaway quote (e.g. one inside a regex literal).
          mode = "code";
          out.push(c);
        } else {
          out.push(blankStrings ? " " : c);
        }
        break;
      }
      case "template":
        if (c === "\\" && next !== undefined) {
          out.push(blankTemplates ? blank(c) : c, blankTemplates ? blank(next) : next);
          i++;
        } else if (c === "`") {
          mode = "code";
          out.push(c);
        } else if (c === "$" && next === "{") {
          exprStack.push(braceDepth);
          mode = "code";
          out.push("${");
          i++;
        } else {
          out.push(blankTemplates ? blank(c) : c);
        }
        break;
    }
  }
  return out.join("");
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text[i] === "\n") line++;
  return line;
}

function resolveSpecifier(file: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const joined = path.posix.normalize(
    path.posix.join(path.posix.dirname(file), specifier)
  );
  return joined.replace(/\.(tsx?|jsx?|mjs)$/, "").replace(/\/index$/, "");
}

function parseClause(clause: string, statementIsType: boolean): Specifier[] {
  const specs: Specifier[] = [];
  let rest = clause.trim();
  if (rest === "") return specs;
  const braced = rest.match(/\{([^}]*)\}/);
  if (braced) {
    for (const raw of braced[1].split(",")) {
      const part = raw.trim();
      if (!part) continue;
      const isType = statementIsType || /^type\s+/.test(part);
      const name = part
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0]
        .trim();
      specs.push({ name, isType });
    }
    rest = rest.replace(braced[0], "");
  }
  for (const raw of rest.split(",")) {
    const part = raw.trim();
    if (!part) continue;
    specs.push({ name: part.startsWith("*") ? "*" : "default", isType: statementIsType });
  }
  return specs;
}

const STATIC_IMPORT =
  /(^|[;}\n])[ \t]*(import|export)\s+(type\s+)?(\*(?:\s+as\s+[\w$]+)?|\{[^}]*\}|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)\s*from\s*(['"])([^'"\n]+)\5/g;
const SIDE_EFFECT_IMPORT = /(^|[;}\n])[ \t]*import\s*(['"])([^'"\n]+)\2/g;
const CALL_IMPORT = /(?<![\w$.])(import|require)\s*\(\s*(['"])([^'"\n]+)\2\s*\)/g;

/** Every import, re-export, dynamic import, and require in a source file. */
function scanImports(file: string, src: string): ImportRef[] {
  const text = stripSource(src, { blankTemplates: true, blankStrings: false });
  // Same offsets with string text blanked: a keyword that vanishes here was
  // inside a string literal, not code.
  const code = stripSource(src, { blankTemplates: true, blankStrings: true });
  const refs: ImportRef[] = [];
  const add = (
    specifier: string,
    specs: Specifier[],
    typeOnly: boolean,
    index: number
  ) => {
    const keyword = text.slice(index).match(/^\s*(import|export|require)/);
    if (
      !keyword ||
      !code.startsWith(keyword[1], index + keyword[0].length - keyword[1].length)
    ) {
      return;
    }
    refs.push({
      specifier,
      resolved: resolveSpecifier(file, specifier),
      typeOnly,
      specifiers: specs,
      line: lineAt(text, index),
    });
  };

  for (const m of text.matchAll(STATIC_IMPORT)) {
    const statementIsType = Boolean(m[3]);
    const specs = parseClause(m[4], statementIsType);
    // `import { type A, type B } from "x"` is elided entirely (no
    // verbatimModuleSyntax in tsconfig), so it is type-only too.
    const typeOnly =
      statementIsType || (specs.length > 0 && specs.every((s) => s.isType));
    add(m[6], specs, typeOnly, m.index + m[1].length);
  }
  for (const m of text.matchAll(SIDE_EFFECT_IMPORT)) {
    add(m[3], [], false, m.index + m[1].length);
  }
  for (const m of text.matchAll(CALL_IMPORT)) {
    add(m[3], [{ name: "*", isType: false }], false, m.index);
  }
  return refs.sort((a, b) => a.line - b.line);
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const under = (p: string | null, dir: string) =>
  p !== null &&
  (p === dir.replace(/\/$/, "") || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`));

const UI_PACKAGE = /^(react|react-dom|next|qrcode\.react)(\/|$)/;
const WALLET_INTERNALS = [
  "lib/wallet/keystore",
  "lib/wallet/session",
  "lib/wallet/storage",
];
const isUi = (file: string) => under(file, "app/") || under(file, "components/");

interface Rule {
  id: string;
  appliesTo: (file: string) => boolean;
  /** Whether a type-only import (or the type specifiers of a mixed one) is exempt. */
  allowTypeOnly: boolean;
  /** Reason the import is forbidden, or null. `symbols` are the counted names. */
  forbids: (ref: ImportRef, file: string, symbols: string[]) => string | null;
}

const RULES: Rule[] = [
  {
    id: "lib-ui-free",
    appliesTo: (file) => under(file, "lib/"),
    allowTypeOnly: false,
    forbids: (ref) => {
      if (UI_PACKAGE.test(ref.specifier))
        return `lib/ must stay UI-free (imports "${ref.specifier}")`;
      if (under(ref.resolved, "app/") || under(ref.resolved, "components/"))
        return "lib/ must not depend on app/ or components/";
      if (ref.specifier.endsWith(".css")) return "lib/ must not import stylesheets";
      return null;
    },
  },
  {
    id: "stellar-no-wallet",
    appliesTo: (file) => under(file, "lib/stellar/"),
    allowTypeOnly: true,
    forbids: (ref) =>
      under(ref.resolved, "lib/wallet/")
        ? "lib/stellar/ builds unsigned transactions; key material and signing stay in lib/wallet/"
        : null,
  },
  {
    id: "wallet-internals",
    appliesTo: (file) => !under(file, "lib/wallet/"),
    allowTypeOnly: true,
    forbids: (ref) =>
      ref.resolved !== null && WALLET_INTERNALS.includes(ref.resolved)
        ? `${ref.resolved} is a lib/wallet/ internal; use lib/wallet/wallet.ts or useWallet()`
        : null,
  },
  {
    id: "components-via-provider",
    appliesTo: (file) =>
      under(file, "components/") && file !== "components/WalletProvider.tsx",
    allowTypeOnly: true,
    forbids: (ref) =>
      under(ref.resolved, "lib/wallet/")
        ? "components reach wallet state through useWallet() (WalletProvider), not lib/wallet/"
        : null,
  },
  {
    id: "ui-no-network-sdk",
    appliesTo: isUi,
    allowTypeOnly: true,
    forbids: (ref, _file, symbols) => {
      if (/^@stellar\/stellar-sdk(\/|$)/.test(ref.specifier))
        return "UI must not use the Stellar SDK at runtime (build XDR / call Horizon via lib/stellar/)";
      if (ref.resolved === "lib/stellar/client" && symbols.includes("horizon"))
        return "UI must not use the Horizon server instance directly";
      return null;
    },
  },
  {
    id: "tokens-only-styling",
    appliesTo: isUi,
    allowTypeOnly: true,
    forbids: (ref, file) =>
      ref.specifier.endsWith(".css") &&
      !(file === "app/layout.tsx" && ref.resolved === "app/globals.css")
        ? "styles come from Tailwind tokens; app/globals.css (imported by app/layout.tsx) is the only stylesheet"
        : null,
  },
];

// Color literals and Tailwind default-palette classes in UI source.
const COLOR_LITERAL =
  /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(/g;
const PALETTE_CLASS =
  /\b(?:bg|text|border|ring|ring-offset|fill|stroke|from|via|to|outline|divide|placeholder|decoration|accent|caret|shadow)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950)\b/g;

// ---------------------------------------------------------------------------
// Allowlist: every entry needs a reason; unused entries fail the suite.
// ---------------------------------------------------------------------------

interface AllowEntry {
  rule: string;
  file: string;
  /** Resolved module (repo-relative, no extension) or package name. */
  module: string;
  /** Value symbols permitted; "*" permits any (tests of the module itself). */
  symbols: string[] | "*";
  kind: "seam" | "test" | "existing-violation";
  reason: string;
}

const ALLOWLIST: AllowEntry[] = [
  {
    rule: "wallet-internals",
    file: "components/WalletProvider.tsx",
    module: "lib/wallet/session",
    symbols: [
      "getPublicKey",
      "isUnlocked",
      "lockSession",
      "signTransactionXdr",
      "startSessionWatchers",
      "subscribeSession",
    ],
    kind: "seam",
    reason:
      "WalletProvider is the single UI-to-session seam: it mirrors lock state and signs via signTransactionXdr. It never receives the secret key.",
  },
  {
    rule: "wallet-internals",
    file: "lib/anchors/auth.ts",
    module: "lib/wallet/session",
    symbols: ["signTransactionXdr"],
    kind: "seam",
    reason:
      "SEP-10 challenges are signed through the in-memory session, the same path as payments (docs/architecture.md, lib/anchors/README.md).",
  },
  {
    rule: "wallet-internals",
    file: "tests/keystore.test.ts",
    module: "lib/wallet/keystore",
    symbols: "*",
    kind: "test",
    reason: "Unit tests of keystore.ts itself.",
  },
  {
    rule: "wallet-internals",
    file: "tests/keystore.test.ts",
    module: "lib/wallet/storage",
    symbols: "*",
    kind: "test",
    reason:
      "Round-trips encrypted blobs through storage.ts (save, load, corruption handling).",
  },
  {
    rule: "wallet-internals",
    file: "tests/session.test.ts",
    module: "lib/wallet/session",
    symbols: "*",
    kind: "test",
    reason: "Unit tests of session.ts itself (lock/clear, inactivity timer, signing).",
  },
  {
    rule: "wallet-internals",
    file: "tests/session.test.ts",
    module: "lib/wallet/keystore",
    symbols: "*",
    kind: "test",
    reason:
      "Asserts session.ts rejects malformed keys with keystore's InvalidSecretKeyError.",
  },
  {
    rule: "wallet-internals",
    file: "tests/storage.test.ts",
    module: "lib/wallet/storage",
    symbols: "*",
    kind: "test",
    reason: "Unit tests of storage.ts itself.",
  },
  {
    rule: "wallet-internals",
    file: "tests/storage.test.ts",
    module: "lib/wallet/keystore",
    symbols: "*",
    kind: "test",
    reason: "Builds real encrypted blobs to feed storage.ts.",
  },
  {
    rule: "wallet-internals",
    file: "app/create/page.tsx",
    module: "lib/wallet/keystore",
    symbols: ["MIN_PASSWORD_LENGTH"],
    kind: "existing-violation",
    reason:
      "Pre-existing (#156 does not refactor). A non-secret constant for the password hint; could be re-exported from wallet.ts by a maintainer.",
  },
  {
    rule: "wallet-internals",
    file: "app/unlock/page.tsx",
    module: "lib/wallet/session",
    symbols: ["INACTIVITY_TIMEOUT_MS"],
    kind: "existing-violation",
    reason:
      "Pre-existing (#156 does not refactor). A non-secret constant for the auto-lock copy; could be re-exported from wallet.ts by a maintainer.",
  },
  {
    rule: "wallet-internals",
    file: "app/unlock/page.tsx",
    module: "lib/wallet/storage",
    symbols: ["KeystoreCorruptedError"],
    kind: "existing-violation",
    reason:
      "Pre-existing (#156 does not refactor). Error class for instanceof checks only; wallet.ts already re-exports keystore errors the same way.",
  },
  {
    rule: "wallet-internals",
    file: "app/unlock/page.tsx",
    module: "lib/wallet/keystore",
    symbols: ["WalletPasswordError"],
    kind: "existing-violation",
    reason:
      "Pre-existing (#156 does not refactor). Error class for instanceof checks only; wallet.ts already re-exports keystore errors the same way.",
  },
];

// ---------------------------------------------------------------------------
// Checker
// ---------------------------------------------------------------------------

interface Violation {
  file: string;
  line: number;
  rule: string;
  detail: string;
}

const moduleKey = (ref: ImportRef) => ref.resolved ?? ref.specifier;

function checkSource(
  file: string,
  src: string,
  allowlist: AllowEntry[] = ALLOWLIST,
  used: Set<AllowEntry> = new Set()
): Violation[] {
  const violations: Violation[] = [];
  const rules = RULES.filter((r) => r.appliesTo(file));
  if (rules.length === 0) return violations;

  for (const ref of scanImports(file, src)) {
    for (const rule of rules) {
      if (rule.allowTypeOnly && ref.typeOnly) continue;
      const counted = ref.specifiers
        .filter((s) => !(rule.allowTypeOnly && s.isType))
        .map((s) => s.name);
      const reason = rule.forbids(ref, file, counted);
      if (!reason) continue;
      const entry = allowlist.find(
        (e) => e.rule === rule.id && e.file === file && e.module === moduleKey(ref)
      );
      let names = "";
      if (entry) {
        used.add(entry);
        if (entry.symbols === "*") continue;
        const permitted = entry.symbols;
        const extra = counted.filter((s) => !permitted.includes(s));
        if (extra.length === 0) continue;
        names = ` [not allowlisted: ${extra.join(", ")}]`;
      }
      violations.push({
        file,
        line: ref.line,
        rule: rule.id,
        detail: `"${ref.specifier}" — ${reason}${names}`,
      });
    }
  }

  if (isUi(file)) {
    const text = stripSource(src, { blankTemplates: false, blankStrings: false });
    for (const re of [COLOR_LITERAL, PALETTE_CLASS]) {
      for (const m of text.matchAll(re)) {
        violations.push({
          file,
          line: lineAt(text, m.index),
          rule: "tokens-only-styling",
          detail: `"${m[0]}" — use blush/ink/dim/success/danger tokens (tailwind.config.ts) or lib/theme.ts`,
        });
      }
    }
  }
  return violations;
}

function listSources(dir: string): string[] {
  const abs = path.join(ROOT, dir);
  const files: string[] = [];
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...listSources(rel));
    else if (SOURCE_EXT.test(entry.name) && !entry.name.endsWith(".d.ts"))
      files.push(rel);
  }
  return files;
}

const format = (v: Violation) => `${v.file}:${v.line}  [${v.rule}]  ${v.detail}`;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("module boundaries (current tree)", () => {
  const files = SCAN_ROOTS.flatMap(listSources);
  const sources = new Map(
    files.map((f) => [f, readFileSync(path.join(ROOT, f), "utf8")])
  );
  const used = new Set<AllowEntry>();
  const violations = files.flatMap((f) =>
    checkSource(f, sources.get(f)!, ALLOWLIST, used)
  );

  it("scans a real tree (guards against a scanner that silently matches nothing)", () => {
    const refs = files.flatMap((f) => scanImports(f, sources.get(f)!));
    expect(files.length).toBeGreaterThan(50);
    expect(refs.length).toBeGreaterThan(150);
    const sdkTypeImport = scanImports(
      "components/WalletProvider.tsx",
      sources.get("components/WalletProvider.tsx")!
    ).find((r) => r.specifier === "@stellar/stellar-sdk");
    expect(sdkTypeImport?.typeOnly).toBe(true);
  });

  it("has no boundary violations", () => {
    expect(violations.map(format)).toEqual([]);
  });

  it("has no stale allowlist entries", () => {
    const stale = ALLOWLIST.filter((e) => !used.has(e)).map(
      (e) => `${e.file} -> ${e.module}`
    );
    expect(stale).toEqual([]);
  });

  it("allowlists only symbols that are actually imported", () => {
    const unused: string[] = [];
    for (const e of ALLOWLIST) {
      if (e.symbols === "*") continue;
      const imported = scanImports(e.file, sources.get(e.file) ?? "")
        .filter((r) => moduleKey(r) === e.module)
        .flatMap((r) => r.specifiers.map((s) => s.name));
      for (const s of e.symbols)
        if (!imported.includes(s)) unused.push(`${e.file}: ${s}`);
    }
    expect(unused).toEqual([]);
  });

  it("gives every allowlist entry a reason", () => {
    expect(ALLOWLIST.filter((e) => e.reason.trim().length < 20)).toEqual([]);
  });
});

describe("module boundaries (seeded violations)", () => {
  const rulesHit = (file: string, src: string) =>
    checkSource(file, src).map((v) => `${v.rule}@${v.line}`);

  it("fails a component that imports session internals", () => {
    const src = [
      'import { useState } from "react";',
      'import { unlockSession } from "../lib/wallet/session";',
    ].join("\n");
    expect(rulesHit("components/Seeded.tsx", src)).toEqual([
      "wallet-internals@2",
      "components-via-provider@2",
    ]);
  });

  it("fails React (even type-only) and component imports inside lib/stellar", () => {
    const src = [
      'import type { ReactNode } from "react";',
      'import { Button } from "../../components/ui/Button";',
      'import { useRouter } from "next/navigation";',
    ].join("\n");
    expect(rulesHit("lib/stellar/seeded.ts", src)).toEqual([
      "lib-ui-free@1",
      "lib-ui-free@2",
      "lib-ui-free@3",
    ]);
  });

  it("fails lib/stellar reaching into lib/wallet", () => {
    expect(
      rulesHit(
        "lib/stellar/seeded.ts",
        'import { signTransactionXdr } from "../wallet/session";'
      )
    ).toEqual(["stellar-no-wallet@1", "wallet-internals@1"]);
  });

  it("exempts type-only imports from runtime rules, but not mixed ones", () => {
    const typeOnly = [
      'import type { EncryptedKeystore } from "../lib/wallet/keystore";',
      'import { type Transaction } from "@stellar/stellar-sdk";',
      'export type { SessionListener } from "../lib/wallet/session";',
    ].join("\n");
    expect(rulesHit("components/Seeded.tsx", typeOnly)).toEqual([]);

    const mixed =
      'import { type EncryptedKeystore, decryptSecretKey } from "../lib/wallet/keystore";';
    const v = checkSource("components/Seeded.tsx", mixed);
    expect(v.map((x) => x.rule)).toEqual(["wallet-internals", "components-via-provider"]);
  });

  it("catches multi-line, re-export, dynamic, and require forms", () => {
    const src = [
      "import {",
      "  lockSession,",
      "  unlockSession,",
      '} from "../../lib/wallet/session";',
      'export * from "../../lib/wallet/storage";',
      'const k = await import("../../lib/wallet/keystore");',
      'const s = require("../../lib/wallet/session");',
    ].join("\n");
    expect(rulesHit("app/seeded/page.tsx", src)).toEqual([
      "wallet-internals@1",
      "wallet-internals@5",
      "wallet-internals@6",
      "wallet-internals@7",
    ]);
  });

  it("ignores imports in comments and in template-literal text", () => {
    const src = [
      '// import { unlockSession } from "../lib/wallet/session";',
      "/*",
      'import { decryptSecretKey } from "../lib/wallet/keystore";',
      "*/",
      "const doc = `",
      'import { saveKeystore } from "../lib/wallet/storage";',
      "`;",
    ].join("\n");
    expect(rulesHit("components/Seeded.tsx", src)).toEqual([]);
  });

  it("fails the Stellar SDK and the Horizon instance in UI", () => {
    const src = [
      'import { TransactionBuilder } from "@stellar/stellar-sdk";',
      'import { horizon, withTimeout } from "../../lib/stellar/client";',
      'import { HORIZON_TIMEOUT_MS } from "../../lib/stellar/client";',
    ].join("\n");
    expect(rulesHit("app/seeded/page.tsx", src)).toEqual([
      "ui-no-network-sdk@1",
      "ui-no-network-sdk@2",
    ]);
  });

  it("fails hardcoded colors, default-palette classes, and stray stylesheets", () => {
    const src = [
      'import "./seeded.css";',
      'const a = "bg-[#ff0000] p-2";',
      'const b = "text-red-500 hover:bg-gray-100";',
      'const c = { color: "rgb(1, 2, 3)" };',
      'const ok = "bg-blush-500 text-ink bg-white border-blush-200";',
      'const anchor = "#add-contact";',
    ].join("\n");
    expect(rulesHit("components/Seeded.tsx", src)).toEqual([
      "tokens-only-styling@1",
      "tokens-only-styling@2",
      "tokens-only-styling@4",
      "tokens-only-styling@3",
      "tokens-only-styling@3",
    ]);
  });

  it("limits an allowlisted seam to its listed symbols", () => {
    const allowed =
      'import { signTransactionXdr, isUnlocked } from "../lib/wallet/session";';
    expect(rulesHit("components/WalletProvider.tsx", allowed)).toEqual([]);
    const widened = 'import { unlockSession } from "../lib/wallet/session";';
    expect(
      checkSource("components/WalletProvider.tsx", widened).map((v) => v.detail)
    ).toEqual([expect.stringContaining("[not allowlisted: unlockSession]")]);
  });

  it("already covers the future lib/anchors and lib/bills modules", () => {
    for (const root of FUTURE_MODULE_ROOTS) {
      const src = [
        'import { useEffect } from "react";',
        'import { decryptSecretKey } from "../wallet/keystore";',
      ].join("\n");
      expect(rulesHit(`${root}seeded.ts`, src)).toEqual([
        "lib-ui-free@1",
        "wallet-internals@2",
      ]);
    }
  });
});
