import { useState } from "react";
import { useNavigate } from "react-router-dom";
import BrandedWaitScreen from "@/components/ui/BrandedWaitScreen";
import VisitorLogo from "@/components/ui/VisitorLogo";
import { ContainerTextFlip, VISITOR_TAGLINE_WORDS } from "@/components/ui/container-text-flip";
import Button from "@/components/ui/Button";
import { IconMapPin, IconPhone } from "@/components/icons";
import { isValidIranMobile, normalizePhone } from "@/lib/phone";
import { api } from "@/services/client";
import { useAppStore } from "@/store/useAppStore";
import AppShell from "@/components/layout/AppShell";

export default function LoginPage() {
  const navigate = useNavigate();
  const [phone, setPhone] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [termsOpen, setTermsOpen] = useState(false);
  const setSession = useAppStore((s) => s.setSession);
  const clearCart = useAppStore((s) => s.clearCart);
  const clearCoupon = useAppStore((s) => s.clearCoupon);
  const hydrate = useAppStore((s) => s.hydrate);

  const continueLogin = async () => {
    if (!isValidIranMobile(phone)) {
      setError("شماره موبایل معتبر وارد کنید (مثال ۰۹۱۲۳۴۵۶۷۸۹)");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const res = await api.sendOtp(phone);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      navigate("/otp", { state: { phone: normalizePhone(phone) } });
    } catch {
      setError("ارسال کد ناموفق بود. دوباره تلاش کنید.");
    } finally {
      setLoading(false);
    }
  };

  const demo = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await api.loginDemo();
      setSession(res.data);
      clearCart();
      clearCoupon();
      await hydrate();
      navigate("/");
    } catch {
      setError("ورود آزمایشی ناموفق بود. دوباره تلاش کنید.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <AppShell>
      {loading && <BrandedWaitScreen overlay />}
      <div
        className="relative flex-1 min-h-0 overflow-y-auto flex flex-col bg-page text-text-primary"
        inert={loading || undefined}
      >
        {termsOpen && (
          <div
            className="fixed inset-0 z-40 bg-black/55 flex items-end md:items-center justify-center p-0 md:p-6"
            onClick={() => setTermsOpen(false)}
          >
            <div
              className="w-full max-w-md bg-card text-text-primary rounded-t-[16px] md:rounded-[16px] uber-elev-2 p-6 sheet-up"
              dir="rtl"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="uber-display-md text-[22px] text-center mb-4">قوانین و شرایط</div>
              <ul className="text-[14px] text-text-secondary leading-7 list-disc pr-4 space-y-2">
                <li>این نسخه نمایشی است و پرداخت واقعی انجام نمی‌شود.</li>
                <li>هر سبد فقط از یک شرکت پخش پر می‌شود.</li>
                <li>حداقل سفارش ۵۰۰ هزار تومان است.</li>
                <li>زمان تحویل برای ثبت سفارش الزامی است.</li>
              </ul>
              <Button variant="primary" className="mt-6" onClick={() => setTermsOpen(false)}>
                متوجه شدم
              </Button>
            </div>
          </div>
        )}

        {/* Uber nav-bar */}
        <header className="sticky top-0 z-20 bg-card border-b border-border/70">
          <div className="max-w-[1200px] mx-auto px-4 md:px-8 py-4 flex items-center justify-between gap-4">
            <div className="flex items-center gap-8">
              <VisitorLogo size="sm" />
              <nav className="hidden md:flex items-center gap-6 text-[16px] font-medium text-text-primary">
                <span>سفارش عمده</span>
                <span>شرکت‌های پخش</span>
                <span>پشتیبانی</span>
              </nav>
            </div>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => setTermsOpen(true)}
                className="hidden sm:inline-flex items-center justify-center min-h-10 px-4 rounded-[999px] bg-fill text-text-primary text-[14px] font-medium hover:bg-[#e2e2e2]"
              >
                راهنما
              </button>
              <button
                type="button"
                onClick={demo}
                disabled={loading}
                className="inline-flex items-center justify-center min-h-10 px-4 rounded-[999px] bg-[#3b82f6] text-white text-[14px] font-medium hover:bg-[#2563eb]"
              >
                ورود آزمایشی
              </button>
            </div>
          </div>
        </header>

        {/* hero-band-light */}
        <main className="grow shrink-0 w-full">
          <section className="max-w-[1200px] mx-auto px-4 md:px-8 py-8 md:py-12">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-center">
              {/* Left/Start: Headline + Uber request-form-card */}
              <div className="lg:col-span-6 space-y-6">
                <div>
                  <h1 className="uber-display-xxl text-[38px] sm:text-[52px] text-text-primary">
                    سفارش عمده{" "}
                    <ContainerTextFlip
                      className="text-[38px] sm:text-[52px] font-bold"
                      words={[...VISITOR_TAGLINE_WORDS]}
                    />
                  </h1>
                  <p className="text-[16px] text-text-secondary leading-6 mt-3 max-w-lg">
                    از شرکت‌های پخش شهر خودتان با قیمت کارتن شفاف و تحویل زمان‌بندی‌شده سفارش دهید.
                  </p>
                </div>

                {/* request-form-card */}
                <div className="bg-card rounded-[16px] uber-elev-2 p-5 max-w-[490px] border border-border/50">
                  <div className="flex items-center gap-2 mb-4">
                    <span className="px-4 py-2 rounded-[36px] bg-[#1e40af] text-white text-[14px] font-medium">
                      ورود فروشنده
                    </span>
                    <button
                      type="button"
                      onClick={demo}
                      disabled={loading}
                      className="px-4 py-2 rounded-[36px] bg-fill text-text-primary text-[14px] font-medium hover:bg-[#dbeafe]"
                    >
                      حساب نمایشی
                    </button>
                  </div>

                  <label htmlFor="login-phone" className="block text-[14px] font-medium text-text-primary mb-2">
                    شماره موبایل فروشگاه
                  </label>
                  <div className="flex items-center gap-3 rounded-[8px] bg-fill px-4 py-3 border-2 border-transparent focus-within:border-[#3b82f6] mb-3">
                    <span className="size-8 rounded-full bg-card flex items-center justify-center text-text-primary shrink-0">
                      <IconPhone />
                    </span>
                    <input
                      id="login-phone"
                      value={phone}
                      onChange={(e) => {
                        setPhone(e.target.value);
                        setError("");
                      }}
                      placeholder="09123456789"
                      inputMode="tel"
                      dir="ltr"
                      className="flex-1 bg-transparent outline-none text-[16px] text-right placeholder:text-label-tertiary"
                    />
                  </div>

                  <div className="flex items-center gap-3 rounded-[8px] bg-fill px-4 py-3 text-[14px] text-text-secondary mb-4">
                    <span className="size-8 rounded-full bg-card flex items-center justify-center text-text-primary shrink-0">
                      <IconMapPin size={16} />
                    </span>
                    <span>پوشش شرکت‌های پخش فعال در شهر شما</span>
                  </div>

                  {error && <p className="text-error text-[13px] mb-3">{error}</p>}

                  <Button
                    variant="large-rounded"
                    onClick={continueLogin}
                    loading={loading}
                    disabled={loading}
                  >
                    {loading ? "لطفا صبر کنید..." : "ادامه"}
                  </Button>

                  <div className="mt-4 flex items-center justify-between text-[13px] text-text-secondary">
                    <button
                      type="button"
                      onClick={demo}
                      disabled={loading}
                      className="font-medium text-text-primary underline underline-offset-4"
                    >
                      ورود آزمایشی فوری
                    </button>
                    <button
                      type="button"
                      onClick={() => setTermsOpen(true)}
                      className="text-text-secondary hover:text-text-primary"
                    >
                      قوانین و شرایط
                    </button>
                  </div>
                </div>
              </div>

              {/* Right/End: 4:3 Editorial Illustration Card */}
              <div className="lg:col-span-6">
                <div className="rounded-[16px] bg-fill overflow-hidden border border-border/60">
                  <div className="aspect-[4/3] w-full overflow-hidden">
                    <img
                      src="/images/banners/login-hero.jpg"
                      alt="تحویل عمده فروشگاهی ویزیتور"
                      className="w-full h-full object-cover"
                    />
                  </div>
                  <div className="p-5 text-center">
                    <div className="uber-display-sm text-[20px] text-text-primary">
                      تأمین سریع قفسه‌های فروشگاه
                    </div>
                    <p className="text-[14px] text-text-secondary mt-1.5">
                      انتخاب شرکت پخش، مقایسه قیمت کارتن و تحویل درب مغازه در بازه زمانی دلخواه
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* Polarity-Flipped Mid-Page Midnight Navy Promo Band */}
          <section className="max-w-[1200px] mx-auto px-4 md:px-8 pb-10">
            <div className="rounded-[16px] bg-[#172554] text-white p-7 sm:p-10 flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
              <div className="max-w-xl">
                <div className="text-[12px] uppercase text-[#93c5fd] mb-2">
                  WHOLESALE NETWORK
                </div>
                <h2 className="uber-display-lg text-[28px] sm:text-[32px] text-white">
                  همه شرکت‌های پخش شهر در یک پلتفرم
                </h2>
                <p className="text-[15px] text-[#bfdbfe] leading-6 mt-2">
                  موجودی لحظه‌ای، حداقل سبد شفاف و پشتیبانی اختصاصی برای فروشگاه‌ها و سوپرمارکت‌ها.
                </p>
              </div>
              <button
                type="button"
                onClick={demo}
                disabled={loading}
                className="shrink-0 rounded-[999px] bg-[#3b82f6] text-white px-6 py-3 text-[16px] font-medium hover:bg-[#2563eb] transition-colors"
              >
                ورود آزمایشی
              </button>
            </div>
          </section>
        </main>

        {/* Midnight Navy footer */}
        <footer className="bg-[#172554] text-white py-10 px-4 md:px-8">
          <div className="max-w-[1200px] mx-auto flex flex-col sm:flex-row items-start sm:items-center justify-between gap-6">
            <div>
              <VisitorLogo size="sm" tone="dark" />
              <p className="text-[12px] text-[#bfdbfe] mt-2">
                سامانه سفارش عمده فروشگاهی — نسخه پیش‌نمایش
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-6 text-[14px]">
              <button
                type="button"
                onClick={() => setTermsOpen(true)}
                className="text-white hover:text-[#bfdbfe]"
              >
                شرایط استفاده
              </button>
              <button
                type="button"
                onClick={demo}
                className="text-[#bfdbfe] hover:text-white"
              >
                دموی سریع
              </button>
            </div>
          </div>
        </footer>
      </div>
    </AppShell>
  );
}
