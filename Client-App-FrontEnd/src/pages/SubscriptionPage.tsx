import BackHeader from "@/components/layout/BackHeader";
import SubscriptionPurchase from "@/components/plan/SubscriptionPurchase";

export default function SubscriptionPage() {
  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-page" dir="rtl">
      <BackHeader title="اشتراک حرفه‌ای" />
      <div className="max-w-[1200px] mx-auto px-4 md:px-8 py-8 md:py-12">
        <header className="mb-8 text-right max-w-2xl">
          <div className="text-[12px] uppercase font-medium text-text-secondary mb-2">
            Visitor Pro
          </div>
          <h1 className="uber-display-xl text-[32px] sm:text-[36px] text-text-primary">
            بازار شرکت‌های پخش شهر شما
          </h1>
          <p className="text-[16px] text-text-secondary leading-6 mt-3">
            با اشتراک حرفه‌ای ماهانه می‌توانید همه شرکت‌های پخش پوشش‌دهنده شهرتان را ببینید، قیمت‌ها را مقایسه کنید، شرکت را عوض کنید و از هر کدام سفارش بدهید.
          </p>
        </header>

        <SubscriptionPurchase />

        <section className="uber-card-soft p-6 sm:p-8 mt-8 text-right">
          <h2 className="uber-display-sm text-[20px] mb-4">نکات کوتاه و شفافیت طرح</h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-[14px] text-text-secondary leading-6">
            <div className="bg-card rounded-[12px] p-4">
              دوره اشتراک ماهانه است و از قیمت پیکربندی‌شده سرور محاسبه می‌شود.
            </div>
            <div className="bg-card rounded-[12px] p-4">
              طرح حرفه‌ای فروشگاه مستقل است و نشان ارسال ویژه شرکت پخش نیز جداگانه نمایش داده می‌شود.
            </div>
            <div className="bg-card rounded-[12px] p-4">
              در محیط آزمایشی پرداخت از درگاه نمایشی انجام می‌شود و به شبکه بانکی متصل نیست.
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
