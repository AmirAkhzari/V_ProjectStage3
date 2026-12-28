import { useNavigate } from "react-router-dom";
import { PlanUpsellCard } from "@/components/plan/PlanUpsell";
import { DISTRIBUTORS } from "@/data/catalog";
import { distributorsInCity, userCity } from "@/lib/distributors";
import { canBrowseMarketplace, lockedCityTeasers } from "@/lib/plan";
import { toFaNum } from "@/lib/format";
import { useAppStore } from "@/store/useAppStore";

export default function DistributorPage() {
  const navigate = useNavigate();
  const activeId = useAppStore((s) => s.distributorId);
  const addresses = useAppStore((s) => s.addresses);
  const selectedAddressId = useAppStore((s) => s.selectedAddressId);
  const distributors = useAppStore((s) => s.distributors);
  const plan = useAppStore((s) => s.plan);
  const primaryDistributorId = useAppStore((s) => s.primaryDistributorId);
  const city = userCity(addresses, selectedAddressId);
  const localCity = distributorsInCity(city, DISTRIBUTORS);
  const companies = canBrowseMarketplace(plan)
    ? distributorsInCity(city, distributors.length ? distributors : DISTRIBUTORS).map((row) => ({
        ...row,
        isPrimary: row.id === primaryDistributorId,
        locked: false,
      }))
    : lockedCityTeasers(
        localCity.length ? localCity : distributorsInCity(city, distributors),
        primaryDistributorId,
        plan,
      );

  return (
    <div className="flex-1 min-h-0 overflow-y-auto relative bg-page" dir="rtl">
      <div className="bg-card border-b border-border/70 px-4 md:px-8 py-6">
        <div className="max-w-[1200px] mx-auto">
          <h1 className="uber-display-xl text-[28px] md:text-[36px] text-text-primary">
            {city ? `شرکت‌های پخش ${city}` : "انتخاب شرکت توزیع"}
          </h1>
        </div>
      </div>

      <div className="max-w-[1200px] mx-auto p-4 md:p-8 space-y-5">
        {!city && (
          <div className="uber-card-soft p-8 text-center">
            <p className="text-[15px] text-text-secondary">
              اول آدرس فروشگاه را انتخاب کنید تا پخش همان شهر دیده شود.
            </p>
            <button
              type="button"
              onClick={() => navigate("/addresses")}
              className="mt-4 min-h-11 px-6 rounded-[999px] bg-ink text-inverse text-[14px] font-medium"
            >
              ثبت آدرس فروشگاه
            </button>
          </div>
        )}

        {city && companies.length === 0 && (
          <p className="text-sm text-text-secondary text-center py-12">
            در این شهر شرکت پخش فعالی نیست.
          </p>
        )}

        {!canBrowseMarketplace(plan) && city && companies.some((item) => item.locked) && (
          <PlanUpsellCard reason="بقیه شرکت‌های این شهر قفل هستند. با اشتراک حرفه‌ای بازار را باز کنید." />
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {companies.map((d) => {
            const active = d.id === activeId;
            const full = d.status === "full";
            const locked = Boolean(d.locked);
            return (
              <div
                key={d.id}
                className={`relative rounded-[16px] p-5 flex flex-col justify-between overflow-hidden transition-shadow ${
                  active && !locked
                    ? "uber-card-dark"
                    : "uber-card-soft border border-border/60"
                } ${full && !locked ? "opacity-75" : ""}`}
              >
                {locked && (
                  <div className="absolute inset-0 bg-card/50 backdrop-blur-[5px] z-10 flex flex-col justify-between p-5">
                    <div className="flex justify-end">
                      <span className="rounded-[999px] bg-ink text-inverse text-[11px] font-medium px-3 py-1">
                        نیازمند اشتراک حرفه‌ای
                      </span>
                    </div>
                    <p className="text-[13px] font-medium text-text-primary bg-card/85 rounded-[12px] px-3.5 py-2.5 border border-border/60 mb-14">
                      برای دیدن فروشگاه و قیمت‌ها اشتراک حرفه‌ای لازم است
                    </p>
                  </div>
                )}
                <div>
                  <div className="flex items-start gap-3.5 mb-4">
                    <div
                      className={`size-14 rounded-[12px] text-[11px] font-bold flex items-center justify-center text-center whitespace-pre-line shrink-0 ${
                        active && !locked
                          ? "bg-white text-black"
                          : d.logoTone === "accent"
                            ? "bg-ink text-inverse"
                            : "bg-card text-text-primary"
                      }`}
                    >
                      {d.logoText}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap gap-1.5 mb-1.5">
                        {d.isPrimary && (
                          <span
                            className={`text-[11px] font-medium px-2.5 py-0.5 rounded-[999px] ${
                              active && !locked ? "bg-white text-black" : "bg-card text-text-primary"
                            }`}
                          >
                            شرکت اصلی
                          </span>
                        )}
                        {active && !locked && (
                          <span className="rounded-[999px] bg-[#282828] text-white text-[11px] font-medium px-2.5 py-0.5">
                            انتخاب فعلی
                          </span>
                        )}
                        <span
                          className={`text-[11px] font-medium px-2.5 py-0.5 rounded-[999px] ${
                            full
                              ? "bg-error/15 text-error"
                              : active && !locked
                                ? "bg-white/15 text-white"
                                : "bg-card text-text-secondary"
                          }`}
                        >
                          {full ? "ظرفیت امروز تکمیل" : "فعال"}
                        </span>
                      </div>
                      <h2 className="uber-display-sm text-[18px] truncate">{d.name}</h2>
                    </div>
                  </div>

                  {!locked ? (
                    <div
                      className={`text-[13px] leading-6 mb-5 ${
                        active && !locked ? "text-[#afafaf]" : "text-text-secondary"
                      }`}
                    >
                      تحویل تا {toFaNum(d.deliveryMins)} دقیقه ·{" "}
                      {d.deliveryFee === "free"
                        ? "ارسال رایگان"
                        : `${toFaNum(d.deliveryFee)} تومان ارسال`}
                    </div>
                  ) : (
                    <div className="text-[13px] text-text-secondary leading-6 mb-5">
                      برای دیدن فروشگاه و قیمت‌ها اشتراک حرفه‌ای لازم است
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => navigate(locked ? "/subscription" : `/distributors/${d.id}`)}
                  className={`relative z-20 w-full min-h-11 px-5 rounded-[999px] text-[14px] font-medium transition-colors ${
                    active && !locked
                      ? "bg-white text-black hover:bg-[#e2e2e2]"
                      : "bg-ink text-inverse hover:bg-[#282828]"
                  }`}
                >
                  {locked ? "فعال‌سازی اشتراک حرفه‌ای" : full ? "مشاهده کالاها" : "ورود به فروشگاه"}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
