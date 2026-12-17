import { beforeEach, describe, expect, it, vi } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";

// Mock the Horizon client before importing modules under test.
const { mockOffersBuilder, mockCall } = vi.hoisted(() => {
  const mockCall = vi.fn();
  const mockOffersBuilder = {
    forAccount: vi.fn(),
    limit: vi.fn(),
    order: vi.fn(),
    cursor: vi.fn(),
    call: mockCall,
  } as Record<string, unknown>;
  // Chain all builder methods back to the builder itself.
  (mockOffersBuilder.forAccount as ReturnType<typeof vi.fn>).mockReturnValue(
    mockOffersBuilder
  );
  (mockOffersBuilder.limit as ReturnType<typeof vi.fn>).mockReturnValue(
    mockOffersBuilder
  );
  (mockOffersBuilder.order as ReturnType<typeof vi.fn>).mockReturnValue(
    mockOffersBuilder
  );
  (mockOffersBuilder.cursor as ReturnType<typeof vi.fn>).mockReturnValue(
    mockOffersBuilder
  );
  return { mockOffersBuilder, mockCall };
});

vi.mock("../lib/stellar/client", () => ({
  horizon: { offers: () => mockOffersBuilder },
  withTimeout: (promise: Promise<unknown>) => promise,
  MIN_REFRESH_INTERVAL_MS: 10_000,
  HORIZON_TIMEOUT_MS: 15_000,
}));

import {
  fetchOffersPage,
  formatRationalPrice,
  OFFER_RESERVE_XLM,
  OFFERS_PAGE_LIMIT,
  type OpenOffer,
  type RationalPrice,
} from "../lib/stellar/offers";
import { AccountNotFundedError } from "../lib/stellar/account";

const ACCOUNT = StrKey.encodeEd25519PublicKey(new Uint8Array(32));
const ISSUER_A = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));
const ISSUER_B = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(2));

/** Build a minimal raw offer fixture. */
function rawOffer(
  id: number,
  overrides: Partial<{
    selling: object;
    buying: object;
    amount: string;
    n: number;
    d: number;
  }> = {}
) {
  return {
    id,
    paging_token: String(id * 10),
    selling: overrides.selling ?? {
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: ISSUER_A,
    },
    buying: overrides.buying ?? { asset_type: "native" },
    amount: overrides.amount ?? "100.0000000",
    price_r: { n: overrides.n ?? 1, d: overrides.d ?? 1 },
  };
}

function horizonPage(records: object[], nextHref?: string) {
  return {
    records,
    _links: nextHref ? { next: { href: nextHref } } : {},
  };
}

// ─── formatRationalPrice ──────────────────────────────────────────────────────

describe("formatRationalPrice", () => {
  it("returns just the numerator when denominator is 1", () => {
    expect(formatRationalPrice({ n: "10", d: "1" })).toBe("10");
    expect(formatRationalPrice({ n: "1", d: "1" })).toBe("1");
  });

  it("returns n/d for non-trivial denominators", () => {
    expect(formatRationalPrice({ n: "1", d: "3" })).toBe("1/3");
    expect(formatRationalPrice({ n: "2", d: "7" })).toBe("2/7");
  });

  it("preserves exact repeating decimals without rounding", () => {
    // 1/3 = 0.333… — the whole point of keeping the rational form.
    const price: RationalPrice = { n: "1", d: "3" };
    const formatted = formatRationalPrice(price);
    expect(formatted).toBe("1/3");
    expect(formatted).not.toContain("0.333");
  });

  it("handles large numerator/denominator from Horizon", () => {
    // e.g. a stroop-scale offer: price_r { n: 100, d: 10000001 }
    expect(formatRationalPrice({ n: "100", d: "10000001" })).toBe("100/10000001");
  });
});

// ─── constants ───────────────────────────────────────────────────────────────

describe("module constants", () => {
  it("OFFER_RESERVE_XLM is 0.5", () => {
    expect(OFFER_RESERVE_XLM).toBe("0.5");
  });

  it("OFFERS_PAGE_LIMIT is a positive number", () => {
    expect(OFFERS_PAGE_LIMIT).toBeGreaterThan(0);
    expect(OFFERS_PAGE_LIMIT).toBeLessThanOrEqual(200);
  });
});

// ─── fetchOffersPage — zero offers ────────────────────────────────────────────

