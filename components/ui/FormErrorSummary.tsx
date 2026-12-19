import { forwardRef } from "react";

export interface FormErrorItem {
  fieldId?: string;
  message: string;
}

interface FormErrorSummaryProps {
  title?: string;
  errors: FormErrorItem[];
  className?: string;
}

/**
 * Focusable form-level error summary with links to each invalid field.
 * Announced as an alert on submit failure without conveying errors by colour alone.
 */
export const FormErrorSummary = forwardRef<HTMLDivElement, FormErrorSummaryProps>(
  function FormErrorSummary(
    { title = "Please fix the following before continuing:", errors, className = "" },
    ref
  ) {
    if (errors.length === 0) return null;

    return (
      <div
        ref={ref}
        role="alert"
        aria-live="assertive"
        tabIndex={-1}
        className={`rounded-xl border border-danger/40 bg-danger/5 p-3 text-sm text-danger outline-none focus:ring-2 focus:ring-blush-400 ${className}`}
      >
        <p className="flex items-start gap-1.5 font-medium">
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            fill="currentColor"
            className="mt-0.5 h-4 w-4 shrink-0"
          >
            <path
              fillRule="evenodd"
              d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM7.25 4.75a.75.75 0 0 1 1.5 0v3.5a.75.75 0 0 1-1.5 0v-3.5ZM8 11.75a.875.875 0 1 0 0-1.75.875.875 0 0 0 0 1.75Z"
              clipRule="evenodd"
            />
          </svg>
          <span className="break-words">{title}</span>
        </p>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-xs">
          {errors.map((item, idx) => (
            <li key={`${item.fieldId ?? "form"}-${idx}`} className="break-words">
              {item.fieldId ? (
                <a
                  href={`#${item.fieldId}`}
                  onClick={(e) => {
                    e.preventDefault();
                    const el = document.getElementById(item.fieldId!);
                    if (el instanceof HTMLElement) {
                      el.focus();
                    }
                  }}
                  className="underline decoration-danger/70 underline-offset-2 hover:decoration-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blush-400"
                >
                  {item.message}
                </a>
              ) : (
                <span>{item.message}</span>
              )}
            </li>
          ))}
        </ul>
      </div>
    );
  }
);
