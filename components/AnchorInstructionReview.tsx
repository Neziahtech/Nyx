"use client";

import { useMemo, useState } from "react";

import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { Card, CardTitle } from "./ui/Card";
import {
  attemptAnchorInstructionHandoff,
  isAnchorInstructionHandoffAllowed,
  validateAnchorInstructions,
  warningCodes,
  type AnchorInstructionContext,
  type AnchorInstructionReview as AnchorInstructionReviewResult,
  type AnchorPaymentInstructions,
  type ConfirmableField,
  type ConfirmedAnchorInstructions,
  type InstructionFindingLevel,
} from "../lib/anchors/instructions";

/**
 * Review checklist for anchor payment instructions (issue #124).
 *
 * Anchor data is untrusted, so this component shows the destination and
 * memo exactly as received (full value, no truncation, copy buttons),
 * lists every validator finding as a checklist, and keeps the send flow
 * completely untouched until the user confirms each field on its own
 * and explicitly asks to review in the send flow. A block-level finding
 * is a hard stop: there is no acknowledge-and-continue path past it.
 * Nothing here builds, signs, or sends a transaction.
 */

export interface AnchorInstructionReviewProps {
  /** Instruction set exactly as the anchor returned it. */
  instructions: AnchorPaymentInstructions;
  /** Selected asset, limits, and spendable balance to check against. */
  context: AnchorInstructionContext;
  /**
   * Called only after every field is confirmed, warnings are
   * acknowledged, and the user clicks through. The parent may then
   * prefill the send flow for a final review there; until this fires,
   * nothing is prefilled anywhere.
   */
  onReviewInSendFlow?: (confirmed: ConfirmedAnchorInstructions) => void;
}

const LEVEL_LABEL: Record<InstructionFindingLevel, string> = {
  block: "Blocked",
  warn: "Warning",
  info: "Checked",
};

const LEVEL_TONE: Record<InstructionFindingLevel, "danger" | "neutral" | "success"> = {
  block: "danger",
  warn: "neutral",
  info: "success",
};

const FIELD_LABEL: Record<ConfirmableField, string> = {
  destination: "I checked the destination account above, character for character.",
  memo: "I checked the memo above. It will be sent exactly as shown.",
  amount: "I checked the amount above.",
  asset: "I checked the asset and its issuer above.",
};