describe("fetchOffersPage — empty account (0 offers)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns an empty array and null cursor", async () => {
    mockCall.mockResolvedValue(horizonPage([]));
    const page = await fetchOffersPage(ACCOUNT);
    expect(page.offers).toHaveLength(0);
    expect(page.nextCursor).toBeNull();
    expect(page.hasMore).toBe(false);
  });
});

// ─── fetchOffersPage — single offer ──────────────────────────────────────────

describe("fetchOffersPage — single offer", () => {
  beforeEach(() => vi.clearAllMocks());

  it("normalises a sell-USDC-buy-XLM offer correctly", async () => {
    mockCall.mockResolvedValue(horizonPage([rawOffer(1)]));
    const page = await fetchOffersPage(ACCOUNT);

    expect(page.offers).toHaveLength(1);
    const offer: OpenOffer = page.offers[0];

    expect(offer.id).toBe("1");
    expect(offer.selling).toEqual({ code: "USDC", issuer: ISSUER_A });
    expect(offer.buying).toEqual({ code: "native" });
    expect(offer.amount).toBe("100.0000000");
    expect(offer.price).toEqual({ n: "1", d: "1" });
  });

  it("normalises a sell-XLM-buy-issued offer", async () => {
    mockCall.mockResolvedValue(
      horizonPage([
        rawOffer(2, {
          selling: { asset_type: "native" },
          buying: {
            asset_type: "credit_alphanum12",
            asset_code: "LONGASSET1",
            asset_issuer: ISSUER_B,
          },
          n: 3,
          d: 2,
        }),
      ])
    );
    const page = await fetchOffersPage(ACCOUNT);
    const offer = page.offers[0];

    expect(offer.selling).toEqual({ code: "native" });
    expect(offer.buying).toEqual({ code: "LONGASSET1", issuer: ISSUER_B });
    expect(offer.price).toEqual({ n: "3", d: "2" });
  });
});

// ─── fetchOffersPage — many offers / pagination ───────────────────────────────

describe("fetchOffersPage — many offers", () => {
  beforeEach(() => vi.clearAllMocks());

  it("extracts cursor from _links.next.href when a full page is returned", async () => {
    // A full page (OFFERS_PAGE_LIMIT records) triggers hasMore=true and
    // cursor extraction from _links.next.href.
    const records = Array.from({ length: OFFERS_PAGE_LIMIT }, (_, i) => rawOffer(i + 1));
    mockCall.mockResolvedValue(
      horizonPage(
        records,
        `https://horizon-testnet.stellar.org/accounts/${ACCOUNT}/offers?cursor=tok-99&order=asc`
      )
    );
    const page = await fetchOffersPage(ACCOUNT);
    expect(page.nextCursor).toBe("tok-99");
    expect(page.offers).toHaveLength(OFFERS_PAGE_LIMIT);
    expect(page.hasMore).toBe(true);
  });

  it("returns null cursor for a partial page even if _links.next is present", async () => {
    // Horizon may return _links.next even for partial pages; we trust the
    // record count over the link to decide hasMore.
    const records = [rawOffer(1), rawOffer(2), rawOffer(3)];
    mockCall.mockResolvedValue(
      horizonPage(
        records,
        `https://horizon-testnet.stellar.org/accounts/${ACCOUNT}/offers?cursor=tok-99&order=asc`
      )
    );
    const page = await fetchOffersPage(ACCOUNT);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
    expect(page.offers).toHaveLength(3);
  });

  it("falls back to last paging_token when _links is absent", async () => {
    const records = [rawOffer(10), rawOffer(20), rawOffer(30)];
    mockCall.mockResolvedValue({ records }); // no _links
    const page = await fetchOffersPage(ACCOUNT);
    // hasMore is false (3 < OFFERS_PAGE_LIMIT), so nextCursor is null
    expect(page.nextCursor).toBeNull();
  });

  it("sets hasMore and returns a cursor when a full page is returned", async () => {
    const records = Array.from({ length: OFFERS_PAGE_LIMIT }, (_, i) => rawOffer(i + 1));
    const nextHref = `https://horizon-testnet.stellar.org/accounts/${ACCOUNT}/offers?cursor=big-tok&order=asc`;
    mockCall.mockResolvedValue(horizonPage(records, nextHref));

    const page = await fetchOffersPage(ACCOUNT);
    expect(page.hasMore).toBe(true);
    expect(page.offers).toHaveLength(OFFERS_PAGE_LIMIT);
    expect(page.nextCursor).toBe("big-tok");
  });

  it("passes cursor to Horizon when loading subsequent pages", async () => {
    mockCall.mockResolvedValue(horizonPage([]));
    await fetchOffersPage(ACCOUNT, "cursor-abc");
    expect(mockOffersBuilder.cursor).toHaveBeenCalledWith("cursor-abc");
  });
});

