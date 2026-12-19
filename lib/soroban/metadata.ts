import { isValidContractId, isValidAddress } from "../stellar/validation";
import { simulateContractCall, type SimulateParams, type SimulationPreview } from "./rpc";

export type MetadataFunction = "name" | "symbol" | "decimals" | "total_supply";
export type MetadataCallStatus = "present" | "missing" | "error" | "unknown";

export interface MetadataCallResult {
  functionName: MetadataFunction;
  status: MetadataCallStatus;
  value?: string;
  error?: string;
}

export interface Sep41Metadata {
  contractId: string;
  calls: Record<MetadataFunction, MetadataCallResult>;
  name?: string;
  symbol?: string;
  decimals?: number;
  totalSupply?: string;
  totalSupplyRaw?: string;
  warnings: string[];
}

export interface MetadataSimulationTransport {
  simulate(params: SimulateParams): Promise<SimulationPreview>;
}

const FUNCTIONS: MetadataFunction[] = ["name", "symbol", "decimals", "total_supply"];

function plainError(error: unknown): string {
  const message = error instanceof Error ? error.message : "The contract call failed.";
  if (/archiv|expired|ttl/i.test(message)) {
    return "This contract data may be archived or expired on the network.";
  }
  if (/unknown contract|contract.*not found|not found/i.test(message)) {
    return "The contract could not be found on the selected network.";
  }
  if (/function.*(not found|missing|does not exist)|unknown function/i.test(message)) {
    return "This contract does not expose this SEP-41 function.";
  }
  if (/timeout|could not be reached|unreachable/i.test(message)) {
    return "The Soroban RPC service is unavailable or timed out. You can retry this check.";
  }
  return message.length > 240 ? `${message.slice(0, 237)}…` : message;
}

/** Exact decimal formatting for an i128/u128 integer, without Number or floating point. */
export function formatTokenSupply(rawValue: string, decimals: number): string {
  if (!/^-?\d+$/.test(rawValue)) throw new Error("Token supply must be an integer.");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new Error("Token decimals must be between 0 and 255 for safe formatting.");
  }
  const value = BigInt(rawValue);
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString();
  if (decimals === 0) return `${negative ? "-" : ""}${digits}`;
  const padded = digits.padStart(decimals + 1, "0");
  const whole = padded.slice(0, -decimals);
  const fraction = padded.slice(-decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

function isMissingFunction(message: string): boolean {
  return /function.*(not found|missing|does not exist)|unknown function|missing function/i.test(message);
}

function decodeExpected(
  functionName: MetadataFunction,
  preview: SimulationPreview
): string {
  const result = preview.result;
  if (!result) throw new Error("The function returned no value.");
  const expected: Record<MetadataFunction, string[]> = {
    name: ["string"],
    symbol: ["string"],
    decimals: ["u32"],
    total_supply: ["i128"],
  };
  if (!expected[functionName].includes(result.typeLabel)) {
    throw new Error(`Expected ${expected[functionName].join(" or ")}, received ${result.typeLabel}.`);
  }
  return result.display;
}

/**
 * Check the four SEP-41 metadata methods independently. The injected transport
 * keeps tests deterministic and production uses unsigned read-only simulations.
 */
export async function fetchSep41Metadata(
  contractId: string,
  source: string,
  transport: MetadataSimulationTransport = {
    simulate: (params) => simulateContractCall(params),
  }
): Promise<Sep41Metadata> {
  const normalizedId = contractId.trim();
  if (!isValidContractId(normalizedId)) {
    throw new Error("Enter a valid Soroban contract id (C-address with a valid checksum).");
  }
  if (!isValidAddress(source)) {
    throw new Error("Connect a valid Stellar account before checking token metadata.");
  }

  const results = await Promise.all(FUNCTIONS.map(async (functionName): Promise<MetadataCallResult> => {
    try {
      const preview = await transport.simulate({
        source,
        contractId: normalizedId,
        functionName,
        args: [],
      });
      const value = decodeExpected(functionName, preview);
      return { functionName, status: "present", value };
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : "";
      const message = plainError(error);
      return {
        functionName,
        status: isMissingFunction(rawMessage)
          ? "missing"
          : /unavailable|timed out|timeout/i.test(message)
            ? "unknown"
            : "error",
        error: message,
      };
    }
  }));

  const calls = Object.fromEntries(results.map((result) => [result.functionName, result])) as
    Record<MetadataFunction, MetadataCallResult>;
  const warnings: string[] = [];
  const name = calls.name.status === "present" ? calls.name.value : undefined;
  const symbol = calls.symbol.status === "present" ? calls.symbol.value : undefined;
  const decimalsText = calls.decimals.status === "present" ? calls.decimals.value : undefined;
  const supplyText = calls.total_supply.status === "present" ? calls.total_supply.value : undefined;
  const parsedDecimals = decimalsText && /^\d+$/.test(decimalsText) ? Number(decimalsText) : undefined;
  const decimals = parsedDecimals !== undefined && Number.isSafeInteger(parsedDecimals) && parsedDecimals <= 4_294_967_295 ? parsedDecimals : undefined;

  if (decimalsText !== undefined && decimals === undefined) {
    calls.decimals = { ...calls.decimals, status: "error", error: "The decimals response was not a valid unsigned integer." };
  }
  if (decimals !== undefined && decimals > 18) {
    warnings.push("This token reports more than 18 decimal places, which is unusual.");
  }
  if (decimals !== undefined && decimals > 255) {
    warnings.push("The reported precision exceeds the safe formatting limit; total supply is shown in raw units.");
  }

  let totalSupply: string | undefined;
  if (supplyText !== undefined && decimals !== undefined && decimals <= 255) {
    try {
      totalSupply = formatTokenSupply(supplyText, decimals);
    } catch (error) {
      calls.total_supply = {
        functionName: "total_supply",
        status: "error",
        error: plainError(error),
      };
    }
  }

  return { contractId: normalizedId, calls, name, symbol, decimals, totalSupply, totalSupplyRaw: supplyText, warnings };
}
