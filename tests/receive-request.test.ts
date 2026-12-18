import { describe, it, expect, vi, afterEach } from "vitest";

import {
  encodeRequest,
  decodeRequest,
  isExpired,
  remainingSeconds,
  classifyMatchingPayment,
  type AssetKind,
  type DecodedRequest,
} from "../lib/stellar/receive-request";

function stubClock(seconds: number) {
  const FakeDate = class extends Date {
    constructor(...args: any[]) {
      super(args.length ? args[0] : seconds * 1000);
    }
    static now(): number {
      return seconds * 1000;
    }
  };
  vi.stubGlobal("Date", FakeDate as any);
  return () => vi.unstubAllGlobals();
}

describe("receive-request encode/decode", () => {
  const NOW = 1_700_000_000;
  const RECEIVER =
    "G TEST RECEIVERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";

  function requestAt(now: number): DecodedRequest {
    return {
      receiver: RECEIVER,
      asset: "native",
      expiresAt: now,
      requestId: "req-1",
    };
  }

  it("encodes a minimal native request", () => {
    const encoded = encodeRequest({
      receiver: RECEIVER,
      asset: "native",
      expiresAt: NOW,
      requestId: "req-1",
    });

    expect(encoded).toBe(
      "nyx|r|G TEST RECEIVERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX|native|||1700000000|req-1"
    );
  });

  it("encodes a trusted asset request with amount and memo", () => {
    const encoded = encodeRequest({
      receiver: RECEIVER,
      asset: {
        code: "TEST",
        issuer: "G TEST ISSUERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
      },
      amount: "1.0000000",
      memo: "thank you",
      expiresAt: NOW + 3600,
      requestId: "req-2",
    });

    expect(encoded).toContain(
      "TEST:G TEST ISSUERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
    );
    expect(encoded).toContain("1.0000000");
    expect(encoded).toContain("thank you");
    expect(encoded).toContain(String(NOW + 3600));
    expect(encoded).toContain("req-2");
  });

  it("decodes its own encoding", () => {
    const original = {
      receiver: RECEIVER,
      asset: {
        code: "USD",
        issuer: "G USD ISSUERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
      },
      amount: "25",
      memo: "invoice 1",
      expiresAt: 1_700_000_000,
      requestId: "req-3",
    };

    const encoded = encodeRequest(original);
    const decoded = decodeRequest(encoded);

    expect(decoded).not.toBeNull();
    expect(decoded!.receiver).toBe(original.receiver);
    expect(decoded!.asset).toEqual(original.asset);
    expect(decoded!.amount).toBe(original.amount);
    expect(decoded!.memo).toBe(original.memo);
    expect(decoded!.expiresAt).toBe(original.expiresAt);
    expect(decoded!.requestId).toBe(original.requestId);
  });

  it("rejects non-nyx payloads", () => {
    expect(decodeRequest("stellar:...")).toBeNull();
    expect(decodeRequest("")).toBeNull();
    expect(decodeRequest(null as any)).toBeNull();
  });

  it("rejects a missing issuer-shaped asset part", () => {
    expect(decodeRequest("nyx|r|G...|XLM:extra|1700000000|req")).toBeNull();
  });

  it("rejects a request with an invalid expiresAt", () => {
    expect(
      decodeRequest(
        "nyx|r|G TEST RECEIVERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX|native||abc|req"
      )
    ).toBeNull();
    expect(
      decodeRequest(
        "nyx|r|G TEST RECEIVERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX|native||0|req"
      )
    ).toBeNull();
  });
});

describe("receive-request expiry", () => {
  afterEach(() => vi.unstubAllGlobals());

  const RECEIVER =
    "G TEST RECEIVERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";

  function request(): DecodedRequest {
    return {
      receiver: RECEIVER,
      asset: "native",
      expiresAt: 1_700_000_000,
      requestId: "req",
    };
  }

  it("reports not expired when the clock is before the expiry", () => {
    const restore = stubClock(1_700_000_000 - 5);
    try {
      expect(isExpired(request())).toBe(false);
      expect(remainingSeconds(request())).toBe(5);
    } finally {
      restore();
    }
  });

  it("reports expired when the clock reaches the expiry", () => {
    const restore = stubClock(1_700_000_000);
    try {
      expect(isExpired(request())).toBe(true);
      expect(remainingSeconds(request())).toBe(0);
    } finally {
      restore();
    }
  });

  it("reports remaining seconds as zero once past expiry", () => {
    const restore = stubClock(1_700_000_000 + 10);
    try {
      expect(isExpired(request())).toBe(true);
      expect(remainingSeconds(request())).toBe(0);
    } finally {
      restore();
    }
  });
});

