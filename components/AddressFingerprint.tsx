"use client";

import { groupAddressFingerprint } from "../lib/stellar/validation";

interface AddressFingerprintProps {
  address: string;
  compact?: boolean;
  className?: string;
}

function GroupedAddress({
  address,
  groups,
  className = "",
}: {
  address: string;
  groups: string[];
  className?: string;
}) {
  return (
    <span
      role="img"
      aria-label={`Stellar account address: ${address}`}
      title={address}
      dir="ltr"
      className={`block max-w-full break-all font-mono text-xs ${className}`}
    >
      <span aria-hidden="true">
        {groups.map((group, index) => (
          <span key={index}>
            {index > 0 && " "}
            <span
              className={
                index === 0 || index === groups.length - 1
                  ? "font-semibold text-ink"
                  : "text-dim"
              }
            >
              {group}
            </span>
          </span>
        ))}
      </span>
    </span>
  );
}

export function AddressFingerprint({
  address,
  compact = false,
  className = "",
}: AddressFingerprintProps) {
  const groups = groupAddressFingerprint(address);

  if (!groups) {
    return (
      <span
        role="img"
        aria-label={`Invalid Stellar address: ${address}`}
        title={address}
        dir="ltr"
        className={`inline-flex max-w-full flex-wrap items-baseline gap-x-2 break-all font-mono text-xs ${className}`}
      >
        <span>{address}</span>
        <span className="font-sans font-medium text-danger">(invalid address)</span>
      </span>
    );
  }

  if (!compact) {
    return <GroupedAddress address={address.trim()} groups={groups} className={className} />;
  }

  const fullAddress = address.trim();

  return (
    <details className={`min-w-0 max-w-full ${className}`} title={fullAddress}>
      <summary
        aria-label={`Abbreviated Stellar account address: ${fullAddress}. Expand to reveal the full address.`}
        title={fullAddress}
        dir="ltr"
        className="cursor-pointer list-none break-all font-mono text-xs text-ink"
      >
        <span aria-hidden="true">
          {fullAddress.slice(0, 6)}…{fullAddress.slice(-6)}
        </span>
        <span aria-hidden="true" className="ml-1 text-[10px]">
          ▾
        </span>
      </summary>
      <GroupedAddress address={fullAddress} groups={groups} className="mt-1" />
    </details>
  );
}
