import { Keypair, StrKey } from "@stellar/stellar-sdk";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { AnchorInstructionReview } from "../components/AnchorInstructionReview";
import {
  attemptAnchorInstructionHandoff,
  confirmedInstructions,
  isAnchorInstructionHandoffAllowed,
  validateAnchorInstructions,
  type AnchorInstructionContext,
  type AnchorPaymentInstructions,
} from "../lib/anchors/instructions";

/**
 * Anchor payment-instruction review (issue #124). Fixtures are the
 * malformed instruction sets a buggy or compromised anchor could return;
 * each one must block with its own specific finding, and the review UI
 * must never offer a way past a block.
 */

const destinationKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11));
const issuerKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 12));
const otherIssuerKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 13));
const DESTINATION = destinationKey.publicKey();
const ISSUER = issuerKey.publicKey();
const NOW = new Date("2026-12-17T12:00:00.000Z");

const validInstructions: AnchorPaymentInstructions = {
  direction: "withdraw",
  destination: DESTINATION,
  memoType: "text",
  memo: "anchor-ref-123",
  amount: "25.5",
  assetCode: "USDC",
  assetIssuer: ISSUER,
  expiresAt: "2026-12-17T13:00:00.000Z",
  etaSeconds: 600,
};

const context: AnchorInstructionContext = {
  selectedAsset: { code: "USDC", issuer: ISSUER },
  spendable: "100",
  minAmount: "1",
  maxAmount: "1000",
  memoExpected: true,
  now: NOW,
};

function codes(instructions: AnchorPaymentInstructions, ctx = context): string[] {
  return validateAnchorInstructions(instructions, ctx).findings.map((f) => f.code);
}

function blockCodes(instructions: AnchorPaymentInstructions, ctx = context): string[] {
  return validateAnchorInstructions(instructions, ctx)
    .findings.filter((f) => f.level === "block")
    .map((f) => f.code);
}

describe("validateAnchorInstructions: happy path", () => {
  it("passes a well-formed instruction set with no block or warning", () => {
    const review = validateAnchorInstructions(validInstructions, context);
    expect(review.blocked).toBe(false);
    expect(review.hasWarnings).toBe(false);
    expect(review.findings.every((f) => f.level === "info")).toBe(true);
    expect(review.findings.every((f) => f.copyKey.startsWith("anchors."))).toBe(true);
  });

  it("allows an amount exactly at the spendable boundary", () => {
    const review = validateAnchorInstructions(
      { ...validInstructions, amount: "100" },
      context
    );
    expect(review.blocked).toBe(false);
  });

  it("allows amounts exactly at the advertised min and max", () => {
    expect(
      validateAnchorInstructions({ ...validInstructions, amount: "1" }, context).blocked
    ).toBe(false);
    expect(
      validateAnchorInstructions(
        { ...validInstructions, amount: "1000" },
        { ...context, spendable: "1000" }
      ).blocked
    ).toBe(false);
  });

  it("accepts a native XLM instruction set with no issuer", () => {
    const review = validateAnchorInstructions(
      {
        ...validInstructions,
        assetCode: "XLM",
        assetIssuer: undefined,
      },
      { ...context, selectedAsset: { code: "XLM" } }
    );
    expect(review.blocked).toBe(false);
  });
});

describe("validateAnchorInstructions: destination fixtures", () => {
  it("blocks an invalid destination", () => {
    const bad = DESTINATION.slice(0, -1) + (DESTINATION.endsWith("A") ? "B" : "A");
    expect(blockCodes({ ...validInstructions, destination: bad })).toContain(
      "destination_invalid"
    );
  });

  it("blocks a missing destination", () => {
    expect(blockCodes({ ...validInstructions, destination: "" })).toContain(
      "destination_missing"
    );
  });

  it("blocks a muxed (M-) destination instead of stripping it", () => {
    const muxed = StrKey.encodeMed25519PublicKey(new Uint8Array(40).fill(9));
    expect(muxed.startsWith("M")).toBe(true);
    const review = validateAnchorInstructions(
      { ...validInstructions, destination: muxed },
      context
    );
    expect(review.blocked).toBe(true);
    const finding = review.findings.find((f) => f.code === "destination_muxed");
    expect(finding?.message).toContain("muxed");
  });
});

