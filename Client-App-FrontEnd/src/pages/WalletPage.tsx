import { useState } from "react";
import { useNavigate } from "react-router-dom";
import BackHeader from "@/components/layout/BackHeader";
import BrandedWaitScreen from "@/components/ui/BrandedWaitScreen";
import Button from "@/components/ui/Button";
import { toFaNum } from "@/lib/format";
import { WALLET_MAX, WALLET_MIN } from "@/types";
import { api } from "@/services/client";
import { useAppStore } from "@/store/useAppStore";

export default function WalletPage() {
  const navigate = useNavigate();
  const balance = useAppStore((s) => s.walletBalance);
  const [amount, setAmount] = useState(50_000);
  const [busy, setBusy] = useState(false);
  const valid = amount >= WALLET_MIN && amount <= WALLET_MAX;

  const pay = async () => {
    setBusy(true);
    try {
      const payment = await api.createPayment("wallet", amount);
      navigate(`/pay/${payment.id}`);
    } catch {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex-1 min-h-0 overflow-y-auto bg-page" dir="rtl">
      {busy && <BrandedWaitScreen overlay />}
      <BackHeader title="افزایش اعتبار کیف پول" />
      <div className="max-w-xl mx-auto p-5 md:py-10">
        <div className="uber-card-dark p-6 mb-6">
          <div className="text-[12px] text-[#afafaf]">موجودی فعلی</div>
          <div className="uber-display-xl text-[36px] text-white mt-1">
            {toFaNum(balance)} <span className="text-[15px] font-normal text-[#afafaf]">تومان</span>
          </div>
          <div className="text-[12px] text-[#afafaf] mt-3">نمایشی · بدون اتصال به بانک</div>
        </div>

        <div className="font-bold text-[16px] mb-3">مبلغ افزایش اعتبار</div>
        <div className="grid grid-cols-3 gap-2.5 mb-5">
          {[50_000, 150_000, 300_000].map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => setAmount(p)}
              className={`min-h-12 rounded-[999px] text-[14px] font-medium transition-colors ${
                amount === p
                  ? "bg-ink text-inverse"
                  : "bg-fill text-text-primary hover:bg-[#e2e2e2]"
              }`}
            >
              {toFaNum(p)}
            </button>
          ))}
        </div>

        <div className="uber-card-soft p-5 mb-6">
          <div className="text-[13px] text-text-secondary mb-3">مبلغ دلخواه</div>
          <div className="flex items-center gap-2.5" dir="ltr">
            <button
              type="button"
              onClick={() => setAmount((a) => Math.max(WALLET_MIN, a - 10_000))}
              className="size-11 rounded-[999px] bg-card hover:bg-[#e2e2e2] font-medium"
            >
              −
            </button>
            <input
              className="flex-1 min-h-11 rounded-[8px] border-2 border-transparent focus:border-ink bg-card text-center font-bold text-[16px] outline-none"
              value={toFaNum(amount)}
              onChange={(e) => setAmount(Number(e.target.value.replace(/\D/g, "")) || 0)}
            />
            <button
              type="button"
              onClick={() => setAmount((a) => Math.min(WALLET_MAX, a + 10_000))}
              className="size-11 rounded-[999px] bg-ink text-inverse font-medium"
            >
              +
            </button>
          </div>
        </div>

        <Button variant="large-rounded" disabled={!valid} loading={busy} onClick={pay}>
          پرداخت از درگاه نمایشی
        </Button>
      </div>
    </div>
  );
}
