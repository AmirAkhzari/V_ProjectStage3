import { useEffect, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { CircleCheck, CloudOff, Hourglass, Lock, ShieldCheck, TriangleAlert } from "lucide-react";
import BackHeader from "@/components/layout/BackHeader";
import QueryError from "@/components/QueryError";
import Button from "@/components/ui/Button";
import CodeSlots from "@/components/ui/CodeSlots";
import Skeleton from "@/components/ui/Skeleton";
import { useSubmitDeliveryCode, useTask, useToday } from "@/features/queries";
import { findNextStop } from "@/lib/deliveryStatus";
import { createId, toAsciiDigits, toFaNum } from "@/lib/format";
import { formatTime } from "@/lib/jalali";
import { NetworkError } from "@/services/api";
import type { DriverTask, SubmitCodeResult } from "@/types";

type Feedback =
  | { kind: "invalid"; attemptsRemaining: number | null }
  | { kind: "rate_limited"; lockedUntil: string | null }
  | { kind: "offline" }
  | { kind: "unknown" }
  | { kind: "closed"; outcome: Exclude<SubmitCodeResult["outcome"], "valid" | "invalid" | "rate_limited"> };

const CLOSED_COPY: Record<Extract<Feedback, { kind: "closed" }>["outcome"], string> = {
  already_submitted: "کد این تحویل قبلاً ثبت شده و در انتظار تایید مدیر است.",
  already_confirmed: "این تحویل قبلاً توسط مدیر تایید شده است.",
  order_cancelled: "این سفارش لغو شده است و نیازی به تحویل ندارد.",
  not_assigned: "این سفارش دیگر به شما سپرده نشده است.",
  not_dispatched: "این سفارش هنوز از انبار ارسال نشده است.",
};

export default function CodeEntryPage() {
  const { id = "" } = useParams<{ id: string }>();
  const { data: task, isLoading, error, refetch } = useTask(id);
  const [done, setDone] = useState<DriverTask | null>(null);

  if (done) return <SuccessView task={done} />;
  if (isLoading) {
    return (
      <>
        <BackHeader title="ثبت کد تحویل" />
        <div className="mx-auto w-full max-w-lg space-y-4 p-5">
          <Skeleton className="h-24" />
          <Skeleton className="h-28" />
        </div>
      </>
    );
  }
  if (error) {
    return (
      <>
        <BackHeader title="ثبت کد تحویل" />
        <div className="mx-auto w-full max-w-lg p-5">
          <QueryError error={error} onRetry={() => void refetch()} />
        </div>
      </>
    );
  }
  if (!task) return <Navigate to={`/tasks/${id}`} replace />;
  if (task.status === "awaiting_confirmation") return <SuccessView task={task} />;
  if (!task.verification.canSubmitCode && task.verification.blockedReason !== "rate_limited")
    return <Navigate to={`/tasks/${id}`} replace />;

  return <CodeForm task={task} onValid={setDone} onRecheck={() => refetch()} />;
}

function CodeForm({
  task,
  onValid,
  onRecheck,
}: {
  task: DriverTask;
  onValid: (task: DriverTask) => void;
  onRecheck: () => Promise<unknown>;
}) {
  const length = task.verification.codeLength;
  const [digits, setDigits] = useState<string[]>(() => Array(length).fill(""));
  const [feedback, setFeedback] = useState<Feedback | null>(
    task.verification.blockedReason === "rate_limited"
      ? { kind: "rate_limited", lockedUntil: task.verification.lockedUntil }
      : null,
  );
  const [shakeKey, setShakeKey] = useState(0);
  const refs = useRef<(HTMLInputElement | null)[]>([]);
  const keys = useRef(new Map<string, string>());
  const submit = useSubmitDeliveryCode(task.id);
  const [rechecking, setRechecking] = useState(false);

  const code = digits.join("");
  const complete = code.length === length;
  const locked = feedback?.kind === "rate_limited";
  const busy = submit.isPending || rechecking;

  useEffect(() => {
    if (!locked) refs.current[0]?.focus();
  }, [locked]);

  useEffect(() => {
    if (shakeKey && !busy) refs.current[0]?.focus();
  }, [shakeKey, busy]);

  const setDigit = (index: number, raw: string) => {
    const clean = toAsciiDigits(raw).replace(/\D/g, "");
    if (feedback && feedback.kind !== "rate_limited") setFeedback(null);
    setDigits((prev) => {
      const next = [...prev];
      if (clean.length > 1) {
        clean
          .slice(0, length - index)
          .split("")
          .forEach((d, i) => (next[index + i] = d));
        refs.current[Math.min(index + clean.length, length - 1)]?.focus();
      } else {
        next[index] = clean;
        if (clean && index < length - 1) refs.current[index + 1]?.focus();
      }
      return next;
    });
  };

  const onSubmit = async () => {
    if (!complete || busy || locked) return;
    // Same code -> same key, so a retry after a timeout can't create a second verification.
    const idempotencyKey = keys.current.get(code) ?? createId("vk");
    keys.current.set(code, idempotencyKey);
    try {
      const result = await submit.mutateAsync({ code, idempotencyKey });
      if (result.ok) {
        onValid(result.task);
        return;
      }
      if (result.outcome === "invalid") {
        setFeedback({ kind: "invalid", attemptsRemaining: result.attemptsRemaining });
        setDigits(Array(length).fill(""));
        setShakeKey((k) => k + 1);
      } else if (result.outcome === "rate_limited") {
        setFeedback({ kind: "rate_limited", lockedUntil: result.lockedUntil });
        setDigits(Array(length).fill(""));
      } else {
        setFeedback({ kind: "closed", outcome: result.outcome });
      }
    } catch (err) {
      setFeedback(err instanceof NetworkError && err.kind === "offline" ? { kind: "offline" } : { kind: "unknown" });
    }
  };

  const recheck = async () => {
    setRechecking(true);
    try {
      const res = (await onRecheck()) as { data?: DriverTask | null };
      if (res.data?.status === "awaiting_confirmation") onValid(res.data);
      else setFeedback(null);
    } finally {
      setRechecking(false);
    }
  };

  return (
    <>
      <BackHeader title="ثبت کد تحویل" />
      <div className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-between px-4 py-6 pb-[max(20px,env(safe-area-inset-bottom))]">
        <div className="card-elev rounded-[24px] p-5 shadow-[var(--shadow-elev-2)] md:p-6">
          <div className="text-center">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-separator bg-fill px-3 py-1 text-[12px] font-bold text-accent">
              <ShieldCheck className="size-3.5" aria-hidden />
              توقف {toFaNum(task.sequence)} · <span className="ltr">{task.orderNumber}</span>
            </span>
            <h1 className="mt-3 text-[22px] font-black text-foreground">{task.shop.name}</h1>
            <div className="mt-1 text-[14px] text-label-secondary">{toFaNum(task.cartons)} کارتن آماده تحویل</div>
          </div>

          <p className="mt-7 mb-4 text-center text-[16px] font-bold text-foreground">
            کد تحویل را از مشتری دریافت کنید.
          </p>

          <div key={shakeKey}>
            <CodeSlots
              digits={digits}
              refs={refs}
              onDigit={setDigit}
              onBackspace={(i) => {
                setDigits((prev) => {
                  const next = [...prev];
                  next[i - 1] = "";
                  return next;
                });
                refs.current[i - 1]?.focus();
              }}
              error={feedback?.kind === "invalid"}
              disabled={busy || locked}
            />
          </div>

          <div className="mt-5 min-h-20" aria-live="polite">
            {submit.isPending ? (
              <p className="text-center text-[14px] font-medium text-accent">در حال بررسی کد با سرور…</p>
            ) : feedback ? (
              <FeedbackBox feedback={feedback} taskId={task.id} onRecheck={recheck} rechecking={rechecking} />
            ) : task.verification.attemptsRemaining <= 3 ? (
              <p className="text-center text-[13px] font-semibold text-accent">
                {toFaNum(task.verification.attemptsRemaining)} تلاش دیگر باقی مانده است.
              </p>
            ) : (
              <p className="text-center text-[13px] leading-6 text-label-secondary">
                کد را بعد از تحویل کالا از فروشگاه‌دار بگیرید. درستی کد فقط توسط سرور بررسی می‌شود.
              </p>
            )}
          </div>

          <div className="mt-4">
            <Button onClick={() => void onSubmit()} disabled={!complete || locked} loading={submit.isPending}>
              {submit.isPending ? "در حال بررسی…" : "ثبت کد تحویل"}
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}

function FeedbackBox({
  feedback,
  taskId,
  onRecheck,
  rechecking,
}: {
  feedback: Feedback;
  taskId: string;
  onRecheck: () => void;
  rechecking: boolean;
}) {
  const box = "flex items-start gap-2.5 rounded-[16px] p-3.5 text-[14px] leading-6";
  switch (feedback.kind) {
    case "invalid":
      return (
        <div role="alert" className={`${box} border border-error/20 bg-error/10 text-error`}>
          <TriangleAlert className="mt-0.5 size-5 shrink-0" aria-hidden />
          <div>
            <div className="font-bold">کد تحویل صحیح نیست.</div>
            <div>
              کد را دوباره از مشتری بپرسید.
              {feedback.attemptsRemaining != null
                ? ` ${toFaNum(feedback.attemptsRemaining)} تلاش دیگر باقی مانده است.`
                : ""}
            </div>
          </div>
        </div>
      );
    case "rate_limited":
      return (
        <div role="alert" className={`${box} border border-error/20 bg-error/10 text-error`}>
          <Lock className="mt-0.5 size-5 shrink-0" aria-hidden />
          <div>
            <div className="font-bold">ثبت کد موقتاً قفل شد.</div>
            <div>
              تعداد تلاش‌های ناموفق بیش از حد مجاز بود.
              {feedback.lockedUntil ? ` از ساعت ${formatTime(feedback.lockedUntil)} دوباره تلاش کنید` : ""} یا با مدیر
              شرکت پخش تماس بگیرید.
            </div>
          </div>
        </div>
      );
    case "offline":
      return (
        <div role="alert" className={`${box} border border-separator bg-fill`}>
          <CloudOff className="mt-0.5 size-5 shrink-0 text-accent" aria-hidden />
          <div>
            <div className="font-bold text-foreground">اتصال برقرار نیست؛ کد ارسال نشد.</div>
            <div className="text-label-secondary">پس از وصل شدن اینترنت دوباره «ثبت کد تحویل» را بزنید.</div>
          </div>
        </div>
      );
    case "unknown":
      return (
        <div role="alert" className={`${box} flex-col border border-separator bg-fill`}>
          <div className="flex items-start gap-2.5">
            <CloudOff className="mt-0.5 size-5 shrink-0 text-accent" aria-hidden />
            <div>
              <div className="font-bold text-foreground">پاسخی از سرور دریافت نشد.</div>
              <div className="text-label-secondary">
                ممکن است کد ثبت شده باشد. قبل از تلاش دوباره وضعیت را بررسی کنید.
              </div>
            </div>
          </div>
          <Button size="md" variant="secondary" pill onClick={onRecheck} loading={rechecking}>
            بررسی وضعیت
          </Button>
        </div>
      );
    case "closed":
      return (
        <div role="alert" className={`${box} flex-col border border-separator bg-fill`}>
          <div className="text-foreground">{CLOSED_COPY[feedback.outcome]}</div>
          <Link to={`/tasks/${taskId}`} className="font-bold text-accent underline underline-offset-4">
            مشاهده وضعیت تحویل
          </Link>
        </div>
      );
  }
}

function SuccessView({ task }: { task: DriverTask }) {
  const navigate = useNavigate();
  const { data: today } = useToday();
  const next = today ? findNextStop(today.stops.filter((s) => s.id !== task.id)) : null;
  return (
    <div className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center px-4 py-10 pb-[max(20px,env(safe-area-inset-bottom))]">
      <div className="rounded-[24px] bg-hero p-6 text-center text-white shadow-[var(--shadow-elev-2)]">
        <span className="result-pop mx-auto flex size-20 items-center justify-center rounded-full bg-cta text-white shadow-[0_4px_14px_rgb(59_130_246/0.4)]">
          <CircleCheck className="size-10" strokeWidth={2.2} aria-hidden />
        </span>
        <h1 className="mt-5 text-[24px] font-black">کد تحویل صحیح است.</h1>
        <p className="mt-1.5 text-[16px] text-white/85">تحویل برای تأیید مدیر ثبت شد.</p>
        <div className="mt-4 inline-flex items-center gap-2 rounded-full bg-white/14 px-4 py-1.5 text-[13px] font-semibold">
          <Hourglass className="size-4 text-cta" aria-hidden /> در انتظار تایید مدیر
        </div>

        <div className="mt-6 rounded-[18px] bg-white/10 p-4 text-right text-[14px]">
          <div className="flex justify-between">
            <span className="text-white/70">فروشگاه</span>
            <span className="font-bold">{task.shop.name}</span>
          </div>
          <div className="mt-2 flex justify-between">
            <span className="text-white/70">سفارش</span>
            <span className="ltr font-bold">{task.orderNumber}</span>
          </div>
          {task.submittedAt ? (
            <div className="mt-2 flex justify-between">
              <span className="text-white/70">زمان ثبت</span>
              <span className="font-bold">{formatTime(task.submittedAt)}</span>
            </div>
          ) : null}
        </div>

        <p className="mt-4 text-[12px] leading-6 text-white/70">
          سفارش پس از تایید مدیر شرکت پخش «تحویل‌شده» می‌شود. نتیجه را در اعلان‌ها می‌بینید.
        </p>

        <div className="mt-6 space-y-2.5">
          {next ? (
            <Button onClick={() => navigate(`/tasks/${next.id}`, { replace: true })}>
              رفتن به تحویل بعدی: {next.shop.name}
            </Button>
          ) : null}
          <button
            type="button"
            onClick={() => navigate("/", { replace: true })}
            className="flex h-[50px] w-full items-center justify-center rounded-full bg-white/14 text-[15px] font-semibold text-white transition-colors hover:bg-white/20"
          >
            بازگشت به توزیع امروز
          </button>
        </div>
      </div>
    </div>
  );
}
