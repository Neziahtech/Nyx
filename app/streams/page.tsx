import { StreamViewer } from "../../components/StreamViewer";

/**
 * Streams page: read-only StreamPay companion. A dedicated route (rather
 * than a receive-page section) because looking up a stream is its own task
 * with its own input, error states, and readiness checklist — and because
 * the panel must never be mistaken for a signing surface next to the
 * receive QR. See the ADR in docs/architecture.md.
 */
export default function StreamsPage() {
  return <StreamViewer />;
}
