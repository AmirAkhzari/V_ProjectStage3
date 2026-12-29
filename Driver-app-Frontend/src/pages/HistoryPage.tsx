import { useMemo, useState } from "react";
import { History } from "lucide-react";
import LargeHeader from "@/components/layout/LargeHeader";
import QueryError from "@/components/QueryError";
import StopRow from "@/components/StopRow";
import EmptyState from "@/components/ui/EmptyState";
import Skeleton from "@/components/ui/Skeleton";
import { useHistory } from "@/features/queries";
import { HISTORY_FILTERS, stopUiState } from "@/lib/deliveryStatus";
import { dayKey, dayLabel } from "@/lib/dates";
import { formatTime } from "@/lib/jalali";
import { toFaNum } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { DriverStop, HistoryFilter } from "@/types";

export default function HistoryPage() {
  const [filter, setFilter] = useState<HistoryFilter>("all");
  const { data, isLoading, error, refetch } = useHistory(filter);

  const groups = useMemo(() => {
    const map = new Map<string, DriverStop[]>();
    for (const s of data ?? []) {
      const k = dayKey(s.deliveryDate);
      map.set(k, [...(map.get(k) ?? []), s]);
    }
    return [...map.entries()];
  }, [data]);

  return (
    <div className="mx-auto w-full max-w-6xl flex-1 px-4 pt-4 pb-8 md:px-6 md:py-6">
      <LargeHeader title="تاریخچه تحویل" />
      <div className="mb-5 flex flex-wrap gap-2 pb-1">
        {HISTORY_FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => setFilter(f.id)}
            aria-pressed={filter === f.id}
            className={cn(
              "h-10 shrink-0 rounded-full px-4 text-[14px] font-semibold transition-colors",
              filter === f.id
                ? "bg-accent text-inverse"
                : "border border-separator bg-fill text-foreground hover:bg-fill-secondary",
            )}
          >
            {f.label}
          </button>
        ))}
      </div>

      {isLoading ? (
        <div className="grid gap-3 md:grid-cols-2">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-24" />
          ))}
        </div>
      ) : error ? (
        <QueryError error={error} onRetry={() => void refetch()} />
      ) : groups.length === 0 ? (
        <div className="card-elev rounded-[24px]">
          <EmptyState
            icon={<History />}
            title="موردی پیدا نشد"
            body={
              filter === "all"
                ? "تحویل‌هایی که کد آن‌ها را ثبت کنید اینجا نمایش داده می‌شوند."
                : "در این دسته تحویلی وجود ندارد."
            }
          />
        </div>
      ) : (
        <div className="space-y-6">
          {groups.map(([k, stops]) => (
            <section key={k}>
              <h2 className="mb-3 flex items-center justify-between px-1">
                <span className="text-[16px] font-extrabold text-foreground">{dayLabel(k)}</span>
                <span className="rounded-full border border-separator bg-fill px-2.5 py-0.5 text-[12px] font-semibold text-accent">
                  {toFaNum(stops.length)} مورد
                </span>
              </h2>
              <div className="grid gap-x-4 md:grid-cols-2">
                {stops.map((s) => (
                  <StopRow key={s.id} stop={s} state={stopUiState(s)} meta={historyMeta(s)} />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

function historyMeta(s: DriverStop) {
  const at = s.confirmedAt ?? s.rejectedAt ?? s.submittedAt;
  return `\u2066${s.orderNumber}\u2069، ${toFaNum(s.cartons)} کارتن${at ? `، ${formatTime(at)}` : ""}`;
}
