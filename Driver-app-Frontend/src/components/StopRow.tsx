import { Link } from "react-router-dom";
import { ChevronLeft } from "lucide-react";
import StatusPill from "@/components/ui/StatusPill";
import type { StopUiState } from "@/lib/deliveryStatus";
import { toFaNum } from "@/lib/format";
import { slotLabel } from "@/lib/dates";
import { cn } from "@/lib/utils";
import type { DriverStop } from "@/types";

/** Route/list card matching Client Order/Store card language (crisp border, subtle navy elevation). */
export default function StopRow({
  stop,
  state,
  timeline,
  last,
  meta,
}: {
  stop: DriverStop;
  state: StopUiState;
  timeline?: boolean;
  last?: boolean;
  meta?: string;
}) {
  const closed = state === "cancelled" || state === "reassigned";
  const emphasized = state === "next";
  return (
    <Link to={`/tasks/${stop.id}`} className="group flex items-stretch gap-3 text-right">
      {timeline ? (
        <div className="flex w-9 shrink-0 flex-col items-center">
          <span
            className={cn(
              "mt-4 flex size-9 items-center justify-center rounded-full border text-[15px] font-bold transition-colors",
              emphasized
                ? "border-accent bg-accent text-inverse shadow-xs"
                : state === "done"
                  ? "border-separator bg-fill text-accent"
                  : "border-separator bg-card text-foreground",
              closed && "text-label-tertiary",
            )}
          >
            {toFaNum(stop.sequence)}
          </span>
          {last ? null : <span className="my-1 w-0.5 flex-1 bg-fill-secondary" />}
        </div>
      ) : null}
      <div
        className={cn(
          "card-elev mb-3 flex min-w-0 flex-1 items-center gap-3 rounded-[20px] p-4 transition-all group-hover:border-accent/40",
          emphasized && "border-accent ring-2 ring-accent/20",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              className={cn(
                "truncate text-[16px] font-bold text-foreground",
                closed && "text-label-secondary line-through",
              )}
            >
              {stop.shop.name}
            </span>
            <StatusPill state={state} />
          </div>
          <div className="mt-1.5 truncate text-[13px] text-label-secondary">
            {meta ?? `${stop.shop.city}، ساعت ${slotLabel(stop.deliverySlot)}، ${toFaNum(stop.cartons)} کارتن`}
          </div>
        </div>
        <ChevronLeft
          className="size-5 shrink-0 text-label-tertiary transition-transform group-hover:-translate-x-0.5 group-hover:text-accent"
          aria-hidden
        />
      </div>
    </Link>
  );
}