describe("validateAnchorInstructions: memo fixtures", () => {
  it("blocks a memo value with no memo type", () => {
    expect(blockCodes({ ...validInstructions, memoType: undefined })).toContain(
      "memo_type_value_mismatch"
    );
  });

  it("blocks a memo type with no memo value", () => {
    expect(blockCodes({ ...validInstructions, memo: "" })).toContain(
      "memo_type_value_mismatch"
    );
    expect(blockCodes({ ...validInstructions, memoType: "none" })).toContain(
      "memo_type_value_mismatch"
    );
  });

  it("blocks an unknown memo type", () => {
    expect(blockCodes({ ...validInstructions, memoType: "carrier-pigeon" })).toContain(
      "memo_type_unknown"
    );
  });

  it("blocks direction-override characters in a text memo", () => {
    for (const hidden of ["\u202e", "\u202a", "\u2066", "\u2069", "\u200f", "\u061c"]) {
      expect(
        blockCodes({ ...validInstructions, memo: `ref${hidden}123` })
      ).toContain("memo_text_direction_override");
    }
  });

  it("allows plain right-to-left memo text with no formatting characters", () => {
    const review = validateAnchorInstructions(
      { ...validInstructions, memo: "مرحبا" },
      context
    );
    expect(review.blocked).toBe(false);
  });

  it("blocks a text memo over 28 bytes", () => {
    expect(blockCodes({ ...validInstructions, memo: "a".repeat(29) })).toContain(
      "memo_text_too_long"
    );
  });

  it("counts memo bytes, not characters, at the 28-byte boundary", () => {
    // 7 four-byte emoji = 28 bytes: fits. 8 = 32 bytes: blocked.
    expect(
      validateAnchorInstructions({ ...validInstructions, memo: "🌑".repeat(7) }, context)
        .blocked
    ).toBe(false);
    expect(blockCodes({ ...validInstructions, memo: "🌑".repeat(8) })).toContain(
      "memo_text_too_long"
    );
  });

  it("validates id memos as uint64 decimal strings", () => {
    expect(
      validateAnchorInstructions(
        { ...validInstructions, memoType: "id", memo: "18446744073709551615" },
        context
      ).blocked
    ).toBe(false);
    expect(
      blockCodes({
        ...validInstructions,
        memoType: "id",
        memo: "18446744073709551616",
      })
    ).toContain("memo_id_invalid");
    expect(blockCodes({ ...validInstructions, memoType: "id", memo: "12.5" })).toContain(
      "memo_id_invalid"
    );
    expect(blockCodes({ ...validInstructions, memoType: "id", memo: "-1" })).toContain(
      "memo_id_invalid"
    );
  });

  it("validates hash and return memos as 32-byte values", () => {
    expect(
      validateAnchorInstructions(
        { ...validInstructions, memoType: "hash", memo: "ab".repeat(32) },
        context
      ).blocked
    ).toBe(false);
    expect(
      validateAnchorInstructions(
        {
          ...validInstructions,
          memoType: "return",
          memo: Buffer.alloc(32, 9).toString("base64"),
        },
        context
      ).blocked
    ).toBe(false);
    expect(
      blockCodes({ ...validInstructions, memoType: "hash", memo: "not-a-hash" })
    ).toContain("memo_hash_invalid");
  });

  it("warns when the memo is absent but the anchor usually requires one", () => {
    const review = validateAnchorInstructions(
      { ...validInstructions, memoType: "none", memo: undefined },
      context
    );
    expect(review.blocked).toBe(false);
    expect(review.hasWarnings).toBe(true);
    expect(codes({ ...validInstructions, memoType: "none", memo: undefined })).toContain(
      "memo_missing_expected"
    );
  });

  it("does not warn about a missing memo when none is expected", () => {
    const review = validateAnchorInstructions(
      { ...validInstructions, memoType: undefined, memo: undefined },
      { ...context, memoExpected: false }
    );
    expect(review.hasWarnings).toBe(false);
  });
});

