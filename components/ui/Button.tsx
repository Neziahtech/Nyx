import type { ButtonHTMLAttributes, ReactNode } from "react";

/** Shared button built on the blush tokens. */
interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "danger" | "ghost";
  children: ReactNode;
}

const VARIANTS: Record<NonNullable<ButtonProps["variant"]>, string> = {
  primary:
    "bg-blush-500 text-white hover:bg-blush-600 disabled:bg-blush-200 disabled:text-dim dark:bg-blush-600 dark:hover:bg-blush-700 dark:disabled:bg-blush-800 dark:disabled:text-dim-dark",
  secondary:
    "bg-blush-100 text-blush-600 hover:bg-blush-200 disabled:opacity-50 dark:bg-blush-800 dark:text-blush-300 dark:hover:bg-blush-700/40",
  danger: "bg-danger text-white hover:opacity-90 disabled:opacity-50",
  ghost:
    "bg-transparent text-dim hover:text-ink hover:bg-blush-100 dark:text-dim-dark dark:hover:text-ink-dark dark:hover:bg-blush-800",
};

export function Button({
  variant = "primary",
  className = "",
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      className={`rounded-xl px-4 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed ${VARIANTS[variant]} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}
