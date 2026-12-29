import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Phone, ShieldCheck, Truck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { api } from "@/services/client";
import { useSessionStore } from "@/store/useSessionStore";
import { isValidIranMobile, normalizePhone } from "@/lib/phone";
import { paths } from "@/routes/paths";
import { DEMO_SUPER_ADMIN_PHONE } from "@/services/seed/staff";
import { toFaDigits } from "@/lib/format";

export default function LoginPage() {
  const navigate = useNavigate();
  const setSession = useSessionStore((s) => s.setSession);
  const [phone, setPhone] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState<null | "otp" | "super_admin" | "distributor_admin">(null);

  const sendOtp = async () => {
    if (!isValidIranMobile(phone)) {
      setError("شماره موبایل معتبر وارد کنید (مثال ۰۹۱۲۳۴۵۶۷۸۹)");
      return;
    }
    setLoading("otp");
    try {
      const res = await api.sendOtp(phone);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      navigate(paths.otp, { state: { phone: normalizePhone(phone) } });
    } catch {
      setError("ارسال کد تایید ناموفق بود. دوباره تلاش کنید.");
    } finally {
      setLoading(null);
    }
  };

  const demo = async (role: "super_admin" | "distributor_admin") => {
    setLoading(role);
    setError("");
    try {
      const res = await api.loginDemo(role);
      setSession(res.data);
      navigate(paths.dashboard);
    } catch {
      setError("ورود آزمایشی در این حالت فعال نیست.");
    } finally {
      setLoading(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex h-8 items-center rounded-full bg-royal px-3.5 text-[12px] font-semibold text-white">
          ورود با موبایل
        </span>
        <span className="inline-flex h-8 items-center rounded-full border border-border bg-fill px-3.5 text-[12px] font-semibold text-royal">
          دسترسی سازمانی
        </span>
      </div>

      <div>
        <h1 className="text-[24px] font-black tracking-tight text-foreground">ورود به پنل مدیریت</h1>
        <p className="mt-1 text-[13px] leading-6 text-label-secondary">
          شماره موبایل مدیریتی خود را وارد کنید تا کد تایید ارسال شود.
        </p>
      </div>

      <form
        className="flex flex-col gap-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          void sendOtp();
        }}
      >
        <Label htmlFor="phone" className="text-[13px] font-semibold">
          شماره موبایل
        </Label>
        <div className="relative">
          <Input
            id="phone"
            value={phone}
            onChange={(e) => {
              setPhone(e.target.value);
              setError("");
            }}
            placeholder={toFaDigits("09123456789")}
            inputMode="tel"
            dir="ltr"
            autoComplete="tel"
            className="h-[52px] rounded-[16px] pr-4 pl-10 text-right text-[15px]"
          />
          <Phone className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-royal" />
        </div>
        {error ? (
          <p className="text-[12px] font-medium text-destructive">{error}</p>
        ) : (
          <p className="text-[12px] text-label-secondary">شماره نمایشی: {toFaDigits(DEMO_SUPER_ADMIN_PHONE)}</p>
        )}
        <Button type="submit" size="lg" className="mt-2" loading={loading === "otp"} disabled={loading !== null}>
          ادامه
        </Button>
      </form>

      <div className="flex items-center gap-3 text-[11px] font-semibold text-label-tertiary">
        <Separator className="flex-1" />
        ورود آزمایشی
        <Separator className="flex-1" />
      </div>

      <div className="grid gap-2.5">
        <Button
          variant="secondary"
          size="lg"
          onClick={() => demo("super_admin")}
          loading={loading === "super_admin"}
          disabled={loading !== null}
        >
          <ShieldCheck /> مدیر پلتفرم
        </Button>
        <Button
          variant="secondary"
          size="lg"
          onClick={() => demo("distributor_admin")}
          loading={loading === "distributor_admin"}
          disabled={loading !== null}
        >
          <Truck /> مدیر شرکت پخش (توزیع و پخش البرز)
        </Button>
      </div>
    </div>
  );
}