describe("validateAnchorInstructions: amount fixtures", () => {
  it("blocks an amount over the spendable balance by one stroop", () => {
    expect(blockCodes({ ...validInstructions, amount: "100.0000001" })).toContain(
      "amount_over_spendable"
    );
  });

  it("blocks amounts outside the advertised min/max", () => {
    expect(blockCodes({ ...validInstructions, amount: "0.5" })).toContain(
      "amount_below_min"
    );
    expect(
      blockCodes(
        { ...validInstructions, amount: "1000.0000001" },
        { ...context, spendable: "5000" }
      )
    ).toContain("amount_above_max");
  });

  it("blocks an amount with 8 decimal places", () => {
    expect(blockCodes({ ...validInstructions, amount: "1.12345678" })).toContain(
      "amount_too_many_decimals"
    );
    expect(
      validateAnchorInstructions({ ...validInstructions, amount: "1.1234567" }, context)
        .blocked
    ).toBe(false);
  });

  it("blocks zero, negative, and non-string amounts", () => {
    expect(blockCodes({ ...validInstructions, amount: "0" })).toContain("amount_invalid");
    expect(blockCodes({ ...validInstructions, amount: "-5" })).toContain(
      "amount_invalid"
    );
    // An anchor returning a JSON number must not be read as a float amount.
    const asNumber = {
      ...validInstructions,
      amount: 25.5,
    } as unknown as AnchorPaymentInstructions;
    expect(blockCodes(asNumber)).toContain("amount_missing");
  });

  it("blocks a whitespace-padded amount instead of handing it off verbatim", () => {
    expect(blockCodes({ ...validInstructions, amount: " 25.5 " })).toContain(
      "amount_whitespace"
    );
    expect(blockCodes({ ...validInstructions, amount: "25.5\n" })).toContain(
      "amount_whitespace"
    );
  });

  it("reports an unchecked spendable balance instead of passing silently", () => {
    const review = validateAnchorInstructions(validInstructions, {
      ...context,
      spendable: undefined,
    });
    expect(review.blocked).toBe(false);
    expect(review.findings.map((f) => f.code)).toContain("spendable_not_checked");
  });
});

describe("validateAnchorInstructions: asset fixtures", () => {
  it("blocks the wrong issuer for the asset code", () => {
    expect(
      blockCodes({
        ...validInstructions,
        assetIssuer: otherIssuerKey.publicKey(),
      })
    ).toContain("asset_issuer_mismatch");
  });

  it("blocks a missing issuer for an issued asset", () => {
    expect(blockCodes({ ...validInstructions, assetIssuer: undefined })).toContain(
      "asset_issuer_missing"
    );
  });

  it("blocks a different asset code than the one selected", () => {
    expect(blockCodes({ ...validInstructions, assetCode: "EURC" })).toContain(
      "asset_code_mismatch"
    );
  });

  it("blocks an issuer on a native asset", () => {
    expect(
      blockCodes(
        { ...validInstructions, assetCode: "XLM" },
        { ...context, selectedAsset: { code: "XLM" } }
      )
    ).toContain("asset_issuer_mismatch");
  });

  it("only lets XLM have no issuer, on the selected side too", () => {
    // A non-XLM code with no issuer is not a native asset, even when
    // both sides agree on it.
    expect(
      blockCodes(
        { ...validInstructions, assetIssuer: undefined },
        { ...context, selectedAsset: { code: "USDC" } }
      )
    ).toContain("selected_asset_invalid");
    expect(
      blockCodes(
        { ...validInstructions, assetCode: "xlm", assetIssuer: undefined },
        { ...context, selectedAsset: { code: "xlm" } }
      )
    ).toContain("selected_asset_invalid");
  });

  it("never lets XLM have an issuer, on the selected side too", () => {
    expect(
      blockCodes(
        { ...validInstructions, assetCode: "XLM", assetIssuer: ISSUER },
        { ...context, selectedAsset: { code: "XLM", issuer: ISSUER } }
      )
    ).toContain("selected_asset_invalid");
  });

  it("blocks an empty-string issuer on XLM instead of reading it as none", () => {
    expect(
      blockCodes(
        { ...validInstructions, assetCode: "XLM", assetIssuer: "" },
        { ...context, selectedAsset: { code: "XLM" } }
      )
    ).toContain("asset_issuer_mismatch");
  });
});

