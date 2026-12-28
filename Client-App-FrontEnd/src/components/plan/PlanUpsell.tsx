import { useNavigate } from "react-router-dom";
import { toFaNum } from "@/lib/format";
import { useAppStore } from "@/store/useAppStore";

const BENEFITS = [
  "مشاهده همه شرکت‌های پخش شهر",
  "مقایسه قیمت بین شرکت‌ها",
  "سفارش از هر شرکت پوشش‌دهنده شهر",
  "تغییر شرکت پخش بدون محدودیت",
];

export function PlanBenefits({ compact = false }: { compact?: boolean }) {
  return (
    <ul className={`text-right ${compact ? "space-y-2 text-[13px]" : "space-y-3 text-[15px]"}`}>
      {BENEFITS.map((item) => (
        <li key={item} className="flex items-start gap-2.5">
          <span className="mt-2 size-2 rounded-full bg-current shrink-0 opacity-80" aria-hidden />
          <span className="leading-6">{item}</span>
        </li>
      ))}
    </ul>
  );
}

export default function PlanUpsell() {
  const navigate = useNavigate();
  const open = useAppStore((s) => s.upsellOpen);
  const close = useAppStore((s) => s.closePlanUpsell);
  const price = useAppStore((s) => s.proMonthlyPrice);
  const plan = useAppStore((s) => s.plan);

  if (!open || plan === "pro") return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-end md:items-center justify-center p-0 md:p-6"
      onClick={close}
    >
      <div
        className="w-full max-w-md bg-[#172554] text-white rounded-t-[16px] md:rounded-[16px] p-6 sm:p-8 sheet-up uber-elev-2"
        dir="rtl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex justify-center mb-3">
          <span className="px-3.5 py-1 rounded-[999px] bg-[#1e40af] text-white text-[11px] font-medium uppercase">
            Pro Plan
          </span>
        </div>
        <div className="uber-display-md text-[24px] text-center mb-2">اشتراک حرفه‌ای</div>
        <p className="text-[14px] opacity-80 text-center leading-6 mb-5">
          برای دیدن بازار شرکت‌های پخش و مقایسه قیمت، اشتراک حرفه‌ای لازم است.
        </p>
        <div className="rounded-[12px] bg-white/10 p-4 mb-5">
          <PlanBenefits compact />
        </div>
        <div className="mb-5 text-center">
          <div className="text-[12px] opacity-70">هزینه ماهانه</div>
          <div className="uber-display-lg text-[32px] mt-0.5">
            {toFaNum(price)} <span className="text-[15px] font-normal">تومان</span>
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            close();
            navigate("/subscription");
          }}
          className="w-full min-h-[48px] px-6 py-3 rounded-[999px] bg-[#3b82f6] text-white font-medium text-[16px] hover:bg-[#2563eb] transition-colors"
        >
          مشاهده اشتراک حرفه‌ای
        </button>
        <button
          type="button"
          onClick={close}
          className="w-full h-11 mt-2 rounded-[999px] opacity-75 hover:opacity-100 font-medium"
        >
          بعداً
        </button>
      </div>
    </div>
  );
}

export function PlanUpsellCard({ reason }: { reason?: string }) {
  const navigate = useNavigate();
  const price = useAppStore((s) => s.proMonthlyPrice);
  return (
    <div className="uber-card-dark p-6 text-right" dir="rtl">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <span className="rounded-[999px] bg-white text-black text-[11px] font-medium px-3 py-0.5">
          Pro Marketplace
        </span>
        <span className="text-[13px] text-[#afafaf]">{toFaNum(price)} تومان / ماه</span>
      </div>
      <div className="uber-display-sm text-[20px] text-white">بازار شرکت‌های پخش با اشتراک حرفه‌ای</div>
      <p className="text-[14px] text-[#afafaf] leading-6 mt-1.5">
        {reason ?? "سایر شرکت‌های شهر و مقایسه قیمت فقط با اشتراک حرفه‌ای در دسترس است."}
      </p>
      <button
        type="button"
        onClick={() => navigate("/subscription")}
        className="mt-4 min-h-11 px-6 py-2.5 rounded-[999px] bg-[#3b82f6] text-white text-[14px] font-medium hover:bg-[#2563eb] transition-colors"
      >
        فعال‌سازی اشتراک حرفه‌ای
      </button>
    </div>
  );
}
