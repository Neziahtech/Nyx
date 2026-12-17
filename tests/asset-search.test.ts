import { afterEach, describe, expect, it, vi } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";

import {
  capAssetResults,
  confusableSkeleton,
  createDebouncedAssetSearch,
  formatAssetCodeForDisplay,
  hasUnicodeConfusable,
  looksLikeSecretKey,
  parseAssetSearchQuery,
  rankAssetResults,
  searchAssets,
  type AssetCandidate,
  type FetchLike,
  type SearchAssetsOptions,
} from "../lib/stellar/asset-search";

// Checksum-valid throwaway issuers; no real accounts, no network anywhere.
const issuer = (fill: number) =>
  StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(fill));
const PINNED = issuer(2);
const COPYCAT = issuer(3);
const OTHER = issuer(4);
const ANOTHER = issuer(5);
const SECRET = StrKey.encodeEd25519SecretSeed(new Uint8Array(32).fill(9));
const HORIZON = "https://horizon.example";

type PageResponse = Awaited<ReturnType<FetchLike>>;

function record(
  code: string,
  assetIssuer: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    asset_type: code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12",
    asset_code: code,
    asset_issuer: assetIssuer,
    num_accounts: 100,
    ...extra,
  };
}

function page(records: unknown[], nextHref?: string): PageResponse {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      _embedded: { records },
      _links: nextHref ? { next: { href: nextHref } } : {},
    }),
  };
}

/** Fetch mock answering from a handler; records every URL it was given. */
function mockFetch(
  handler: (
    url: string,
    init?: { signal?: AbortSignal; redirect?: string }
  ) => Promise<PageResponse>
) {
  return vi.fn<FetchLike>((url, init) => handler(url, init));
}

function fetchSequence(items: (PageResponse | Error)[]) {
  let index = 0;
  return mockFetch(async () => {
    const item = items[Math.min(index, items.length - 1)];
    index += 1;
    if (item instanceof Error) throw item;
    return item;
  });
}

function search(input: string, options: SearchAssetsOptions = {}) {
  return searchAssets(input, { horizonUrl: HORIZON, ...options });
}

function urls(fetchFn: ReturnType<typeof mockFetch>): string[] {
  return fetchFn.mock.calls.map((call) => call[0]);
}

