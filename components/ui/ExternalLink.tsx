import type { ReactNode } from "react";

import { stellarConfig } from "../../lib/stellar/config";

function getAllowedOrigins(): Set<string> {
  const origins = new Set<string>();
  try {
    origins.add(new URL(stellarConfig.explorerBaseUrl).origin);
  } catch {
    // ignore invalid config
  }
  if (stellarConfig.friendbotUrl) {
    try {
      origins.add(new URL(stellarConfig.friendbotUrl).origin);
    } catch {
      // ignore invalid config
    }
  }
  return origins;
}

/**
 * Returns true only when `href` is a valid `https:` URL whose origin matches
 * the configured Stellar explorer or Friendbot origin.
 */
export function isAllowedExternalHref(href: string): boolean {
  if (!href || typeof href !== "string") return false;
  try {
    const parsed = new URL(href);
    if (parsed.protocol !== "https:") return false;
    return getAllowedOrigins().has(parsed.origin);
  } catch {
    return false;
  }
}

export interface ExternalLinkProps {
  href: string;
  children: ReactNode;
  className?: string;
}

/**
 * Safe external link enforcing `target="_blank"`, `rel="noreferrer noopener"`,
 * an accessible "(opens in new tab)" hint, and an origin allowlist check
 * against `stellarConfig` (explorer / Friendbot). Non-allowlisted or
 * malformed URLs render as plain text instead of a clickable link.
 */
export function ExternalLink({ href, children, className }: ExternalLinkProps) {
  if (!isAllowedExternalHref(href)) {
    if (process.env.NODE_ENV !== "production") {
      console.error("Blocked non-allowlisted external link");
    }
    return <span className={className}>{children}</span>;
  }

  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={className}>
      {children}
      <span className="sr-only"> (opens in new tab)</span>
    </a>
  );
}
