import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import DeliverySlotSheet from "@/components/catalog/DeliverySlotSheet";
import BackHeader from "@/components/layout/BackHeader";
import BrandedWaitScreen from "@/components/ui/BrandedWaitScreen";
import Button from "@/components/ui/Button";
import ProductImage from "@/components/ui/ProductImage";
import { applyCoupon } from "@/lib/coupon";
import { toFaNum } from "@/lib/format";
import { getDistributor } from "@/lib/distributors";
import { api } from "@/services/client";
import { useAppStore, useCartMeta } from "@/store/useAppStore";

export default function CheckoutPage() {
  const navigate = useNavigate();
  const { items, total, minMet, minOrder } = useCartMeta();
  const addresses = useAppStore((s) => s.addresses);
  const selectedAddressId = useAppStore((s) => s.selectedAddressId);
  const distributorId = useAppStore((s) => s.distributorId);
  const distributors = useAppStore((s) => s.distributors);
  const deliverySlot = useAppStore((s) => s.deliverySlot);
  const setDeliverySlot = useAppStore((s) => s.setDeliverySlot);
  const couponCode = useAppStore((s) => s.couponCode);
  const applyCouponCode = useAppStore((s) => s.applyCouponCode);
  const clearCoupon = useAppStore((s) => s.clearCoupon);
  const cityMismatch = useAppStore((s) => s.cityMismatch);
  const handleMarketplaceError = useAppStore((s) => s.handleMarketplaceError);
  const address = addresses.find((a) => a.id === selectedAddressId) ?? addresses[0];
  const dist = getDistributor(distributorId, distributors);
  const savedSlot = deliverySlot?.distributorId === distributorId ? deliverySlot : null;
  const [calOpen, setCalOpen] = useState(false);
  const [date, setDate] = useState<string | null>(savedSlot?.label ?? null);
  const [couponInput, setCouponInput] = useState(couponCode ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const coupon = couponCode ? applyCoupon(couponCode, total, distributorId) : null;
  const discount = coupon?.ok ? coupon.amount : 0;
  const payable = Math.max(0, total - discount);

  useEffect(() => {
    if (!savedSlot) setCalOpen(true);
  }, [savedSlot]);

  const pay = async () => {
    if (!minMet) {
      setError(`حداقل سفارش ${toFaNum(minOrder)} تومان است`);
      return;
    }
    if (!date) {
      setError("زمان تحویل را انتخاب کنید");
      setCalOpen(true);
      return;
    }
    if (!address) {
      setError("آدرس تحویل مشخص نیست");
      return;
    }
    if (cityMismatch) {
      setError("شرکت پخش اصلی این شهر را پوشش نمی‌دهد");
      return;
    }
    setBusy(true);
    try {
      const payment = await api.createPayment("order", payable, {
        deliveryDate: date,
        discount,
        items,
        distributorId,
        addressLabel: address.fullAddress,
        addressId: address.id,
        deliveryDay: savedSlot?.dayKey,
        deliveryTime: savedSlot?.time,
        couponCode: couponCode ?? undefined,
      });
      navigate(`/pay/${payment.id}`);
    } catch (err) {
      if (handleMarketplaceError(err)) {
        setBusy(false);
        return;
      }
      setError(err instanceof Error ? err.message : "ثبت سفارش ناموفق بود");
      setBusy(false);
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 relative bg-page" dir="rtl">
      {busy && <BrandedWaitScreen overlay />}
      {calOpen && dist && (
        <DeliverySlotSheet
          distributorId={dist.id}
          fee={dist.deliveryFee}
          saved={savedSlot}
          onClose={() => setCalOpen(false)}
          onSave={(slot) => {
            setDeliverySlot(slot);
            setDate(slot.label);
            setCalOpen(false);
            setError("");
          }}
        />
      )}

      <BackHeader title={`بررسی نهایی · ${dist?.name ?? ""}`} />

      <div className="flex-1 overflow-y-auto pb-28" inert={busy || undefined}>
        <div className="max-w-3xl mx-auto p-4 md:p-8 flex flex-col gap-4">
          <div className="uber-card-soft px-4 py-3 text-[13px] text-text-secondary text-center">
            سفارش نمایشی است و مبلغی از حساب شما کسر نمی‌شود.
          </div>

          <div className="uber-card-content border border-border/70 p-5">
            <div className="flex justify-between items-center mb-2">
              <span className="font-bold text-[16px]">آدرس تحویل</span>
              <button
                type="button"
                onClick={() => navigate("/addresses")}
                className="text-[13px] font-medium px-4 py-1.5 rounded-[999px] bg-fill hover:bg-[#e2e2e2]"
              >
                تغییر آدرس
              </button>
            </div>
            <p className="text-[13px] text-text-secondary leading-6">
              {address?.fullAddress ?? "آدرسی انتخاب نشده"}
            </p>
          </div>

          <div className="uber-card-content border border-border/70 p-5">
            <div className="font-bold text-[16px] mb-3 text-right">زمان ارسال (الزامی)</div>
            {date ? (
              <div className="flex justify-between bg-ink text-inverse rounded-[12px] p-3.5 items-center">
                <span className="font-medium">{date}</span>
                <button
                  type="button"
                  onClick={() => setCalOpen(true)}
                  className="text-xs px-3.5 py-1.5 rounded-[999px] bg-inverse text-ink font-medium"
                >
                  تغییر
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setCalOpen(true)}
                className="w-full min-h-[48px] rounded-[999px] bg-fill text-text-primary font-medium hover:bg-[#e2e2e2]"
              >
                انتخاب تاریخ و ساعت تحویل
              </button>
            )}
          </div>

          <div className="uber-card-content border border-border/70 p-5">
            <div className="font-bold text-[16px] mb-3 text-right">کد تخفیف</div>
            <div className="flex gap-2.5">
              <input
                value={couponInput}
                onChange={(e) => setCouponInput(e.target.value)}
                placeholder="مثلا VISIT12"
                className="flex-1 min-h-12 rounded-[8px] border-2 border-transparent focus:border-ink bg-fill px-4 text-[14px] outline-none"
                dir="ltr"
              />
              {couponCode ? (
                <button
                  type="button"
                  onClick={() => {
                    clearCoupon();
                    setCouponInput("");
                  }}
                  className="min-h-12 px-5 rounded-[999px] bg-fill text-[13px] font-medium text-error"
                >
                  حذف
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => applyCouponCode(couponInput)}
                  className="min-h-12 px-5 rounded-[999px] bg-ink text-inverse text-[13px] font-medium"
                >
                  اعمال
                </button>
              )}
            </div>
            {coupon?.ok && (
              <p className="text-[12px] bg-ink text-inverse inline-block px-3 py-1 rounded-[999px] mt-3 font-medium">
                {coupon.title} · {toFaNum(coupon.amount)} تومان
              </p>
            )}
          </div>

          <div className="uber-card-content border border-border/70 p-5">
            <div className="divide-y divide-border/60">
              {items.map((i) => (
                <div key={i.id} className="flex items-center gap-3 py-2.5">
                  <ProductImage src={i.img} alt={i.name} className="size-12 rounded-[8px] bg-surface-gray p-1" />
                  <span className="flex-1 text-[13px] line-clamp-1">
                    {i.name} × {toFaNum(i.qty)} کارتن
                  </span>
                  <span className="font-medium text-[13px]">{toFaNum(i.price * i.qty)}</span>
                </div>
              ))}
            </div>
            <div className="flex justify-between pt-3 mt-2 border-t border-border text-[13px]">
              <span>تخفیف کد</span>
              <span className={discount ? "font-medium" : "text-text-secondary"}>
                {discount ? `− ${toFaNum(discount)}` : "۰"}
              </span>
            </div>
            <div className="flex justify-between pt-3 mt-2 border-t border-border font-bold text-[16px]">
              <span>قابل پرداخت</span>
              <span>{toFaNum(payable)} تومان</span>
            </div>
          </div>

          {cityMismatch && (
            <p className="text-[13px] text-error bg-fill rounded-[12px] px-4 py-2.5">
              شرکت پخش اصلی این شهر را پوشش نمی‌دهد. آدرس را عوض کنید یا اشتراک حرفه‌ای بگیرید.
            </p>
          )}
          {error && <p className="text-error text-sm">{error}</p>}
        </div>
      </div>

      <div className="absolute bottom-0 inset-x-0 z-10 uber-glass border-t p-4 uber-elev-2">
        <div className="max-w-3xl mx-auto">
          <Button variant="large-rounded" loading={busy} onClick={pay}>
            ثبت سفارش نمایشی
          </Button>
        </div>
      </div>
    </div>
  );
}