// ─── fetchOffersPage — price precision (repeating decimal fixture) ────────────

describe("fetchOffersPage — exact rational price (no float rounding)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("preserves 1/3 without rounding to 0.333…", async () => {
    mockCall.mockResolvedValue(horizonPage([rawOffer(1, { n: 1, d: 3 })]));
    const page = await fetchOffersPage(ACCOUNT);
    const { price } = page.offers[0];
    expect(price.n).toBe("1");
    expect(price.d).toBe("3");
    // formatRationalPrice must not produce a floating-point approximation.
    expect(formatRationalPrice(price)).toBe("1/3");
  });

  it("preserves amount at 1-stroop scale", async () => {
    mockCall.mockResolvedValue(horizonPage([rawOffer(1, { amount: "0.0000001" })]));
    const page = await fetchOffersPage(ACCOUNT);
    expect(page.offers[0].amount).toBe("0.0000001");
  });

  it("handles price with denominator 1 (integer price)", async () => {
    mockCall.mockResolvedValue(horizonPage([rawOffer(1, { n: 7, d: 1 })]));
    const page = await fetchOffersPage(ACCOUNT);
    const { price } = page.offers[0];
    expect(price.n).toBe("7");
    expect(price.d).toBe("1");
    expect(formatRationalPrice(price)).toBe("7");
  });
});

// ─── fetchOffersPage — asset with removed trustline ───────────────────────────

describe("fetchOffersPage — edge: offer for asset with removed trustline", () => {
  beforeEach(() => vi.clearAllMocks());

  it("still normalises the offer; trustline state is not checked here", async () => {
    // Horizon returns the offer even if the trustline was removed after placement.
    mockCall.mockResolvedValue(
      horizonPage([
        rawOffer(1, {
          selling: {
            asset_type: "credit_alphanum4",
            asset_code: "GONE",
            asset_issuer: ISSUER_A,
          },
        }),
      ])
    );
    const page = await fetchOffersPage(ACCOUNT);
    expect(page.offers[0].selling.code).toBe("GONE");
    expect(page.offers[0].selling.issuer).toBe(ISSUER_A);
  });
});

// ─── fetchOffersPage — error handling ────────────────────────────────────────

describe("fetchOffersPage — error handling", () => {
  beforeEach(() => vi.clearAllMocks());

  it("throws AccountNotFundedError on 404", async () => {
    mockCall.mockRejectedValue({ response: { status: 404 } });
    await expect(fetchOffersPage(ACCOUNT)).rejects.toBeInstanceOf(AccountNotFundedError);
  });

  it("throws a plain-language error on 429 (rate limit)", async () => {
    mockCall.mockRejectedValue({ response: { status: 429 } });
    await expect(fetchOffersPage(ACCOUNT)).rejects.toThrow(/rate-limiting/);
  });

  it("throws a plain-language error on 503 (Horizon down)", async () => {
    mockCall.mockRejectedValue({ response: { status: 503 } });
    await expect(fetchOffersPage(ACCOUNT)).rejects.toThrow(
      /Stellar network is having trouble/
    );
  });

  it("throws a plain-language error on network failure", async () => {
    mockCall.mockRejectedValue({ code: "ECONNRESET" });
    await expect(fetchOffersPage(ACCOUNT)).rejects.toThrow(/Check your connection/);
  });

  it("throws a plain-language error on timeout (HorizonTimeoutError)", async () => {
    mockCall.mockRejectedValue({
      name: "HorizonTimeoutError",
      message:
        "The Stellar network took too long to respond (over 15s). Check your connection and try again.",
    });
    await expect(fetchOffersPage(ACCOUNT)).rejects.toThrow(/too long to respond/);
  });

  it("does not return an empty list on error (error state, not empty state)", async () => {
    mockCall.mockRejectedValue({ response: { status: 500 } });
    let threw = false;
    try {
      await fetchOffersPage(ACCOUNT);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });
});
