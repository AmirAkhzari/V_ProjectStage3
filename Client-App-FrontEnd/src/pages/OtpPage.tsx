import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import AppShell from "@/components/layout/AppShell";
import BrandedWaitScreen from "@/components/ui/BrandedWaitScreen";
import Button from "@/components/ui/Button";
import OtpSlots from "@/components/ui/OtpSlots";
import VisitorLogo from "@/components/ui/VisitorLogo";
import { IconCheck, IconChevronRight } from "@/components/icons";
import { toAsciiDigits, toFaDigits } from "@/lib/format";
import { formatPhoneDisplay } from "@/lib/phone";
import { DEMO_OTP } from "@/types";
import { api } from "@/services/client";
import { shouldUseHttpApi } from "@/services/http";
import { useAppStore } from "@/store/useAppStore";

export default function OtpPage() {
  const navigate = useNavigate();
  const phone = (useLocation().state as { phone?: string } | null)?.phone;
  const isHttp = shouldUseHttpApi();
  const otpLength = isHttp ? 6 : DEMO_OTP.length;
  const [digits, setDigits] = useState<string[]>(() => Array(otpLength).fill(""));
  const [seconds, setSeconds] = useState(119);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const refs = useRef<(HTMLInputElement | null)[]>([]);
  const setSession = useAppStore((s) => s.setSession);
  const hydrate = useAppStore((s) => s.hydrate);

  useEffect(() => {
    if (!phone) navigate("/login", { replace: true });
    else refs.current[0]?.focus();
  }, [phone, navigate]);

  useEffect(() => {
    if (seconds <= 0) return;
    const t = setTimeout(() => setSeconds((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [seconds]);

  const filled = digits.every(Boolean);
  const code = digits.join("");

  const handleDigit = (i: number, val: string) => {
    const only = toAsciiDigits(val).replace(/\D/g, "");
    if (only.length > 1) {
      const next = Array(otpLength).fill("");
      only
        .slice(0, otpLength)
        .split("")
        .forEach((ch, idx) => {
          next[idx] = ch;
        });
      setDigits(next);
      refs.current[Math.min(only.length - 1, otpLength - 1)]?.focus();
      return;
    }
    const next = [...digits];
    next[i] = only.slice(-1);
    setDigits(next);
    if (only && i < otpLength - 1) refs.current[i + 1]?.focus();
  };

  const submit = async () => {
    if (!phone || !filled) return;
    setLoading(true);
    setError("");
    try {
      const res = await api.verifyOtp(phone, code);
      if (!res.ok) {
        setError(res.error);
        setDigits(Array(otpLength).fill(""));
        refs.current[0]?.focus();
        return;
      }
      setSession(res.data);
      await hydrate();
      const addresses = await api.getAddresses();
      navigate(addresses.length ? "/" : "/addresses", { replace: true });
    } catch {
      setError("تایید کد ناموفق بود. دوباره تلاش کنید.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <AppShell>
      {loading && <BrandedWaitScreen overlay />}
      <div
        className="flex-1 min-h-0 overflow-y-auto flex flex-col bg-page text-text-primary"
        inert={loading || undefined}
      >
        <header className="w-full bg-card border-b border-border/70">
          <div className="max-w-[1200px] mx-auto px-4 md:px-8 py-4 flex items-center justify-between">
            <VisitorLogo size="sm" />
            <button
              type="button"
              onClick={() => navigate("/login")}
              className="min-h-10 px-4 rounded-[999px] bg-fill text-text-primary text-[14px] font-medium flex items-center gap-1.5 hover:bg-[#e2e2e2]"
              aria-label="بازگشت"
            >
              <IconChevronRight size={15} />
              <span>ویرایش شماره</span>
            </button>
          </div>
        </header>

        <main className="grow shrink-0 w-full max-w-md mx-auto px-4 py-10 flex flex-col justify-center">
          <div className="uber-card-soft p-6 sm:p-8">
            <div className="inline-flex size-12 rounded-[999px] bg-ink text-inverse items-center justify-center mb-5">
              <IconCheck size={22} />
            </div>
            <h1 className="uber-display-lg text-[28px] text-text-primary mb-2">تایید شماره</h1>
            <p className="text-[15px] text-text-secondary leading-6 mb-2">
              کد تایید به{" "}
              <strong className="text-text-primary font-medium">{formatPhoneDisplay(phone ?? "")}</strong>{" "}
              ارسال شد.
            </p>
            {!isHttp && (
              <p className="text-[12px] font-mono text-text-secondary mb-6">
                کد آزمایشی: {toFaDigits(DEMO_OTP)}
              </p>
            )}

            <label className="block text-[14px] font-medium text-text-primary mb-3 mt-4">
              <span className="text-error">*</span> کد پیامک شده را وارد کنید
            </label>
            <OtpSlots
              digits={digits}
              refs={refs}
              error={Boolean(error)}
              loading={loading}
              onDigit={handleDigit}
              onBackspace={(index) => refs.current[index - 1]?.focus()}
            />

            <div className="text-center text-[13px] text-text-secondary mb-5">
              {seconds <= 0 ? (
                <button
                  type="button"
                  className="text-text-primary underline underline-offset-4 font-medium min-h-10"
                  onClick={() => {
                    setSeconds(119);
                    if (phone) void api.sendOtp(phone);
                  }}
                >
                  ارسال مجدد کد
                </button>
              ) : (
                <span>{toFaDigits(seconds)} ثانیه تا دریافت کد جدید</span>
              )}
            </div>

            {error && <p className="text-error text-center mb-4 text-sm">{error}</p>}

            <Button
              variant="primary"
              disabled={!filled || loading}
              loading={loading}
              onClick={submit}
            >
              {loading ? "در حال بررسی..." : "تایید شماره موبایل"}
            </Button>
          </div>
        </main>
      </div>
    </AppShell>
  );
}
