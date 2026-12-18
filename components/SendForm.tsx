"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Button } from "./ui/Button";
import { Input } from "./ui/Input";
import { useWallet } from "./WalletProvider";
import { useConnectivity } from "./ConnectivityProvider";
import { connectivityGuidance } from "../lib/connectivity";
import {
  buildSendTransaction,
  estimateFeeXlm,
  fetchBaseFee,
  SequenceConflictError,
} from "../lib/stellar/payments";
import {
  isValidAddress,
  isValidAmount,
  isValidMemo,
  isAmountWithinBalance,
  subtractAmounts,
  toStroops,
} from "../lib/stellar/validation";
import { recordSubmittedTransaction } from "../lib/stellar/tx-tracker";
import { explorerTxUrl, stellarConfig } from "../lib/stellar/config";
import { MIN_REFRESH_INTERVAL_MS } from "../lib/stellar/client";
import {
  isFederatedAddress,
  isResolutionFresh,
  resolutionChanged,
  resolveFederatedAddress,
  type FederationResolution,
} from "../lib/stellar/federation";
import {
  checkDestinationAccount,
  clearSendDraft,
  hasDraftAssetTrustline,
  isEmptySendDraft,
  loadSendDraft,
  parseSendDraft,
  saveSendDraft,
  SEND_DRAFT_STORAGE_KEY,
  transitionSendFlow,
  type SendFlowEvent,
  type SendFlowPhase,
} from "../lib/stellar/draft";
import { friendlyErrorMessage } from "../lib/errors";
import { AddressBook } from "./AddressBook";
import { browserContactStore, type Contact } from "../lib/contacts";

/**
 * Federation lookup state for a `name*domain` destination. A resolution is
 * only ever trusted after the user explicitly confirms the resolved
 * account, and it is re-checked on entering review (and again at confirm
 * if it has expired) so a changed answer blocks submission.
 */
type FederationState =
  | { status: "idle" }
  | { status: "resolving"; address: string }
  | { status: "resolved"; resolution: FederationResolution; confirmed: boolean }
  | { status: "error"; address: string; message: string };

/**
 * Last completed lookup, keyed by the exact input it answered and the
 * destination-edit epoch it answered in. The epoch increments on every
 * destination edit, so editing away and re-typing the identical address
 * cannot resurrect a previous resolution or its confirmation.
 */
type FederationLookup =
  | {
      status: "resolved";
      address: string;
      epoch: number;
      resolution: FederationResolution;
      confirmed: boolean;
    }
  | { status: "error"; address: string; epoch: number; message: string };

type DraftNotice = {
  tone: "restored" | "info" | "warning";
  text: string;
};

/** Pause after typing before a federation lookup fires. */
const FEDERATION_DEBOUNCE_MS = 600;