describe("validateAnchorInstructions: expiry and eta fixtures", () => {
  it("blocks expired instructions", () => {
    expect(
      blockCodes({
        ...validInstructions,
        expiresAt: "2026-12-17T11:59:59.000Z",
      })
    ).toContain("instructions_expired");
  });

  it("blocks an unreadable expiry", () => {
    expect(blockCodes({ ...validInstructions, expiresAt: "soon-ish" })).toContain(
      "expiry_invalid"
    );
  });

  it("blocks a timezone-less expiry instead of reading it as local time", () => {
    expect(
      blockCodes({ ...validInstructions, expiresAt: "2026-12-17T13:00:00" })
    ).toContain("expiry_invalid");
    expect(
      blockCodes({ ...validInstructions, expiresAt: "2026-12-17" })
    ).toContain("expiry_invalid");
    expect(
      blockCodes({ ...validInstructions, expiresAt: "2026-12-17 13:00:00Z" })
    ).toContain("expiry_invalid");
  });

  it("blocks impossible calendar dates instead of rolling them over", () => {
    expect(
      blockCodes({ ...validInstructions, expiresAt: "2026-02-30T12:00:00Z" })
    ).toContain("expiry_invalid");
    expect(
      blockCodes({ ...validInstructions, expiresAt: "2026-02-29T12:00:00Z" })
    ).toContain("expiry_invalid");
    expect(
      blockCodes({ ...validInstructions, expiresAt: "2026-13-17T13:00:00Z" })
    ).toContain("expiry_invalid");
    expect(
      blockCodes({ ...validInstructions, expiresAt: "2026-12-17T24:00:00Z" })
    ).toContain("expiry_invalid");
  });

  it("accepts a real leap day and an explicit numeric offset", () => {
    const leap = validateAnchorInstructions(
      { ...validInstructions, expiresAt: "2028-02-29T12:00:00Z" },
      context
    );
    expect(leap.findings.map((f) => f.code)).not.toContain("expiry_invalid");
    // 15:00 at +02:00 is 13:00 UTC, an hour after the pinned clock.
    const offset = validateAnchorInstructions(
      { ...validInstructions, expiresAt: "2026-12-17T15:00:00+02:00" },
      context
    );
    expect(offset.blocked).toBe(false);
    expect(offset.findings.map((f) => f.code)).toContain("expiry_valid");
  });

  it("warns when there is no expiry", () => {
    const review = validateAnchorInstructions(
      { ...validInstructions, expiresAt: undefined },
      context
    );
    expect(review.blocked).toBe(false);
    expect(review.hasWarnings).toBe(true);
    expect(review.findings.map((f) => f.code)).toContain("expiry_missing");
  });

  it("blocks a nonsensical eta and warns on a very long one", () => {
    expect(blockCodes({ ...validInstructions, etaSeconds: -1 })).toContain("eta_invalid");
    expect(blockCodes({ ...validInstructions, etaSeconds: 1.5 })).toContain(
      "eta_invalid"
    );
    const review = validateAnchorInstructions(
      { ...validInstructions, etaSeconds: 30 * 24 * 60 * 60 },
      context
    );
    expect(review.findings.map((f) => f.code)).toContain("eta_very_long");
  });
});

describe("handoff gate", () => {
  const allConfirmed = {
    destination: true,
    memo: true,
    amount: true,
    asset: true,
  } as const;

  it("never allows handoff on a block, even fully confirmed and acknowledged", () => {
    const review = validateAnchorInstructions(
      { ...validInstructions, assetIssuer: otherIssuerKey.publicKey() },
      context
    );
    expect(
      isAnchorInstructionHandoffAllowed(review, {
        warningsAcknowledged: true,
        confirmedFields: allConfirmed,
      })
    ).toBe(false);
  });

  it("requires explicit acknowledgement of warnings", () => {
    const review = validateAnchorInstructions(
      { ...validInstructions, memoType: "none", memo: undefined },
      context
    );
    expect(
      isAnchorInstructionHandoffAllowed(review, {
        warningsAcknowledged: false,
        confirmedFields: allConfirmed,
      })
    ).toBe(false);
    expect(
      isAnchorInstructionHandoffAllowed(review, {
        warningsAcknowledged: true,
        confirmedFields: allConfirmed,
      })
    ).toBe(true);
  });

  it("requires every field to be confirmed on its own", () => {
    const review = validateAnchorInstructions(validInstructions, context);
    expect(
      isAnchorInstructionHandoffAllowed(review, {
        warningsAcknowledged: true,
        confirmedFields: { destination: true, memo: true, amount: true },
      })
    ).toBe(false);
    expect(
      isAnchorInstructionHandoffAllowed(review, {
        warningsAcknowledged: false,
        confirmedFields: allConfirmed,
      })
    ).toBe(true);
  });

  it("reshapes confirmed instructions without changing the values", () => {
    expect(confirmedInstructions(validInstructions)).toEqual({
      destination: DESTINATION,
      memoType: "text",
      memo: "anchor-ref-123",
      amount: "25.5",
      assetCode: "USDC",
      assetIssuer: ISSUER,
    });
  });
});

