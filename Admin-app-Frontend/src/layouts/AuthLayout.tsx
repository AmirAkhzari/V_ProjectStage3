import { BarChart3, ShieldCheck, Truck } from "lucide-react";
import { Outlet } from "react-router-dom";
import ThemeToggle from "@/components/shared/ThemeToggle";
import VisitorLogo from "@/components/shared/VisitorLogo";

export default function AuthLayout() {
  return (
    <div className="flex min-h-screen flex-col bg-page">
      <header className="sticky top-0 z-20 border-b border-[var(--border-header)] bg-[var(--surface-header)] backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 md:px-6">
          <VisitorLogo size="sm" suffix="پنل مدیریت" />
          <ThemeToggle />
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-6xl flex-1 items-center px-4 py-8 md:px-6">
        <div className="grid w-full items-center gap-8 lg:grid-cols-[0.95fr_1.05fr]">
          <div className="mx-auto w-full max-w-[440px] rounded-[24px] border border-border bg-card p-6 shadow-[var(--shadow-elev-2)] md:p-7">
            <Outlet />
          </div>

          <section className="hidden flex-col justify-between overflow-hidden rounded-[24px] bg-hero p-8 text-white shadow-[var(--shadow-elev-2)] lg:flex">
            <div>
              <span className="ltr inline-flex rounded-full bg-white/12 px-3 py-1 text-[11px] font-bold tracking-widest text-white/80 uppercase">
                ADMIN OPERATIONS
              </span>
              <h2 className="mt-4 text-[30px] leading-[1.3] font-black">
                کنترل یکپارچه سفارش‌ها، ناوگان و شرکت‌های پخش
              </h2>
              <p className="mt-2.5 text-[14px] leading-7 text-white/75">
                رصد لحظه‌ای فروش، تایید کدهای تحویل رانندگان، مدیریت قیمت‌گذاری و تسویه کیف‌پول فروشگاه‌ها در یک داشبورد
                دقیق.
              </p>
            </div>

            <div className="my-7 rounded-[20px] border border-white/12 bg-white/8 p-5">
              <AdminShowcaseIllustration />
            </div>

            <div className="flex flex-wrap gap-2 text-[12px] font-medium text-white/85">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-white/12 px-3 py-1.5">
                <BarChart3 className="size-3.5 text-cta" aria-hidden /> پایش فروش و موجودی
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-white/12 px-3 py-1.5">
                <Truck className="size-3.5 text-cta" aria-hidden /> تایید تحویل ناوگان
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-white/12 px-3 py-1.5">
                <ShieldCheck className="size-3.5 text-cta" aria-hidden /> کنترل دسترسی سطحی
              </span>
            </div>
          </section>
        </div>
      </main>

      <footer className="pb-6 text-center text-[12px] text-label-tertiary">
        نسخه نمایشی · داده‌ها فقط در این مرورگر ذخیره می‌شوند
      </footer>
    </div>
  );
}

function AdminShowcaseIllustration() {
  return (
    <svg viewBox="0 0 380 150" className="h-auto w-full" aria-hidden>
      <rect x="8" y="10" width="110" height="52" rx="12" fill="rgb(255 255 255 / 0.10)" />
      <rect x="20" y="22" width="44" height="8" rx="4" fill="rgb(255 255 255 / 0.45)" />
      <rect x="20" y="38" width="76" height="12" rx="6" fill="#3b82f6" />

      <rect x="132" y="10" width="110" height="52" rx="12" fill="rgb(255 255 255 / 0.10)" />
      <rect x="144" y="22" width="48" height="8" rx="4" fill="rgb(255 255 255 / 0.45)" />
      <rect x="144" y="38" width="64" height="12" rx="6" fill="#93c5fd" />

      <rect x="256" y="10" width="116" height="52" rx="12" fill="rgb(255 255 255 / 0.10)" />
      <rect x="268" y="22" width="52" height="8" rx="4" fill="rgb(255 255 255 / 0.45)" />
      <rect x="268" y="38" width="84" height="12" rx="6" fill="#ffffff" fillOpacity="0.85" />

      <rect x="8" y="74" width="364" height="68" rx="14" fill="rgb(255 255 255 / 0.08)" />
      <path
        d="M24 128 C72 118, 102 92, 148 102 C196 112, 232 82, 286 90 C320 96, 342 82, 358 86"
        fill="none"
        stroke="#3b82f6"
        strokeWidth="4"
        strokeLinecap="round"
      />
      <circle cx="148" cy="102" r="5" fill="#ffffff" />
      <circle cx="286" cy="90" r="5" fill="#93c5fd" />
      <circle cx="358" cy="86" r="6" fill="#3b82f6" stroke="#ffffff" strokeWidth="2" />
    </svg>
  );
}
