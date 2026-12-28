import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import BrandedWaitScreen from "@/components/ui/BrandedWaitScreen";
import Button from "@/components/ui/Button";
import { PlanBenefits } from "@/components/plan/PlanUpsell";
import { formatPlanExpiry } from "@/lib/plan";
import { toFaNum } from "@/lib/format";
import { api } from "@/services/client";
import { useAppStore } from "@/store/useAppStore";

export default function SubscriptionPurchase() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const plan = useAppStore((s) => s.plan);
  const expiresAt = useAppStore((s) => s.subscriptionExpiresAt);
  const storePrice = useAppStore((s) => s.proMonthlyPrice);
  const refreshEntitlement = useAppStore((s) => s.refreshEntitlement);
  const setToast = useAppStore((s) => s.setToast);
  const [price, setPrice] = useState(storePrice);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    void api
      .getSubscription()
      .then((row) => setPrice(row.price || storePrice))
      .catch(() => setPrice(storePrice));
  }, [storePrice]);

  useEffect(() => {
    if (params.get("ok") === "1" || params.get("sub") === "ok") {
      setToast("اشتراک حرفه‌ای فعال شد");
      void refreshEntitlement();
      params.delete("ok");
      params.delete("sub");
      setParams(params, { replace: true });
    }
    if (params.get("fail") === "1" || params.get("sub") === "fail") {
      setError("پرداخت اشتراک ناموفق بود. مبلغی کسر نشد.");
      params.delete("fail");
      params.delete("sub");
      setParams(params, { replace: true });
    }
  }, [params, setParams, setToast, refreshEntitlement]);

  const buy = async () => {
    setBusy(true);
    setError("");
    try {
      const checkout = await api.checkoutSubscription();
      navigate(`/pay/${checkout.paymentId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "شروع پرداخت ناموفق بود");
      setBusy(false);
    }
  };

  const active = plan === "pro";
  const expiryLabel = formatPlanExpiry(expiresAt);

  return (
    <div id="subscription" className="scroll-mt-4">
      {busy && <BrandedWaitScreen overlay />}

      {/* Uber ex-pricing-tier (#efefef) vs ex-pricing-tier-featured (polarity-flipped #000000) */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-stretch">
        <article className="uber-card-soft border border-border p-6 sm:p-8 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2 mb-5">
              <span className="rounded-[999px] bg-card text-text-primary text-[12px] font-medium px-3 py-1">
                طرح پایه
              </span>
              {!active && (
                <span className="text-[12px] font-medium text-text-secondary">طرح فعلی شما</span>
              )}
            </div>
            <h2 className="uber-display-md text-[24px] mb-2">طرح رایگان</h2>
            <div className="uber-display-xl text-[36px] mb-4">
              ۰ <span className="text-[15px] font-normal text-text-secondary">تومان / ماه</span>
            </div>
            <p className="text-[15px] text-text-secondary leading-6 mb-6">
              خرید مستمر و سریع از شرکت پخش اصلی فروشگاه شما، با تمام امکانات ثبت سفارش و پیگیری تحویل.
            </p>
            <ul className="space-y-3 text-[14px] text-text-secondary mb-8">
              <li className="flex items-start gap-2.5">
                <span className="mt-2 size-1.5 rounded-full bg-current shrink-0" />
                <span>دسترسی کامل به کاتالوگ شرکت پخش اصلی</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="mt-2 size-1.5 rounded-full bg-current shrink-0" />
                <span>انتخاب بازه تحویل و رهگیری سفارش</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="mt-2 size-1.5 rounded-full bg-current shrink-0" />
                <span>محدود به شرکت پخش اصلی</span>
              </li>
            </ul>
          </div>
          <Button variant="secondary" type="button" onClick={() => navigate("/")}>
            {!active ? "طرح فعال فعلی — بازگشت به خرید" : "استفاده از طرح رایگان"}
          </Button>
        </article>

        <article className="uber-card-dark p-6 sm:p-8 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2 mb-5">
              <span className="rounded-[999px] bg-[#3b82f6] text-white text-[12px] font-medium px-3 py-1">
                پیشنهاد ویژه · Pro
              </span>
              {active && (
                <span className="rounded-[999px] bg-[#1e40af] text-white text-[12px] font-medium px-3 py-1">
                  فعال {expiryLabel ? `تا ${expiryLabel}` : ""}
                </span>
              )}
            </div>
            <h2 className="uber-display-md text-[24px] text-white mb-2">طرح حرفه‌ای</h2>
            <div className="uber-display-xl text-[36px] text-white mb-4">
              {toFaNum(price)}{" "}
              <span className="text-[15px] font-normal text-[#bfdbfe]">تومان / ماه</span>
            </div>
            <p className="text-[15px] text-[#bfdbfe] leading-6 mb-6">
              بازار کامل شرکت‌های پخش شهر، مقایسه لحظه‌ای قیمت کارتن‌ها و آزادی کامل در انتخاب تأمین‌کننده.
            </p>
            <div className="text-white mb-8">
              <PlanBenefits />
            </div>
          </div>

          <div>
            {error && <p className="text-[#f87171] text-[13px] mb-3 text-center font-medium">{error}</p>}
            <button
              type="button"
              disabled={busy}
              onClick={buy}
              className="w-full min-h-[48px] px-6 py-3 rounded-[999px] bg-[#3b82f6] text-white font-medium text-[16px] hover:bg-[#2563eb] disabled:opacity-50 transition-colors"
            >
              {active ? "تمدید اشتراک حرفه‌ای" : "شروع اشتراک حرفه‌ای"}
            </button>
          </div>
        </article>
      </div>
    </div>
  );
}
