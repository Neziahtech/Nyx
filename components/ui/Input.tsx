import { forwardRef, type InputHTMLAttributes } from "react";

/** Labelled text input with blush focus ring, format hints, and accessible inline error support. */
interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  error?: string;
  hint?: string;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    label,
    error,
    hint,
    className = "",
    id,
    required,
    "aria-describedby": externalDescribedBy,
    ...rest
  },
  ref
) {
  const inputId = id ?? `input-${label.replace(/\s+/g, "-").toLowerCase()}`;
  const errorId = `${inputId}-error`;
  const hintId = `${inputId}-hint`;
  const describedBy =
    [hint ? hintId : null, error ? errorId : null, externalDescribedBy ?? null]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={inputId} className="text-sm font-medium text-ink">
        {label}
        {required && (
          <span aria-hidden="true" className="ml-0.5 text-danger">
            *
          </span>
        )}
      </label>
      <input
        id={inputId}
        ref={ref}
        required={required}
        aria-required={required ? true : undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        className={`rounded-xl border bg-white px-3 py-2 text-sm text-ink outline-none transition-colors placeholder:text-dim/60 focus:ring-2 focus:ring-blush-400 ${
          error ? "border-danger" : "border-blush-200"
        } ${className}`}
        {...rest}
      />
      {hint && (
        <p id={hintId} className="break-words text-xs text-dim">
          {hint}
        </p>
      )}
      {error && (
        <p
          id={errorId}
          aria-live="polite"
          aria-atomic="true"
          className="flex items-start gap-1.5 break-words text-xs font-medium text-danger"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            fill="currentColor"
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
          >
            <path
              fillRule="evenodd"
              d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM7.25 4.75a.75.75 0 0 1 1.5 0v3.5a.75.75 0 0 1-1.5 0v-3.5ZM8 11.75a.875.875 0 1 0 0-1.75.875.875 0 0 0 0 1.75Z"
              clipRule="evenodd"
            />
          </svg>
          <span>
            <span className="sr-only">Error: </span>
            {error}
          </span>
        </p>
      )}
    </div>
  );
});
