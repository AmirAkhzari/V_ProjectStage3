import { useEffect, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import BrandedWaitScreen from "@/components/ui/BrandedWaitScreen";
import Button from "@/components/ui/Button";
import { IlluFail } from "@/components/illustrations";
import { toFaNum } from "@/lib/format";
import { api } from "@/services/client";
import { useAppStore } from "@/store/useAppStore";

export default function PaymentPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const clearCart = useAppStore((s) => s.clearCart);
  const clearCoupon = useAppStore((s) => s.clearCoupon);
  const refreshOrders = useAppStore((s) => s.refreshOrders);
  const refreshWallet = useAppStore((s) => s.refreshWallet);
  const refreshEntitlement = useAppStore((s) => s.refreshEntitlement);
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState<number | null>(null);
  const [kind, setKind] = useState<"order" | "wallet" | "subscription">("order");
  const failFlag = params.get("fail") === "1";
  const subscription = kind === "subscription";

  useEffect(() => {
    if (id) {
      void api.getPayment(id).then((p) => {
        setAmount(p?.amount ?? null);
        if (p?.kind) setKind(p.kind);
      });
    }
  }, [id]);

  const finish = async (status: "ok" | "fail") => {
    if (!id) return;
    setBusy(true);
    try {
      const res = await api.completePayment(id, status);
      if (!res.ok) {
        navigate(subscription ? "/subscription?fail=1" : `/payment-failed?id=${id}`);
        return;
      }
      if (res.data.plan === "pro" || subscription) {
        await refreshEntitlement();
        navigate("/subscription?ok=1", { replace: true });
        return;
      }
      if (res.data.order) {
        clearCart();
        clearCoupon();
        await refreshOrders();
        navigate(`/orders/${res.data.order.id}?confirmed=1`, { replace: true });
        return;
      }
      await refreshWallet();
      navigate("/profile?wallet=1", { replace: true });
    } catch {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex-1 min-h-0 overflow-y-auto flex flex-col items-center justify-center p-6 bg-page">
      {busy && <BrandedWaitScreen overlay />}
      <div className="w-full max-w-md uber-card-elevated border border-border/60 p-7" inert={busy || undefined}>
        <div className="text-center mb-5">
          <span className="rounded-[999px] bg-fill text-text-secondary text-[12px] font-medium px-3 py-1">
            درگاه نمایشی · بدون پرداخت واقعی
          </span>
          <p className="uber-display-md text-[24px] mt-3">
            {subscription ? "تأیید اشتراک نمایشی" : "تأیید سفارش نمایشی"}
          </p>
        </div>
        <div className="uber-card-dark p-5 text-center mb-5">
          <div className="text-[12px] text-[#afafaf]">مبلغ نمایشی</div>
          <div className="uber-display-xl text-[32px] text-white mt-1">
            {amount != null ? `${toFaNum(amount)} تومان` : "—"}
          </div>
          <div className="text-[12px] text-[#afafaf] mt-1.5">
            به شاپرک یا بانک وصل نیستیم؛ هیچ کارتی نگیرید.
          </div>
        </div>
        <p className="text-[13px] text-text-secondary leading-6 text-center mb-5">
          {subscription
            ? "این مرحله اشتراک حرفه‌ای نمایشی را فعال یا رد می‌کند."
            : "این مرحله فقط نتیجه ثبت سفارش آزمایشی را مشخص می‌کند."}
        </p>
        <Button loading={busy} onClick={() => finish(failFlag ? "fail" : "ok")}>
          {subscription ? "تأیید اشتراک" : "تأیید ثبت سفارش"}
        </Button>
        <Button
          variant="danger"
          className="mt-2.5"
          disabled={busy}
          onClick={() => finish("fail")}
        >
          انصراف
        </Button>
      </div>
    </div>
  );
}

export function PaymentFailedPage() {
  const navigate = useNavigate();
  return (
    <div className="flex-1 min-h-0 overflow-y-auto flex flex-col items-center justify-center p-6 text-center bg-page">
      <div className="w-full max-w-md uber-card-soft p-8">
        <div className="flex justify-center">
          <IlluFail />
        </div>
        <h1 className="uber-display-md text-[24px] mb-3 mt-3">سفارش ثبت نشد</h1>
        <p className="text-[13px] bg-card rounded-[12px] p-3.5 mb-6 text-text-secondary">
          هیچ مبلغی کسر نشد. سبد خرید دست‌نخورده مانده است.
        </p>
        <Button onClick={() => navigate("/checkout")}>تلاش مجدد</Button>
        <Button variant="secondary" className="mt-2.5" onClick={() => navigate("/cart")}>
          بازگشت به سبد
        </Button>
      </div>
    </div>
  );
}
