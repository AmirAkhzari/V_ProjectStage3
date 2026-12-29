import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import {
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  MapPin,
  Moon,
  ShieldCheck,
  Sun,
  TriangleAlert,
  Truck,
  UserRound,
} from "lucide-react";
import Button from "@/components/ui/Button";
import BottomSheet from "@/components/ui/BottomSheet";
import VisitorLogo from "@/components/ui/VisitorLogo";
import { api, isMockMode } from "@/services/client";
import { demoOpenCodes } from "@/services/mockApi";
import { DEMO_PASSWORD } from "@/services/seed";
import { NetworkError } from "@/services/api";
import { useSessionStore } from "@/store/useSessionStore";
import { useUiStore } from "@/store/useUiStore";
import { toFaDigits } from "@/lib/format";
import type { LoginError } from "@/types";

const LOGIN_ERRORS: Record<LoginError, string> = {
  invalid_credentials: "شناسه یا رمز عبور درست نیست.",
  inactive: "حساب کاربری شما غیرفعال است. با مدیر شرکت پخش تماس بگیرید.",
  too_many_attempts: "تلاش‌های ناموفق زیاد بود. چند دقیقه بعد دوباره امتحان کنید.",
};

export default function LoginPage() {
  const navigate = useNavigate();
  const setSession = useSessionStore((s) => s.setSession);
  const signOutReason = useSessionStore((s) => s.signOutReason);
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(
    signOutReason === "inactive"
      ? LOGIN_ERRORS.inactive
      : signOutReason === "expired"
        ? "نشست شما به پایان رسید. دوباره وارد شوید."
        : null,
  );
  const [loading, setLoading] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);

  const signIn = async (user: string, pass: string) => {
    if (!user.trim() || !pass) {
      setError("شناسه راننده و رمز عبور را وارد کنید.");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api.login(user, pass);
      if (!res.ok) {
        setError(LOGIN_ERRORS[res.error]);
        return;
      }
      setSession(res.data);
      navigate("/", { replace: true });
    } catch (err) {
      setError(
        err instanceof NetworkError && err.kind === "offline"
          ? "اتصال اینترنت برقرار نیست."
          : "ورود ناموفق بود. دوباره تلاش کنید.",
      );
    } finally {
      setLoading(false);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void signIn(username, password);
  };

  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      <header className="sticky top-0 z-20 border-b border-[var(--border-header)] bg-[var(--surface-header)] backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-3 px-4 md:px-6">
          <VisitorLogo size="sm" suffix="راننده" />
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              aria-label={theme === "dark" ? "حالت روشن" : "حالت تیره"}
              className="flex size-10 items-center justify-center rounded-full border border-separator bg-card text-foreground transition-colors hover:bg-fill"
            >
              {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
            </button>
            {isMockMode ? (
              <>
                <button
                  type="button"
                  onClick={() => setGuideOpen(true)}
                  className="hidden h-10 items-center gap-1.5 rounded-full border border-separator bg-card px-4 text-[14px] font-semibold text-accent hover:bg-fill sm:inline-flex"
                >
                  <KeyRound className="size-4" aria-hidden />
                  راهنمای نسخه نمایشی
                </button>
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void signIn("ali.rezaei", DEMO_PASSWORD)}
                  className="inline-flex h-10 items-center rounded-full bg-cta px-4 text-[14px] font-semibold text-white transition-colors hover:bg-cta-hover"
                >
                  ورود آزمایشی
                </button>
              </>
            ) : null}
          </div>
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col justify-between gap-8 px-4 py-6 md:px-6 md:py-10">
        <div className="grid items-center gap-8 lg:grid-cols-[1.05fr_0.95fr]">
          <div>
            <h1 className="text-[36px] leading-[1.2] font-black tracking-tight text-foreground md:text-[48px]">
              تحویل عمده <span className="text-accent">دقیق‌تر</span>
            </h1>
            <p className="mt-3 max-w-xl text-[15px] leading-7 text-label-secondary md:text-[16px]">
              برنامه مسیر روزانه، مسیریابی مستقیم تا فروشگاه و ثبت امن کد تحویل مشتری در یک پنل یکپارچه.
            </p>

            <form
              onSubmit={onSubmit}
              noValidate
              className="card-elev mt-6 rounded-[24px] p-5 shadow-[var(--shadow-elev-2)] md:p-6"
            >
              <div className="mb-5 flex flex-wrap items-center gap-2">
                <span className="inline-flex h-9 items-center rounded-full bg-accent px-4 text-[13px] font-semibold text-inverse">
                  ورود راننده
                </span>
                {isMockMode ? (
                  <button
                    type="button"
                    onClick={() => setGuideOpen(true)}
                    className="inline-flex h-9 items-center gap-1.5 rounded-full border border-separator bg-fill px-3.5 text-[13px] font-semibold text-accent hover:bg-fill-secondary"
                  >
                    <KeyRound className="size-3.5" aria-hidden />
                    حساب نمایشی
                  </button>
                ) : null}
              </div>

              <label htmlFor="username" className="mb-1.5 block text-[13px] font-semibold text-foreground">
                شناسه راننده
              </label>
              <div className="relative mb-4">
                <input
                  id="username"
                  value={username}
                  onChange={(e) => {
                    setUsername(e.target.value);
                    setError(null);
                  }}
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  dir="ltr"
                  placeholder="ali.rezaei"
                  className="h-[52px] w-full rounded-[16px] border border-separator bg-fill pr-4 pl-11 text-left text-[16px] text-foreground transition-colors outline-none placeholder:text-label-tertiary focus:border-accent focus:bg-card"
                />
                <UserRound className="absolute top-1/2 left-3.5 size-5 -translate-y-1/2 text-accent" aria-hidden />
              </div>

              <label htmlFor="password" className="mb-1.5 block text-[13px] font-semibold text-foreground">
                رمز عبور
              </label>
              <div className="relative">
                <input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setError(null);
                  }}
                  autoComplete="current-password"
                  dir="ltr"
                  className="h-[52px] w-full rounded-[16px] border border-separator bg-fill pr-12 pl-11 text-left text-[16px] text-foreground transition-colors outline-none focus:border-accent focus:bg-card"
                />
                <Lock className="absolute top-1/2 left-3.5 size-5 -translate-y-1/2 text-accent" aria-hidden />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute top-1/2 right-1.5 flex size-10 -translate-y-1/2 items-center justify-center rounded-full text-label-secondary hover:bg-fill-secondary"
                  aria-label={showPassword ? "پنهان کردن رمز" : "نمایش رمز"}
                >
                  {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>

              {error ? (
                <div
                  role="alert"
                  className="mt-3 flex items-start gap-2 rounded-[14px] border border-error/20 bg-error/10 p-3 text-[13px] leading-6 text-error"
                >
                  <TriangleAlert className="mt-1 size-4 shrink-0" aria-hidden />
                  <span>{error}</span>
                </div>
              ) : null}

              <div className="mt-4 flex items-start gap-2 rounded-[14px] border border-separator bg-fill px-3.5 py-2.5 text-[12px] leading-5 text-label-secondary">
                <MapPin className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
                <span>
                  شناسه و رمز عبور را مدیر شرکت پخش برای شما ساخته است. برای بازنشانی رمز با مدیر پخش هماهنگ کنید.
                </span>
              </div>

              <div className="mt-5">
                <Button type="submit" loading={loading}>
                  {loading ? "در حال ورود…" : "ورود"}
                </Button>
              </div>

              {isMockMode ? (
                <div className="mt-3 flex items-center justify-between text-[13px]">
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => void signIn("ali.rezaei", DEMO_PASSWORD)}
                    className="font-semibold text-accent underline underline-offset-4"
                  >
                    ورود آزمایشی فوری
                  </button>
                  <button
                    type="button"
                    onClick={() => setGuideOpen(true)}
                    className="font-medium text-label-secondary hover:text-accent"
                  >
                    کدهای نسخه نمایشی
                  </button>
                </div>
              ) : null}
            </form>
          </div>

          <div className="card-elev overflow-hidden rounded-[24px]">
            <div className="flex items-center justify-center bg-surface-2 px-6 pt-8 pb-4">
              <DriverDispatchIllustration />
            </div>
            <div className="border-t border-separator bg-fill px-6 py-4 text-center">
              <div className="text-[16px] font-bold text-foreground">تأمین سریع قفسه‌های فروشگاه</div>
              <p className="mt-1 text-[13px] leading-6 text-label-secondary">
                ترتیب توقف‌ها، تماس مستقیم با مغازه و تایید تحویل بدون کاغذبازی
              </p>
            </div>
          </div>
        </div>

        <section className="rounded-[24px] bg-hero p-6 text-white shadow-[var(--shadow-elev-2)] md:p-8">
          <div className="flex flex-col items-start justify-between gap-4 md:flex-row md:items-center">
            <div>
              <div className="ltr text-[11px] font-bold tracking-widest text-white/60 uppercase">DRIVER NETWORK</div>
              <h2 className="mt-1 text-[22px] font-extrabold md:text-[26px]">
                همه توقف‌های مسیر امروز در یک پنل یکپارچه
              </h2>
              <div className="mt-3 flex flex-wrap gap-2 text-[12px] font-medium text-white/85">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-white/12 px-3 py-1">
                  <Truck className="size-3.5 text-cta" aria-hidden /> مسیر مرتب‌شده توسط مدیر پخش
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-white/12 px-3 py-1">
                  <ShieldCheck className="size-3.5 text-cta" aria-hidden /> تایید امن کد ۶ رقمی مشتری
                </span>
              </div>
            </div>
            {isMockMode ? (
              <Button
                pill
                disabled={loading}
                onClick={() => void signIn("ali.rezaei", DEMO_PASSWORD)}
                className="w-auto shrink-0 px-6"
              >
                ورود آزمایشی
              </Button>
            ) : null}
          </div>
        </section>
      </div>

      {isMockMode ? <DemoGuide open={guideOpen} onClose={() => setGuideOpen(false)} /> : null}
    </div>
  );
}

