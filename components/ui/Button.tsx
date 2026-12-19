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

export function Button({
  variant = "primary",
  className = "",
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      className={`inline-flex min-h-[var(--nyx-control-min-height)] items-center justify-center rounded-xl px-[var(--nyx-control-pad-x)] py-[var(--nyx-control-pad-y)] text-sm font-medium transition-colors disabled:cursor-not-allowed ${VARIANTS[variant]} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}
