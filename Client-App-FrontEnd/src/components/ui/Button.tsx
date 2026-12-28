import type { ButtonHTMLAttributes } from "react";
import Spinner from "./Spinner";

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "subtle"
  | "floating"
  | "large-rounded"
  | "ghost"
  | "danger";

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  loading?: boolean;
};

const VARIANT_STYLES: Record<ButtonVariant, string> = {
  primary:
    "rounded-[999px] bg-[#3b82f6] text-white font-medium text-[16px] px-4 py-3 hover:bg-[#2563eb] disabled:bg-fill disabled:text-label-tertiary",
  secondary:
    "rounded-[999px] bg-card text-ink border border-border font-medium text-[16px] px-4 py-3 hover:bg-fill disabled:text-label-tertiary",
  subtle:
    "rounded-[999px] bg-fill text-ink font-medium text-[16px] px-4 py-3 hover:bg-fill-secondary disabled:text-label-tertiary",
  floating:
    "rounded-[999px] bg-card text-ink uber-elev-3 font-medium text-[16px] px-4 py-3 hover:bg-fill disabled:text-label-tertiary",
  "large-rounded":
    "rounded-[16px] bg-[#3b82f6] text-white font-medium text-[18px] px-5 py-4 hover:bg-[#2563eb] disabled:bg-fill disabled:text-label-tertiary",
  ghost:
    "rounded-[999px] bg-transparent text-text-primary font-medium text-[16px] px-4 py-3 hover:bg-fill disabled:text-label-tertiary",
  danger:
    "rounded-[999px] bg-fill text-error font-medium text-[16px] px-4 py-3 hover:bg-fill-secondary disabled:text-label-tertiary",
};

export default function Button({
  variant = "primary",
  className = "",
  disabled,
  loading,
  children,
  ...props
}: Props) {
  return (
    <button
      {...props}
      disabled={disabled || loading}
      className={`w-full min-h-[48px] flex items-center justify-center gap-2 transition-colors ${VARIANT_STYLES[variant]} ${className}`}
    >
      {loading ? <Spinner /> : null}
      {children}
    </button>
  );
}
