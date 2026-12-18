import { parseScanPayload } from "./scan-payload";

/** Minimal subset of the platform BarcodeDetector API used for QR scanning. */
export interface DetectedBarcodeLike {
  rawValue?: string;
}

export interface BarcodeDetectorLike {
  detect(source: unknown): Promise<DetectedBarcodeLike[]>;
}

export interface BarcodeDetectorConstructorLike {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

export interface MediaStreamTrackLike {
  stop(): void;
}

export interface MediaStreamLike {
  getTracks(): MediaStreamTrackLike[];
}

export interface MediaDevicesLike {
  getUserMedia(constraints: {
    video: { facingMode: { ideal: string } } | boolean;
    audio: boolean;
  }): Promise<MediaStreamLike>;
}

export interface VideoElementLike {
  srcObject: unknown;
  playsInline: boolean;
  muted: boolean;
  readyState: number;
  videoWidth: number;
  play(): Promise<void>;
}

export interface ScannerEnvironment {
  BarcodeDetector?: BarcodeDetectorConstructorLike;
  mediaDevices?: Pick<MediaDevicesLike, "getUserMedia">;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface StartQrScanOptions {
  video: VideoElementLike;
  onAddress: (address: string) => void;
  onStatus?: (message: string) => void;
  onError: (message: string) => void;
  pollIntervalMs?: number;
  env?: ScannerEnvironment;
}

export interface QrScanSession {
  stop: () => void;
}

const DEFAULT_POLL_INTERVAL_MS = 180;

function getDefaultEnvironment(): ScannerEnvironment {
  if (typeof window === "undefined") {
    return {};
  }
  const win = window as unknown as {
    BarcodeDetector?: BarcodeDetectorConstructorLike;
  };
  return {
    BarcodeDetector: win.BarcodeDetector,
    mediaDevices: typeof navigator !== "undefined" ? navigator.mediaDevices : undefined,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (id) => clearTimeout(id),
  };
}

/**
 * Synchronous capability check for QR camera scanning.
 *
 * Returns true only when both `BarcodeDetector` and
 * `navigator.mediaDevices.getUserMedia` are present on the client.
 */
export function isQrScannerSupported(env?: ScannerEnvironment): boolean {
  const resolved = env ?? getDefaultEnvironment();
  return Boolean(
    resolved.BarcodeDetector &&
    resolved.mediaDevices &&
    typeof resolved.mediaDevices.getUserMedia === "function"
  );
}

/**
 * Stop every track on a MediaStream safely. Used on success, cancel, and
 * unmount so the camera indicator turns off immediately.
 */
export function stopMediaStream(stream: MediaStreamLike | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Best-effort per track so one failing track does not leak the others.
    }
  }
}

/**
 * Translate browser camera/permission errors into plain, actionable messages
 * without leaking internal error details.
 */
export function mapCameraError(error: unknown): string {
  const name =
    error && typeof error === "object" && "name" in error
      ? String((error as { name: unknown }).name)
      : "";

  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      return "Camera permission was denied. Allow camera access in your browser or device settings to scan, or paste the destination address instead.";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "No camera was found on this device. Paste the destination address instead.";
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return "Camera is busy or in use by another app. Close other camera apps and try again, or paste the destination address instead.";
    case "OverconstrainedError":
    case "ConstraintNotSatisfiedError":
      return "Could not start the rear camera on this device. Paste the destination address instead.";
    case "SecurityError":
      return "Camera access requires a secure (HTTPS) connection. Paste the destination address instead.";
    default:
      return "Could not start the camera. Paste the destination address instead.";
  }
}

/**
 * Start a live camera QR-scanning session against `video`.
 *
 * Camera permission is requested only when this is called (on user tap).
 * No frames or images are stored or uploaded; `BarcodeDetector.detect` runs
 * strictly in-memory on the live video element. Calling `stop()` (or finding a
 * valid public key) immediately stops every stream track and clears `srcObject`.
 */
export function startQrScanSession({
  video,
  onAddress,
  onStatus,
  onError,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  env,
}: StartQrScanOptions): QrScanSession {
  const resolved = env ?? getDefaultEnvironment();
  const setTimer = resolved.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = resolved.clearTimer ?? ((id) => clearTimeout(id));

  let stopped = false;
  let stream: MediaStreamLike | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
    stopMediaStream(stream);
    stream = null;
    try {
      video.srcObject = null;
    } catch {
      // Ignore detached/mocked video teardown errors.
    }
  };

  if (
    !isQrScannerSupported(resolved) ||
    !resolved.BarcodeDetector ||
    !resolved.mediaDevices
  ) {
    onError(
      "QR camera scanning is not supported in this browser. Paste the destination address instead."
    );
    return { stop };
  }

  const Detector = resolved.BarcodeDetector;
  const mediaDevices = resolved.mediaDevices;

  void (async () => {
    try {
      if (typeof Detector.getSupportedFormats === "function") {
        const formats = await Detector.getSupportedFormats();
        if (stopped) return;
        if (!formats.includes("qr_code")) {
          onError(
            "QR code detection is not supported in this browser. Paste the destination address instead."
          );
          stop();
          return;
        }
      }

      const detector = new Detector({ formats: ["qr_code"] });
      const acquiredStream = await mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });

      if (stopped) {
        stopMediaStream(acquiredStream);
        return;
      }

      stream = acquiredStream;
      video.playsInline = true;
      video.muted = true;
      video.srcObject = acquiredStream;

      await video.play();
      if (stopped) {
        stop();
        return;
      }

      const scanFrame = async () => {
        if (stopped) return;
        try {
          if (video.readyState >= 2 && video.videoWidth > 0) {
            const barcodes = await detector.detect(video);
            if (stopped) return;

            const nonEmpty = barcodes.filter(
              (b) => typeof b.rawValue === "string" && b.rawValue.trim().length > 0
            );

            if (nonEmpty.length > 1) {
              onStatus?.(
                "Multiple QR codes detected in frame. Point the camera at a single Stellar address QR code."
              );
            } else if (nonEmpty.length === 1) {
              const parsed = parseScanPayload(nonEmpty[0].rawValue ?? "");
              if (parsed.ok) {
                stop();
                onAddress(parsed.address);
                return;
              }
              onStatus?.(parsed.message);
            }
          }
        } catch {
          // Transient frame decode errors are normal while moving the camera.
        }

        if (!stopped) {
          timerId = setTimer(() => {
            void scanFrame();
          }, pollIntervalMs);
        }
      };

      timerId = setTimer(() => {
        void scanFrame();
      }, pollIntervalMs);
    } catch (err) {
      if (stopped) return;
      stop();
      onError(mapCameraError(err));
    }
  })();

  return { stop };
}
