import type { ButtonHTMLAttributes } from "react";
import { cn } from "@/lib/utils";
import Spinner from "./Spinner";

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "navy" | "secondary" | "ghost" | "danger";
  size?: "lg" | "md";
  pill?: boolean;
  loading?: boolean;
};

const VARIANTS = {
  primary:
    "bg-cta text-white shadow-[0_4px_14px_rgb(59_130_246/0.28)] hover:bg-cta-hover disabled:bg-fill disabled:text-label-tertiary disabled:shadow-none",
  navy: "bg-navy text-white hover:bg-navy-elevated disabled:bg-fill disabled:text-label-tertiary",
  secondary: "border border-separator bg-fill text-accent hover:bg-fill-secondary disabled:text-label-tertiary",
  ghost: "bg-transparent text-accent hover:bg-fill disabled:text-label-tertiary",
  danger: "border border-error/20 bg-error/10 text-error hover:bg-error/15 disabled:text-label-tertiary",
};

const SIZES = {
  lg: "h-[54px] min-h-[54px] text-[17px]",
  md: "h-11 min-h-11 text-[14px]",
};

export default function Button({
  variant = "primary",
  size = "lg",
  pill = false,
  className,
  disabled,
  loading,
  children,
  type = "button",
  ...props
}: Props) {
  return (
    <button
      {...props}
      type={type}
      disabled={disabled || loading}
      className={cn(
        "flex w-full items-center justify-center gap-2 px-5 font-semibold transition-colors [&_svg]:size-5 [&_svg]:shrink-0",
        pill ? "rounded-full" : size === "lg" ? "rounded-[16px]" : "rounded-full",
        VARIANTS[variant],
        SIZES[size],
        className,
      )}
    >
      {loading ? <Spinner /> : null}
      {children}
    </button>
  );
}