describe("receive-request payment classification", () => {
  const REQUESTER =
    "G TEST RECEIVERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
  const OTHER_ADDRESS =
    "G TEST RECEIVER2XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXY";

  function exactRequest(amount = "10", memo?: string): DecodedRequest {
    return {
      receiver: REQUESTER,
      asset: "native",
      amount,
      memo,
      expiresAt: 9_999_999_999,
      requestId: "req",
    };
  }

  function payment(
    overrides: {
      transactionHash?: string;
      from?: string;
      to?: string;
      amount?: string;
      memo?: string;
      asset?: AssetKind;
    } = {}
  ): any {
    return {
      id: "op-1",
      transactionHash:
        overrides.transactionHash ?? "TXHASH1234567890ABCDEF1234567890ABCDEF",
      from: "GBPAYER1234567890ABCDEF1234567890ABCDEF1234",
      to: REQUESTER,
      amount: overrides.amount ?? "10.0000000",
      memo: overrides.memo ?? undefined,
      asset: overrides.asset ?? "native",
      createdAt: "2024-01-01T00:00:00Z",
    };
  }

  function paymentFor(other: string): any {
    const p = payment({ to: other });
    p.to = other;
    return p;
  }

  it("classifies an exact native payment with the same amount", () => {
    const request = exactRequest("10");
    const classification = classifyMatchingPayment(
      request,
      payment({ amount: "10.0000000" })
    );

    expect((classification as any).kind).toBe("exact");
    expect((classification as any).transactionHash).toBe(
      "TXHASH1234567890ABCDEF1234567890ABCDEF"
    );
    expect((classification as any).amount).toBe("10.0000000");
  });

  it("classifies a smaller payment as partial", () => {
    const request = exactRequest("10");
    const classification = classifyMatchingPayment(
      request,
      payment({ amount: "5.0000000" })
    );

    expect((classification as any).kind).toBe("partial");
    expect((classification as any).amount).toBe("5.0000000");
    expect((classification as any).requested).toBe("10");
  });

  it("classifies a larger payment as over", () => {
    const request = exactRequest("10");
    const classification = classifyMatchingPayment(
      request,
      payment({ amount: "15.0000000" })
    );

    expect((classification as any).kind).toBe("over");
    expect((classification as any).amount).toBe("15.0000000");
    expect((classification as any).requested).toBe("10");
  });

  it("classifies a same-code/different-issuer asset as wrong-asset", () => {
    const request: DecodedRequest = {
      receiver: REQUESTER,
      asset: { code: "USDC", issuer: "GBUSDSENDERISA" },
      expiresAt: 9_999_999_999,
      requestId: "req",
    };
    const classification = classifyMatchingPayment(
      request,
      payment({ asset: { code: "USDC", issuer: "GBUSDRECEIVERISA" } })
    );

    const c = classification as any;
    expect(c.kind).toBe("wrong-asset");
    expect(c.receivedAsset).toEqual({ code: "USDC", issuer: "GBUSDRECEIVERISA" });
    expect(c.requestedAsset).toEqual({ code: "USDC", issuer: "GBUSDSENDERISA" });
  });

  it("does not satisfy a memo-bearing request when the memo differs", () => {
    const request = exactRequest("10", "invoice-1");
    const classification = classifyMatchingPayment(
      request,
      payment({ memo: "wrong-memo" })
    );

    expect((classification as any).kind).toBe("wrong-memo");
  });

  it("accepts any memo on a memo-less request and keeps the memo visible", () => {
    const request = exactRequest("10");
    const classification = classifyMatchingPayment(
      request,
      payment({ memo: "hello nyx" })
    );

    expect((classification as any).kind).toBe("exact");
  });

  it("rejects a payment to a different receiver", () => {
    const request = exactRequest("10");
    const classification = classifyMatchingPayment(request, paymentFor(OTHER_ADDRESS));

    expect((classification as any).kind).toBe("unknown-payment");
    expect((classification as any).receivedAddress).toBe(OTHER_ADDRESS);
  });

  it("handles trailing zeros in the exact amount", () => {
    const request = exactRequest("0.0000001");
    const classification = classifyMatchingPayment(
      request,
      payment({ amount: "0.0000001" })
    );

    expect((classification as any).kind).toBe("exact");
  });
});
