import { useEffect } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { IconChevronLeft, IconGift, IconHeadset, IconMapPin, IconReceipt, IconTag } from "@/components/icons";
import { formatPhoneDisplay } from "@/lib/phone";
import { formatPlanExpiry } from "@/lib/plan";
import { toFaNum } from "@/lib/format";
import ThemeToggle from "@/components/ui/ThemeToggle";
import { shouldUseHttpApi } from "@/services/http";
import { setMockPlan } from "@/services/mockApi";
import { useAppStore } from "@/store/useAppStore";

export default function ProfilePage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const session = useAppStore((s) => s.session);
  const walletBalance = useAppStore((s) => s.walletBalance);
  const walletTx = useAppStore((s) => s.walletTx);
  const setToast = useAppStore((s) => s.setToast);
  const logout = useAppStore((s) => s.logout);
  const refreshWallet = useAppStore((s) => s.refreshWallet);
  const refreshEntitlement = useAppStore((s) => s.refreshEntitlement);
  const plan = useAppStore((s) => s.plan);
  const expiresAt = useAppStore((s) => s.subscriptionExpiresAt);
  const user = session?.user;
  const expiryLabel = formatPlanExpiry(expiresAt);
  const mockMode = !shouldUseHttpApi();

  useEffect(() => {
    void refreshWallet();
  }, [refreshWallet]);

  useEffect(() => {
    if (params.get("wallet") === "1") {
      setToast("افزایش اعتبار با موفقیت انجام شد");
      params.delete("wallet");
      setParams(params, { replace: true });
    }
  }, [params, setParams, setToast]);

  const menu = [
    { label: "سفارش‌ها", to: "/orders", icon: <IconReceipt active={false} /> },
    { label: "آدرس‌ها", to: "/addresses", icon: <IconMapPin /> },
    { label: "پیام‌ها", to: "/messages", icon: <IconTag /> },
    { label: "کدهای تخفیف", to: "/discounts", icon: <IconTag /> },
    { label: "کارت‌های هدیه", to: "/gift-cards", icon: <IconGift /> },
    { label: "تماس با پشتیبانی", to: "/support", icon: <IconHeadset /> },
  ];

  return (
    <div dir="rtl" className="flex-1 min-h-0 overflow-y-auto relative text-right bg-page">
      <div className="max-w-4xl mx-auto p-4 md:p-8 space-y-5">
        <h1 className="uber-display-xl text-[32px] md:text-[36px]">پروفایل</h1>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="uber-card-soft p-6 flex flex-col justify-between">
            <div className="flex justify-between items-center mb-5">
              <div className="flex items-center gap-3.5">
                <div className="size-13 rounded-[999px] bg-ink text-inverse font-bold text-[18px] flex items-center justify-center shrink-0">
                  {user?.name?.[0] ?? "و"}
                </div>
                <div>
                  <div className="font-bold text-[18px]">{user?.name}</div>
                  <div className="text-[13px] text-text-secondary font-mono mt-0.5">
                    {formatPhoneDisplay(user?.phone ?? "")}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => navigate("/profile/edit")}
                className="px-4 py-1.5 rounded-[999px] bg-card text-text-primary text-[13px] font-medium hover:bg-[#e2e2e2]"
              >
                ویرایش
              </button>
            </div>

            <div className="bg-card rounded-[12px] p-4 flex items-center justify-between gap-3">
              <div>
                <div className="text-[12px] text-text-secondary">دعوت از همکاران</div>
                <div className="font-bold text-[14px] mt-0.5">
                  {toFaNum(120000)} تومان اعتبار هدیه
                </div>
              </div>
              <button
                type="button"
                onClick={() => navigate("/gift-cards")}
                className="bg-ink text-inverse text-[12px] font-medium px-4 py-2 rounded-[999px] shrink-0"
              >
                کارت هدیه
              </button>
            </div>
          </div>

          <div className={`p-6 flex flex-col justify-between ${plan === "pro" ? "uber-card-dark" : "uber-card-soft"}`}>
            <div>
              <div className="flex items-center justify-between gap-2 mb-3">
                <span
                  className={`rounded-[999px] text-[11px] font-medium px-3 py-0.5 ${
                    plan === "pro" ? "bg-white text-black" : "bg-card text-text-primary"
                  }`}
                >
                  طرح فعلی
                </span>
              </div>
              <div className="uber-display-md text-[26px]">
                {plan === "pro" ? "حرفه‌ای (Pro)" : "رایگان"}
              </div>
              {plan === "pro" && expiryLabel ? (
                <p className="text-[13px] text-[#afafaf] mt-2">تا {expiryLabel} فعال است</p>
              ) : (
                <p className={`text-[13px] mt-2 leading-6 ${plan === "pro" ? "text-[#afafaf]" : "text-text-secondary"}`}>
                  بازار شرکت‌های پخش شهر و مقایسه قیمت با اشتراک حرفه‌ای.
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={() => navigate("/subscription")}
              className={`w-full mt-5 min-h-[48px] rounded-[999px] font-medium text-[15px] transition-colors ${
                plan === "pro"
                  ? "bg-white text-black hover:bg-[#e2e2e2]"
                  : "bg-ink text-inverse hover:bg-[#282828]"
              }`}
            >
              {plan === "pro" ? "تمدید اشتراک حرفه‌ای" : "ارتقا به اشتراک حرفه‌ای"}
            </button>
          </div>
        </div>
        {mockMode && (
          <div className="uber-card-soft p-5 text-right flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <div className="font-bold text-[15px]">حالت آزمایشی طرح</div>
              <p className="text-[13px] text-text-secondary mt-0.5">
                برای تست رایگان و حرفه‌ای، طرح نمایشی را عوض کنید.
              </p>
            </div>
            <div className="flex gap-2 shrink-0">
              <button
                type="button"
                onClick={async () => {
                  setMockPlan("free");
                  await refreshEntitlement();
                  setToast("طرح آزمایشی: رایگان");
                }}
                className={`min-h-10 px-5 rounded-[999px] text-[13px] font-medium transition-colors ${
                  plan === "free" ? "bg-ink text-inverse" : "bg-card text-text-primary hover:bg-[#e2e2e2]"
                }`}
              >
                رایگان
              </button>
              <button
                type="button"
                onClick={async () => {
                  setMockPlan("pro");
                  await refreshEntitlement();
                  setToast("طرح آزمایشی: حرفه‌ای");
                }}
                className={`min-h-10 px-5 rounded-[999px] text-[13px] font-medium transition-colors ${
                  plan === "pro" ? "bg-ink text-inverse" : "bg-card text-text-primary hover:bg-[#e2e2e2]"
                }`}
              >
                حرفه‌ای
              </button>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="uber-card-soft p-5 flex justify-between items-center">
            <div>
              <div className="text-[12px] text-text-secondary">کیف پول</div>
              <div className="text-[20px] font-bold mt-0.5">{toFaNum(walletBalance)} تومان</div>
            </div>
            <button
              type="button"
              onClick={() => navigate("/wallet")}
              className="px-5 py-2.5 rounded-[999px] bg-ink text-inverse text-[13px] font-medium"
            >
              افزایش اعتبار
            </button>
          </div>

          <div className="uber-card-soft p-5 flex justify-between items-center">
            <div>
              <div className="font-bold text-[15px]">حالت تیره</div>
              <div className="text-[13px] text-text-secondary mt-0.5">ظاهر سیستم</div>
            </div>
            <ThemeToggle />
          </div>
        </div>

        {walletTx.length > 0 && (
          <div className="uber-card-content border border-border/70 p-5">
            <div className="font-bold text-[16px] mb-3">تاریخچه کیف پول</div>
            {walletTx.slice(0, 3).map((tx) => (
              <div key={tx.id} className="flex justify-between py-2.5 border-t border-border text-[13px]">
                <span className="font-bold">{tx.amount > 0 ? "+" : ""}{toFaNum(tx.amount)} تومان</span>
                <span className="text-text-secondary">{tx.createdAt}</span>
              </div>
            ))}
          </div>
        )}

        <div className="uber-card-content border border-border/70 overflow-hidden divide-y divide-border/70">
          {menu.map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={() => navigate(item.to)}
              className="w-full flex justify-between items-center px-5 py-3.5 hover:bg-fill/70 transition-colors"
            >
              <span className="flex items-center gap-3 text-[15px] font-medium">
                {item.icon} {item.label}
              </span>
              <span className="text-text-secondary">
                <IconChevronLeft size={16} />
              </span>
            </button>
          ))}
        </div>

        <div className="pt-2 pb-6 flex flex-col items-center gap-3">
          <button
            type="button"
            onClick={async () => {
              await logout();
              navigate("/login");
            }}
            className="min-h-11 px-8 rounded-[999px] bg-fill text-error text-[14px] font-medium hover:bg-[#e2e2e2]"
          >
            خروج از حساب
          </button>
          <p className="text-[12px] text-text-secondary">نسخه پیش‌نمایش ۱.۰</p>
        </div>
      </div>
    </div>
  );
}
