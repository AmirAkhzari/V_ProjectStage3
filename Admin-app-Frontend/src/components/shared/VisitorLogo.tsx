import { cn } from "@/lib/utils";

export default function VisitorLogo({
  size = "lg",
  suffix,
  className,
}: {
  size?: "sm" | "lg";
  suffix?: string;
  className?: string;
}) {
  const lg = size === "lg";
  return (
    <div className={cn("inline-flex items-center", lg ? "gap-2.5" : "gap-2", className)}>
      <span className={cn("font-black tracking-tight text-royal", lg ? "text-[34px]" : "text-[20px]")}>ویزیتور</span>
      {suffix ? (
        <span
          className={cn(
            "rounded-full border border-border bg-fill font-bold text-royal",
            lg ? "px-3 py-1 text-[13px]" : "px-2.5 py-0.5 text-[11px]",
          )}
        >
          {suffix}
        </span>
      ) : null}
    </div>
  );
}