function candidate(
  code: string,
  assetIssuer: string,
  trustlineCount: number | null,
  homeDomain: string | null = null
): AssetCandidate {
  return { code, issuer: assetIssuer, trustlineCount, homeDomain, source: "horizon" };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("parseAssetSearchQuery", () => {
  it("parses a bare code, preserving case (codes are case-sensitive)", () => {
    expect(parseAssetSearchQuery("USDC")).toEqual({ kind: "code", code: "USDC" });
    expect(parseAssetSearchQuery("usdc")).toEqual({ kind: "code", code: "usdc" });
    expect(parseAssetSearchQuery("  USDc123  ")).toEqual({
      kind: "code",
      code: "USDc123",
    });
  });

  it("parses CODE:ISSUER pastes, with surrounding whitespace", () => {
    expect(parseAssetSearchQuery(`USDC:${PINNED}`)).toEqual({
      kind: "code-issuer",
      code: "USDC",
      issuer: PINNED,
    });
    expect(parseAssetSearchQuery(`  USDC : ${PINNED} `)).toEqual({
      kind: "code-issuer",
      code: "USDC",
      issuer: PINNED,
    });
  });

  it("parses a raw issuer address as an issuer lookup", () => {
    expect(parseAssetSearchQuery(PINNED)).toEqual({
      kind: "issuer",
      issuer: PINNED,
    });
    expect(parseAssetSearchQuery(` ${PINNED} `)).toEqual({
      kind: "issuer",
      issuer: PINNED,
    });
  });

  it("treats empty input as empty, not an error", () => {
    expect(parseAssetSearchQuery("")).toEqual({ kind: "empty" });
    expect(parseAssetSearchQuery("   ")).toEqual({ kind: "empty" });
  });

  it("rejects secret keys by shape and never echoes them back", () => {
    for (const input of [
      SECRET,
      ` ${SECRET} `,
      SECRET.toLowerCase(),
      `USDC:${SECRET}`,
      `${SECRET}:${PINNED}`,
    ]) {
      const query = parseAssetSearchQuery(input);
      expect(query.kind).toBe("invalid");
      if (query.kind === "invalid") {
        expect(query.reason).toBe("secret-key");
        expect(query.message).toMatch(/secret key/);
        expect(query.message).not.toContain(SECRET);
        expect(JSON.stringify(query)).not.toContain(SECRET);
      }
    }
    expect(looksLikeSecretKey(SECRET)).toBe(true);
    expect(looksLikeSecretKey(PINNED)).toBe(false);
  });

  it("rejects unicode-confusable codes instead of normalising them", () => {
    // Fullwidth ＵＳＤＣ and USD + Cyrillic С both imitate USDC.
    for (const input of ["ＵＳＤＣ", "USDС", `USDС:${PINNED}`]) {
      const query = parseAssetSearchQuery(input);
      expect(query.kind).toBe("invalid");
      if (query.kind === "invalid") expect(query.reason).toBe("confusable-code");
    }
  });

  it("rejects invalid codes", () => {
    for (const input of ["ABCDEFGHIJKLM", "USD-1", "USD_1", "US DC", "USDC!"]) {
      const query = parseAssetSearchQuery(input);
      expect(query.kind).toBe("invalid");
      if (query.kind === "invalid") expect(query.reason).toBe("invalid-code");
    }
  });

  it("rejects invalid issuers: bad checksum, truncated, muxed-shaped", () => {
    const corrupt = PINNED.slice(0, -1) + (PINNED.slice(-1) === "A" ? "B" : "A");
    for (const input of [
      corrupt,
      `USDC:${corrupt}`,
      "USDC:not-an-address",
      "USDC:",
      `M${"A".repeat(55)}`,
      PINNED.slice(0, 40),
    ]) {
      const query = parseAssetSearchQuery(input);
      expect(query.kind).toBe("invalid");
      if (query.kind === "invalid") expect(query.reason).toBe("invalid-issuer");
    }
  });

  it("rejects malformed multi-colon input", () => {
    const query = parseAssetSearchQuery(`USDC:${PINNED}:extra`);
    expect(query.kind).toBe("invalid");
    if (query.kind === "invalid") expect(query.reason).toBe("malformed");
  });
});

describe("confusable helpers", () => {
  it("flags non-ASCII and folds lookalikes only for grouping", () => {
    expect(hasUnicodeConfusable("USDC")).toBe(false);
    expect(hasUnicodeConfusable("USDС")).toBe(true); // Cyrillic С
    expect(confusableSkeleton("ＵＳＤＣ")).toBe("USDC");
    expect(confusableSkeleton("USDС")).toBe("USDC");
    expect(confusableSkeleton("usdc")).toBe("USDC");
    expect(confusableSkeleton("EURC")).toBe("EURC");
  });

  it("displays plain codes as-is and escapes lookalikes", () => {
    expect(formatAssetCodeForDisplay("USDC")).toBe("USDC");
    expect(formatAssetCodeForDisplay("USDС")).toBe("USD\\u{0421}");
    expect(formatAssetCodeForDisplay("ＵＳＤＣ")).toBe(
      "\\u{FF35}\\u{FF33}\\u{FF24}\\u{FF23}"
    );
  });
});

describe("rankAssetResults", () => {
  const codeQuery = parseAssetSearchQuery("USDC");

  it("ranks a small pinned issuer above a huge copycat", () => {
    const ranked = rankAssetResults(
      [
        candidate("USDC", COPYCAT, 10_000_000, "copycat.example"),
        candidate("USDC", PINNED, 12, null),
      ],
      codeQuery,
      [PINNED]
    );
    expect(ranked.map((r) => r.issuer)).toEqual([PINNED, COPYCAT]);
    expect(ranked[0]).toMatchObject({ pinned: true, copycat: false });
    expect(ranked[1]).toMatchObject({ pinned: false, copycat: true });
  });

  it("already-trusted ranks after pins but keeps its copycat warning", () => {
    const ranked = rankAssetResults(
      [
        candidate("USDC", COPYCAT, 10_000_000, "copycat.example"),
        candidate("USDC", OTHER, 5, null), // already trusted (existing trustline)
        candidate("USDC", PINNED, 1, null), // real user pin
      ],
      codeQuery,
      [PINNED],
      [OTHER]
    );
    expect(ranked.map((r) => r.issuer)).toEqual([PINNED, OTHER, COPYCAT]);
    expect(ranked[0]).toMatchObject({ pinned: true, copycat: false });
    // The whole point: an existing trustline is not a pin and must not
    // suppress the warning or be labelled as pinned.
    expect(ranked[1]).toMatchObject({
      pinned: false,
      alreadyTrusted: true,
      copycat: true,
    });
    expect(ranked[2]).toMatchObject({ alreadyTrusted: false, copycat: true });
  });

  it("flags every same-code result as copycat when none is pinned", () => {
    const ranked = rankAssetResults(
      [candidate("USDC", PINNED, 100), candidate("USDC", COPYCAT, 50)],
      codeQuery,
      []
    );
    expect(ranked.every((r) => r.copycat)).toBe(true);
  });

  it("does not flag a lone asset, nor an exact CODE:ISSUER match", () => {
    const lone = rankAssetResults([candidate("USDC", PINNED, 1)], codeQuery, []);
    expect(lone[0].copycat).toBe(false);
    const exact = rankAssetResults(
      [candidate("USDC", PINNED, 1), candidate("USDC", COPYCAT, 999)],
      parseAssetSearchQuery(`USDC:${PINNED}`),
      []
    );
    expect(exact.find((r) => r.issuer === PINNED)?.copycat).toBe(false);
  });

  it("then ranks by trustline count, ahead of home domain (explicit policy)", () => {
    const ranked = rankAssetResults(
      [
        candidate("USDC", OTHER, 500, "known.example"),
        candidate("USDC", COPYCAT, 10_000, null),
      ],
      codeQuery,
      []
    );
    // Among unpinned results a much larger trustline count wins even
    // without a home domain; pinning, not domain, is the override.
    expect(ranked.map((r) => r.issuer)).toEqual([COPYCAT, OTHER]);
  });

  it("uses home domain, then code, then issuer as deterministic tie-breaks", () => {
    const withDomain = rankAssetResults(
      [
        candidate("USDC", COPYCAT, 100, null),
        candidate("USDC", OTHER, 100, "known.example"),
      ],
      codeQuery,
      []
    );
    expect(withDomain.map((r) => r.issuer)).toEqual([OTHER, COPYCAT]);

    const issuerQuery = parseAssetSearchQuery(PINNED);
    const byCode = rankAssetResults(
      [candidate("ZZZ", PINNED, 100), candidate("AAA", PINNED, 100)],
      issuerQuery,
      []
    );
    expect(byCode.map((r) => r.code)).toEqual(["AAA", "ZZZ"]);

    const tied = [candidate("USDC", COPYCAT, 100), candidate("USDC", OTHER, 100)];
    const byIssuer = rankAssetResults(tied, codeQuery, []);
    expect(byIssuer.map((r) => r.issuer)).toEqual([COPYCAT, OTHER].sort());
  });

  it("is deterministic regardless of source order", () => {
    const candidates = [
      candidate("USDC", COPYCAT, 100, "a.example"),
      candidate("USDC", OTHER, 100, "b.example"),
      candidate("USDC", PINNED, 5, null),
      candidate("usdc", ANOTHER, 999_999, "c.example"),
    ];
    const forward = rankAssetResults(candidates, codeQuery, [PINNED]);
    const reversed = rankAssetResults([...candidates].reverse(), codeQuery, [PINNED]);
    expect(reversed).toEqual(forward);
    expect(forward[0].issuer).toBe(PINNED);
  });

  it("keeps case variants distinct and ranks the exact case first", () => {
    const ranked = rankAssetResults(
      [
        candidate("usdc", COPYCAT, 999_999, "copycat.example"),
        candidate("USDC", OTHER, 3, null),
      ],
      codeQuery,
      []
    );
    expect(ranked).toHaveLength(2);
    expect(ranked[0]).toMatchObject({ code: "USDC", exactCodeMatch: true });
    expect(ranked[1]).toMatchObject({
      code: "usdc",
      exactCodeMatch: false,
      copycat: true,
    });
  });

  it("ranks unknown trustline counts below a known zero", () => {
    const ranked = rankAssetResults(
      [candidate("USDC", COPYCAT, null), candidate("USDC", OTHER, 0)],
      codeQuery,
      []
    );
    expect(ranked.map((r) => r.issuer)).toEqual([OTHER, COPYCAT]);
  });

  it("capAssetResults preserves the exact pinned match when capping", () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      candidate("USDC", issuer(10 + i), 10_000 - i)
    );
    const capped = capAssetResults(
      [...many, candidate("USDC", PINNED, 1)],
      codeQuery,
      [PINNED],
      3
    );
    expect(capped.results).toHaveLength(3);
    expect(capped.results[0].issuer).toBe(PINNED);
    expect(capped.truncated).toBe(true);
    expect(capped.totalFound).toBe(21);
  });
});

