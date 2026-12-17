"use client";

import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { friendlyErrorMessage } from "../lib/errors";

/**
 * App-level error boundary. Shows a soft, readable recovery screen and logs
 * the redacted error message to the console (never the raw error).
 */
export default function NyxError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  console.error(friendlyErrorMessage(error));

  return (
    <Card className="mx-auto max-w-md text-center">
      <h2 className="text-lg font-semibold text-ink dark:text-ink-dark">
        Something went wrong
      </h2>
      <p className="mt-2 text-sm text-dim dark:text-dim-dark">
        Nyx hit an unexpected error on this page. Your funds are unaffected — transactions
        only happen after you confirm them on the review screen.
      </p>
      <div className="mt-4">
        <Button onClick={reset}>Try again</Button>
      </div>
    </Card>
  );
}
