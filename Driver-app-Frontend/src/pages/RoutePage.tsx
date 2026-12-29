import { Route as RouteIcon } from "lucide-react";
import LargeHeader from "@/components/layout/LargeHeader";
import QueryError from "@/components/QueryError";
import StopRow from "@/components/StopRow";
import EmptyState from "@/components/ui/EmptyState";
import Skeleton from "@/components/ui/Skeleton";
import { useToday } from "@/features/queries";
import { findNextStop, stopUiState } from "@/lib/deliveryStatus";
import { toFaNum } from "@/lib/format";

export default function RoutePage() {
  const { data, isLoading, error, refetch } = useToday();
  const next = data ? findNextStop(data.stops) : null;
  const active = data?.stops.filter((s) => s.status !== "cancelled") ?? [];
  const removed = data?.stops.filter((s) => s.status === "cancelled") ?? [];

  return (
    <div className="mx-auto w-full max-w-6xl flex-1 px-4 pt-4 pb-8 md:px-6 md:py-6">
      <LargeHeader
        title="مسیر امروز"
        subtitle={data ? `${toFaNum(active.length)} توقف، ترتیب را مدیر تعیین می‌کند` : undefined}
      />
      {isLoading ? (
        <div className="space-y-3">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-24" />
          ))}
        </div>
      ) : error ? (
        <QueryError error={error} onRetry={() => void refetch()} />
      ) : active.length === 0 && removed.length === 0 ? (
        <div className="card-elev rounded-[24px]">
          <EmptyState
            icon={<RouteIcon />}
            title="مسیری برای امروز ندارید"
            body="سفارش‌هایی که مدیر به شما بسپارد به ترتیب اینجا نمایش داده می‌شوند."
          />
        </div>
      ) : (
        <div className="space-y-6">
          <div>
            {active.map((s, i) => (
              <StopRow key={s.id} stop={s} state={stopUiState(s, next?.id)} timeline last={i === active.length - 1} />
            ))}
          </div>
          {removed.length ? (
            <section>
              <h2 className="mb-3 px-1 text-[14px] font-bold text-label-secondary">حذف‌شده از مسیر</h2>
              <div className="grid gap-3 md:grid-cols-2">
                {removed.map((s) => (
                  <StopRow key={s.id} stop={s} state={stopUiState(s)} />
                ))}
              </div>
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}
