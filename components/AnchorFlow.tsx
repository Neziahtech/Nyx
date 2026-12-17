"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "./ui/Button";
import { Card, CardTitle } from "./ui/Card";
import { Input } from "./ui/Input";
import { useWallet } from "./WalletProvider";
import { friendlyErrorMessage } from "../lib/errors";
import { stellarConfig } from "../lib/stellar/config";
import { isValidAmount, isValidMemo } from "../lib/stellar/validation";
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
 * SEP-24 anchor deposit/withdraw UI (issue #57).
 *
 * The only allowlisted anchor is Stellar's practice test anchor, enabled
 * only on a testnet config and labelled as such (no real cash). With an allowlisted
 * anchor it runs form -> trustline pre-check -> SEP-10 + interactive
 * session -> "you are leaving Nyx" interstitial -> popup (same-tab redirect
 * if blocked) -> strict postMessage callback, with the transaction id
 * persisted locally for reload recovery, resume, and dismiss.
 */

export interface AnchorFlowProps {
  /** Allowlisted anchors; defaults to those enabled on this network. */
  anchors?: readonly AnchorConfig[];
  /** Injected fetch/signer/storage for tests; defaults are the browser's. */
  deps?: Sep24Deps;
  launchDeps?: LaunchDeps;
}

type Stage = "form" | "starting" | "leaving" | "waiting" | "returned";

export function AnchorFlow({
  anchors = anchorsForNetwork(stellarConfig.name),
  deps,
  launchDeps,
}: AnchorFlowProps) {
  const { publicKey, balances, notFunded, status, friendlyError, refresh } = useWallet();

  const [anchorId, setAnchorId] = useState(anchors[0]?.id ?? "");
  const [direction, setDirection] = useState<AnchorDirection>("deposit");
  const [assetCode, setAssetCode] = useState(anchors[0]?.assets[0]?.code ?? "");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [info, setInfo] = useState<Sep24Info | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>("form");
  const [session, setSession] = useState<InteractiveSession | null>(null);
  const [returned, setReturned] = useState<{ id: string; status?: string } | null>(null);
  const [pending, setPending] = useState<PendingAnchorRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [checkingId, setCheckingId] = useState<string | null>(null);

  // Double-submit guard: a ref, so two clicks in the same tick cannot both
  // pass before React re-renders the disabled state. Sep24Client is also
  // single-flight and resumes an existing pending session.
  const startingRef = useRef(false);
  const popupRef = useRef<Window | null>(null);
  const sessionRef = useRef<InteractiveSession | null>(null);
  // eslint-disable-next-line react-hooks/refs -- mirror of session for the message listener
  sessionRef.current = session;

  const anchor = useMemo(
    () => anchors.find((a) => a.id === anchorId) ?? anchors[0],
    [anchors, anchorId]
  );
  const asset = anchor?.assets.find((a) => a.code === assetCode) ?? anchor?.assets[0];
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

  // Trustline pre-check: native XLM needs none; an issued asset must
  // already be trusted (matching code AND issuer) before deposit/withdraw.
  const hasTrustline =
    !asset ||
    !asset.issuer ||
    balances.some((b) => b.assetCode === asset.code && b.assetIssuer === asset.issuer);
  const trustlineKnown = status === "ready" && !notFunded;

  const validateFields = (): boolean => {
    const errs: Record<string, string> = {};
    if (!asset) errs.asset = "This anchor has no allowlisted assets in Nyx.";
    if (amount && !isValidAmount(amount)) {
      errs.amount = "Enter a positive amount with at most 7 decimal places.";
    }
    if (memo && !isValidMemo(memo)) errs.memo = "Memo must be at most 28 bytes.";
    setFieldErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const start = async () => {
    if (startingRef.current || !client || !anchor || !asset || !publicKey) return;
    if (!validateFields()) return;
    if (trustlineKnown && !hasTrustline) return; // blocked below with a link
    startingRef.current = true;
    setStage("starting");
    setError(null);
    try {
      if (assetInfo && !assetInfo.enabled) {
        throw new Error(
          `The anchor is not currently accepting ${asset.code} for ${direction}.`
        );
      }
      if (amount) assertAmountWithinInfo(amount.trim(), assetInfo, asset.code);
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
    if (session?.id === id) {
      setSession(null);
      setStage("form");
    }
  };

  const checkStatus = async (record: PendingAnchorRecord) => {
    const recordAnchor = anchors.find((a) => a.id === record.anchorId);
    if (!recordAnchor || !publicKey || checkingId) return;
    setCheckingId(record.id);
    setError(null);
    try {
      const result = await new Sep24Client(recordAnchor, deps).transactionStatus(
        record.id,
        publicKey
      );
      setPending(updatePendingStatus(record.id, result.status, anchors, storage));
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      setError(friendlyError(e));
    } finally {
      setCheckingId(null);
    }
  };

  const pendingList = pending.length > 0 && (
    <Card className="mx-auto mt-4 max-w-md">
      <CardTitle>Anchor sessions on this device</CardTitle>
      <ul className="space-y-3">
        {pending.map((record) => (
          <li key={record.id} className="rounded-xl border border-blush-200 p-3">
            <p className="text-sm text-ink">
              {record.direction === "deposit" ? "Deposit" : "Withdraw"} {record.assetCode}{" "}
              via {record.anchorName} —{" "}
              {record.state === "returned"
                ? `returned${record.status ? ` (${record.status})` : ""}`
                : "pending"}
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
            <div className="mt-2 flex flex-wrap gap-2">
              {record.state === "pending" && record.interactiveUrl && (
                <Button variant="secondary" onClick={() => resume(record)}>
                  Resume
                </Button>
              )}
              <Button
                variant="secondary"
                onClick={() => void checkStatus(record)}
                disabled={checkingId === record.id || !publicKey}
              >
                {checkingId === record.id ? "Checking…" : "Check status"}
              </Button>
              <Button variant="ghost" onClick={() => dismiss(record.id)}>
                Dismiss
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-dim">
        Anchor status is advisory. Anything that moved value on-chain should be verified
        in your history before you treat it as complete.
      </p>
    </Card>
  );

  if (!anchor || !client) {
    return (
      <>
        <Card className="mx-auto max-w-md">
          <CardTitle>Deposit / withdraw with an anchor</CardTitle>
          <p className="text-sm text-ink">No anchor is configured in Nyx yet.</p>
          <p className="mt-2 text-sm text-dim">
            Anchor deposit and withdrawal (SEP-24) is implemented, but Nyx only talks to
            anchors on a reviewed allowlist, and no anchor is enabled on this network (the
            practice test anchor runs on testnet only). Nyx will not send you to an
            unreviewed third party with your account details.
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
      <>
        <Card className="mx-auto max-w-md">
          <CardTitle>You are leaving Nyx</CardTitle>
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
          {/* Amount/memo this exact session was created with — especially
              on resume, so the figures are confirmed before relaunching
              instead of silently carrying whatever was entered earlier. */}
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
          {error && <p className="mt-3 text-sm text-danger">{error}</p>}
          <div className="mt-5 flex gap-3">
            <Button
              variant="secondary"
              onClick={() => {
                setSession(null);
                setStage("form");
              }}
            >
              Not now
            </Button>
            <Button onClick={() => openSession(session)}>
              Continue to {anchor.name}
            </Button>
          </div>
        </Card>
        {pendingList}
      </>
    );
  }

  if (stage === "waiting" && session) {
    return (
      <>
        <Card className="mx-auto max-w-md">
          <CardTitle>Waiting for {anchor.name}</CardTitle>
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
        {pendingList}
      </>
    );
  }

  if (stage === "returned" && returned) {
    return (
      <>
        <Card className="mx-auto max-w-md">
          <CardTitle>Anchor session returned</CardTitle>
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
        {pendingList}
      </>
    );
  }

  const starting = stage === "starting";
  const blockedByTrustline = trustlineKnown && !hasTrustline && !!asset?.issuer;

  return (
    <>
      <Card className="mx-auto max-w-md">
        <CardTitle>Deposit / withdraw with an anchor</CardTitle>
        <p className="mb-4 text-sm text-dim">
          Nyx authenticates you to the anchor and opens its hosted flow. The anchor
          handles identity checks and fiat; Nyx stays a client only.
        </p>
        {anchor.practice && (
          <p className="mb-4 rounded-xl border border-blush-200 p-3 text-sm text-ink">
            Practice anchor — testnet only, no real cash. {anchor.name} is Stellar&apos;s
            test anchor for trying the deposit/withdraw flow with test assets.
          </p>
        )}

        {anchors.length > 1 && (
          <div className="mb-3 flex flex-col gap-1">
            <label htmlFor="anchor-select" className="text-sm font-medium text-ink">
              Anchor
            </label>
            <select
              id="anchor-select"
              className="rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400"
              value={anchor.id}
              onChange={(e) => {
                setAnchorId(e.target.value);
                const next = anchors.find((a) => a.id === e.target.value);
                if (next?.assets[0]) setAssetCode(next.assets[0].code);
              }}
            >
              {anchors.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="mb-3 flex gap-2" role="group" aria-label="Direction">
          {(["deposit", "withdraw"] as const).map((d) => (
            <Button
              key={d}
              variant={direction === d ? "primary" : "secondary"}
              onClick={() => setDirection(d)}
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
            onChange={(e) => setAssetCode(e.target.value)}
          >
            {anchor.assets.map((a) => (
              <option key={`${a.code}:${a.issuer ?? "native"}`} value={a.code}>
                {a.issuer ? `${a.code} — ${a.issuer.slice(0, 8)}…` : `${a.code} (native)`}
              </option>
            ))}
          </select>
          {fieldErrors.asset && (
            <p className="text-xs text-danger">{fieldErrors.asset}</p>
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

        <div className="space-y-3">
          <Input
            label="Amount (optional)"
            inputMode="decimal"
            placeholder="Leave blank to choose at the anchor"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            error={fieldErrors.amount}
          />
          <Input
            label="Memo (optional)"
            placeholder="At most 28 bytes"
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
            error={fieldErrors.memo}
          />
        </div>

        {notFunded && (
          <p className="mt-3 text-sm text-danger">
            This account does not exist on the network yet, so an anchor cannot deposit to
            it. Fund it first, then come back.
          </p>
        )}
        {blockedByTrustline && asset && (
          <div className="mt-3 rounded-xl border border-blush-200 p-3">
            <p className="text-sm text-ink">
              You do not have a trustline for {asset.code} from this issuer yet, so your
              account cannot receive or hold it. Add the trustline first, then start the{" "}
              {direction}.
            </p>
            <Link
              href="/trustlines"
              className="mt-2 inline-block text-sm font-medium text-blush-500 hover:text-blush-600"
            >
              Add a trustline →
            </Link>
          </div>
        )}
        {error && <p className="mt-3 text-sm text-danger">{error}</p>}

        <div className="mt-5">
          <Button
            onClick={() => void start()}
            disabled={starting || blockedByTrustline || notFunded || !publicKey || !asset}
          >
            {starting
              ? "Authenticating with the anchor…"
              : `Start ${direction} via ${anchor.name}`}
          </Button>
        </div>
        <p className="mt-3 text-xs text-dim">
          Starting signs an authentication challenge with your unlocked session (nothing
          is submitted to the network) and saves the anchor transaction id on this device
          before anything opens.
        </p>
      </Card>
      {pendingList}
    </>
  );
}
