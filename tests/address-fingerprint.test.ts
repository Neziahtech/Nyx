import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { AddressFingerprint } from "../components/AddressFingerprint";
import { groupAddressFingerprint } from "../lib/stellar/validation";

const VALID_ADDRESS = StrKey.encodeEd25519PublicKey(new Uint8Array(32));
const INVALID_CHECKSUM_ADDRESS =
  VALID_ADDRESS.slice(0, -1) + (VALID_ADDRESS.endsWith("A") ? "B" : "A");

describe("groupAddressFingerprint", () => {
  it("groups a valid address into four-character blocks without changing it", () => {
    const groups = groupAddressFingerprint(VALID_ADDRESS);

    expect(groups).not.toBeNull();
    expect(groups).toHaveLength(14);
    expect(groups?.every((group) => group.length === 4)).toBe(true);
    expect(groups?.join("")).toBe(VALID_ADDRESS);
  });

  it("does not fingerprint invalid addresses", () => {
    expect(groupAddressFingerprint(INVALID_CHECKSUM_ADDRESS)).toBeNull();
  });
});

describe("AddressFingerprint", () => {
  it("labels the grouped visual with the complete address for assistive technology", () => {
    const markup = renderToStaticMarkup(
      createElement(AddressFingerprint, { address: VALID_ADDRESS })
    );

    expect(markup).toContain(`aria-label="Stellar account address: ${VALID_ADDRESS}"`);
    expect(markup).toContain(`title="${VALID_ADDRESS}"`);
    expect(markup).toContain(VALID_ADDRESS.slice(0, 4));
  });

  it("provides an expandable full value for the compact rendering", () => {
    const markup = renderToStaticMarkup(
      createElement(AddressFingerprint, { address: VALID_ADDRESS, compact: true })
    );

    expect(markup).toContain("<details");
    expect(markup).toContain(`aria-label="Abbreviated Stellar account address: ${VALID_ADDRESS}`);
    expect(markup).toContain(`${VALID_ADDRESS.slice(0, 6)}…${VALID_ADDRESS.slice(-6)}`);
    expect(markup).toContain(`aria-label="Stellar account address: ${VALID_ADDRESS}"`);
  });

  it("shows invalid addresses plainly with an invalid marker", () => {
    const invalidAddress = "Ginvalid-address";
    const markup = renderToStaticMarkup(
      createElement(AddressFingerprint, { address: invalidAddress })
    );

    expect(markup).toContain(invalidAddress);
    expect(markup).toContain("(invalid address)");
    expect(markup).toContain(`aria-label="Invalid Stellar address: ${invalidAddress}"`);
  });
});
