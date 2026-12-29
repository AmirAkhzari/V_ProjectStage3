import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  Ban,
  Check,
  Clock,
  Hourglass,
  Info,
  KeyRound,
  Lock,
  MapPin,
  Navigation,
  Phone,
  RefreshCw,
  SearchX,
  TriangleAlert,
  UserX,
} from "lucide-react";
import BackHeader from "@/components/layout/BackHeader";
import NavigateSheet from "@/components/NavigateSheet";
import QueryError from "@/components/QueryError";
import Button from "@/components/ui/Button";
import EmptyState from "@/components/ui/EmptyState";
import Skeleton from "@/components/ui/Skeleton";
import StatusPill from "@/components/ui/StatusPill";
import { useTask } from "@/features/queries";
import { BLOCKED_REASON_COPY, stopUiState, type StopUiState } from "@/lib/deliveryStatus";
import { formatJalaliDateTime, formatTime } from "@/lib/jalali";
import { toFaNum } from "@/lib/format";
import { dayLabel, slotLabel } from "@/lib/dates";
import { formatPhoneDisplay } from "@/lib/phone";
import { useSessionStore } from "@/store/useSessionStore";
import type { DriverTask } from "@/types";

export default function TaskPage() {
  const { id } = useParams<{ id: string }>();
  const { data: task, isLoading, error, refetch, isRefetching } = useTask(id);
  const [navOpen, setNavOpen] = useState(false);
  const changed = useStatusChanged(task);

  if (isLoading) {
    return (
      <>
        <BackHeader title="جزئیات تحویل" />
        <div className="mx-auto w-full max-w-5xl space-y-4 p-4 md:p-6">
          <Skeleton className="h-44" />
          <Skeleton className="h-28" />
          <Skeleton className="h-52" />
        </div>
      </>
    );
  }
  if (error) {
    return (
      <>
        <BackHeader title="جزئیات تحویل" />
        <div className="mx-auto w-full max-w-3xl p-4 md:p-6">
          <QueryError error={error} onRetry={() => void refetch()} />
        </div>
      </>
    );
  }
  if (!task) {
    return (
      <>
        <BackHeader title="جزئیات تحویل" />
        <div className="mx-auto w-full max-w-xl p-4 md:p-8">
          <div className="card-elev rounded-[24px]">
            <EmptyState
              icon={<SearchX />}
              title="این تحویل پیدا نشد"
              body="ممکن است این سفارش به راننده دیگری سپرده شده یا از مسیر شما حذف شده باشد."
              action={
                <Link
                  to="/route"
                  className="flex h-11 items-center justify-center rounded-full bg-cta px-5 font-semibold text-white"
                >
                  بازگشت به مسیر
                </Link>
              }
            />
          </div>
        </div>
      </>
    );
  }

  const state = stopUiState(task);
  const isToday = dayLabel(task.deliveryDate) === "امروز";
  const open = task.status === "assigned";

  return (
    <>
      <BackHeader
        title={`توقف ${toFaNum(task.sequence)}`}
        trailing={
          <button
            type="button"
            onClick={() => void refetch()}
            className="flex size-10 items-center justify-center rounded-full border border-separator bg-card text-accent transition-colors hover:bg-fill"
            aria-label="به‌روزرسانی"
          >
            <RefreshCw className={`size-4 ${isRefetching ? "animate-spin" : ""}`} />
          </button>
        }
      />

      <div className="flex-1">
        {changed ? (
          <div
            role="status"
            className="fade-in flex items-center justify-center gap-2 bg-hero px-4 py-2.5 text-[14px] text-white"
          >
            <Info className="size-4 shrink-0 text-cta" aria-hidden />
            وضعیت این تحویل همین الان تغییر کرد.
          </div>
        ) : null}

        <div className="mx-auto max-w-5xl px-4 py-5 pb-28 md:px-6 md:py-6 md:pb-10">
          {!isToday ? (
            <div className="mb-4 flex items-center gap-2 rounded-[16px] border border-separator bg-fill px-4 py-3 text-[13px] font-medium text-label-secondary">
              <Clock className="size-4 shrink-0 text-accent" aria-hidden />
              این تحویل مربوط به {dayLabel(task.deliveryDate)} است و فقط برای مشاهده باز شده.
            </div>
          ) : null}

          <div className="grid gap-5 lg:grid-cols-[1.1fr_0.9fr]">
            <div className="space-y-4">
              <section className="rounded-[24px] bg-hero p-5 text-white shadow-[var(--shadow-elev-2)] md:p-6">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <span className="ltr text-[12px] font-semibold text-white/65">{task.orderNumber}</span>
                    <h1 className="mt-1 text-[24px] leading-8 font-black">{task.shop.name}</h1>
                  </div>
                  <StatusPill state={state} inverted />
                </div>

                <div className="mt-4 flex items-start gap-2 text-[14px] leading-7 text-white/85">
                  <MapPin className="mt-1.5 size-4 shrink-0 text-cta" aria-hidden />
                  <span>
                    {task.shop.city}، {task.shop.address}
                  </span>
                </div>
                <div className="mt-2 inline-flex rounded-full bg-white/12 px-3 py-1 text-[12px] font-semibold">
                  {dayLabel(task.deliveryDate)}، ساعت {slotLabel(task.deliverySlot)}
                </div>

                {open ? (
                  <div className="mt-5 grid grid-cols-2 gap-2.5">
                    <Button pill onClick={() => setNavOpen(true)}>
                      <Navigation /> مسیریابی
                    </Button>
                    <a
                      href={`tel:${task.shop.phone}`}
                      className="flex h-[54px] items-center justify-center gap-2 rounded-full bg-white/14 px-4 text-[16px] font-semibold text-white transition-colors hover:bg-white/20"
                    >
                      <Phone className="size-5" /> تماس
                    </a>
                  </div>
                ) : null}
                <NavigateSheet shop={task.shop} open={navOpen} onClose={() => setNavOpen(false)} />
              </section>

              {task.instructions && open ? (
                <section className="flex gap-3 rounded-[20px] border border-separator bg-fill p-4">
                  <Info className="mt-0.5 size-5 shrink-0 text-accent" aria-hidden />
                  <div>
                    <div className="text-[14px] font-bold text-foreground">توضیحات تحویل</div>
                    <p className="mt-0.5 text-[14px] leading-6 text-label-secondary">{task.instructions}</p>
                  </div>
                </section>
              ) : null}

              <VerificationPanel task={task} state={state} />
            </div>

            <div className="space-y-4">
              <section className="card-elev rounded-[24px] p-5">
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="text-[16px] font-extrabold text-foreground">خلاصه سفارش</h2>
                  <span className="ltr rounded-full border border-separator bg-fill px-2.5 py-0.5 text-[12px] font-semibold text-accent">
                    {task.orderNumber}
                  </span>
                </div>
                <ul className="divide-y divide-separator">
                  {task.items.map((item) => (
                    <li key={item.id} className="flex items-center justify-between gap-3 py-3 text-[14px]">
                      <span className="min-w-0 flex-1 leading-6 text-foreground">{item.name}</span>
                      <span className="shrink-0 rounded-full bg-fill px-2.5 py-0.5 text-[13px] font-bold text-accent">
                        {toFaNum(item.qty)} کارتن
                      </span>
                    </li>
                  ))}
                </ul>
                <div className="mt-2 flex justify-between border-t border-separator pt-3.5 text-[15px] font-extrabold text-foreground">
                  <span>جمع</span>
                  <span>
                    {toFaNum(task.itemsCount)} قلم، {toFaNum(task.cartons)} کارتن
                  </span>
                </div>
              </section>

              <section className="card-elev rounded-[20px] p-4 text-[14px]">
                <div className="flex items-center justify-between">
                  <span className="text-label-secondary">تلفن فروشگاه</span>
                  <a href={`tel:${task.shop.phone}`} className="ltr font-bold text-accent">
                    {formatPhoneDisplay(task.shop.phone)}
                  </a>
                </div>
              </section>

              {task.verification.canSubmitCode ? (
                <div className="hidden rounded-[24px] border border-separator bg-fill p-4 md:block">
                  <p className="mb-3 text-center text-[13px] font-medium text-label-secondary">
                    کد تحویل را از مشتری دریافت کنید.
                  </p>
                  <Link
                    to={`/tasks/${task.id}/code`}
                    className="flex h-[54px] items-center justify-center gap-2 rounded-full bg-cta text-[16px] font-bold text-white shadow-[0_4px_14px_rgb(59_130_246/0.28)] transition-colors hover:bg-cta-hover"
                  >
                    <KeyRound className="size-5" aria-hidden /> ثبت کد تحویل
                  </Link>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {task.verification.canSubmitCode ? (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-separator bg-[var(--surface-tab)] px-4 pt-3 pb-[max(14px,env(safe-area-inset-bottom))] backdrop-blur-xl md:hidden">
          <p className="mb-2 text-center text-[12px] font-medium text-label-secondary">
            کد تحویل را از مشتری دریافت کنید.
          </p>
          <Link
            to={`/tasks/${task.id}/code`}
            className="flex h-[54px] items-center justify-center gap-2 rounded-full bg-cta text-[16px] font-bold text-white shadow-[0_4px_14px_rgb(59_130_246/0.28)]"
          >
            <KeyRound className="size-5" aria-hidden /> ثبت کد تحویل
          </Link>
        </div>
      ) : null}
    </>
  );
}

function VerificationPanel({ task, state }: { task: DriverTask; state: StopUiState }) {
  const distributorPhone = useSessionStore((s) => s.session?.driver.distributorPhone);
  const reason = task.verification.blockedReason;
  if (!reason) return null;

  const copy = BLOCKED_REASON_COPY[reason];
  const icon =
    reason === "awaiting_confirmation" ? (
      <Hourglass />
    ) : reason === "confirmed" ? (
      <Check />
    ) : reason === "rejected" ? (
      <TriangleAlert />
    ) : reason === "rate_limited" ? (
      <Lock />
    ) : reason === "not_dispatched" ? (
      <Clock />
    ) : state === "reassigned" ? (
      <UserX />
    ) : (
      <Ban />
    );

  const title =
    reason === "cancelled"
      ? state === "reassigned"
        ? "این سفارش از مسیر شما حذف شد"
        : "این سفارش لغو شد"
      : copy.title;
  const danger = reason === "rejected" || reason === "rate_limited";
  const awaiting = reason === "awaiting_confirmation";

  return (
    <section
      aria-label="وضعیت تحویل"
      className={
        awaiting
          ? "rounded-[24px] bg-accent p-5 text-inverse shadow-[var(--shadow-elev-1)]"
          : danger
            ? "rounded-[24px] border border-error/25 bg-error/8 p-5"
            : "card-elev rounded-[24px] p-5"
      }
    >
      <div className="flex items-start gap-3">
        <span
          className={`flex size-10 shrink-0 items-center justify-center rounded-full [&_svg]:size-5 ${
            awaiting ? "bg-white/15 text-white" : danger ? "bg-error/15 text-error" : "bg-fill text-accent"
          }`}
        >
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[16px] font-bold">{title}</div>
          <p className={`mt-1 text-[14px] leading-6 ${awaiting ? "text-white/85" : "text-label-secondary"}`}>
            {reason === "cancelled" && state === "reassigned"
              ? "این سفارش به راننده دیگری سپرده شد. نیازی به تحویل آن نیست."
              : reason === "rate_limited" && task.verification.lockedUntil
                ? `تعداد تلاش‌های ناموفق بیش از حد مجاز بود. از ساعت ${formatTime(task.verification.lockedUntil)} می‌توانید دوباره تلاش کنید.`
                : copy.body}
          </p>
          {task.rejectionReason && reason === "rejected" ? (
            <p className="mt-2.5 rounded-[14px] border border-error/20 bg-card p-3 text-[14px] leading-6 text-foreground">
              <span className="font-bold">دلیل: </span>
              {task.rejectionReason}
            </p>
          ) : null}
          <dl className="mt-2.5 space-y-0.5 text-[13px] opacity-85">
            {task.submittedAt ? (
              <div className="flex gap-1">
                <dt>ثبت کد:</dt>
                <dd>{formatJalaliDateTime(task.submittedAt)}</dd>
              </div>
            ) : null}
            {task.confirmedAt ? (
              <div className="flex gap-1">
                <dt>تایید مدیر:</dt>
                <dd>{formatJalaliDateTime(task.confirmedAt)}</dd>
              </div>
            ) : null}
            {task.rejectedAt ? (
              <div className="flex gap-1">
                <dt>رد مدیر:</dt>
                <dd>{formatJalaliDateTime(task.rejectedAt)}</dd>
              </div>
            ) : null}
          </dl>
          {danger && distributorPhone ? (
            <a
              href={`tel:${distributorPhone}`}
              className="mt-3 flex h-11 items-center justify-center gap-2 rounded-full border border-separator bg-card text-[14px] font-semibold text-accent"
            >
              <Phone className="size-4" /> تماس با شرکت پخش
            </a>
          ) : null}
        </div>
      </div>
    </section>
  );
}

/** True for a few seconds after a poll delivers a different status than the one on screen. */
function useStatusChanged(task: DriverTask | null | undefined) {
  const prev = useRef<string | null>(null);
  const [changed, setChanged] = useState(false);
  const signature = task ? `${task.id}:${task.status}:${task.orderStatus}` : null;
  useEffect(() => {
    if (!signature) return;
    const [id] = signature.split(":");
    if (prev.current && prev.current.startsWith(`${id}:`) && prev.current !== signature) {
      setChanged(true);
      const t = setTimeout(() => setChanged(false), 6000);
      prev.current = signature;
      return () => clearTimeout(t);
    }
    prev.current = signature;
  }, [signature]);
  return changed;
}