function DriverDispatchIllustration() {
  return (
    <svg viewBox="0 0 360 220" className="h-auto w-full max-w-[340px]" aria-hidden>
      <rect x="24" y="162" width="312" height="12" rx="6" fill="var(--brand-ice-pressed)" />
      <rect x="44" y="72" width="150" height="90" rx="16" fill="#172554" />
      <path d="M194 94h54c12 0 22 8 27 19l11 25v24h-92V94z" fill="#3b82f6" />
      <path d="M204 106h40c7 0 13 4 16 10l6 14h-62v-24z" fill="#eff6ff" />
      <circle cx="96" cy="166" r="22" fill="#172554" stroke="#ffffff" strokeWidth="5" />
      <circle cx="96" cy="166" r="7" fill="#eff6ff" />
      <circle cx="244" cy="166" r="22" fill="#172554" stroke="#ffffff" strokeWidth="5" />
      <circle cx="244" cy="166" r="7" fill="#eff6ff" />
      <rect x="66" y="96" width="44" height="36" rx="8" fill="#3b82f6" opacity="0.9" />
      <rect x="118" y="96" width="54" height="14" rx="7" fill="#eff6ff" opacity="0.9" />
      <rect x="118" y="118" width="38" height="10" rx="5" fill="#eff6ff" opacity="0.55" />
      <circle cx="298" cy="52" r="26" fill="#eff6ff" stroke="#dbeafe" strokeWidth="2" />
      <path
        d="M298 37c-6.5 0-12 5.2-12 11.8 0 8.2 12 20.2 12 20.2s12-12 12-20.2C310 42.2 304.5 37 298 37zm0 16a4.2 4.2 0 110-8.4 4.2 4.2 0 010 8.4z"
        fill="#1e40af"
      />
      <path d="M62 46h84" stroke="#dbeafe" strokeWidth="4" strokeLinecap="round" strokeDasharray="8 8" />
    </svg>
  );
}