describe("click-time handoff re-check", () => {
  const allConfirmed = {
    destination: true,
    memo: true,
    amount: true,
    asset: true,
  } as const;

  it("blocks when expiry passes between render and click", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-17T12:00:00.000Z"));
      const soon: AnchorPaymentInstructions = {
        ...validInstructions,
        expiresAt: "2026-12-17T12:04:00.000Z",
      };
      const liveContext: AnchorInstructionContext = { ...context, now: undefined };
      const rendered = validateAnchorInstructions(soon, liveContext);
      expect(rendered.findings.map((f) => f.code)).toContain("expiry_soon");
      expect(
        isAnchorInstructionHandoffAllowed(rendered, {
          warningsAcknowledged: true,
          confirmedFields: allConfirmed,
        })
      ).toBe(true);
      vi.setSystemTime(new Date("2026-12-17T12:05:00.000Z"));
      const attempt = attemptAnchorInstructionHandoff(soon, liveContext, {
        acknowledgedWarningCodes: ["expiry_soon"],
        confirmedFields: allConfirmed,
      });
      expect(attempt.allowed).toBe(false);
      expect(attempt.confirmed).toBeUndefined();
      expect(attempt.review.findings.map((f) => f.code)).toContain(
        "instructions_expired"
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks at click time when the balance has dropped since render", () => {
    const attempt = attemptAnchorInstructionHandoff(
      validInstructions,
      { ...context, spendable: "10" },
      { acknowledgedWarningCodes: null, confirmedFields: allConfirmed }
    );
    expect(attempt.allowed).toBe(false);
    expect(attempt.confirmed).toBeUndefined();
    expect(attempt.review.findings.map((f) => f.code)).toContain(
      "amount_over_spendable"
    );
  });

  it("does not let an old acknowledgement cover a warning that appears later", () => {
    const soon: AnchorPaymentInstructions = {
      ...validInstructions,
      expiresAt: "2026-12-17T12:04:00.000Z",
    };
    const attempt = attemptAnchorInstructionHandoff(soon, context, {
      acknowledgedWarningCodes: ["expiry_missing"],
      confirmedFields: allConfirmed,
    });
    expect(attempt.allowed).toBe(false);
    const acknowledged = attemptAnchorInstructionHandoff(soon, context, {
      // The eta also runs past this expiry, so both warnings show.
      acknowledgedWarningCodes: ["expiry_soon", "eta_after_expiry"],
      confirmedFields: allConfirmed,
    });
    expect(acknowledged.allowed).toBe(true);
    expect(acknowledged.confirmed?.memo).toBe("anchor-ref-123");
  });
});

describe("AnchorInstructionReview component", () => {
  // Vitest transforms JSX with the classic runtime, while Next uses the
  // automatic runtime in the app. Provide React globally for the render.
  (globalThis as { React?: typeof React }).React = React;

  function render(instructions: AnchorPaymentInstructions, ctx = context): string {
    return renderToStaticMarkup(
      createElement(AnchorInstructionReview, {
        instructions,
        context: ctx,
        onReviewInSendFlow: () => undefined,
      })
    );
  }

  it("shows the full destination and memo verbatim, with copy buttons", () => {
    const html = render(validInstructions);
    expect(html).toContain(DESTINATION);
    expect(html).toContain("anchor-ref-123");
    expect(html).toContain("Copy destination");
    expect(html).toContain("Copy memo");
    expect(html).not.toContain("…");
  });

  it("keeps the handoff disabled until fields are confirmed", () => {
    const html = render(validInstructions);
    expect(html).toContain("Review in send flow");
    expect(html).toContain("disabled");
    expect(html).toContain("Confirm each field");
  });

  it("renders a hard block state with no confirmation path", () => {
    const html = render({
      ...validInstructions,
      assetIssuer: otherIssuerKey.publicKey(),
    });
    expect(html).toContain("blocked");
    expect(html).toContain("cannot be taken into the send flow");
    expect(html).not.toContain("Confirm each field");
    expect(html).toContain("disabled");
  });

  it("asks for explicit acknowledgement when there is a warning", () => {
    const html = render({ ...validInstructions, memoType: "none", memo: undefined });
    expect(html).toContain("I understand the warnings above");
    expect(html).toContain("No memo");
  });

  it("shows the exact memo received when the type is none, missing, or unknown", () => {
    const none = render({ ...validInstructions, memoType: "none" });
    expect(none).toContain("anchor-ref-123");
    expect(none).toContain("Memo (none)");
    expect(none).toContain("Copy memo");
    expect(none).not.toContain("No memo");

    const missing = render({ ...validInstructions, memoType: undefined });
    expect(missing).toContain("anchor-ref-123");
    expect(missing).not.toContain("No memo");

    const unknown = render({ ...validInstructions, memoType: "carrier-pigeon" });
    expect(unknown).toContain("anchor-ref-123");
    expect(unknown).toContain("Memo (carrier-pigeon)");
    expect(unknown).not.toContain("No memo");
  });
});