function makeTabId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tab-${Math.random().toString(36).slice(2, 10)}`;
}

function parseAssetKey(key: string): { assetCode: string; assetIssuer?: string } {
  if (key === "native" || !key.includes(":")) {
    return { assetCode: "native" };
  }
  const idx = key.indexOf(":");
  return {
    assetCode: key.slice(0, idx),
    assetIssuer: key.slice(idx + 1) || undefined,
  };
}

/**
 * Send flow modelled as an explicit state machine:
 * editing -> reviewing -> submitting -> confirmed | failed.
 *
 * Non-secret draft fields persist across navigation, reload, and short lock
 * grace windows; restoring always lands in "editing" (never "reviewing" or
 * "submitting") and re-runs all validation and read-only account/asset
 * checks before review is reachable.
 */
export function SendForm() {
  const {
    publicKey,
    account,
    balances,
    reserve,
    status,
    draftLockExpired,
    clearDraftLockExpired,
    signAndSubmit,
    friendlyError,
    refresh,
  } = useWallet();

  const [destination, setDestination] = useState("");
  // Bumped on every destination edit; lookups only count for their epoch.
  const [destinationEpoch, setDestinationEpoch] = useState(0);
  const [lookup, setLookup] = useState<FederationLookup | null>(null);
  // Monotonic token so a slow lookup can never overwrite a newer input.
  const federationRequest = useRef(0);
  const [assetKey, setAssetKey] = useState("native");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [phase, setPhase] = useState<SendFlowPhase>("editing");
  const phaseRef = useRef<SendFlowPhase>("editing");
  // eslint-disable-next-line react-hooks/refs -- synchronous mirror for guarded transitions
  phaseRef.current = phase;

  const [feeXlm, setFeeXlm] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastRefresh, setLastRefresh] = useState(0);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [showAddressBook, setShowAddressBook] = useState(false);
  const [selectedContact, setSelectedContact] = useState<Contact | null>(null);
  const { snapshot } = useConnectivity();
  const guidance = connectivityGuidance(snapshot);
  const submissionBlocked = guidance.level === "block";

  const [draftNotice, setDraftNotice] = useState<DraftNotice | null>(null);
  const [needsRevalidation, setNeedsRevalidation] = useState(false);
  const [revalidating, setRevalidating] = useState(false);
  const [revalidationReady, setRevalidationReady] = useState(true);
  const [missingAssetLabel, setMissingAssetLabel] = useState<string | null>(null);

  const [tabId] = useState(makeTabId);
  const hydratedAccountRef = useRef<string | null>(null);
  const revisionRef = useRef(0);
  const submittingRef = useRef(false);
  const revalidationSeqRef = useRef(0);

  const dispatchPhase = useCallback((event: SendFlowEvent): boolean => {
    const result = transitionSendFlow(phaseRef.current, event);
    if (!result.ok) {
      setError(result.reason);
      return false;
    }
    phaseRef.current = result.next;
    setPhase(result.next);
    return true;
  }, []);

  const reloadContacts = () => {
    setContacts(browserContactStore()?.list() ?? []);
  };
  // Contacts live in localStorage, so first load happens after mount.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(reloadContacts, []);

  // Hydrate persisted draft once per unlocked account (always into "editing").
  useEffect(() => {
    if (!publicKey) {
      hydratedAccountRef.current = null;
      return;
    }
    if (hydratedAccountRef.current === publicKey) return;
    hydratedAccountRef.current = publicKey;

    if (draftLockExpired) {
      clearDraftLockExpired();
      // eslint-disable-next-line react-hooks/set-state-in-effect -- sync lock-expiry notice on mount
      setDraftNotice({
        tone: "info",
        text: "Previous send draft cleared because the wallet remained locked.",
      });
      return;
    }

    const loaded = loadSendDraft({
      network: stellarConfig.name,
      account: publicKey,
    });

    if (loaded.status === "discarded") {
      setDraftNotice({ tone: "info", text: loaded.message });
      return;
    }

    if (loaded.status === "restored") {
      const { draft } = loaded;
      revisionRef.current = draft.revision;
      setDestination(draft.destination);
      setDestinationEpoch((epoch) => epoch + 1);
      setAssetKey(
        draft.assetCode === "native" || !draft.assetIssuer
          ? "native"
          : `${draft.assetCode}:${draft.assetIssuer}`
      );
      setAmount(draft.amount);
      setMemo(draft.memoValue);
      setFieldErrors({});
      setError(null);
      setTxHash(null);
      phaseRef.current = "editing";
      setPhase("editing");
      setNeedsRevalidation(true);
      setRevalidationReady(false);
      setDraftNotice({
        tone: "restored",
        text: "Restored draft — please re-check",
      });
    }
  }, [publicKey, draftLockExpired, clearDraftLockExpired]);

  // Last-writer-wins synchronization when another tab edits or clears the draft.
  useEffect(() => {
    if (typeof window === "undefined" || !publicKey) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SEND_DRAFT_STORAGE_KEY) return;
      if (phaseRef.current === "submitting" || phaseRef.current === "confirmed") return;

      if (event.newValue === null) {
        setDestination("");
        setDestinationEpoch((epoch) => epoch + 1);
        setAssetKey("native");
        setAmount("");
        setMemo("");
        setSelectedContact(null);
        setLookup(null);
        setFieldErrors({});
        setMissingAssetLabel(null);
        setNeedsRevalidation(false);
        setRevalidationReady(true);
        phaseRef.current = "editing";
        setPhase("editing");
        setDraftNotice({
          tone: "info",
          text: "Draft was cleared or sent in another tab.",
        });
        return;
      }

      const parsed = parseSendDraft(event.newValue, {
        network: stellarConfig.name,
        account: publicKey,
      });
      if (parsed.status !== "restored") {
        if (parsed.status === "discarded") {
          setDraftNotice({ tone: "info", text: parsed.message });
        }
        return;
      }
      if (parsed.draft.tabId && parsed.draft.tabId === tabId) {
        return;
      }
      const { draft } = parsed;
      revisionRef.current = draft.revision;
      setDestination(draft.destination);
      setDestinationEpoch((epoch) => epoch + 1);
      setSelectedContact(null);
      setLookup(null);
      setAssetKey(
        draft.assetCode === "native" || !draft.assetIssuer
          ? "native"
          : `${draft.assetCode}:${draft.assetIssuer}`
      );
      setAmount(draft.amount);
      setMemo(draft.memoValue);
      setFieldErrors({});
      setError(null);
      phaseRef.current = "editing";
      setPhase("editing");
      setNeedsRevalidation(true);
      setRevalidationReady(false);
      setDraftNotice({
        tone: "warning",
        text: "Draft updated in another tab (last change kept) — please re-check.",
      });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [publicKey, tabId]);

  // Picking a contact fills the full address. The nickname is a label
  // only; review still shows the whole destination for checking.
  const pickContact = (contact: Contact) => {
    setSelectedContact(contact);
    setDestination(contact.address);
    setDestinationEpoch((epoch) => epoch + 1);
    setFieldErrors((errs) => ({ ...errs, destination: "" }));
    setNeedsRevalidation(false);
    setRevalidationReady(true);
  };

  const assetOptions = useMemo(
    () =>
      balances.map((b) => ({
        key: b.assetIssuer ? `${b.assetCode}:${b.assetIssuer}` : "native",
        label:
          b.assetCode === "native"
            ? "XLM (lumens)"
            : `${b.assetCode} — ${b.assetIssuer?.slice(0, 8)}…`,
        balance: b,
      })),
    [balances]
  );

  const selected = assetOptions.find((o) => o.key === assetKey);
  const spendable =
    selected && reserve && selected.balance.assetCode === "native"
      ? subtractAmounts(selected.balance.total, reserve.totalReserved)
      : (selected?.balance.total ?? "0");

  // Track whether the selected draft asset no longer has a trustline on-chain.
  useEffect(() => {
    if (status !== "ready" || !account) return;
    const { assetCode, assetIssuer } = parseAssetKey(assetKey);
    if (
      assetCode !== "native" &&
      !hasDraftAssetTrustline(assetCode, assetIssuer, balances)
    ) {
      const shortIssuer = assetIssuer ? `${assetIssuer.slice(0, 8)}…` : "unknown issuer";
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reflect removed trustline against loaded balances
      setMissingAssetLabel(`${assetCode} (${shortIssuer})`);
    } else {
      setMissingAssetLabel(null);
    }
  }, [assetKey, balances, status, account]);

  const federated = isFederatedAddress(destination);
  // Derived, not stored: a lookup only counts for the exact input it
  // answered, so editing the destination instantly invalidates any
  // previous resolution and its confirmation.
  const trimmedDestination = destination.trim();
  const federation: FederationState = useMemo(
    () =>
      !federated
        ? { status: "idle" }
        : lookup &&
            lookup.address === trimmedDestination &&
            lookup.epoch === destinationEpoch
          ? lookup.status === "resolved"
            ? {
                status: "resolved",
                resolution: lookup.resolution,
                confirmed: lookup.confirmed,
              }
            : { status: "error", address: lookup.address, message: lookup.message }
          : { status: "resolving", address: trimmedDestination },
    [federated, lookup, trimmedDestination, destinationEpoch]
  );
  const resolution = federation.status === "resolved" ? federation.resolution : null;
  // A memo demanded by federation is applied and locked: dropping it can
  // lose funds at exchanges/anchors, so it cannot be edited away while
  // the federated destination stands. The user's own memo text is kept
  // underneath and comes back if the destination stops being federated.
  const federationMemo = resolution?.memo;
  const effectiveMemo = federationMemo ?? memo;

  // Debounced federation lookup. Editing is never blocked by a slow
  // server: input stays live, and stale answers are dropped by token.
  useEffect(() => {
    const address = destination.trim();
    if (!isFederatedAddress(address)) {
      federationRequest.current += 1;
      return;
    }
    if (
      lookup?.status === "resolved" &&
      lookup.address === address &&
      lookup.epoch === destinationEpoch &&
      isResolutionFresh(lookup.resolution)
    ) {
      return; // already resolved for exactly this input; keep confirmation
    }
    const epoch = destinationEpoch;
    const request = ++federationRequest.current;
    const timer = setTimeout(() => {
      resolveFederatedAddress(address).then(
        (resolved) => {
          if (federationRequest.current !== request) return;
          setLookup({
            status: "resolved",
            address,
            epoch,
            resolution: resolved,
            confirmed: false,
          });
        },
        (e: unknown) => {
          if (federationRequest.current !== request) return;
          setLookup({
            status: "error",
            address,
            epoch,
            message: friendlyErrorMessage(e),
          });
        }
      );
    }, FEDERATION_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // lookup is read only to avoid re-resolving the same input; depending
    // on it would retrigger the lookup after every state change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [destination]);

  const validateFields = useCallback((): boolean => {
    const errs: Record<string, string> = {};
    if (federated) {
      // A federated destination is only usable once resolved, confirmed
      // by the user, and still fresh. Never fall back to a raw reading.
      if (federation.status === "resolving") {
        errs.destination = "Wait for the federation lookup to finish.";
      } else if (federation.status === "error") {
        errs.destination = federation.message;
      } else if (federation.status !== "resolved") {
        errs.destination =
          "Enter a federated address as name*domain, or a G… account address.";
      } else if (!federation.confirmed) {
        errs.destination =
          "Confirm the resolved account below before reviewing the payment.";
      }
      // An expired-but-confirmed resolution is not blocked here: both
      // entering review and confirming re-resolve and compare first.
    } else if (!isValidAddress(destination)) {
      errs.destination =
        "Enter a valid Stellar account address (starts with G, 56 characters), or a federated name*domain address.";
    }

    const { assetCode, assetIssuer } = parseAssetKey(assetKey);
    if (!hasDraftAssetTrustline(assetCode, assetIssuer, balances)) {
      errs.asset =
        "Selected asset no longer has a trustline or balance on this account. Choose another asset or add the trustline first.";
    }

    if (!isValidAmount(amount)) {
      errs.amount = "Enter a positive amount with at most 7 decimal places.";
    } else if (!isAmountWithinBalance(amount, spendable)) {
      errs.amount = `Amount exceeds your spendable balance (${spendable} after reserves).`;
    }
    if (!federationMemo && memo && !isValidMemo(memo)) {
      errs.memo = "Memo must be at most 28 bytes.";
    }
    setFieldErrors(errs);
    return Object.keys(errs).length === 0;
  }, [
    amount,
    assetKey,
    balances,
    destination,
    federated,
    federation,
    federationMemo,
    memo,
    spendable,
  ]);

  // On restore, automatically re-run validation and read-only account/asset
  // checks before enabling review.
  useEffect(() => {
    if (!needsRevalidation || status !== "ready" || !account) return;
    const seq = ++revalidationSeqRef.current;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mark revalidation in progress
    setRevalidating(true);
    setRevalidationReady(false);

    const fieldsOk = validateFields();
    const trimmed = destination.trim();
    const shouldCheckAccount = !isFederatedAddress(trimmed) && isValidAddress(trimmed);

    if (!shouldCheckAccount) {
      setRevalidating(false);
      setRevalidationReady(fieldsOk);
      setNeedsRevalidation(false);
      return;
    }

    void checkDestinationAccount(trimmed).then((check) => {
      if (revalidationSeqRef.current !== seq) return;
      if (check.status !== "exists") {
        setFieldErrors((prev) => ({ ...prev, destination: check.message }));
        setRevalidationReady(false);
      } else {
        setRevalidationReady(fieldsOk);
      }
      setRevalidating(false);
      setNeedsRevalidation(false);
    });
  }, [needsRevalidation, status, account, destination, validateFields]);

  // Persist non-secret draft fields while editing.
  useEffect(() => {
    if (!publicKey || hydratedAccountRef.current !== publicKey) return;
    if (phase !== "editing") return;

    const { assetCode, assetIssuer } = parseAssetKey(assetKey);
    if (isEmptySendDraft({ destination, assetCode, amount, memoValue: memo })) {
      clearSendDraft();
      return;
    }

    const nextRevision = revisionRef.current + 1;
    revisionRef.current = nextRevision;
    const saved = saveSendDraft(
      {
        network: stellarConfig.name,
        account: publicKey,
        destination,
        assetCode,
        assetIssuer,
        amount,
        memoType: memo.length > 0 ? "text" : "none",
        memoValue: memo,
        tabId,
      },
      { revision: nextRevision }
    );
    if (!saved.ok && saved.reason === "secret-rejected") {
      setDraftNotice({
        tone: "warning",
        text: saved.message,
      });
    }
  }, [publicKey, phase, destination, assetKey, amount, memo, tabId]);

  /**
   * Re-resolve a confirmed federated destination and compare against what
   * the user confirmed. Returns false (with state and message already set)
   * when submission must block: lookup failed, or the answer changed.
   */
  const recheckFederation = async (): Promise<boolean> => {
    if (!federated || federation.status !== "resolved") return true;
    const confirmed = federation.resolution;
    const address = trimmedDestination;
    federationRequest.current += 1;
    let fresh: FederationResolution;
    try {
      fresh = await resolveFederatedAddress(confirmed.federatedAddress, {
        forceRefresh: true,
      });
    } catch (e) {
      setLookup({
        status: "error",
        address,
        epoch: destinationEpoch,
        message: friendlyErrorMessage(e),
      });
      setError(
        "The federation lookup could not be re-checked, so this payment is blocked until it succeeds."
      );
      dispatchPhase({ type: "VALIDATION_FAILED" });
      return false;
    }
    if (resolutionChanged(confirmed, fresh)) {
      setLookup({
        status: "resolved",
        address,
        epoch: destinationEpoch,
        resolution: fresh,
        confirmed: false,
      });
      setError(
        `The account for ${fresh.federatedAddress} changed since you confirmed it. Check the new account carefully and confirm again before sending.`
      );
      dispatchPhase({ type: "VALIDATION_FAILED" });
      return false;
    }
    setLookup({
      status: "resolved",
      address,
      epoch: destinationEpoch,
      resolution: fresh,
      confirmed: true,
    });
    return true;
  };

  const goToReview = async () => {
    setError(null);
    if (revalidating || !revalidationReady) return;
    if (submissionBlocked) {
      setError(guidance.message);
      return;
    }
    if (!validateFields()) return;
    // Freshness is enforced here, not just at typing time: re-resolve on
    // entering review and block if the answer moved since confirmation.
    if (!(await recheckFederation())) return;

    const resolvedDest = resolution ? resolution.accountId : destination.trim();
    const destCheck = await checkDestinationAccount(resolvedDest);
    if (destCheck.status !== "exists") {
      setFieldErrors((prev) => ({ ...prev, destination: destCheck.message }));
      return;
    }

    if (!dispatchPhase({ type: "ENTER_REVIEW", canEnterReview: true })) return;
    try {
      setFeeXlm(estimateFeeXlm(1, await fetchBaseFee()));
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      setFeeXlm(null);
      setError("Could not estimate the network fee. You can still continue.");
    }
  };

  const confirmSend = async () => {
    if (!account || !publicKey || submittingRef.current) return;
    if (submissionBlocked) {
      setError(guidance.message);
      return;
    }
    if (!validateFields()) {
      dispatchPhase({ type: "VALIDATION_FAILED" });
      return;
    }
    // Cache expiry forces re-resolution rather than indefinite trust: if
    // the confirmed lookup aged out on the review screen, re-check it
    // (and block on any change) before anything is signed.
    if (
      federated &&
      federation.status === "resolved" &&
      !isResolutionFresh(federation.resolution) &&
      !(await recheckFederation())
    ) {
      return;
    }
    if (phaseRef.current === "failed") {
      if (!dispatchPhase({ type: "RETRY_REVIEW" })) return;
    }
    if (
      !dispatchPhase({ type: "START_SUBMIT", canSubmit: Boolean(account && publicKey) })
    ) {
      return;
    }
    submittingRef.current = true;
    setError(null);
    try {
      const asset = selected?.balance;
      if (!asset) throw new Error("Select an asset to send.");

      // Re-read the base fee: testnet fees move, and a stale fee is rejected
      // by the network after the user has already approved a different one.
      let baseFee: bigint | undefined;
      try {
        baseFee = await fetchBaseFee();
      } catch (e) {
        console.error(friendlyErrorMessage(e));
      }
      const liveFee = baseFee !== undefined ? estimateFeeXlm(1, baseFee) : null;
      if (liveFee && feeXlm && liveFee !== feeXlm) {
        setFeeXlm(liveFee);
        setError(
          `The network fee changed to ${liveFee} XLM. Review the new fee and confirm again.`
        );
        dispatchPhase({ type: "SUBMIT_FAILED" });
        return;
      }

      const tx = buildSendTransaction({
        source: publicKey,
        sequence: account.sequence,
        // Federated destinations pay the confirmed resolved account,
        // never the name*domain text itself.
        destination: resolution ? resolution.accountId : destination.trim(),
        assetCode: asset.assetCode,
        assetIssuer: asset.assetIssuer,
        amount: amount.trim(),
        memo: effectiveMemo || undefined,
        spendable,
        baseFee: baseFee?.toString(),
      });
      const hash = await signAndSubmit(tx);
      clearSendDraft();
      setDraftNotice(null);
      // Record the public hash and payment intent so the tracker can follow it
      // across reloads; never stores XDR, keys, or session data.
      try {
        recordSubmittedTransaction({
          hash,
          network: stellarConfig.name,
          account: publicKey,
          destination: resolution ? resolution.accountId : destination.trim(),
          assetCode: asset.assetCode,
          assetIssuer: asset.assetIssuer,
          amountStroops: toStroops(amount.trim()).toString(),
        });
      } catch {
        // Tracking is best-effort and must never fail a submitted payment.
      }
      setTxHash(hash);
      dispatchPhase({ type: "SUBMIT_SUCCEEDED" });
      // Rate-limited balance refresh (never faster than 10s).
      if (Date.now() - lastRefresh > MIN_REFRESH_INTERVAL_MS) {
        setLastRefresh(Date.now());
        void refresh();
      }
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      // A sequence conflict means the account changed under this form (another
      // tab or a payment that landed first). Re-read it so the retry works.
      if (e instanceof SequenceConflictError) void refresh();
      setError(friendlyError(e));
      dispatchPhase({ type: "SUBMIT_FAILED" });
    } finally {
      submittingRef.current = false;
    }
  };

  const reset = () => {
    clearSendDraft();
    setDestination("");
    setSelectedContact(null);
    federationRequest.current += 1;
    setLookup(null);
    setAmount("");
    setMemo("");
    setAssetKey("native");
    setFieldErrors({});
    setMissingAssetLabel(null);
    setNeedsRevalidation(false);
    setRevalidationReady(true);
    setDraftNotice(null);
    setTxHash(null);
    setError(null);
    dispatchPhase({ type: "RESET" });
  };

  const discardDraft = () => {
    reset();
  };

  if (phase === "confirmed" && txHash) {
    return (
      <Card className="mx-auto max-w-md text-center">
        <CardTitle>Payment sent</CardTitle>
        <p className="text-sm text-success">The network accepted your transaction.</p>
        <p className="mt-3 break-all font-mono text-xs text-dim">{txHash}</p>
        <div className="mt-4 flex justify-center gap-3">
          <a
            href={explorerTxUrl(txHash)}
            target="_blank"
            rel="noreferrer"
            className="text-sm font-medium text-blush-500 hover:text-blush-600"
          >
            View in explorer →
          </a>
        </div>
        <div className="mt-4">
          <Button variant="secondary" onClick={reset}>
            Send another
          </Button>
        </div>
      </Card>
    );
  }

  if (phase === "reviewing" || phase === "submitting" || phase === "failed") {
    return (
      <Card className="mx-auto max-w-md">
        <CardTitle>Review payment</CardTitle>
        <dl className="space-y-2 text-sm">
          <div className="flex justify-between gap-4">
            <dt className="text-dim">To</dt>
            <dd className="break-all text-right font-mono text-xs text-ink">
              {resolution ? (
                <>
                  <span className="font-sans text-sm">{resolution.federatedAddress}</span>
                  <br />
                  {resolution.accountId}
                  <br />
                  <span className="font-sans text-dim">
                    resolved via {resolution.domain}
                  </span>
                </>
              ) : selectedContact && selectedContact.address === destination.trim() ? (
                <>
                  <span className="font-sans text-sm">{selectedContact.nickname}</span>
                  <br />
                  {destination.trim()}
                </>
              ) : (
                destination.trim()
              )}
            </dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-dim">Asset</dt>
            <dd className="text-ink">{selected?.label ?? assetKey}</dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-dim">Amount</dt>
            <dd className="font-medium text-ink">{amount.trim()}</dd>
          </div>
          {effectiveMemo && (
            <div className="flex justify-between gap-4">
              <dt className="text-dim">Memo</dt>
              <dd className="text-right text-ink">
                {effectiveMemo}
                {federationMemo && resolution && (
                  <span className="block text-xs text-dim">
                    required by {resolution.domain} — locked
                  </span>
                )}
              </dd>
            </div>
          )}
          <div className="flex justify-between">
            <dt className="text-dim">Estimated network fee</dt>
            <dd className="text-ink">{feeXlm ? `${feeXlm} XLM` : "unknown"}</dd>
          </div>
        </dl>
        {guidance.message && (
          <p
            role="status"
            aria-live="polite"
            className={`mt-3 text-sm ${submissionBlocked ? "text-danger" : "text-dim"}`}
          >
            {guidance.message}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {error}
          </p>
        )}
        <div className="mt-5 flex gap-3">
          <Button
            variant="secondary"
            onClick={() => dispatchPhase({ type: "BACK_TO_EDIT" })}
            disabled={phase === "submitting"}
          >
            Back
          </Button>
          <Button
            onClick={() => void confirmSend()}
            disabled={phase === "submitting" || submissionBlocked}
          >
            {phase === "submitting"
              ? "Signing and submitting…"
              : `Confirm and send on ${stellarConfig.name}`}
          </Button>
        </div>
        <p className="mt-3 text-xs text-dim">
          Nyx signs with the key stored in this browser only after you confirm here. If
          the recipient has no trustline for this asset, the network will reject the
          payment and Nyx will explain why.
        </p>
      </Card>
    );
  }

  const hasAnyInput = !isEmptySendDraft({
    destination,
    assetCode: parseAssetKey(assetKey).assetCode,
    amount,
    memoValue: memo,
  });

  return (
    <Card>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <CardTitle>Send on {stellarConfig.name}</CardTitle>
        {hasAnyInput && (
          <Button variant="ghost" onClick={discardDraft}>
            Discard draft
          </Button>
        )}
      </div>

      {draftNotice && (
        <div
          role="status"
          aria-live="polite"
          className={`mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-sm ${
            draftNotice.tone === "restored"
              ? "border-blush-300 bg-blush-100 text-ink"
              : draftNotice.tone === "warning"
                ? "border-danger/30 bg-danger/5 text-danger"
                : "border-blush-200 bg-blush-50 text-dim"
          }`}
        >
          <span>{draftNotice.text}</span>
          <button
            type="button"
            onClick={() => setDraftNotice(null)}
            className="text-xs font-medium text-blush-600 hover:text-blush-700"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="flex flex-col gap-4">
        <Input
          label="Destination address"
          placeholder="G… or name*domain"
          value={destination}
          list="nyx-contact-addresses"
          onChange={(e) => {
            setDestination(e.target.value);
            setDestinationEpoch((epoch) => epoch + 1);
            setFieldErrors((errs) => ({ ...errs, destination: "" }));
            setNeedsRevalidation(false);
            setRevalidationReady(true);
            if (selectedContact && e.target.value.trim() !== selectedContact.address) {
              setSelectedContact(null);
            }
          }}
          error={fieldErrors.destination}
          hint="A G… account address, a federated name*domain address, or a saved contact."
        />
        <datalist id="nyx-contact-addresses">
          {contacts.map((c) => (
            <option key={c.id} value={c.address} label={c.nickname} />
          ))}
        </datalist>
        <div className="flex flex-wrap items-center gap-2">
          {contacts.length > 0 && (
            <select
              aria-label="Saved contacts"
              value={selectedContact?.id ?? ""}
              onChange={(e) => {
                const contact = contacts.find((c) => c.id === e.target.value);
                if (contact) pickContact(contact);
              }}
              className="rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400"
            >
              <option value="">Pick a saved contact</option>
              {contacts.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.nickname}
                </option>
              ))}
            </select>
          )}
          <Button variant="secondary" onClick={() => setShowAddressBook((open) => !open)}>
            {showAddressBook ? "Close address book" : "Address book"}
          </Button>
          {selectedContact && selectedContact.address === destination.trim() && (
            <span className="text-sm text-dim">
              Saved as {selectedContact.nickname}. Check the full address above.
            </span>
          )}
        </div>
        {showAddressBook && (
          <AddressBook onSelect={pickContact} onChanged={reloadContacts} />
        )}
        {federation.status === "resolving" && (
          <p className="text-sm text-dim" role="status">
            Looking up {federation.address}…
          </p>
        )}
        {federation.status === "error" && (
          <p className="text-sm text-danger" role="alert">
            {federation.message}
          </p>
        )}
        {federation.status === "resolved" && (
          <div className="rounded-xl border border-blush-200 bg-blush-50 px-3 py-3">
            <p className="text-sm font-medium text-ink">
              {federation.resolution.federatedAddress} resolves to:
            </p>
            <p className="mt-1 break-all font-mono text-xs text-ink">
              {federation.resolution.accountId}
            </p>
            <dl className="mt-2 space-y-1 text-sm">
              <div className="flex justify-between gap-4">
                <dt className="text-dim">Domain</dt>
                <dd className="font-medium text-ink">{federation.resolution.domain}</dd>
              </div>
              {federation.resolution.memo && (
                <div className="flex justify-between gap-4">
                  <dt className="text-dim">Required memo</dt>
                  <dd className="text-ink">{federation.resolution.memo}</dd>
                </div>
              )}
            </dl>
            <p className="mt-2 text-xs text-dim">
              Whoever controls {federation.resolution.domain} controls where this name
              points. Check the domain spelling and the full account id against who you
              mean to pay — a lookalike domain resolves to someone else&apos;s account.
            </p>
            <label className="mt-3 flex items-start gap-2 text-sm text-ink">
              <input
                type="checkbox"
                checked={federation.confirmed}
                onChange={(e) =>
                  setLookup({
                    status: "resolved",
                    address: trimmedDestination,
                    epoch: destinationEpoch,
                    resolution: federation.resolution,
                    confirmed: e.target.checked,
                  })
                }
                className="mt-0.5 accent-blush-500"
              />
              I checked — this is the right account for{" "}
              {federation.resolution.federatedAddress}.
            </label>
          </div>
        )}
        <div className="flex flex-col gap-1">
          <label htmlFor="asset" className="text-sm font-medium text-ink">
            Asset
          </label>
          <select
            id="asset"
            value={assetKey}
            onChange={(e) => {
              setAssetKey(e.target.value);
              setFieldErrors((errs) => ({ ...errs, asset: "" }));
              setNeedsRevalidation(false);
              setRevalidationReady(true);
            }}
            className="rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400"
          >
            {assetOptions.length === 0 && <option value="native">XLM (lumens)</option>}
            {missingAssetLabel && (
              <option value={assetKey}>{missingAssetLabel} — missing trustline</option>
            )}
            {assetOptions.map((o) => (
              <option key={o.key} value={o.key}>
                {o.label} ({o.balance.total})
              </option>
            ))}
          </select>
          {fieldErrors.asset && (
            <p role="alert" className="text-xs text-danger">
              {fieldErrors.asset}
            </p>
          )}
        </div>
        <Input
          label="Amount"
          placeholder="0.0000000"
          inputMode="decimal"
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value);
            setFieldErrors((errs) => ({ ...errs, amount: "" }));
            setNeedsRevalidation(false);
            setRevalidationReady(true);
          }}
          error={fieldErrors.amount}
          hint={`Spendable: ${spendable}`}
        />
        <Input
          label={federationMemo ? "Memo (required by federation)" : "Memo (optional)"}
          placeholder="Up to 28 bytes"
          value={effectiveMemo}
          onChange={(e) => {
            setMemo(e.target.value);
            setFieldErrors((errs) => ({ ...errs, memo: "" }));
            setNeedsRevalidation(false);
            setRevalidationReady(true);
          }}
          error={fieldErrors.memo}
          disabled={Boolean(federationMemo)}
          hint={
            federationMemo && resolution
              ? `Set by ${resolution.domain} and locked while this destination stands — sending without it could lose the funds.`
              : undefined
          }
        />
        {guidance.message && (
          <p
            role="status"
            aria-live="polite"
            className={`text-sm ${submissionBlocked ? "text-danger" : "text-dim"}`}
          >
            {guidance.message}
          </p>
        )}
        {error && phase === "editing" && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            onClick={() => void goToReview()}
            disabled={
              status === "loading" ||
              !account ||
              revalidating ||
              !revalidationReady ||
              submissionBlocked
            }
          >
            {revalidating ? "Checking draft…" : "Review payment"}
          </Button>
          {!revalidating && !revalidationReady && status === "ready" && (
            <Button variant="secondary" onClick={() => setNeedsRevalidation(true)}>
              Re-check draft
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}
