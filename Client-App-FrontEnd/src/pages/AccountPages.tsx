import { useState } from "react";
import { useNavigate } from "react-router-dom";
import BackHeader from "@/components/layout/BackHeader";
import Button from "@/components/ui/Button";
import TextField from "@/components/ui/TextField";
import { useAppStore } from "@/store/useAppStore";
import { api } from "@/services/client";
import { DEMO_COUPONS, DEMO_FAQS, DEMO_GIFTS, DEMO_MESSAGES } from "@/data/account";
import { toFaNum } from "@/lib/format";

export default function EditProfilePage() {
  const navigate = useNavigate();
  const session = useAppStore((s) => s.session);
  const setSession = useAppStore((s) => s.setSession);
  const setToast = useAppStore((s) => s.setToast);
  const [name, setName] = useState(session?.user.name ?? "");
  const save = async () => {
    const res = await api.updateProfile({ name });
    if (!res.ok) {
      setToast(res.error);
      return;
    }
    if (session) setSession({ ...session, user: res.data });
    setToast("پروفایل ذخیره شد");
    navigate("/profile");
  };
  return (
    <div dir="rtl" className="flex-1 min-h-0 overflow-y-auto text-right bg-page">
      <BackHeader title="ویرایش پروفایل" />
      <div className="max-w-lg mx-auto p-5 md:py-10">
        <div className="uber-card-content border border-border/70 p-6">
          <label className="text-[14px] font-medium block mb-2">نام فروشگاه / مسئول خرید</label>
          <TextField className="mb-5" value={name} onChange={(e) => setName(e.target.value)} />
          <Button onClick={save}>ذخیره</Button>
        </div>
      </div>
    </div>
  );
}

export function MessagesPage() {
  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-page" dir="rtl">
      <BackHeader title="پیام‌ها" />
      <div className="max-w-3xl mx-auto p-4 md:p-8 flex flex-col gap-3">
        {DEMO_MESSAGES.map((m) => (
          <div
            key={m.id}
            className={`rounded-[16px] p-5 ${m.unread ? "uber-card-dark" : "uber-card-soft"}`}
          >
            <div className="flex justify-between items-start gap-3">
              <div className="flex-1 text-right">
                <div className="font-bold text-[15px]">{m.title}</div>
                <p className={`text-[13px] leading-6 mt-1 ${m.unread ? "text-[#afafaf]" : "text-text-secondary"}`}>
                  {m.body}
                </p>
                <div className="text-[11px] opacity-65 mt-2">{m.time}</div>
              </div>
              {m.unread && <span className="size-2.5 rounded-full bg-white mt-1.5 shrink-0" />}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function DiscountsPage() {
  const setToast = useAppStore((s) => s.setToast);
  const applyCouponCode = useAppStore((s) => s.applyCouponCode);
  const couponCode = useAppStore((s) => s.couponCode);
  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-page" dir="rtl">
      <BackHeader title="کدهای تخفیف" />
      <div className="max-w-3xl mx-auto p-4 md:p-8 flex flex-col gap-3.5">
        {DEMO_COUPONS.map((c) => (
          <div key={c.id} className="uber-card-soft p-5 flex items-center justify-between gap-4">
            <div className="size-14 rounded-[999px] bg-ink text-inverse font-bold text-sm flex items-center justify-center shrink-0">
              {c.off}
            </div>
            <div className="text-right flex-1 min-w-0">
              <div className="font-bold text-[16px]">{c.title}</div>
              <div className="text-[12px] text-text-secondary mt-1">
                {c.desc} · {c.expires}
              </div>
              <div className="mt-2 font-mono font-bold tracking-widest text-[14px]">{c.code}</div>
            </div>
            <div className="flex flex-col gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(c.code);
                  setToast("کد کپی شد");
                }}
                className="min-h-10 px-4 rounded-[999px] bg-card text-text-primary text-[12px] font-medium hover:bg-[#e2e2e2]"
              >
                کپی
              </button>
              <button
                type="button"
                onClick={() => applyCouponCode(c.code)}
                className="min-h-10 px-4 rounded-[999px] bg-ink text-inverse text-[12px] font-medium"
              >
                {couponCode === c.code ? "اعمال‌شده" : "اعمال روی سبد"}
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function GiftCardsPage() {
  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-page" dir="rtl">
      <BackHeader title="کارت‌های هدیه" />
      <div className="max-w-3xl mx-auto p-4 md:p-8 grid grid-cols-1 sm:grid-cols-2 gap-4">
        {DEMO_GIFTS.map((g) => (
          <div key={g.id} className="uber-card-dark p-6">
            <span className="rounded-[999px] bg-white text-black text-[11px] font-medium px-3 py-0.5">
              {g.status}
            </span>
            <div className="uber-display-lg text-[30px] text-white mt-4">
              {toFaNum(g.amount)} تومان
            </div>
            <div className="text-[14px] font-medium text-white mt-1">{g.title}</div>
            <div className="text-[12px] text-[#afafaf] mt-3">{g.expires}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function SupportPage() {
  const [open, setOpen] = useState<string | null>(DEMO_FAQS[0].q);
  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-page" dir="rtl">
      <BackHeader title="پشتیبانی" />
      <div className="max-w-3xl mx-auto p-4 md:p-8 flex flex-col gap-3">
        <div className="uber-card-dark p-6 mb-2">
          <p className="text-[14px] text-[#afafaf] leading-6">
            برای پیگیری سفارش و موجودی با پشتیبانی ویزیتور در ارتباط باشید.
          </p>
          <a
            className="inline-block font-mono text-[20px] font-bold text-white mt-2 underline underline-offset-4"
            href="tel:02191000000"
          >
            ۰۲۱-۹۱۰۰۰۰۰۰
          </a>
          <p className="text-[#afafaf] text-[13px] mt-1">ساعات پاسخگویی: ۹ تا ۱۸</p>
        </div>

        <div className="divide-y divide-border">
          {DEMO_FAQS.map((item) => (
            <button
              key={item.q}
              type="button"
              onClick={() => setOpen(open === item.q ? null : item.q)}
              className="w-full py-4 text-right bg-page"
            >
              <div className="font-medium text-[16px] text-text-primary">{item.q}</div>
              {open === item.q && <p className="text-[14px] text-text-secondary leading-6 mt-2">{item.a}</p>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
