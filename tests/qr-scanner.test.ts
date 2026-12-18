import { describe, expect, it, vi } from "vitest";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

import {
  isQrScannerSupported,
  mapCameraError,
  startQrScanSession,
  stopMediaStream,
  type BarcodeDetectorConstructorLike,
  type DetectedBarcodeLike,
  type MediaStreamLike,
  type ScannerEnvironment,
  type VideoElementLike,
} from "../lib/qr/scanner";

const VALID_PUBLIC = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(7));
const VALID_SECRET = Keypair.random().secret();

function createMockVideo(): VideoElementLike {
  return {
    srcObject: null,
    playsInline: false,
    muted: false,
    readyState: 4,
    videoWidth: 640,
    play: vi.fn(async () => {}),
  };
}

function createMockStream(trackCount = 2): {
  stream: MediaStreamLike;
  stops: ReturnType<typeof vi.fn>[];
} {
  const stops = Array.from({ length: trackCount }, () => vi.fn());
  const tracks = stops.map((stop) => ({ stop }));
  return {
    stream: { getTracks: () => tracks },
    stops,
  };
}

function createMockDetector(
  detectImpl: () => Promise<DetectedBarcodeLike[]>,
  supportedFormats: string[] = ["qr_code"]
): BarcodeDetectorConstructorLike {
  return class MockBarcodeDetector {
    static async getSupportedFormats() {
      return supportedFormats;
    }
    detect() {
      return detectImpl();
    }
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe("isQrScannerSupported", () => {
  it("returns false when BarcodeDetector or getUserMedia is missing", () => {
    expect(isQrScannerSupported({})).toBe(false);
    expect(
      isQrScannerSupported({
        BarcodeDetector: createMockDetector(async () => []),
      })
    ).toBe(false);
    expect(
      isQrScannerSupported({
        mediaDevices: { getUserMedia: vi.fn() },
      })
    ).toBe(false);
  });

  it("returns true when both BarcodeDetector and getUserMedia are available", () => {
    expect(
      isQrScannerSupported({
        BarcodeDetector: createMockDetector(async () => []),
        mediaDevices: { getUserMedia: vi.fn() },
      })
    ).toBe(true);
  });
});

describe("stopMediaStream", () => {
  it("stops every track even if one throws", () => {
    const secondStop = vi.fn();
    const stream: MediaStreamLike = {
      getTracks: () => [
        {
          stop: () => {
            throw new Error("boom");
          },
        },
        { stop: secondStop },
      ],
    };
    stopMediaStream(stream);
    expect(secondStop).toHaveBeenCalledTimes(1);
  });
});

describe("mapCameraError", () => {
  it("maps permission denied, busy camera, missing camera, and fallback", () => {
    expect(mapCameraError({ name: "NotAllowedError" })).toContain(
      "permission was denied"
    );
    expect(mapCameraError({ name: "NotReadableError" })).toContain("busy or in use");
    expect(mapCameraError({ name: "NotFoundError" })).toContain("No camera was found");
    expect(mapCameraError({ name: "SecurityError" })).toContain("HTTPS");
    expect(mapCameraError(new Error("unknown"))).toContain("Paste the destination");
  });
});

describe("startQrScanSession", () => {
  it("fills a valid trimmed G... address and stops all stream tracks on success", async () => {
    vi.useFakeTimers();
    try {
      const video = createMockVideo();
      const { stream, stops } = createMockStream(2);
      const getUserMedia = vi.fn(async () => stream);
      const onAddress = vi.fn();
      const onError = vi.fn();

      const env: ScannerEnvironment = {
        BarcodeDetector: createMockDetector(async () => [
          { rawValue: `  ${VALID_PUBLIC}\n` },
        ]),
        mediaDevices: { getUserMedia },
      };

      startQrScanSession({ video, onAddress, onError, pollIntervalMs: 50, env });
      await flushMicrotasks();

      expect(getUserMedia).toHaveBeenCalledWith({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      expect(video.srcObject).toBe(stream);

      await vi.advanceTimersByTimeAsync(60);

      expect(onAddress).toHaveBeenCalledWith(VALID_PUBLIC);
      expect(onError).not.toHaveBeenCalled();
      for (const stop of stops) {
        expect(stop).toHaveBeenCalledTimes(1);
      }
      expect(video.srcObject).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops all stream tracks on explicit cancel", async () => {
    vi.useFakeTimers();
    try {
      const video = createMockVideo();
      const { stream, stops } = createMockStream(2);
      const env: ScannerEnvironment = {
        BarcodeDetector: createMockDetector(async () => []),
        mediaDevices: { getUserMedia: vi.fn(async () => stream) },
      };

      const session = startQrScanSession({
        video,
        onAddress: vi.fn(),
        onError: vi.fn(),
        pollIntervalMs: 50,
        env,
      });
      await flushMicrotasks();

      session.stop();

      for (const stop of stops) {
        expect(stop).toHaveBeenCalledTimes(1);
      }
      expect(video.srcObject).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the stream immediately if cancelled/unmounted while getUserMedia is pending", async () => {
    const video = createMockVideo();
    const { stream, stops } = createMockStream(1);
    let resolveStream!: (s: MediaStreamLike) => void;
    const pendingStream = new Promise<MediaStreamLike>((resolve) => {
      resolveStream = resolve;
    });

    const env: ScannerEnvironment = {
      BarcodeDetector: createMockDetector(async () => []),
      mediaDevices: { getUserMedia: vi.fn(() => pendingStream) },
    };

    const session = startQrScanSession({
      video,
      onAddress: vi.fn(),
      onError: vi.fn(),
      env,
    });
    await flushMicrotasks();

    // Simulate modal unmount / cancel before permission prompt resolves.
    session.stop();
    resolveStream(stream);
    await flushMicrotasks();

    expect(stops[0]).toHaveBeenCalledTimes(1);
    expect(video.srcObject).toBeNull();
  });

  it("rejects secret keys, URLs, and multiple codes in frame without filling", async () => {
    vi.useFakeTimers();
    try {
      const video = createMockVideo();
      const { stream, stops } = createMockStream(1);
      const onAddress = vi.fn();
      const onStatus = vi.fn();
      const frames: DetectedBarcodeLike[][] = [
        [{ rawValue: VALID_SECRET }],
        [{ rawValue: "https://evil.example/steal" }],
        [{ rawValue: VALID_PUBLIC }, { rawValue: VALID_PUBLIC }],
      ];
      let index = 0;

      const env: ScannerEnvironment = {
        BarcodeDetector: createMockDetector(async () => frames[index++] ?? []),
        mediaDevices: { getUserMedia: vi.fn(async () => stream) },
      };

      const session = startQrScanSession({
        video,
        onAddress,
        onStatus,
        onError: vi.fn(),
        pollIntervalMs: 50,
        env,
      });
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(55);
      await vi.advanceTimersByTimeAsync(55);
      await vi.advanceTimersByTimeAsync(55);

      expect(onAddress).not.toHaveBeenCalled();
      expect(onStatus).toHaveBeenCalledTimes(3);
      expect(onStatus.mock.calls[0]?.[0]).toContain("secret key");
      expect(onStatus.mock.calls[0]?.[0]).not.toContain(VALID_SECRET);
      expect(onStatus.mock.calls[1]?.[0]).toContain("URL QR codes");
      expect(onStatus.mock.calls[2]?.[0]).toContain("Multiple QR codes");

      session.stop();
      expect(stops[0]).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports permission denied and unsupported qr_code format cleanly", async () => {
    const video = createMockVideo();
    const onError = vi.fn();

    startQrScanSession({
      video,
      onAddress: vi.fn(),
      onError,
      env: {
        BarcodeDetector: createMockDetector(async () => []),
        mediaDevices: {
          getUserMedia: vi.fn(async () => {
            throw { name: "NotAllowedError" };
          }),
        },
      },
    });
    await flushMicrotasks();
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("permission was denied")
    );

    const onUnsupported = vi.fn();
    startQrScanSession({
      video,
      onAddress: vi.fn(),
      onError: onUnsupported,
      env: {
        BarcodeDetector: createMockDetector(async () => [], ["ean_13"]),
        mediaDevices: { getUserMedia: vi.fn() },
      },
    });
    await flushMicrotasks();
    expect(onUnsupported).toHaveBeenCalledWith(expect.stringContaining("not supported"));
  });
});