export function AnchorInstructionReview({
  instructions,
  context,
  onReviewInSendFlow,
}: AnchorInstructionReviewProps) {
  const renderedReview = useMemo(
    () => validateAnchorInstructions(instructions, context),
    [instructions, context]
  );
  const [copied, setCopied] = useState<"destination" | "memo" | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);

  // Confirmations belong to one instruction set only. They are stored
  // against a key of the exact instructions, so if the anchor returns
  // different instructions the user starts the review again instead of
  // carrying an old acknowledgement onto new fields.
  const instructionsKey = JSON.stringify(instructions);
  const contextKey = JSON.stringify(context);
  // The acknowledgement is keyed to the exact warning codes it was
  // given for. A warning that appears later was never shown to the
  // user, so it must not inherit an acknowledgement given for a
  // different set of warnings.
  const [acknowledged, setAcknowledged] = useState<{
    key: string;
    warningCodes: string[];
  } | null>(null);
  const [confirmed, setConfirmed] = useState<{
    key: string;
    fields: Partial<Record<ConfirmableField, boolean>>;
  }>({ key: instructionsKey, fields: {} });
  const confirmedFields = confirmed.key === instructionsKey ? confirmed.fields : {};

  // Clicking re-validates from scratch (fresh clock, current balance)
  // instead of trusting the rendered review. When that fresh check
  // changes the picture, its findings replace the rendered ones so
  // the user sees why the handoff did not happen.
  const [clickReview, setClickReview] = useState<{
    key: string;
    review: AnchorInstructionReviewResult;
  } | null>(null);
  const reviewKey = `${instructionsKey}|${contextKey}`;
  const review =
    clickReview !== null && clickReview.key === reviewKey
      ? clickReview.review
      : renderedReview;
  const currentWarningCodes = warningCodes(review);
  const warningsAcknowledged =
    acknowledged !== null &&
    acknowledged.key === instructionsKey &&
    acknowledged.warningCodes.length === currentWarningCodes.length &&
    acknowledged.warningCodes.every(
      (code, index) => code === currentWarningCodes[index]
    );
  const handoffAllowed = isAnchorInstructionHandoffAllowed(review, {
    warningsAcknowledged,
    confirmedFields,
  });

  // The memo is shown exactly as received, even when the type is
  // missing, "none", or not recognised. Those are exactly the cases
  // where hiding the value would leave the user unable to see what
  // the anchor actually sent; the block finding explains why it
  // cannot proceed.
  const rawMemo: unknown = instructions.memo;
  const hasMemo = rawMemo !== undefined && rawMemo !== null && rawMemo !== "";
  const memoDisplay = hasMemo
    ? typeof rawMemo === "string"
      ? rawMemo
      : (JSON.stringify(rawMemo) ?? String(rawMemo))
    : "No memo";
  const rawMemoType: unknown = instructions.memoType;
  const memoTypeDisplay =
    rawMemoType === undefined || rawMemoType === null || rawMemoType === ""
      ? null
      : typeof rawMemoType === "string"
        ? rawMemoType
        : (JSON.stringify(rawMemoType) ?? String(rawMemoType));

  const handleReviewInSendFlow = () => {
    const attempt = attemptAnchorInstructionHandoff(instructions, context, {
      acknowledgedWarningCodes:
        acknowledged !== null && acknowledged.key === instructionsKey
          ? acknowledged.warningCodes
          : null,
      confirmedFields,
    });
    // Keyed on the context as it stands at click time, so a balance
    // that changed without a re-render still shows its fresh findings.
    setClickReview({
      key: `${instructionsKey}|${JSON.stringify(context)}`,
      review: attempt.review,
    });
    if (attempt.allowed && attempt.confirmed) {
      onReviewInSendFlow?.(attempt.confirmed);
    }
  };

  const copy = async (field: "destination" | "memo", value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(field);
      setCopyFailed(false);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setCopyFailed(true);
    }
  };

  return (
    <Card className="mx-auto max-w-md">
      <CardTitle>Review anchor payment instructions</CardTitle>
      <p className="text-sm text-dim">
        The anchor sent these instructions. Nyx has checked them, but nothing is filled
        into the send flow yet and nothing will be sent automatically. Read each field
        exactly as shown.
      </p>

      {review.blocked && (
        <p
          role="alert"
          className="mt-4 rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger"
        >
          These instructions are blocked. They cannot be taken into the send flow. Ask the
          anchor for corrected instructions.
        </p>
      )}

      <dl className="mt-4 space-y-4">
        <div>
          <dt className="text-xs font-medium text-dim">Destination account</dt>
          <dd
            className="mt-1 break-all whitespace-pre-wrap font-mono text-xs text-ink"
          >
            {instructions.destination || "Not provided"}
          </dd>
          {instructions.destination && (
            <Button
              type="button"
              variant="secondary"
              className="mt-2"
              onClick={() => void copy("destination", instructions.destination)}
            >
              {copied === "destination" ? "Copied!" : "Copy destination"}
            </Button>
          )}
        </div>
        <div>
          <dt className="text-xs font-medium text-dim">
            Memo{memoTypeDisplay ? ` (${memoTypeDisplay})` : ""}
          </dt>
          <dd
            className="mt-1 break-all whitespace-pre-wrap font-mono text-xs text-ink [unicode-bidi:isolate]"
          >
            {memoDisplay}
          </dd>
          {hasMemo && typeof instructions.memo === "string" && (
            <Button
              type="button"
              variant="secondary"
              className="mt-2"
              onClick={() => void copy("memo", instructions.memo as string)}
            >
              {copied === "memo" ? "Copied!" : "Copy memo"}
            </Button>
          )}
        </div>
        <div>
          <dt className="text-xs font-medium text-dim">Amount</dt>
          <dd
            className="mt-1 break-all whitespace-pre-wrap font-mono text-xs text-ink"
          >
            {instructions.amount || "Not provided"} {instructions.assetCode}
          </dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-dim">Asset issuer</dt>
          <dd
            className="mt-1 break-all whitespace-pre-wrap font-mono text-xs text-ink"
          >
            {instructions.assetIssuer === undefined ||
            instructions.assetIssuer === null
              ? instructions.assetCode === "XLM"
                ? "None (native asset)"
                : "Not provided"
              : instructions.assetIssuer === ""
                ? "(empty)"
                : instructions.assetIssuer}
          </dd>
        </div>
        {instructions.expiresAt && (
          <div>
            <dt className="text-xs font-medium text-dim">Expires</dt>
            <dd className="mt-1 break-all font-mono text-xs text-ink">
              {instructions.expiresAt}
            </dd>
          </div>
        )}
      </dl>
      {copyFailed && (
        <p className="mt-2 text-xs text-danger">
          Copy failed. Select the text above and copy it manually.
        </p>
      )}

      <h3 className="mt-5 text-sm font-semibold text-ink">Checks</h3>
      <ul className="mt-2 space-y-2">
        {review.findings.map((finding) => (
          <li key={`${finding.field}-${finding.code}`} className="flex gap-2 text-sm">
            <Badge tone={LEVEL_TONE[finding.level]}>{LEVEL_LABEL[finding.level]}</Badge>
            <span className="text-ink">{finding.message}</span>
          </li>
        ))}
      </ul>

      {!review.blocked && review.hasWarnings && (
        <label className="mt-5 flex items-start gap-2 text-sm text-ink">
          <input
            type="checkbox"
            className="mt-1"
            checked={warningsAcknowledged}
            onChange={(e) =>
              setAcknowledged(
                e.target.checked
                  ? { key: instructionsKey, warningCodes: currentWarningCodes }
                  : null
              )
            }
          />
          <span>
            I understand the warnings above and still want to review this payment.
          </span>
        </label>
      )}

      {!review.blocked && (
        <fieldset className="mt-5">
          <legend className="text-sm font-semibold text-ink">Confirm each field</legend>
          <div className="mt-2 space-y-2">
            {(Object.keys(FIELD_LABEL) as ConfirmableField[]).map((field) => (
              <label key={field} className="flex items-start gap-2 text-sm text-ink">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={confirmedFields[field] === true}
                  onChange={(e) =>
                    setConfirmed({
                      key: instructionsKey,
                      fields: { ...confirmedFields, [field]: e.target.checked },
                    })
                  }
                />
                <span>{FIELD_LABEL[field]}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      <Button
        type="button"
        className="mt-5 w-full"
        disabled={!handoffAllowed}
        onClick={handleReviewInSendFlow}
      >
        Review in send flow
      </Button>
      <p className="mt-2 text-xs text-dim">
        {review.blocked
          ? "Blocked instructions cannot be taken into the send flow."
          : "This only opens the send flow with the fields above for one final review. It does not send anything."}
      </p>
    </Card>
  );
}
