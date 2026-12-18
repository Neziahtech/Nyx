"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "./ui/Button";
import { Card } from "./ui/Card";
import { Badge } from "./ui/Badge";
import { Input } from "./ui/Input";
import { AnchorDirectory } from "./AnchorDirectory";
import { AnchorQuote } from "./AnchorQuote";
import { useWallet } from "./WalletProvider";
import { friendlyErrorMessage } from "../lib/errors";
import { stellarConfig } from "../lib/stellar/config";
import { isValidAmount, isValidMemo } from "../lib/stellar/validation";
import {
  ANCHOR_FLOW_STEPS,
  anchorFlowEnabled,
  anchorProtocols,
  checkAnchorPreconditions,
  findPendingMatch,
  nextAnnouncement,
  pendingBelongsToAccount,
  type AnchorProtocol,
  type AnnouncementState,
} from "../lib/anchors/registry";
import { getIndicativeQuote, type Sep38Quote } from "../lib/anchors/sep38";
import { Sep6Client, type Sep6Transaction } from "../lib/anchors/sep6";
import {
  anchorsForNetwork,
  Sep24Client,
  assertAmountWithinInfo,
  dismissPendingRecord,
  launchInteractiveUrl,
  loadPendingRecords,
  markPendingReturned,
  parseAnchorCallback,
  parseReturnParams,
  shouldAcceptAnchorCallback,
  updatePendingStatus,
  type AnchorConfig,
  type AnchorDirection,
  type InteractiveSession,
  type LaunchDeps,
  type PendingAnchorRecord,
  type Sep24Deps,
  type Sep24Info,
} from "../lib/anchors/sep24";

/**
 * Anchor deposit/withdraw flow shell (issue #61, built on #57).
 *
 * Steps: choose an allowlisted anchor and asset/direction (with trustline
 * and reserve pre-checks and an indicative SEP-38 draft quote) ->
 * authenticate (SEP-10) and start SEP-24 interactive or SEP-6 API ->
 * open the anchor / submit -> track status. The transaction id is
 * persisted before anything opens so reload, back navigation, abandonment,
 * and account switches never lose or duplicate a transfer in flight.
 */

export interface AnchorFlowProps {
  /** Allowlisted anchors; defaults to those enabled on this network. */
  anchors?: readonly AnchorConfig[];
  /** Injected fetch/signer/storage for tests; defaults are the browser's. */
  deps?: Sep24Deps;
  launchDeps?: LaunchDeps;
}

type Stage = "form" | "starting" | "leaving" | "waiting" | "submitted" | "returned";

const STAGE_STEP: Record<Stage, number> = {
  form: 0,
  starting: 1,
  leaving: 2,
  waiting: 3,
  submitted: 2,
  returned: 3,
};

const STAGE_ANNOUNCEMENTS: Record<Stage, string> = {
  form: "Step 1: choose an anchor, asset, and amount.",
  starting: "Step 2: authenticating with the anchor and starting the transfer.",
  leaving: "Step 3: confirm the details before opening the anchor site.",
  waiting: "Step 4: finish the transfer in the anchor window. Status tracking is ready.",
  submitted:
    "Step 3 complete: transfer submitted to the anchor. You can check its status.",
  returned: "Step 4: the anchor reported back. Check the result below.",
};

const FIELD_ANCHORS: Record<string, string> = {
  asset: "anchor-asset",
  amount: "anchor-amount",
  memo: "anchor-memo",
};