/** Mock mode only: in production the customer is the only party who has the delivery code. */
function DemoGuide({ open, onClose }: { open: boolean; onClose: () => void }) {
  const codes = open ? demoOpenCodes() : [];
  return (
    <BottomSheet open={open} onClose={onClose} title="راهنمای نسخه نمایشی">
      <div className="no-scrollbar max-h-[60vh] overflow-y-auto text-[13px] leading-6">
        <div className="mb-2 font-bold text-foreground">
          حساب‌ها (رمز همه: <span className="ltr font-mono text-accent">{DEMO_PASSWORD}</span>)
        </div>
        <ul className="mb-4 space-y-1.5 text-label-secondary">
          <li className="rounded-xl border border-separator bg-fill px-3 py-2">
            <span className="ltr font-bold text-accent">ali.rezaei</span> — راننده فعال با مسیر امروز
          </li>
          <li className="rounded-xl border border-separator bg-surface-2 px-3 py-2">
            <span className="ltr font-bold text-foreground">hamid.nouri</span> — حساب غیرفعال (خطای ورود)
          </li>
        </ul>
        <div className="mb-2 font-bold text-foreground">کدهای تحویل (در واقعیت فقط مشتری دارد)</div>
        <ul className="space-y-1.5">
          {codes.map((c) => (
            <li
              key={c.orderNumber}
              className="flex items-center justify-between rounded-xl border border-separator bg-fill px-3 py-2"
            >
              <span>
                <strong className="text-foreground">{c.shop}</strong>{" "}
                <span className="ltr text-label-secondary">{c.orderNumber}</span>
              </span>
              <span className="ltr rounded-full bg-card px-2.5 py-0.5 font-extrabold tracking-widest text-accent">
                {toFaDigits(c.code)}
              </span>
            </li>
          ))}
          {codes.length === 0 ? <li className="text-label-secondary">همه کدها ثبت شده‌اند.</li> : null}
        </ul>
        <p className="mt-3 text-label-secondary">
          برای دیدن خطا، کد اشتباه وارد کنید؛ پس از ۵ تلاش ناموفق ثبت کد ۱۵ دقیقه قفل می‌شود.
        </p>
      </div>
    </BottomSheet>
  );
}
