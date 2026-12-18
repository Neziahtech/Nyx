"use client";

import { useEffect, useRef, useState } from "react";

import { Button } from "./ui/Button";
import { startQrScanSession, type VideoElementLike } from "../lib/qr/scanner";

interface QrScannerModalProps {
  /** Called with a validated G… public key when a QR code is decoded. */
  onDetected: (address: string) => void;
  /** Called when the user cancels or closes the scanner. */
  onClose: () => void;
  /** Called when camera access fails so the parent can surface the reason next to paste. */
  onCameraError: (message: string) => void;
}

/**
 * Live camera QR-code scanner overlay. Mounts only after the user taps
 * "Scan QR", requests camera permission on mount, and stops every stream
 * track on success, cancel, or unmount.
 */
export function QrScannerModal({
  onDetected,
  onClose,
  onCameraError,
}: QrScannerModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const onDetectedRef = useRef(onDetected);
  const onCameraErrorRef = useRef(onCameraError);
  useEffect(() => {
    onDetectedRef.current = onDetected;
    onCameraErrorRef.current = onCameraError;
  }, [onDetected, onCameraError]);

  const [statusMessage, setStatusMessage] = useState<string>(
    "Point your camera at a Stellar public address (G…) QR code."
  );
  const [scanWarning, setScanWarning] = useState<string | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;

    const session = startQrScanSession({
      video: videoEl as unknown as VideoElementLike,
      onAddress: (address) => {
        onDetectedRef.current(address);
      },
      onStatus: (message) => {
        setScanWarning(message);
        setStatusMessage("Keep holding steady over a single G… address QR code.");
      },
      onError: (message) => {
        setCameraError(message);
        onCameraErrorRef.current(message);
      },
    });

    return () => {
      session.stop();
    };
  }, []);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="qr-scanner-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/50 p-3 backdrop-blur-xs"
    >
      <div className="w-full max-w-sm rounded-2xl border border-blush-200 bg-white p-4 shadow-lg">
        <div className="flex items-center justify-between gap-2">
          <h2 id="qr-scanner-title" className="text-base font-semibold text-ink">
            Scan destination QR
          </h2>
          <Button
            type="button"
            variant="ghost"
            onClick={onClose}
            aria-label="Close QR scanner"
            className="px-2.5 py-1 text-xs"
          >
            Cancel
          </Button>
        </div>

        <div className="mt-3 overflow-hidden rounded-xl border border-blush-200 bg-ink/95">
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            aria-label="Camera viewfinder for QR code scanning"
            className="aspect-square w-full object-cover"
          />
        </div>

        {cameraError ? (
          <div className="mt-3 space-y-2">
            <p role="alert" className="text-xs text-danger">
              {cameraError}
            </p>
            <Button
              type="button"
              variant="secondary"
              onClick={onClose}
              className="w-full"
            >
              Use paste instead
            </Button>
          </div>
        ) : (
          <div className="mt-3 space-y-1.5">
            <p role="status" className="text-xs text-dim">
              {statusMessage}
            </p>
            {scanWarning && (
              <p role="alert" className="text-xs text-danger">
                {scanWarning}
              </p>
            )}
          </div>
        )}

        <p className="mt-3 text-[11px] text-dim">
          Scanning runs locally in your browser — no images are stored or uploaded.
        </p>
      </div>
    </div>
  );
}
