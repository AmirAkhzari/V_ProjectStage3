import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { formatPercent } from "@/lib/format";
import { cn } from "@/lib/utils";

export default function StatCard({
  label,
  value,
  hint,
  delta,
  icon,
  loading,
  featured,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  delta?: number | null;
  icon?: ReactNode;
  loading?: boolean;
  featured?: boolean;
}) {
  return (
    <Card
      className={cn(
        "p-5 transition-colors",
        featured && "border-transparent bg-hero text-white shadow-[var(--shadow-elev-2)]",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <span className={cn("text-[12px] font-semibold", featured ? "text-white/75" : "text-label-secondary")}>
          {label}
        </span>
        {icon ? (
          <span
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded-xl [&_svg]:size-4",
              featured ? "bg-white/12 text-cta" : "border border-border bg-fill text-royal",
            )}
          >
            {icon}
          </span>
        ) : null}
      </div>
      {loading ? (
        <Skeleton className={cn("mt-3 h-8 w-32", featured && "bg-white/15")} />
      ) : (
        <div
          className={cn(
            "mt-2 text-[26px] leading-9 font-black tabular-nums",
            featured && "[&_.text-label-secondary]:text-white/75",
          )}
        >
          {value}
        </div>
      )}
      <div
        className={cn(
          "mt-1.5 flex items-center gap-1.5 text-[12px]",
          featured ? "text-white/75" : "text-label-secondary",
          loading && "invisible",
        )}
      >
        {delta != null && Number.isFinite(delta) ? (
          <span
            className={cn(
              "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-bold",
              featured ? "bg-white/14 text-white" : "bg-fill text-royal",
            )}
          >
            {delta >= 0 ? "▲" : "▼"} {formatPercent(Math.abs(delta))}
          </span>
        ) : null}
        {hint ? <span>{hint}</span> : null}
      </div>
    </Card>
  );
}
