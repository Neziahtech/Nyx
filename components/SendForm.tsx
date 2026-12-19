"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Button } from "./ui/Button";
import { Input } from "./ui/Input";
import { useWallet } from "./WalletProvider";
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
} from "../lib/stellar/validation";
import { explorerTxUrl, stellarConfig } from "../lib/stellar/config";
import { MIN_REFRESH_INTERVAL_MS } from "../lib/stellar/client";
import {
  isFederatedAddress,
  isResolutionFresh,
  resolutionChanged,
  resolveFederatedAddress,
  type FederationResolution,
} from "../lib/stellar/federation";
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

/** Pause after typing before a federation lookup fires. */
const FEDERATION_DEBOUNCE_MS = 600;

/**
 * Send flow: form -> validation -> review (with fee estimate) -> in-memory
 * signature from the unlocked session -> Horizon submission -> result with
 * explorer link. Nothing is signed until the user confirms on the review
 * card.
 *
 * A `name*domain` destination is resolved via SEP-0002 federation
 * (`lib/stellar/federation.ts`): debounced lookup, an anti-spoof
 * confirmation panel showing the full resolved account and domain, a
 * locked federation memo when one is required, and a re-resolution on
 * entering review that blocks submission if the answer changed.
 */
export function SendForm() {
  const {
    publicKey,
    account,
    balances,
    reserve,
    status,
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
  const [receipt, setReceipt] = useState<{
    destination: string;
    destinationFingerprint: string;
    assetCode: string;
    assetIssuer?: string;
    amount: string;
    memo?: string;
    feeXlm: string;
    network: string;
    hash: string;
    timestamp: string;
  } | null>(null);
  const [copiedReceipt, setCopiedReceipt] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [stage, setStage] = useState<"form" | "review" | "sending" | "done">("form");
  const [feeXlm, setFeeXlm] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastRefresh, setLastRefresh] = useState(0);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [showAddressBook, setShowAddressBook] = useState(false);
  const [selectedContact, setSelectedContact] = useState<Contact | null>(null);

  const reloadContacts = () => {
    setContacts(browserContactStore()?.list() ?? []);
  };
  // Contacts live in localStorage, so first load happens after mount.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(reloadContacts, []);

  // Picking a contact fills the full address. The nickname is a label
  // only; review still shows the whole destination for checking.
  const pickContact = (contact: Contact) => {
    setSelectedContact(contact);
    setDestination(contact.address);
    setDestinationEpoch((epoch) => epoch + 1);
    setFieldErrors((errs) => ({ ...errs, destination: "" }));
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
  // Available-to-send from the exact reserves breakdown (#52): XLM is
  // total − minimum balance − selling liabilities; issued assets are
  // balance − selling liabilities. Read-only context; validation below
  // and the builder both enforce it.
  const spendable = selected?.balance.available ?? selected?.balance.total ?? "0";

  const federated = isFederatedAddress(destination);
  // Derived, not stored: a lookup only counts for the exact input it
  // answered, so editing the destination instantly invalidates any
  // previous resolution and its confirmation.
  const trimmedDestination = destination.trim();
  const federation: FederationState = !federated
    ? { status: "idle" }
    : lookup && lookup.address === trimmedDestination && lookup.epoch === destinationEpoch
      ? lookup.status === "resolved"
        ? {
            status: "resolved",
            resolution: lookup.resolution,
            confirmed: lookup.confirmed,
          }
        : { status: "error", address: lookup.address, message: lookup.message }
      : { status: "resolving", address: trimmedDestination };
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

  const validateFields = (): boolean => {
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
  };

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
      setStage("form");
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
      setStage("form");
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
    if (!validateFields()) return;
    // Freshness is enforced here, not just at typing time: re-resolve on
    // entering review and block if the answer moved since confirmation.
    if (!(await recheckFederation())) return;
    setStage("review");
    try {
      setFeeXlm(estimateFeeXlm(1, await fetchBaseFee()));
    } catch (e) {
      console.error(friendlyErrorMessage(e));
      setFeeXlm(null);
      setError("Could not estimate the network fee. You can still continue.");
    }
  };

  const confirmSend = async () => {
    if (!account || !publicKey) return;
    if (!validateFields()) {
      setStage("form");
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
    setStage("sending");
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
        setStage("review");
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
      const fingerprint = (
        resolution ? resolution.accountId : destination.trim()
      ).replace(/^(.{6}).*(.{6})$/, "$1…$2");
      setReceipt({
        destination: resolution ? resolution.accountId : destination.trim(),
        destinationFingerprint: fingerprint,
        assetCode: asset.assetCode,
        assetIssuer: asset.assetIssuer,
        amount: amount.trim(),
        memo: effectiveMemo || undefined,
        feeXlm: feeXlm ? `${feeXlm} XLM` : "unknown",
        network: stellarConfig.name,
        hash,
        timestamp: new Date().toISOString(),
      });
      setTxHash(hash);
      setStage("done");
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
      setStage("review");
    }
  };

  const reset = () => {
    setDestination("");
    setSelectedContact(null);
    federationRequest.current += 1;
    setLookup(null);
    setAmount("");
    setMemo("");
    setAssetKey("native");
    setFieldErrors({});
    setTxHash(null);
    setReceipt(null);
    setCopiedReceipt(false);
    setError(null);
    setStage("form");
  };

  if (stage === "done" && txHash) {
    const r = receipt;
    const copyReceipt = async () => {
      const lines = [
        "Nyx payment receipt",
        `Network: ${r?.network ?? stellarConfig.name}`,
        `Status: accepted by the network (finality per explorer/history)`,
        `Hash: ${txHash}`,
        `Explorer: ${explorerTxUrl(txHash)}`,
        `Timestamp: ${r?.timestamp ?? ""}`,
        `To: ${r?.destination ?? ""}`,
        `Destination fingerprint: ${r?.destinationFingerprint ?? ""}`,
        `Asset: ${r?.assetCode ?? ""}${r?.assetIssuer ? ` (${r.assetIssuer})` : ""}`,
        `Amount: ${r?.amount ?? ""}`,
        `Memo: ${r?.memo ?? "(none)"}`,
        `Fee quoted: ${r?.feeXlm ?? "unknown"}`,
      ];
      const text = lines.join("\n");
      try {
        await navigator.clipboard.writeText(text);
        setCopiedReceipt(true);
        setTimeout(() => setCopiedReceipt(false), 2000);
      } catch (e) {
        console.error(friendlyErrorMessage(e));
      }
    };
    return (
      <Card className="mx-auto max-w-md">
        <CardTitle>Payment sent</CardTitle>
        <p className="text-sm text-success">The network accepted your transaction.</p>
        <dl className="mt-3 space-y-2 text-sm">
          <div className="flex justify-between gap-4">
            <dt className="text-dim">Network</dt>
            <dd className="text-ink">{r?.network ?? stellarConfig.name}</dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-dim">To</dt>
            <dd className="break-all text-right font-mono text-xs text-ink">
              {r?.destination ?? ""}
            </dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-dim">Destination fingerprint</dt>
            <dd className="text-ink">{r?.destinationFingerprint ?? ""}</dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-dim">Asset</dt>
            <dd className="text-ink">
              {r?.assetCode === "native" ? "XLM" : r?.assetCode}
              {r?.assetIssuer ? ` (${r.assetIssuer})` : ""}
            </dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-dim">Amount</dt>
            <dd className="font-medium text-ink">{r?.amount ?? ""}</dd>
          </div>
          {r?.memo && (
            <div className="flex justify-between gap-4">
              <dt className="text-dim">Memo</dt>
              <dd className="text-right text-ink">{r.memo}</dd>
            </div>
          )}
          <div className="flex justify-between gap-4">
            <dt className="text-dim">Fee quoted</dt>
            <dd className="text-ink">{r?.feeXlm ?? "unknown"}</dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-dim">Hash</dt>
            <dd className="break-all font-mono text-xs text-ink">{txHash}</dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-dim">Time</dt>
            <dd className="text-ink">
              {r?.timestamp ? new Date(r.timestamp).toLocaleString() : ""}
            </dd>
          </div>
        </dl>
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
        <div className="mt-4 flex justify-center gap-3">
          <Button variant="secondary" onClick={() => void copyReceipt()}>
            {copiedReceipt ? "Copied!" : "Copy receipt"}
          </Button>
          <Button variant="secondary" onClick={reset}>
            Send another
          </Button>
        </div>
        <p className="mt-3 text-xs text-dim">
          Finality is determined by the explorer and your history, not by this card. No
          receipt data is stored or added to the URL.
        </p>
      </Card>
    );
  }

  if (stage === "review" || stage === "sending") {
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
        {error && <p className="mt-3 text-sm text-danger">{error}</p>}
        <div className="mt-5 flex gap-3">
          <Button
            variant="secondary"
            onClick={() => setStage("form")}
            disabled={stage === "sending"}
          >
            Back
          </Button>
          <Button onClick={() => void confirmSend()} disabled={stage === "sending"}>
            {stage === "sending"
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

  return (
    <Card>
      <CardTitle>Send on {stellarConfig.name}</CardTitle>
      <div className="flex flex-col gap-4">
        <Input
          label="Destination address"
          placeholder="G… or name*domain"
          value={destination}
          list="nyx-contact-addresses"
          onChange={(e) => {
            setDestination(e.target.value);
            setDestinationEpoch((epoch) => epoch + 1);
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
            onChange={(e) => setAssetKey(e.target.value)}
            className="rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400"
          >
            {assetOptions.length === 0 && <option value="native">XLM (lumens)</option>}
            {assetOptions.map((o) => (
              <option key={o.key} value={o.key}>
                {o.label} ({o.balance.total})
              </option>
            ))}
          </select>
        </div>
        <Input
          label="Amount"
          placeholder="0.0000000"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          error={fieldErrors.amount}
          hint={`Available to send: ${spendable} of ${selected?.balance.total ?? "0"} total${selected?.balance.assetCode === "native" && reserve ? ` (${reserve.totalReserved} XLM minimum balance${reserve.estimated ? ", estimated" : ""} plus offer commitments are not sendable)` : selected?.balance.sellingLiabilities && selected.balance.sellingLiabilities !== "0" ? ` (${selected.balance.sellingLiabilities} committed to open offers)` : ""}`}
        />
        <Input
          label={federationMemo ? "Memo (required by federation)" : "Memo (optional)"}
          placeholder="Up to 28 bytes"
          value={effectiveMemo}
          onChange={(e) => setMemo(e.target.value)}
          error={fieldErrors.memo}
          disabled={Boolean(federationMemo)}
          hint={
            federationMemo && resolution
              ? `Set by ${resolution.domain} and locked while this destination stands — sending without it could lose the funds.`
              : undefined
          }
        />
        {error && stage === "form" && <p className="text-sm text-danger">{error}</p>}
        <div>
          <Button
            onClick={() => void goToReview()}
            disabled={status === "loading" || !account}
          >
            Review payment
          </Button>
        </div>
      </div>
    </Card>
  );
}
