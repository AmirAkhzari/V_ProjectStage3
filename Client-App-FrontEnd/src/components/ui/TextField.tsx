import type { InputHTMLAttributes } from "react";

type Props = InputHTMLAttributes<HTMLInputElement> & {
  tone?: "soft" | "softer";
};

export default function TextField({ className = "", tone = "soft", ...props }: Props) {
  const bg = tone === "softer" ? "bg-surface-gray" : "bg-fill";
  return (
    <input
      {...props}
      className={`w-full min-h-[48px] rounded-[8px] border-2 border-transparent ${bg} px-4 py-3 text-[16px] font-normal text-text-primary outline-none placeholder:text-label-tertiary focus:border-[#3b82f6] transition-colors ${className}`}
    />
  );
}
