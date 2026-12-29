import { useState } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft, Hourglass, KeyRound, MapPin, Navigation, PackageCheck, Phone, Truck } from "lucide-react";
import LargeHeader from "@/components/layout/LargeHeader";
import NavigateSheet from "@/components/NavigateSheet";
import QueryError from "@/components/QueryError";
import StopRow from "@/components/StopRow";
import EmptyState from "@/components/ui/EmptyState";
import Skeleton from "@/components/ui/Skeleton";
import StatusPill from "@/components/ui/StatusPill";
import { useNotifications, useToday } from "@/features/queries";
import { findNextStop, stopUiState } from "@/lib/deliveryStatus";
import { formatJalali } from "@/lib/jalali";
import { toFaNum } from "@/lib/format";
import { slotLabel } from "@/lib/dates";
import { useSessionStore } from "@/store/useSessionStore";

export default function HomePage() {
  const driver = useSessionStore((s) => s.session?.driver);
  const { data, isLoading, error, refetch } = useToday();
  const { data: notifications } = useNotifications();
  const [navOpen, setNavOpen] = useState(false);

  const firstName = driver?.name.split(" ")[0] ?? "";
  const next = data ? findNextStop(data.stops) : null;
  const unread = notifications?.filter((n) => !n.readAt).slice(0, 2) ?? [];
  const preview = data?.stops.filter((s) => s.status !== "cancelled").slice(0, 5) ?? [];

  return (
    <div className="mx-auto w-full max-w-6xl flex-1 px-4 pt-4 pb-8 md:px-6 md:py-6">
      <LargeHeader
        subtitle={formatJalali(new Date(), { withWeekday: true, withYear: false })}
        title={`سلام، ${firstName}`}
      />

      {isLoading ? (
        <div className="grid gap-4 lg:grid-cols-12">
          <Skeleton className="h-64 lg:col-span-7" />
          <Skeleton className="h-64 lg:col-span-5" />
          <Skeleton className="h-40 lg:col-span-12" />
        </div>
      ) : error ? (
        <QueryError error={error} onRetry={() => void refetch()} />
      ) : !data || data.stats.total === 0 ? (
        <div className="card-elev rounded-[24px]">
          <EmptyState
            icon={<Truck />}
            title="امروز توزیعی به شما تخصیص داده نشده"
            body="وقتی مدیر شرکت پخش سفارشی به مسیر شما اضافه کند، اینجا نمایش داده می‌شود و اعلان دریافت می‌کنید."
          />
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid gap-5 lg:grid-cols-12">
            {/* Primary Hero Card: Dark Navy matching Client featured/Primary Distributor card */}
            <div className="lg:col-span-7">
              {next ? (
                <section
                  aria-label="تحویل بعدی"
                  className="flex h-full flex-col justify-between rounded-[24px] bg-hero p-5 text-white shadow-[var(--shadow-elev-2)] md:p-6"
                >
                  <div>
                    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex h-7 items-center rounded-full bg-white/14 px-3 text-[12px] font-semibold">
                          تحویل بعدی · توقف {toFaNum(next.sequence)}
                        </span>
                        <StatusPill state={stopUiState(next, next.id)} inverted />
                      </div>
                      <span className="ltr text-[13px] font-semibold text-white/70">{next.orderNumber}</span>
                    </div>

                    <h2 className="text-[24px] leading-9 font-black md:text-[28px]">{next.shop.name}</h2>

                    <div className="mt-3 flex items-start gap-2 text-[14px] leading-6 text-white/80">
                      <MapPin className="mt-1 size-4 shrink-0 text-cta" aria-hidden />
                      <span>
                        {next.shop.city}، {next.shop.address}
                      </span>
                    </div>

                    <div className="mt-3 flex flex-wrap gap-2 text-[12px] font-semibold">
                      <span className="rounded-full bg-white/12 px-3 py-1">ساعت {slotLabel(next.deliverySlot)}</span>
                      <span className="rounded-full bg-white/12 px-3 py-1">
                        {toFaNum(next.itemsCount)} قلم · {toFaNum(next.cartons)} کارتن
                      </span>
                    </div>

                    {next.orderStatus !== "shipped" ? (
                      <div className="mt-4 rounded-[14px] bg-white/10 px-3.5 py-2.5 text-[13px] leading-6 text-white/85">
                        این سفارش هنوز از انبار ارسال نشده است.
                      </div>
                    ) : null}
                  </div>

                  <div className="mt-5 space-y-2.5">
                    <div className="grid grid-cols-[1fr_auto] gap-2.5">
                      <button
                        type="button"
                        onClick={() => setNavOpen(true)}
                        className="flex h-[52px] items-center justify-center gap-2 rounded-full bg-cta px-5 text-[16px] font-bold text-white shadow-[0_4px_14px_rgb(59_130_246/0.35)] transition-colors hover:bg-cta-hover"
                      >
                        <Navigation className="size-5" aria-hidden />
                        مسیریابی
                      </button>
                      <a
                        href={`tel:${next.shop.phone}`}
                        aria-label="تماس با فروشگاه"
                        className="flex size-[52px] items-center justify-center rounded-full bg-white/14 text-white transition-colors hover:bg-white/20"
                      >
                        <Phone className="size-5" />
                      </a>
                    </div>
                    <Link
                      to={`/tasks/${next.id}`}
                      className="flex h-[50px] items-center justify-center gap-2 rounded-full bg-white/12 text-[15px] font-semibold text-white transition-colors hover:bg-white/20"
                    >
                      <KeyRound className="size-4" aria-hidden />
                      باز کردن تحویل
                    </Link>
                  </div>
                  <NavigateSheet shop={next.shop} open={navOpen} onClose={() => setNavOpen(false)} />
                </section>
              ) : (
                <section className="card-elev flex h-full items-center justify-center rounded-[24px]">
                  <EmptyState
                    className="py-10"
                    icon={data.stats.awaiting ? <Hourglass /> : <PackageCheck />}
                    title={data.stats.awaiting ? "همه کدهای تحویل ثبت شد" : "توزیع امروز تمام شد"}
                    body={
                      data.stats.awaiting
                        ? `${toFaNum(data.stats.awaiting)} تحویل در انتظار تایید مدیر است. نیازی به اقدام شما نیست.`
                        : "همه تحویل‌های امروز توسط مدیر تایید شد. خسته نباشید!"
                    }
                  />
                </section>
              )}
            </div>

            {/* Summary & Unread Alerts Column */}
            <div className="flex flex-col gap-4 lg:col-span-5">
              <section aria-label="خلاصه امروز" className="card-elev rounded-[24px] p-5">
                <div className="flex items-center justify-between">
                  <span className="text-[16px] font-bold text-foreground">توزیع امروز</span>
                  <span className="rounded-full border border-separator bg-fill px-3 py-1 text-[12px] font-semibold text-accent">
                    {toFaNum(data.stats.total)} سفارش
                  </span>
                </div>
                <Progress stats={data.stats} />
                <dl className="mt-4 grid grid-cols-3 gap-2.5 text-center">
                  <Stat label="تحویل‌شده" value={data.stats.confirmed} />
                  <Stat label="منتظر تایید" value={data.stats.awaiting} />
                  <Stat label="باقیمانده" value={data.stats.remaining} strong />
                </dl>
              </section>

              {unread.length ? (
                <section aria-label="اعلان‌های مهم" className="space-y-2.5">
                  <div className="flex items-center justify-between px-1">
                    <span className="text-[14px] font-bold text-foreground">اعلان‌های تازه</span>
                    <Link to="/notifications" className="text-[13px] font-semibold text-accent">
                      مشاهده همه
                    </Link>
                  </div>
                  {unread.map((n) => (
                    <Link
                      key={n.id}
                      to={n.deliveryId ? `/tasks/${n.deliveryId}` : "/notifications"}
                      className="card-elev flex items-start gap-3 rounded-[18px] p-3.5 transition-colors hover:border-accent/40"
                    >
                      <span className="mt-1.5 size-2.5 shrink-0 rounded-full bg-cta" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="block text-[14px] font-bold text-foreground">{n.title}</span>
                        <span className="mt-0.5 line-clamp-2 block text-[13px] leading-5 text-label-secondary">
                          {n.body}
                        </span>
                      </span>
                    </Link>
                  ))}
                </section>
              ) : null}
            </div>
          </div>

          <section aria-label="مسیر امروز">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <h2 className="text-[19px] font-extrabold text-foreground">مسیر امروز</h2>
                <span className="rounded-full border border-separator bg-fill px-2.5 py-0.5 text-[12px] font-semibold text-accent">
                  {toFaNum(preview.length)} توقف
                </span>
              </div>
              <Link
                to="/route"
                className="inline-flex h-9 items-center gap-1 rounded-full border border-separator bg-fill px-3.5 text-[13px] font-semibold text-accent transition-colors hover:bg-fill-secondary"
              >
                <span>همه توقف‌ها</span>
                <ChevronLeft className="size-4" aria-hidden />
              </Link>
            </div>
            <div>
              {preview.map((s, i) => (
                <StopRow
                  key={s.id}
                  stop={s}
                  state={stopUiState(s, next?.id)}
                  timeline
                  last={i === preview.length - 1}
                />
              ))}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

function Progress({ stats }: { stats: { total: number; confirmed: number; awaiting: number } }) {
  const pct = (n: number) => (stats.total ? (n / stats.total) * 100 : 0);
  return (
    <div
      className="mt-3.5 flex h-2.5 overflow-hidden rounded-full bg-fill"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={stats.total}
      aria-valuenow={stats.confirmed + stats.awaiting}
      aria-label="پیشرفت توزیع"
    >
      <span className="h-full bg-cta transition-all" style={{ width: `${pct(stats.confirmed)}%` }} />
      <span className="h-full bg-fill-secondary transition-all" style={{ width: `${pct(stats.awaiting)}%` }} />
    </div>
  );
}

function Stat({ label, value, strong }: { label: string; value: number; strong?: boolean }) {
  return (
    <div
      className={
        strong
          ? "rounded-[16px] bg-accent py-3 text-inverse shadow-xs"
          : "rounded-[16px] border border-separator bg-surface-2 py-3 text-foreground"
      }
    >
      <dd className="text-[24px] leading-8 font-black">{toFaNum(value)}</dd>
      <dt className={`text-[12px] font-medium ${strong ? "text-white/85" : "text-label-secondary"}`}>{label}</dt>
    </div>
  );
}
