/** Which screen of the setup flow is showing. */
export type CreateStage = "choice" | "backup" | "password" | "done";
export type CreateMode = "create" | "import";

export interface FlowStep {
  id: CreateStage;
  label: string;
}

/**
 * Steps for each entry path. Importing has no "save secret" step because
 * the user already holds the key, and its key and password share one screen.
 */
export function flowSteps(mode: CreateMode): FlowStep[] {
  return mode === "create"
    ? [
        { id: "choice", label: "Create" },
        { id: "backup", label: "Save secret" },
        { id: "password", label: "Set password" },
        { id: "done", label: "Done" },
      ]
    : [
        { id: "choice", label: "Import" },
        { id: "password", label: "Key and password" },
        { id: "done", label: "Done" },
      ];
}

/**
 * Visible step indicator (`aria-current="step"` on the active item) plus a
 * polite live region so screen-reader users hear each step change. Purely
 * presentational: derived from the page's existing state.
 */
export function CreateFlowProgress({
  mode,
  stage,
}: {
  mode: CreateMode;
  stage: CreateStage;
}) {
  const steps = flowSteps(mode);
  const current = Math.max(
    0,
    steps.findIndex((s) => s.id === stage)
  );
  return (
    <div>
      <ol aria-label="Wallet setup progress" className="flex items-center gap-2 text-xs">
        {steps.map((step, i) => {
          const state = i < current ? "complete" : i === current ? "current" : "upcoming";
          return (
            <li
              key={step.id}
              aria-current={state === "current" ? "step" : undefined}
              className={`flex items-center gap-1.5 ${
                state === "upcoming" ? "text-dim" : "text-ink"
              } ${state === "current" ? "font-semibold" : ""}`}
            >
              <span
                aria-hidden="true"
                className={`flex h-5 w-5 items-center justify-center rounded-full border text-[11px] ${
                  state === "upcoming"
                    ? "border-blush-200"
                    : "border-blush-500 bg-blush-500 text-white"
                }`}
              >
                {state === "complete" ? "✓" : i + 1}
              </span>
              <span>{step.label}</span>
              {state === "complete" && <span className="sr-only">(completed)</span>}
              {i < steps.length - 1 && (
                <span aria-hidden="true" className="mx-1 h-px w-4 bg-blush-200" />
              )}
            </li>
          );
        })}
      </ol>
      <p className="sr-only" role="status" aria-live="polite">
        {`Step ${current + 1} of ${steps.length}: ${steps[current].label}`}
      </p>
    </div>
  );
}