describe("searchAssets (mocked Horizon)", () => {
  it("searches by exact code and ranks pinned first with copycat warnings", async () => {
    const fetchFn = mockFetch(async () =>
      page([
        record("USDC", COPYCAT, {
          num_accounts: 10_000_000,
          home_domain: "copycat.example",
        }),
        record("USDC", OTHER, { num_accounts: 40 }),
        record("USDC", PINNED, { num_accounts: 12 }),
      ])
    );
    const outcome = await search("USDC", { fetchFn, pinnedIssuers: [PINNED] });
    expect(outcome.source).toBe("horizon");
    expect(outcome.results.map((r) => r.issuer)).toEqual([PINNED, COPYCAT, OTHER]);
    expect(outcome.results[0]).toMatchObject({
      pinned: true,
      copycat: false,
      trustlineCount: 12,
      homeDomain: null,
    });
    expect(outcome.results[1]).toMatchObject({
      copycat: true,
      homeDomain: "copycat.example",
    });
    // Exhaustive + pinned already found: no supplemental lookup.
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(outcome.priorityLookupFailures).toBe(0);
    expect(outcome.priorityLookupsSkipped).toBe(0);
    // Queries only ever go to the documented Horizon source, and a
    // redirect off it is an error, never followed.
    expect(fetchFn.mock.calls[0][1]).toMatchObject({ redirect: "error" });
    expect(urls(fetchFn).every((u) => u.startsWith(`${HORIZON}/assets?`))).toBe(true);
    expect(new URL(urls(fetchFn)[0]).searchParams.get("asset_code")).toBe("USDC");
  });

  it("finds a pinned exact match buried behind pagination caps", async () => {
    const copycats = Array.from({ length: 6 }, (_, i) =>
      record("USDC", issuer(20 + i), { num_accounts: 100_000 - i })
    );
    const fetchFn = mockFetch(async (url) => {
      const params = new URL(url).searchParams;
      if (params.get("asset_issuer") === PINNED) {
        return page([record("USDC", PINNED, { num_accounts: 2 })]);
      }
      return page(copycats, `${HORIZON}/assets?asset_code=USDC&limit=200&cursor=x`);
    });
    const outcome = await search("USDC", {
      fetchFn,
      pinnedIssuers: [PINNED],
      maxResults: 2,
      maxPages: 1,
    });
    expect(outcome.results).toHaveLength(2);
    expect(outcome.results[0].issuer).toBe(PINNED);
    expect(outcome.truncated).toBe(true);
    expect(outcome.notice).toMatch(/more matches exist/);
  });

  it("resolves CODE:ISSUER to exactly one asset, filtering source noise", async () => {
    const fetchFn = fetchSequence([
      page([
        record("USDC", COPYCAT, { num_accounts: 999_999 }),
        record("USDC", PINNED, { num_accounts: 12 }),
        record("EURC", PINNED),
      ]),
    ]);
    const outcome = await search(`USDC:${PINNED}`, { fetchFn });
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]).toMatchObject({ code: "USDC", issuer: PINNED });
    const params = new URL(urls(fetchFn)[0]).searchParams;
    expect(params.get("asset_code")).toBe("USDC");
    expect(params.get("asset_issuer")).toBe(PINNED);
  });

  it("gives a clear not-found state for CODE:ISSUER and for codes", async () => {
    const fetchFn = fetchSequence([page([])]);
    const exact = await search(`USDC:${PINNED}`, { fetchFn });
    expect(exact.results).toEqual([]);
    expect(exact.notice).toContain(`No asset USDC issued by ${PINNED}`);

    const byCode = await search("NOPE", { fetchFn: fetchSequence([page([])]) });
    expect(byCode.notice).toMatch(/exact code NOPE/);
    expect(byCode.notice).toMatch(/case-sensitive/);
  });

  it("lists a raw issuer's assets, filtering other issuers out", async () => {
    const fetchFn = fetchSequence([
      page([
        record("USDC", PINNED, { num_accounts: 10 }),
        record("usdc", PINNED, { num_accounts: 5 }),
        record("USDC", COPYCAT, { num_accounts: 999 }),
      ]),
    ]);
    const outcome = await search(PINNED, { fetchFn, pinnedIssuers: [PINNED] });
    // USDC and usdc from one issuer are distinct assets, both kept.
    expect(outcome.results.map((r) => r.code)).toEqual(["USDC", "usdc"]);
    expect(outcome.results.every((r) => r.issuer === PINNED && r.pinned)).toBe(true);
    expect(new URL(urls(fetchFn)[0]).searchParams.get("asset_issuer")).toBe(PINNED);
  });

  it("never sends a secret key anywhere", async () => {
    const fetchFn = fetchSequence([page([record("USDC", PINNED)])]);
    for (const input of [SECRET, `USDC:${SECRET}`]) {
      const outcome = await search(input, { fetchFn });
      expect(outcome.source).toBe("none");
      expect(outcome.results).toEqual([]);
      expect(outcome.notice).toMatch(/secret key/);
      expect(outcome.notice).not.toContain(SECRET);
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("ignores secret-shaped or invalid pinned issuers, never sending them", async () => {
    const fetchFn = fetchSequence([page([record("USDC", OTHER)])]);
    const outcome = await search("USDC", {
      fetchFn,
      pinnedIssuers: [SECRET, "not-an-address"],
    });
    expect(outcome.results).toHaveLength(1);
    expect(fetchFn).toHaveBeenCalledTimes(1); // no supplemental lookups
    expect(urls(fetchFn).join(" ")).not.toContain(SECRET);
  });

  it("does no network call for empty input", async () => {
    const fetchFn = fetchSequence([page([])]);
    const outcome = await search("   ", { fetchFn });
    expect(outcome).toMatchObject({ source: "none", results: [], notice: null });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("keeps case variants from the source distinct and warned", async () => {
    const fetchFn = fetchSequence([
      page([
        record("usdc", COPYCAT, { num_accounts: 999_999 }),
        record("USDC", OTHER, { num_accounts: 3 }),
        record("EURC", OTHER, { num_accounts: 999_999 }), // unrelated: dropped
      ]),
    ]);
    const outcome = await search("USDC", { fetchFn });
    expect(outcome.results.map((r) => r.code)).toEqual(["USDC", "usdc"]);
    expect(outcome.results[1].copycat).toBe(true);
  });

  it("flags confusable codes from the source and groups them as copycats", async () => {
    const fetchFn = mockFetch(async () =>
      // USD + Cyrillic С: cannot exist on Stellar, so a source returning
      // it is hostile or broken — surface it flagged, never normalised.
      page([
        record("USDС", COPYCAT, { num_accounts: 999_999 }),
        record("USDC", PINNED, { num_accounts: 12 }),
      ])
    );
    const outcome = await search("USDC", { fetchFn, pinnedIssuers: [PINNED] });
    expect(outcome.results[0].issuer).toBe(PINNED);
    expect(outcome.results[1]).toMatchObject({
      code: "USDС",
      confusableCode: true,
      copycat: true,
      exactCodeMatch: false,
    });
  });

  it("skips malformed records and sanitises home domains and counts", async () => {
    const fetchFn = fetchSequence([
      page([
        record("USDC", "not-an-address"),
        { asset_issuer: PINNED, num_accounts: 5 },
        record("USD-1", PINNED),
        record("ABCDEFGHIJKLM", PINNED),
        record("USDC", PINNED, {
          num_accounts: "1234",
          // Bidi override: rejected outright, never stripped into the
          // clean-looking "example.com" the issuer did not declare.
          home_domain: "EXAMPLE\u202e.com",
        }),
        record("USDC", OTHER, {
          num_accounts: -5,
          home_domain: "not a domain",
        }),
      ]),
    ]);
    const outcome = await search("USDC", { fetchFn });
    expect(outcome.results).toHaveLength(2);
    expect(outcome.results[0]).toMatchObject({
      issuer: PINNED,
      trustlineCount: 1234,
      homeDomain: null,
    });
    expect(outcome.results[1]).toMatchObject({
      issuer: OTHER,
      trustlineCount: null,
      homeDomain: null,
    });
  });

  it("merges curated entries into Horizon results, filling gaps", async () => {
    const fetchFn = fetchSequence([
      page([record("USDC", PINNED, { num_accounts: undefined })]),
    ]);
    const outcome = await search("USDC", {
      fetchFn,
      curatedAssets: [
        { code: "USDC", issuer: PINNED, homeDomain: "known.example", trustlineCount: 7 },
        { code: "USDC", issuer: OTHER, homeDomain: "other.example" },
        { code: "EURC", issuer: OTHER },
      ],
    });
    expect(outcome.results).toHaveLength(2);
    expect(outcome.results[0]).toMatchObject({
      issuer: PINNED,
      source: "horizon",
      homeDomain: "known.example",
      trustlineCount: 7,
    });
    expect(outcome.results[1]).toMatchObject({ issuer: OTHER, source: "curated" });
  });

  it("clamps the requested page size to Horizon's maximum", async () => {
    const fetchFn = fetchSequence([page([])]);
    await search("USDC", { fetchFn, pageSize: 999 });
    expect(new URL(urls(fetchFn)[0]).searchParams.get("limit")).toBe("200");
  });
});

describe("searchAssets priority-lookup gating and home domains", () => {
  it("does no supplemental lookup when exhaustive and the pin is absent", async () => {
    const fetchFn = fetchSequence([page([record("USDC", COPYCAT)])]);
    const outcome = await search("USDC", { fetchFn, pinnedIssuers: [PINNED] });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(outcome.results.map((r) => r.issuer)).toEqual([COPYCAT]);
    expect(outcome.truncated).toBe(false);
    expect(outcome.priorityLookupFailures).toBe(0);
    expect(outcome.priorityLookupsSkipped).toBe(0);
  });

  it("does no supplemental lookup for a pin already in a truncated set", async () => {
    const fetchFn = fetchSequence([
      page([record("USDC", COPYCAT), record("USDC", PINNED)]),
    ]);
    const outcome = await search("USDC", {
      fetchFn,
      pinnedIssuers: [PINNED],
      maxResults: 1,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(outcome.results[0].issuer).toBe(PINNED);
    expect(outcome.truncated).toBe(true);
  });

  it("looks up a missing already-trusted issuer only when truncated, warning kept", async () => {
    const fetchFn = mockFetch(async (url) => {
      const params = new URL(url).searchParams;
      if (params.get("asset_issuer") === OTHER) {
        return page([record("USDC", OTHER, { num_accounts: 3 })]);
      }
      return page(
        [record("USDC", COPYCAT, { num_accounts: 999_999 })],
        `${HORIZON}/assets?asset_code=USDC&limit=200&cursor=x`
      );
    });
    const outcome = await search("USDC", {
      fetchFn,
      trustedIssuers: [OTHER],
      pageSize: 1,
      maxPages: 1,
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(outcome.results[0]).toMatchObject({
      issuer: OTHER,
      pinned: false,
      alreadyTrusted: true,
      copycat: true,
    });
  });

  it("surfaces a failed priority lookup instead of swallowing it", async () => {
    const fetchFn = mockFetch(async (url) => {
      if (new URL(url).searchParams.get("asset_issuer") === PINNED) {
        throw new TypeError("fetch failed");
      }
      return page(
        [record("USDC", COPYCAT), record("USDC", OTHER)],
        `${HORIZON}/assets?asset_code=USDC&limit=200&cursor=x`
      );
    });
    const outcome = await search("USDC", {
      fetchFn,
      pinnedIssuers: [PINNED],
      maxResults: 1,
    });
    expect(outcome.source).toBe("horizon"); // main results still shown
    expect(outcome.priorityLookupFailures).toBe(1);
    expect(outcome.priorityLookupsSkipped).toBe(0);
    expect(outcome.notice).toMatch(/Could not check 1 pinned\/already-trusted issuer/);
    expect(outcome.notice).toMatch(/may be missing/);
  });

  it("surfaces priority lookups skipped at the cap instead of capping silently", async () => {
    const pins = Array.from({ length: 10 }, (_, i) => issuer(40 + i));
    const fetchFn = mockFetch(async (url) => {
      if (new URL(url).searchParams.get("asset_issuer")) return page([]);
      return page([record("USDC", COPYCAT), record("USDC", OTHER)]);
    });
    const outcome = await search("USDC", {
      fetchFn,
      pinnedIssuers: pins,
      maxResults: 1,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1 + 8); // main + capped lookups
    expect(outcome.priorityLookupsSkipped).toBe(2);
    expect(outcome.priorityLookupFailures).toBe(0);
    expect(outcome.notice).toMatch(/2 pinned\/already-trusted issuers were not checked/);
  });

  it("rejects home domains containing stripped characters; clean ones pass", async () => {
    const spoiled = [
      "exam\u202eple.com", // bidi override
      "exam\u200bple.com", // zero-width space
      "exam ple.com", // embedded space
      " example.com", // leading space (would have been trimmed)
      "example.com\u0000", // NUL
      "exam\ufeffple.com", // BOM / zero-width no-break space
    ];
    for (const home_domain of spoiled) {
      const fetchFn = fetchSequence([page([record("USDC", PINNED, { home_domain })])]);
      const outcome = await search("USDC", { fetchFn });
      expect(outcome.results[0].homeDomain).toBeNull();
    }
    const clean = await search("USDC", {
      fetchFn: fetchSequence([
        page([record("USDC", PINNED, { home_domain: "Example.COM" })]),
      ]),
    });
    // Case canonicalisation only; the declared name is unchanged.
    expect(clean.results[0].homeDomain).toBe("example.com");
  });
});

describe("searchAssets pagination", () => {
  it("follows same-source next links until a short page", async () => {
    const fetchFn = fetchSequence([
      page(
        [
          record("USDC", COPYCAT, { num_accounts: 30 }),
          record("USDC", OTHER, { num_accounts: 20 }),
        ],
        `${HORIZON}/assets?asset_code=USDC&limit=2&cursor=abc`
      ),
      page([record("USDC", ANOTHER, { num_accounts: 10 })]),
    ]);
    const outcome = await search("USDC", { fetchFn, pageSize: 2 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(outcome.results.map((r) => r.issuer)).toEqual([COPYCAT, OTHER, ANOTHER]);
    expect(outcome.truncated).toBe(false);
    expect(outcome.totalFound).toBe(3);
  });

  it("caps pages and reports truncation instead of hiding it", async () => {
    const full = () =>
      page(
        [
          record("USDC", COPYCAT, { num_accounts: 30 }),
          record("USDC", OTHER, { num_accounts: 20 }),
        ],
        `${HORIZON}/assets?asset_code=USDC&limit=2&cursor=next`
      );
    const fetchFn = fetchSequence([full(), full(), full()]);
    const outcome = await search("USDC", { fetchFn, pageSize: 2, maxPages: 2 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(outcome.truncated).toBe(true);
    expect(outcome.notice).toMatch(/more matches exist/);
  });

  it("never follows a pagination link off the documented source", async () => {
    for (const next of [
      "https://evil.example/assets?asset_code=USDC&cursor=x",
      `${HORIZON}/accounts?cursor=x`,
    ]) {
      const fetchFn = fetchSequence([
        page(
          [
            record("USDC", COPYCAT, { num_accounts: 30 }),
            record("USDC", OTHER, { num_accounts: 20 }),
          ],
          next
        ),
      ]);
      const outcome = await search("USDC", { fetchFn, pageSize: 2 });
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(urls(fetchFn).join(" ")).not.toContain("evil.example");
      expect(outcome.results).toHaveLength(2);
      expect(outcome.truncated).toBe(true);
    }
  });
});

describe("searchAssets outage fallback", () => {
  const curated = [
    { code: "USDC", issuer: PINNED, homeDomain: "known.example", trustlineCount: 7 },
    { code: "EURC", issuer: OTHER },
  ];

  it("degrades to curated-list-only with a visible notice", async () => {
    const fetchFn = fetchSequence([new TypeError("fetch failed")]);
    const outcome = await search("USDC", {
      fetchFn,
      curatedAssets: curated,
      pinnedIssuers: [PINNED],
    });
    expect(outcome.source).toBe("curated-fallback");
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]).toMatchObject({
      issuer: PINNED,
      source: "curated",
      pinned: true,
    });
    expect(outcome.notice).toMatch(/unavailable/);
    expect(outcome.notice).toMatch(/curated-list results only/);
  });

  it("degrades on HTTP errors and malformed bodies too", async () => {
    const httpError = mockFetch(async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
    }));
    const malformed = mockFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ nope: true }),
    }));
    for (const fetchFn of [httpError, malformed]) {
      const outcome = await search("USDC", { fetchFn, curatedAssets: curated });
      expect(outcome.source).toBe("curated-fallback");
      expect(outcome.results).toHaveLength(1);
    }
  });

  it("with the shipped empty curated list, an outage shows only a notice", async () => {
    const fetchFn = fetchSequence([new TypeError("fetch failed")]);
    const outcome = await search("USDC", { fetchFn });
    expect(outcome.source).toBe("curated-fallback");
    expect(outcome.results).toEqual([]);
    expect(outcome.notice).toMatch(/unavailable/);
    expect(outcome.notice).toMatch(/No curated assets/);
  });

  it("rejects on abort instead of degrading; pre-aborted never fetches", async () => {
    const fetchFn = fetchSequence([page([record("USDC", PINNED)])]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      search("USDC", { fetchFn, signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("rejects when aborted mid-flight", async () => {
    const fetchFn = mockFetch(
      (_url, init) =>
        new Promise<PageResponse>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        })
    );
    const controller = new AbortController();
    const pending = search("USDC", { fetchFn, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("createDebouncedAssetSearch", () => {
  it("debounces rapid input and resolves superseded searches as stale", async () => {
    vi.useFakeTimers();
    const fetchFn = fetchSequence([page([record("EURC", PINNED)])]);
    const searcher = createDebouncedAssetSearch({
      horizonUrl: HORIZON,
      fetchFn,
      delayMs: 300,
    });
    const first = searcher.search("USDC");
    const second = searcher.search("EURC");
    await vi.advanceTimersByTimeAsync(299);
    expect(fetchFn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(first).resolves.toBeNull();
    const outcome = await second;
    expect(outcome?.results[0].code).toBe("EURC");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(urls(fetchFn)[0]).toContain("asset_code=EURC");
  });

  it("cancel() drops a pending search without fetching", async () => {
    vi.useFakeTimers();
    const fetchFn = fetchSequence([page([])]);
    const searcher = createDebouncedAssetSearch({ horizonUrl: HORIZON, fetchFn });
    const pending = searcher.search("USDC");
    searcher.cancel();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("aborts an in-flight search when a newer one supersedes it", async () => {
    vi.useFakeTimers();
    let call = 0;
    const fetchFn = mockFetch((url, init) => {
      call += 1;
      if (call === 1) {
        return new Promise<PageResponse>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        });
      }
      expect(url).toContain("asset_code=EURC");
      return Promise.resolve(page([record("EURC", PINNED)]));
    });
    const searcher = createDebouncedAssetSearch({
      horizonUrl: HORIZON,
      fetchFn,
      delayMs: 300,
    });
    const first = searcher.search("USDC");
    await vi.advanceTimersByTimeAsync(300); // first request now in flight
    const second = searcher.search("EURC");
    await expect(first).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(300);
    const outcome = await second;
    expect(outcome?.results[0].code).toBe("EURC");
  });
});
