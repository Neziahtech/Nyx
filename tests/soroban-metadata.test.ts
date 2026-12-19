import { describe, expect, it, vi } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";

import { fetchSep41Metadata, formatTokenSupply, type MetadataSimulationTransport } from "../lib/soroban/metadata";
import type { SimulateParams, SimulationPreview } from "../lib/soroban/rpc";

const SOURCE = StrKey.encodeEd25519PublicKey(new Uint8Array(32));
const CONTRACT = StrKey.encodeContract(new Uint8Array(32));

function preview(typeLabel: string, display: string): SimulationPreview {
  return {
    latestLedger: 1,
    result: { typeLabel, display },
    footprint: { readOnly: [], readWrite: [] },
    resourceFeeStroops: "0",
    resourceFeeXlm: "0",
    auth: [],
    restoreNeeded: false,
    warnings: [],
  };
}

function fixture(values: Partial<Record<SimulateParams["functionName"], SimulationPreview | Error>>): MetadataSimulationTransport {
  return {
    simulate: vi.fn(async (params: SimulateParams) => {
      const result = values[params.functionName];
      if (result instanceof Error) throw result;
      if (!result) throw new Error("unknown function: not found");
      return result;
    }),
  };
}

describe("formatTokenSupply", () => {
  it("formats zero decimals and large i128 values exactly", () => {
    expect(formatTokenSupply("123456789012345678901234567890", 0)).toBe("123456789012345678901234567890");
    expect(formatTokenSupply("123456789012345678901234567890", 7)).toBe("12345678901234567890123.456789");
  });

  it("trims fractional trailing zeroes and preserves sub-unit values", () => {
    expect(formatTokenSupply("1000000", 6)).toBe("1");
    expect(formatTokenSupply("1", 3)).toBe("0.001");
    expect(formatTokenSupply("0", 0)).toBe("0");
  });
});

describe("fetchSep41Metadata", () => {
  it("rejects invalid C-addresses and G-addresses before simulation", async () => {
    const transport = fixture({});
    await expect(fetchSep41Metadata(SOURCE, SOURCE, transport)).rejects.toThrow(/contract id/i);
    await expect(fetchSep41Metadata("C".repeat(56), SOURCE, transport)).rejects.toThrow(/contract id/i);
    expect(transport.simulate).not.toHaveBeenCalled();
  });

  it("reports complete SEP-41 metadata and formats supply using decimals", async () => {
    const transport = fixture({
      name: preview("string", "Example Token"),
      symbol: preview("string", "EXT"),
      decimals: preview("u32", "6"),
      total_supply: preview("i128", "12345678901234567890"),
    });
    const result = await fetchSep41Metadata(CONTRACT, SOURCE, transport);
    expect(result.name).toBe("Example Token");
    expect(result.symbol).toBe("EXT");
    expect(result.totalSupply).toBe("12345678901234.56789");
    expect(Object.values(result.calls).every((call) => call.status === "present")).toBe(true);
  });

  it("isolates missing methods and wrong return types", async () => {
    const transport = fixture({
      name: preview("string", "Name"),
      symbol: new Error("unknown function: symbol not found"),
      decimals: preview("u32", "0"),
      total_supply: preview("bytes", "0x01"),
    });
    const result = await fetchSep41Metadata(CONTRACT, SOURCE, transport);
    expect(result.calls.symbol.status).toBe("missing");
    expect(result.calls.total_supply.status).toBe("error");
    expect(result.name).toBe("Name");
    expect(result.decimals).toBe(0);
    expect(result.totalSupply).toBeUndefined();
  });

  it("flags unusual decimals without floating-point formatting", async () => {
    const result = await fetchSep41Metadata(CONTRACT, SOURCE, fixture({
      name: preview("string", "Token"),
      symbol: preview("string", "TOK"),
      decimals: preview("u32", "19"),
      total_supply: preview("i128", "10000000000000000000"),
    }));
    expect(result.warnings[0]).toMatch(/unusual/i);
    expect(result.totalSupply).toBe("1");
  });
});
