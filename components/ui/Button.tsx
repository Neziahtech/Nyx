import type { ButtonHTMLAttributes, ReactNode } from "react";

/** Shared button built on the blush tokens. */
interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "danger" | "ghost";
  children: ReactNode;
}

const VARIANTS: Record<NonNullable<ButtonProps["variant"]>, string> = {
  primary:
    "bg-blush-500 text-white hover:bg-blush-600 disabled:bg-blush-200 disabled:text-dim",
  secondary: "bg-blush-100 text-blush-600 hover:bg-blush-200 disabled:opacity-50",
  danger: "bg-danger text-white hover:opacity-90 disabled:opacity-50",
  ghost: "bg-transparent text-dim hover:text-ink hover:bg-blush-100",
};

/**
 * Shared button. Keyboard focus gets the standard ring from the global
 * :focus-visible rule in app/globals.css (token --nyx-focus-ring), and
 * forced-colors mode uses the .nyx-button border rules there.
 */
export function Button({
  variant = "primary",
  className = "",
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      data-variant={variant}
      className={`nyx-button rounded-xl px-4 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed ${VARIANTS[variant]} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}