function StepIndicator({ current }: { current: number }) {
  return (
    <nav aria-label="Anchor flow steps" className="mx-auto mb-4 w-full max-w-md">
      <ol className="flex flex-wrap gap-2 text-xs">
        {ANCHOR_FLOW_STEPS.map((label, index) => {
          const isCurrent = index === current;
          return (
            <li
              key={label}
              aria-current={isCurrent ? "step" : undefined}
              className={`rounded-full px-2.5 py-0.5 ${
                isCurrent
                  ? "bg-blush-100 font-semibold text-blush-600"
                  : index < current
                    ? "text-ink"
                    : "text-dim"
              }`}
            >
              {index + 1}. {label}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export function AnchorFlow({
  anchors = anchorsForNetwork(stellarConfig.name),
  deps,
  launchDeps,
}: AnchorFlowProps) {
  const { publicKey, balances, reserve, notFunded, status, friendlyError, refresh } =
    useWallet();

  const [anchorId, setAnchorId] = useState(anchors[0]?.id ?? "");
  const [direction, setDirection] = useState<AnchorDirection>("deposit");
  const [assetCode, setAssetCode] = useState(anchors[0]?.assets[0]?.code ?? "");
  const [protocol, setProtocol] = useState<AnchorProtocol>("sep24");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [info, setInfo] = useState<Sep24Info | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [quote, setQuote] = useState<Sep38Quote | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>("form");
  const [session, setSession] = useState<InteractiveSession | null>(null);
  const [apiResult, setApiResult] = useState<Sep6Transaction | null>(null);
  const [returned, setReturned] = useState<{ id: string; status?: string } | null>(null);
  const [pending, setPending] = useState<PendingAnchorRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  // Double-submit guard: a ref, so two clicks in the same tick cannot both
  // pass before React re-renders the disabled state. Sep24Client is also
  // single-flight and resumes an existing pending session.
  const startingRef = useRef(false);
  const popupRef = useRef<Window | null>(null);
  const sessionRef = useRef<InteractiveSession | null>(null);
  // eslint-disable-next-line react-hooks/refs -- mirror of session for the message listener
  sessionRef.current = session;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const errorSummaryRef = useRef<HTMLDivElement>(null);
  const lastStageRef = useRef<Stage>("form");
  const announcementRef = useRef<AnnouncementState>({ text: "", lastAt: 0 });
  const identityRef = useRef<string | null>(null);
  const networkRef = useRef(stellarConfig.name);

  const announce = useCallback((text: string, force = false) => {
    const next = nextAnnouncement(announcementRef.current, text, Date.now(), force);
    if (next.changed) {
      announcementRef.current = { text: next.text, lastAt: next.lastAt };
      setAnnouncement(next.text);
    }
  }, []);

  const anchor = useMemo(
    () => anchors.find((a) => a.id === anchorId) ?? anchors[0],
    [anchors, anchorId]
  );
  const asset = anchor?.assets.find((a) => a.code === assetCode) ?? anchor?.assets[0];
  const protocols = useMemo(() => (anchor ? anchorProtocols(anchor) : []), [anchor]);
  const client = useMemo(
    () => (anchor ? new Sep24Client(anchor, deps) : null),
    [anchor, deps]
  );

  const storage = deps?.storage;
  const reloadPending = useCallback(() => {
    setPending(loadPendingRecords(anchors, storage));
  }, [anchors, storage]);

  // Reload recovery + same-tab return handling: a return id is honoured
  // only if it matches an existing pending record (a crafted link must not
  // create or complete records).
  useEffect(() => {
    const records = loadPendingRecords(anchors, storage);
    const ret =
      typeof window === "undefined" ? null : parseReturnParams(window.location.search);
    if (ret && shouldAcceptAnchorCallback(ret, null, records)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reload recovery from localStorage on mount
      setPending(markPendingReturned(ret.id, ret.status, anchors, storage));
      setReturned(ret);
      setStage("returned");
      window.history.replaceState(null, "", window.location.pathname);
    } else {
      setPending(records);
    }
    // Mount-only: anchors/storage identity changes are handled by reloads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the selected protocol valid for the chosen anchor.
  useEffect(() => {
    if (protocols.length > 0 && !protocols.includes(protocol)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- keep protocol valid when anchor changes
      setProtocol(protocols[0]);
    }
  }, [protocols, protocol]);

  // Focus the step heading when the stage changes (not on first render).
  useEffect(() => {
    if (lastStageRef.current !== stage) {
      lastStageRef.current = stage;
      headingRef.current?.focus();
    }
  }, [stage]);

  // Polite live-region announcement on every stage change.
  useEffect(() => {
    announce(STAGE_ANNOUNCEMENTS[stage], true);
  }, [stage, announce]);

  // Focus the error summary when validation errors appear.
  const errorKey = JSON.stringify(fieldErrors);
  useEffect(() => {
    if (Object.keys(fieldErrors).length > 0) {
      errorSummaryRef.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [errorKey]);

  // Account or network switch mid-flow: reset the visible flow to step 1.
  // Pending records stay in storage tied to their original account, so they
  // are never resumed for the new account.
  useEffect(() => {
    const prev = identityRef.current;
    if (prev !== null && prev !== publicKey) {
      setStage("form");
      setSession(null);
      setApiResult(null);
      setReturned(null);
      setError(null);
      setFieldErrors({});
      setQuote(null);
      setQuoteError(null);
      reloadPending();
      announce("Account changed. The anchor flow was reset to step 1.", true);
    }
    identityRef.current = publicKey;
  }, [publicKey, reloadPending, announce]);

  useEffect(() => {
    if (networkRef.current !== stellarConfig.name) {
      networkRef.current = stellarConfig.name;
      setStage("form");
      setSession(null);
      setApiResult(null);
      setReturned(null);
      setError(null);
      setFieldErrors({});
      setQuote(null);
      setQuoteError(null);
      reloadPending();
    }
  }, [reloadPending]);

  // Anchor /info for enabled + min/max display. Failure is shown, not
  // hidden, but does not block starting (the anchor validates server-side).
  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reset while /info reloads for the selected anchor
    setInfo(null);
    setInfoError(null);
    client
      .info()
      .then((loaded) => {
        if (!cancelled) setInfo(loaded);
      })
      .catch((e: unknown) => {
        if (!cancelled) setInfoError(friendlyError(e));
      });
    return () => {
      cancelled = true;
    };
  }, [client, friendlyError]);

  // Strict callback listener: parseAnchorCallback enforces exact origin +
  // exact popup-window source, and the transaction id must match the active
  // session or a still-pending record for this anchor. Forged messages and
  // callbacks for sessions Nyx does not know (unknown, dismissed, expired,
  // or already returned) are ignored silently — they mark nothing returned
  // and are never shown as a result.
  useEffect(() => {
    if (!anchor) return;
    const onMessage = (event: MessageEvent) => {
      const callback = parseAnchorCallback(event, anchor, popupRef.current);
      if (!callback) return;
      const known = shouldAcceptAnchorCallback(
        callback,
        sessionRef.current?.id,
        loadPendingRecords(anchors, storage),
        anchor.id
      );
      if (!known) return;
      setPending(markPendingReturned(callback.id, callback.status, anchors, storage));
      setReturned(callback);
      setStage("returned");
      void refresh();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [anchor, anchors, storage, refresh]);

  const assetInfo = asset ? info?.[direction][asset.code] : undefined;

  const preconditions = checkAnchorPreconditions({
    asset,
    direction,
    balances,
    reserve,
    notFunded,
    accountReady: status === "ready",
  });
  const duplicatePending = findPendingMatch(pending, {
    anchorId: anchor?.id ?? "",
    assetCode: asset?.code ?? "",
    direction,
    account: publicKey ?? "",
  });

  const validateFields = (): boolean => {
    const errs: Record<string, string> = {};
    if (!asset) errs.asset = "This anchor has no allowlisted assets in Nyx.";
    if (assetInfo && !assetInfo.enabled) {
      errs.asset = `The anchor is not currently accepting ${asset?.code ?? "this asset"} for ${direction}.`;
    }
    if (amount && !isValidAmount(amount)) {
      errs.amount = "Enter a positive amount with at most 7 decimal places.";
    } else if (amount && isValidAmount(amount) && assetInfo && asset) {
      try {
        assertAmountWithinInfo(amount.trim(), assetInfo, asset.code);
      } catch (e) {
        errs.amount =
          e instanceof Error && e.message
            ? e.message
            : "Amount is outside the anchor's limits.";
      }
    }
    if (memo && !isValidMemo(memo)) {
      errs.memo = "Memo must be at most 28 bytes.";
    }
    setFieldErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const clearQuote = () => {
    setQuote(null);
    setQuoteError(null);
  };

  const requestQuote = async () => {
    if (!anchor || !asset) return;
    if (!isValidAmount(amount.trim())) {
      setQuoteError("Enter a positive amount first to get an indicative quote.");
      return;
    }
    setQuoteLoading(true);
    setQuoteError(null);
    try {
      const result = await getIndicativeQuote(
        anchor,
        { direction, asset, amount: amount.trim() },
        { fetchFn: deps?.fetchFn, signal: deps?.signal, now: deps?.now }
      );
      setQuote(result);
      announce(
        "Indicative quote received. SEP-38 is a draft standard; confirm figures on the anchor site.",
        false
      );
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      setQuoteError(friendlyError(e));
    } finally {
      setQuoteLoading(false);
    }
  };

  const start = async () => {
    if (startingRef.current || !client || !anchor || !asset || !publicKey) return;
    if (preconditions.length > 0 || duplicatePending) return;
    if (!protocols.includes(protocol)) {
      setError("This anchor does not support the selected flow.");
      return;
    }
    if (!validateFields()) return;
    startingRef.current = true;
    setStage("starting");
    setError(null);
    try {
      if (protocol === "sep6") {
        const sep6 = new Sep6Client(anchor, deps);
        const started = await sep6.start({
          direction,
          assetCode: asset.code,
          account: publicKey,
          amount: amount.trim() || undefined,
          memo: memo || undefined,
        });
        setApiResult(started.transaction);
        reloadPending();
        setStage("submitted");
      } else {
        const started = await client.start({
          direction,
          assetCode: asset.code,
          account: publicKey,
          amount: amount.trim() || undefined,
          memo: memo || undefined,
        });
        setSession(started);
        reloadPending();
        setStage("leaving");
      }
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      setError(friendlyError(e));
      setStage("form");
    } finally {
      startingRef.current = false;
    }
  };

  const openSession = (target: InteractiveSession) => {
    if (!anchor) return;
    setError(null);
    try {
      const result = launchInteractiveUrl(anchor, target.url, launchDeps);
      if (result.mode === "popup") {
        popupRef.current = result.window;
        setSession(target);
        setStage("waiting");
      }
      // Redirect mode navigates this tab; the pending record is already
      // persisted, so coming back to /anchors resumes it.
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      setError(friendlyError(e));
      setStage("form");
    }
  };

  const resume = (record: PendingAnchorRecord) => {
    if (!pendingBelongsToAccount(record, publicKey)) {
      setError(
        "This session belongs to a different account. Switch back to that account to resume it."
      );
      return;
    }
    if (record.protocol === "sep6") {
      setError(
        "SEP-6 transfers have no anchor page to resume. Use Check status instead."
      );
      return;
    }
    const recordAnchor = anchors.find((a) => a.id === record.anchorId);
    if (!recordAnchor || !record.interactiveUrl) {
      setError(
        "That pending session can no longer be resumed (its anchor is not configured). You can dismiss it."
      );
      return;
    }
    setAnchorId(recordAnchor.id);
    setDirection(record.direction);
    setAssetCode(record.assetCode);
    if (anchorProtocols(recordAnchor).includes("sep24")) {
      setProtocol("sep24");
    }
    setSession({
      id: record.id,
      url: record.interactiveUrl,
      direction: record.direction,
      assetCode: record.assetCode,
      // Shown on the interstitial before launch. `null` (deliberately not
      // specified) and legacy `undefined` (unknown) both render as
      // "confirm at the anchor" rather than inventing a figure.
      amount: record.amount ?? undefined,
      memo: record.memo ?? undefined,
      resumed: true,
    });
    setStage("leaving");
  };

  const dismiss = (id: string) => {
    setPending(dismissPendingRecord(id, anchors, storage));
    if (session?.id === id || apiResult?.id === id) {
      setSession(null);
      setApiResult(null);
      setStage("form");
    }
  };

  const checkStatus = async (record: PendingAnchorRecord) => {
    const recordAnchor = anchors.find((a) => a.id === record.anchorId);
    if (!recordAnchor || !publicKey || checkingId) return;
    if (!pendingBelongsToAccount(record, publicKey)) {
      setError(
        "This transaction belongs to a different account. Switch back to that account to check its status."
      );
      return;
    }
    setCheckingId(record.id);
    setError(null);
    try {
      const result =
        record.protocol === "sep6"
          ? await new Sep6Client(recordAnchor, deps).transactionStatus(
              record.id,
              publicKey
            )
          : await new Sep24Client(recordAnchor, deps).transactionStatus(
              record.id,
              publicKey
            );
      setPending(updatePendingStatus(record.id, result.status, anchors, storage));
      announce(`Transaction ${record.id} status: ${result.status}.`, false);
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      setError(friendlyError(e));
    } finally {
      setCheckingId(null);
    }
  };

  const pendingList = pending.length > 0 && (
    <Card className="mx-auto mt-4 max-w-md">
      <h2 className="mb-3 text-base font-semibold text-ink">
        Anchor sessions on this device
      </h2>
      <ul className="space-y-3">
        {pending.map((record) => {
          const mine = pendingBelongsToAccount(record, publicKey);
          const canResume =
            mine &&
            record.state === "pending" &&
            record.protocol !== "sep6" &&
            Boolean(record.interactiveUrl);
          return (
            <li key={record.id} className="rounded-xl border border-blush-200 p-3">
              <p className="text-sm text-ink">
                {record.direction === "deposit" ? "Deposit" : "Withdraw"}{" "}
                {record.assetCode} via {record.anchorName} —{" "}
                {record.state === "returned"
                  ? `returned${record.status ? ` (${record.status})` : ""}`
                  : `pending${record.status ? ` (${record.status})` : ""}`}
              </p>
              <p className="mt-1 text-xs text-dim">
                {record.protocol === "sep6" ? "API (SEP-6)" : "Interactive (SEP-24)"} ·
                Account {record.account.slice(0, 6)}…{record.account.slice(-4)}
              </p>
              {(record.amount || record.memo) && (
                <p className="mt-1 break-all text-xs text-dim">
                  {record.amount ? `Amount ${record.amount} ${record.assetCode}` : null}
                  {record.amount && record.memo ? " · " : null}
                  {record.memo ? `Memo ${record.memo}` : null}
                </p>
              )}
              <p className="mt-1 break-all font-mono text-xs text-dim">
                Transaction {record.id}
              </p>
              <p className="text-xs text-dim">
                Started {new Date(record.createdAt).toLocaleString()}
              </p>
              {!mine && (
                <p className="mt-1 text-xs text-dim" role="status">
                  Started with a different account. Switch back to that account to resume
                  or check it.
                </p>
              )}
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  onClick={() => resume(record)}
                  disabled={!canResume}
                >
                  Resume
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => void checkStatus(record)}
                  disabled={checkingId === record.id || !mine}
                >
                  {checkingId === record.id ? "Checking…" : "Check status"}
                </Button>
                <Button variant="ghost" onClick={() => dismiss(record.id)}>
                  Dismiss
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="mt-3 text-xs text-dim">
        Anchor status is advisory. Anything that moved value on-chain should be verified
        in your history before you treat it as complete.
      </p>
    </Card>
  );

  if (!anchorFlowEnabled()) {
    return (
      <>
        <Card className="mx-auto max-w-md">
          <h2 className="mb-3 text-base font-semibold text-ink">Anchor flow is off</h2>
          <p className="text-sm text-ink">
            The anchor deposit/withdraw flow is turned off by a feature flag in this
            build.
          </p>
          <p className="mt-2 text-sm text-dim">
            You can still receive assets directly and manage trustlines.
          </p>
        </Card>
        {pendingList}
      </>
    );
  }

  if (!anchor || !client) {
    return (
      <>
        <Card className="mx-auto max-w-md">
          <h2 className="mb-3 text-base font-semibold text-ink">
            Deposit / withdraw with an anchor
          </h2>
          <p className="text-sm text-ink">No anchor is configured in Nyx yet.</p>
          <p className="mt-2 text-sm text-dim">
            Anchor deposit and withdrawal (SEP-24 / SEP-6) is implemented, but Nyx only
            talks to anchors on a reviewed allowlist, and no anchor is enabled on this
            network (the practice test anchor runs on testnet only). Nyx will not send you
            to an unreviewed third party with your account details.
          </p>
          <p className="mt-3 text-sm text-dim">
            You can still receive assets directly to your address, and manage trustlines
            for assets you want to hold.
          </p>
          <div className="mt-4 flex gap-3">
            <Link
              href="/receive"
              className="text-sm font-medium text-blush-500 hover:text-blush-600"
            >
              Receive →
            </Link>
            <Link
              href="/trustlines"
              className="text-sm font-medium text-blush-500 hover:text-blush-600"
            >
              Trustlines →
            </Link>
          </div>
        </Card>
        {pendingList}
      </>
    );
  }

  if (stage === "leaving" && session) {
    let origin = "";
    try {
      origin = new URL(session.url).origin;
    } catch {
      origin = "";
    }
    return (
      <div className="mx-auto max-w-md">
        <StepIndicator current={STAGE_STEP.leaving} />
        <div className="sr-only" role="status" aria-live="polite">
          {announcement}
        </div>
        <Card>
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="mb-3 text-base font-semibold text-ink outline-none"
          >
            You are leaving Nyx
          </h2>
          <p className="text-sm text-ink">
            {session.resumed ? "Resuming your" : "Your"} {session.direction} of{" "}
            {session.assetCode} continues on {anchor.name}&apos;s own site
            {origin ? (
              <>
                {" "}
                (<span className="break-all font-mono text-xs">{origin}</span>)
              </>
            ) : null}
            , which handles identity checks and payment details. Nyx never sees or holds
            your fiat, and the anchor cannot move funds from your wallet.
          </p>
          <dl className="mt-3 space-y-1 text-sm text-ink">
            <div className="flex gap-2">
              <dt className="font-medium">Amount:</dt>
              <dd className="break-all">
                {session.amount
                  ? `${session.amount} ${session.assetCode}`
                  : "not specified in Nyx — confirm it on the anchor site"}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="font-medium">Memo:</dt>
              <dd className="break-all">
                {session.memo ?? "none specified in Nyx — confirm on the anchor site"}
              </dd>
            </div>
          </dl>
          <p className="mt-2 break-all font-mono text-xs text-dim">
            Anchor transaction {session.id} — saved on this device, so you can come back
            to this page to resume or check it.
          </p>
          <p className="mt-2 text-xs text-dim">
            It opens in a popup. If your browser blocks the popup, this tab will go to the
            anchor instead and you can return here afterwards.
          </p>
          {error && (
            <p role="alert" className="mt-3 text-sm text-danger">
              {error}
            </p>
          )}
          <div className="mt-5 flex flex-wrap gap-3">
            <Button
              variant="ghost"
              onClick={() => {
                // Back keeps the created transaction id: the pending record
                // stays saved and can be resumed or tracked below.
                setSession(null);
                setStage("form");
                reloadPending();
              }}
            >
              Back
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setSession(null);
                setStage("form");
                reloadPending();
              }}
            >
              Not now
            </Button>
            <Button onClick={() => openSession(session)}>
              Continue to {anchor.name}
            </Button>
          </div>
        </Card>
        <div className="mt-4">{pendingList}</div>
      </div>
    );
  }

  if (stage === "waiting" && session) {
    return (
      <div className="mx-auto max-w-md">
        <StepIndicator current={STAGE_STEP.waiting} />
        <div className="sr-only" role="status" aria-live="polite">
          {announcement}
        </div>
        <Card>
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="mb-3 text-base font-semibold text-ink outline-none"
          >
            Waiting for {anchor.name}
          </h2>
          <p className="text-sm text-ink">
            Finish the {session.direction} in the anchor window. Nyx is listening for its
            completion message and will record the result here.
          </p>
          <p className="mt-2 break-all font-mono text-xs text-dim">
            Anchor transaction {session.id}
          </p>
          <p className="mt-2 text-xs text-dim">
            Closed the window or abandoned the flow? The session stays saved below —
            resume it or dismiss it, it will not be duplicated.
          </p>
          <div className="mt-4">
            <Button
              variant="secondary"
              onClick={() => {
                setSession(null);
                setStage("form");
                reloadPending();
              }}
            >
              Back to form
            </Button>
          </div>
        </Card>
        <div className="mt-4">{pendingList}</div>
      </div>
    );
  }

  if (stage === "submitted" && apiResult) {
    const record = pending.find((r) => r.id === apiResult.id);
    return (
      <div className="mx-auto max-w-md">
        <StepIndicator current={STAGE_STEP.submitted} />
        <div className="sr-only" role="status" aria-live="polite">
          {announcement}
        </div>
        <Card>
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="mb-3 text-base font-semibold text-ink outline-none"
          >
            Transfer submitted to {anchor.name}
          </h2>
          <p className="text-sm text-ink">
            The anchor accepted your {direction} request for{" "}
            {apiResult.id ? asset?.code : ""}. Its reported status is{" "}
            <span className="font-medium">{record?.status ?? apiResult.status}</span>.
          </p>
          <p className="mt-2 break-all font-mono text-xs text-dim">
            Anchor transaction {apiResult.id} — saved on this device.
          </p>
          <p className="mt-2 text-xs text-dim">
            This is the anchor&apos;s report, not proof of settlement. Check its status
            below and verify balances in your history before treating it as complete.
          </p>
          {error && (
            <p role="alert" className="mt-3 text-sm text-danger">
              {error}
            </p>
          )}
          <div className="mt-4 flex flex-wrap gap-3">
            <Button
              variant="ghost"
              onClick={() => {
                setApiResult(null);
                setStage("form");
                reloadPending();
              }}
            >
              Back
            </Button>
            {record && (
              <Button
                variant="secondary"
                onClick={() => void checkStatus(record)}
                disabled={checkingId === record.id}
              >
                {checkingId === record.id ? "Checking…" : "Check status"}
              </Button>
            )}
            <Button
              variant="secondary"
              onClick={() => {
                setApiResult(null);
                setStage("form");
                reloadPending();
              }}
            >
              Start another
            </Button>
          </div>
        </Card>
        <div className="mt-4">{pendingList}</div>
      </div>
    );
  }

  if (stage === "returned" && returned) {
    return (
      <div className="mx-auto max-w-md">
        <StepIndicator current={STAGE_STEP.returned} />
        <div className="sr-only" role="status" aria-live="polite">
          {announcement}
        </div>
        <Card>
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="mb-3 text-base font-semibold text-ink outline-none"
          >
            Anchor session returned
          </h2>
          <p className="text-sm text-ink">
            {anchor.name} reported back
            {returned.status ? (
              <>
                {" "}
                with status <span className="font-medium">{returned.status}</span>
              </>
            ) : null}
            .
          </p>
          <p className="mt-2 break-all font-mono text-xs text-dim">
            Anchor transaction {returned.id}
          </p>
          <p className="mt-2 text-xs text-dim">
            This is the anchor&apos;s report, not proof of settlement. Check your balances
            and history for the on-chain result.
          </p>
          <div className="mt-4 flex gap-3">
            <Button
              variant="secondary"
              onClick={() => {
                setReturned(null);
                setSession(null);
                setStage("form");
              }}
            >
              Start another
            </Button>
            <Link
              href="/"
              className="self-center text-sm font-medium text-blush-500 hover:text-blush-600"
            >
              View dashboard →
            </Link>
          </div>
        </Card>
        <div className="mt-4">{pendingList}</div>
      </div>
    );
  }

  const starting = stage === "starting";
  const errorEntries = Object.entries(fieldErrors);
  const blocked = preconditions.length > 0 || Boolean(duplicatePending);
  const quoteAvailable = Boolean(anchor.quoteServer);
  const canRequestQuote = Boolean(asset && amount.trim() && isValidAmount(amount.trim()));

  return (
    <div className="mx-auto max-w-md">
      <StepIndicator current={STAGE_STEP[stage]} />
      <div className="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>
      <Card>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="text-base font-semibold text-ink outline-none"
          >
            Deposit / withdraw with an anchor
          </h2>
          {stellarConfig.name === "testnet" && (
            <Badge tone="blush">Testnet preview</Badge>
          )}
        </div>
        <p className="mb-4 text-sm text-dim">
          Nyx authenticates you to the anchor and opens its hosted flow or submits an API
          request. The anchor handles identity checks and fiat; Nyx stays a client only.
        </p>
        {anchor.practice && (
          <p className="mb-4 rounded-xl border border-blush-200 p-3 text-sm text-ink">
            Practice anchor — testnet only, no real cash. {anchor.name} is Stellar&apos;s
            test anchor for trying the deposit/withdraw flow with test assets.
          </p>
        )}

        <AnchorDirectory
          anchors={anchors}
          selectedId={anchor.id}
          disabled={starting}
          onSelect={(id) => {
            setAnchorId(id);
            const next = anchors.find((a) => a.id === id);
            if (next?.assets[0]) setAssetCode(next.assets[0].code);
            const nextProtocols = next ? anchorProtocols(next) : [];
            if (nextProtocols.length > 0) setProtocol(nextProtocols[0]);
            clearQuote();
            setError(null);
            setFieldErrors({});
          }}
        />

        <div className="mb-3 flex gap-2" role="group" aria-label="Direction">
          {(["deposit", "withdraw"] as const).map((d) => (
            <Button
              key={d}
              variant={direction === d ? "primary" : "secondary"}
              onClick={() => {
                setDirection(d);
                clearQuote();
                setFieldErrors({});
              }}
              aria-pressed={direction === d}
            >
              {d === "deposit" ? "Deposit" : "Withdraw"}
            </Button>
          ))}
        </div>

        <div className="mb-3 flex flex-col gap-1">
          <label htmlFor="anchor-asset" className="text-sm font-medium text-ink">
            Asset
          </label>
          <select
            id="anchor-asset"
            className="rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400"
            value={asset?.code ?? ""}
            aria-invalid={fieldErrors.asset ? true : undefined}
            aria-describedby={fieldErrors.asset ? "anchor-asset-error" : undefined}
            onChange={(e) => {
              setAssetCode(e.target.value);
              clearQuote();
              setFieldErrors({});
            }}
          >
            {anchor.assets.map((a) => (
              <option key={`${a.code}:${a.issuer ?? "native"}`} value={a.code}>
                {a.issuer ? `${a.code} — ${a.issuer.slice(0, 8)}…` : `${a.code} (native)`}
              </option>
            ))}
          </select>
          {fieldErrors.asset && (
            <p id="anchor-asset-error" className="text-xs text-danger">
              {fieldErrors.asset}
            </p>
          )}
          {assetInfo && (
            <p className="text-xs text-dim">
              {assetInfo.enabled
                ? [
                    assetInfo.minAmount ? `min ${assetInfo.minAmount}` : null,
                    assetInfo.maxAmount ? `max ${assetInfo.maxAmount}` : null,
                    assetInfo.feeFixed ? `fee ${assetInfo.feeFixed}` : null,
                    assetInfo.feePercent ? `fee ${assetInfo.feePercent}%` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "Available at this anchor."
                : `The anchor is not currently accepting ${asset?.code} for ${direction}.`}
            </p>
          )}
          {infoError && (
            <p className="text-xs text-danger">
              Could not load anchor limits: {infoError}
            </p>
          )}
        </div>

        {protocols.length > 1 && (
          <div className="mb-3">
            <p className="text-sm font-medium text-ink" id="anchor-protocol-label">
              Flow type
            </p>
            <div
              className="mt-1 flex flex-wrap gap-2"
              role="group"
              aria-labelledby="anchor-protocol-label"
            >
              {protocols.map((p) => (
                <Button
                  key={p}
                  variant={protocol === p ? "primary" : "secondary"}
                  aria-pressed={protocol === p}
                  onClick={() => setProtocol(p)}
                  disabled={starting}
                >
                  {p === "sep24" ? "Interactive (SEP-24)" : "API (SEP-6)"}
                </Button>
              ))}
            </div>
          </div>
        )}

        {errorEntries.length > 0 && (
          <div
            ref={errorSummaryRef}
            tabIndex={-1}
            role="alert"
            aria-labelledby="anchor-error-summary-title"
            className="mb-3 rounded-xl border border-danger/30 bg-danger/5 p-3 outline-none"
          >
            <p
              id="anchor-error-summary-title"
              className="text-sm font-medium text-danger"
            >
              Fix these before continuing
            </p>
            <ul className="mt-1 list-disc pl-5 text-sm text-danger">
              {errorEntries.map(([field, message]) => (
                <li key={field}>
                  <a
                    href={`#${FIELD_ANCHORS[field] ?? "anchor-amount"}`}
                    className="underline"
                  >
                    {message}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="space-y-3">
          <Input
            id="anchor-amount"
            label="Amount (optional)"
            inputMode="decimal"
            placeholder="Leave blank to choose at the anchor"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              clearQuote();
            }}
            error={fieldErrors.amount}
          />
          <AnchorQuote
            quote={quote}
            loading={quoteLoading}
            error={quoteError}
            asset={asset}
            quoteAvailable={quoteAvailable}
            canRequest={canRequestQuote}
            onRequest={() => void requestQuote()}
          />
          <Input
            id="anchor-memo"
            label="Memo (optional)"
            placeholder="At most 28 bytes"
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
            error={fieldErrors.memo}
          />
        </div>

        {preconditions.length > 0 && (
          <div className="mt-3 space-y-2" role="status" aria-live="polite">
            {preconditions.map((issue) => (
              <div
                key={issue.code}
                className="rounded-xl border border-blush-200 bg-blush-50 p-3"
              >
                <p className="text-sm text-ink">{issue.message}</p>
                {issue.action && (
                  <Link
                    href={
                      issue.action === "trustlines"
                        ? "/trustlines"
                        : issue.action === "receive"
                          ? "/receive"
                          : "/"
                    }
                    className="mt-2 inline-block text-sm font-medium text-blush-500 hover:text-blush-600"
                  >
                    {issue.actionLabel} →
                  </Link>
                )}
              </div>
            ))}
          </div>
        )}

        {duplicatePending && (
          <div className="mt-3 rounded-xl border border-blush-200 p-3" role="status">
            <p className="text-sm text-ink">
              You already have a pending {direction} of {asset?.code} with this anchor
              (transaction {duplicatePending.id}). Resume it, check its status, or dismiss
              it below before starting another.
            </p>
          </div>
        )}

        {error && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {error}
          </p>
        )}

        <div className="mt-5">
          <Button
            onClick={() => void start()}
            disabled={
              starting ||
              blocked ||
              !publicKey ||
              !asset ||
              protocols.length === 0 ||
              (assetInfo ? !assetInfo.enabled : false)
            }
          >
            {starting
              ? "Authenticating with the anchor…"
              : `Start ${direction} via ${anchor.name}`}
          </Button>
        </div>
        <p className="mt-3 text-xs text-dim">
          Starting signs an authentication challenge with your unlocked session (nothing
          is submitted to the network) and saves the anchor transaction id on this device
          before anything opens. Pre-checks run before authentication is requested.
        </p>
      </Card>
      {pendingList && <div className="mt-4">{pendingList}</div>}
    </div>
  );
}
