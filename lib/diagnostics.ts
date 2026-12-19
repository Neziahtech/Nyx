export type HorizonPingStatus = "not-run" | "checking" | "ok" | "failed";
export type DiagnosticWalletState = "locked" | "unlocked" | "no-wallet";

export interface DiagnosticsInput {
  buildCommit: string;
  network: string;
  horizonUrl: string;
  horizonPing: {
    status: HorizonPingStatus;
    latencyMs?: number | null;
  };
  userAgent: string;
  viewport: {
    width: number;
    height: number;
  };
  standalone: boolean;
  online: boolean;
  walletState: DiagnosticWalletState;
  includePublicKey?: boolean;
  publicKey?: string | null;
}

function safeCommit(value: string): string {
  if (value === "local") return value;
  return /^[a-f\d]{7,40}$/i.test(value) ? value : "unknown";
}

function safeNetwork(value: string): string {
  return value === "testnet" || value === "mainnet" ? value : "unknown";
}

function safeHorizonUrl(value: string): string {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      (url.hostname !== "horizon.stellar.org" &&
        url.hostname !== "horizon-testnet.stellar.org")
    ) {
      return "unavailable";
    }
    return url.origin;
  } catch {
    return "unavailable";
  }
}

function majorVersion(value: string | undefined): string {
  return value ? value.split(/[._]/, 1)[0] : "unknown";
}

function describeBrowser(userAgent: string): string {
  const browser = [
    ["Edge", /(?:Edg|Edge)\/([\d.]+)/],
    ["Opera", /(?:OPR|Opera)\/([\d.]+)/],
    ["Firefox", /(?:Firefox|FxiOS)\/([\d.]+)/],
    ["Chrome", /(?:Chrome|CriOS)\/([\d.]+)/],
    ["Safari", /Version\/([\d.]+).*Safari/],
  ] as const;
  for (const [family, pattern] of browser) {
    const match = pattern.exec(userAgent);
    if (match) return `${family} ${majorVersion(match[1])}`;
  }
  return "Unknown";
}

function describeOs(userAgent: string): string {
  const os = [
    ["Windows", /Windows NT ([\d.]+)/],
    ["iOS", /(?:iPhone OS|CPU OS) ([\d_]+)/],
    ["Android", /Android ([\d.]+)/],
    ["macOS", /Mac OS X ([\d_]+)/],
  ] as const;
  for (const [family, pattern] of os) {
    const match = pattern.exec(userAgent);
    if (match) return `${family} ${majorVersion(match[1])}`;
  }
  if (/CrOS/.test(userAgent)) return "ChromeOS";
  if (/Linux/.test(userAgent)) return "Linux";
  return "Unknown";
}

function safeLatency(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? `${Math.round(value)} ms`
    : "";
}

function describePing(
  ping: DiagnosticsInput["horizonPing"]
): string {
  const latency = safeLatency(ping.latencyMs);
  if (ping.status === "ok") return latency ? `reached (${latency})` : "reached";
  if (ping.status === "failed") return latency ? `failed (${latency})` : "failed";
  if (ping.status === "checking") return "in progress";
  return "not run";
}

function safeViewport(value: number): string {
  return Number.isSafeInteger(value) && value > 0 ? String(value) : "unavailable";
}

function safeWalletState(value: string): DiagnosticWalletState {
  return value === "locked" || value === "unlocked" ? value : "no-wallet";
}

export function buildDiagnostics(input: DiagnosticsInput): string {
  const lines = [
    "Nyx diagnostics",
    `Build commit: ${safeCommit(input.buildCommit)}`,
    `Network: ${safeNetwork(input.network)}`,
    `Horizon URL: ${safeHorizonUrl(input.horizonUrl)}`,
    `Horizon ping: ${describePing(input.horizonPing)}`,
    `Browser: ${describeBrowser(input.userAgent)}`,
    `OS: ${describeOs(input.userAgent)}`,
    `Viewport: ${safeViewport(input.viewport.width)} x ${safeViewport(input.viewport.height)}`,
    `Mode: ${input.standalone ? "standalone" : "browser"}`,
    `Online: ${input.online ? "yes" : "no"}`,
    `Wallet: ${safeWalletState(input.walletState)}`,
  ];

  if (
    input.includePublicKey === true &&
    typeof input.publicKey === "string" &&
    /^G[A-Z2-7]{55}$/.test(input.publicKey)
  ) {
    lines.push(`Public key: ${input.publicKey}`);
  }

  return lines.join("\n");
}
