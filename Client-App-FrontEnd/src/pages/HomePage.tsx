import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import DealTile from "@/components/catalog/DealTile";
import ProductSheet from "@/components/catalog/ProductSheet";
import { DISTRIBUTORS, HOME_BANNERS, productToCartItem } from "@/data/catalog";
import { catalogSections } from "@/lib/catalogSections";
import { type PriceCompareRow } from "@/lib/deals";
import { toFaNum } from "@/lib/format";
import { cityIdFromName, distributorsInCity, getDistributor, userCity } from "@/lib/distributors";
import { canBrowseMarketplace, canComparePrices } from "@/lib/plan";
import { api } from "@/services/client";
import { useAppStore, useCartMeta } from "@/store/useAppStore";
import { IconChevronLeft, IconSearch } from "@/components/icons";
import type { Product } from "@/types";

export default function HomePage() {
  const navigate = useNavigate();
  const { items, qty, total, minMet, minOrder } = useCartMeta();
  const distributorId = useAppStore((s) => s.distributorId);
  const addresses = useAppStore((s) => s.addresses);
  const selectedAddressId = useAppStore((s) => s.selectedAddressId);
  const addItem = useAppStore((s) => s.addItem);
  const inc = useAppStore((s) => s.inc);
  const setToast = useAppStore((s) => s.setToast);
  const distributors = useAppStore((s) => s.distributors);
  const config = useAppStore((s) => s.config);
  const plan = useAppStore((s) => s.plan);
  const primaryDistributorId = useAppStore((s) => s.primaryDistributorId);
  const catalogs = useAppStore((s) => s.catalogs);
  const loadCatalog = useAppStore((s) => s.loadCatalog);
  const openPlanUpsell = useAppStore((s) => s.openPlanUpsell);
  const handleMarketplaceError = useAppStore((s) => s.handleMarketplaceError);
  const cityMismatch = useAppStore((s) => s.cityMismatch);
  const [compareOpen, setCompareOpen] = useState(false);
  const [openProduct, setOpenProduct] = useState<Product | null>(null);
  const [compareRows, setCompareRows] = useState<PriceCompareRow[]>([]);

  const catalogId = distributorId || primaryDistributorId || "";
  const city = userCity(addresses, selectedAddressId);
  const cityDistributors = distributorsInCity(city, distributors).filter(
    (company) => canBrowseMarketplace(plan) || company.id === primaryDistributorId || !primaryDistributorId,
  );
  const selectedDist = getDistributor(catalogId, distributors);
  const remaining = Math.max(0, minOrder - total);
  const comparables = cityDistributors.filter((company) => company.status === "active");
  const cityHasMarketplace =
    distributorsInCity(city, DISTRIBUTORS).filter((company) => company.status === "active").length >= 2;
  const banners = config?.banners.length ? config.banners : HOME_BANNERS;
  const catalog = catalogs[catalogId]?.products ?? [];
  const categories = catalogs[catalogId]?.categories ?? [];
  const deals = useMemo(
    () => catalog.filter((product) => product.disc).sort((a, b) => (b.disc ?? 0) - (a.disc ?? 0)),
    [catalog],
  );
  const sections = useMemo(
    () => catalogSections(catalog, categories, config?.categories),
    [catalog, categories, config],
  );
  const counts = useMemo(() => Object.fromEntries(items.map((item) => [item.id, item.qty])), [items]);
  const addBlocked = selectedDist?.status === "full";
  const isOos = (product: Product) => product.available === false;

  const tryAdd = (product: Product, count = 1) => {
    if (isOos(product)) return;
    if (addBlocked) {
      setToast("ظرفیت امروز این شرکت پخش تکمیل شده");
      return;
    }
    if (counts[product.id]) {
      for (let i = 0; i < count; i++) inc(product.id);
    } else {
      addItem(productToCartItem(product, count));
    }
  };

  useEffect(() => {
    if (catalogId) void loadCatalog(catalogId);
  }, [catalogId, loadCatalog]);

  useEffect(() => {
    const cityId = cityIdFromName(city, config?.cities ?? []);
    if (!cityId || !canComparePrices(plan) || comparables.length < 2) {
      setCompareRows([]);
      return;
    }
    let live = true;
    void (async () => {
      try {
        const rows = await api.getCompare(comparables[0].id, comparables[1].id);
        if (live) setCompareRows(rows.slice(0, 6));
      } catch (err) {
        handleMarketplaceError(err);
        if (live) setCompareRows([]);
      }
    })();
    return () => {
      live = false;
    };
  }, [city, config, distributors, plan, handleMarketplaceError]);

  return (
    <div className="relative flex-1 min-h-0 flex flex-col bg-page">
      {openProduct && (
        <ProductSheet
          product={openProduct}
          seller={selectedDist?.name}
          cartTotal={total}
          disabled={addBlocked || isOos(openProduct)}
          isOos={isOos(openProduct)}
          onClose={() => setOpenProduct(null)}
          onAdd={(count) => {
            tryAdd(openProduct, count);
            setOpenProduct(null);
          }}
        />
      )}

      {compareOpen && comparables.length >= 2 && (
        <div
          className="fixed inset-0 z-40 bg-black/55 flex items-end md:items-center justify-center p-0 md:p-6"
          onClick={() => setCompareOpen(false)}
        >
          <div
            className="w-full max-w-xl bg-card rounded-t-[16px] md:rounded-[16px] p-6 sheet-up max-h-[85%] overflow-y-auto uber-elev-2"
            dir="rtl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="uber-display-md text-[22px] text-center mb-1">مقایسه قیمت شرکت‌ها</div>
            <p className="text-[13px] text-text-secondary text-center mb-5">
              کالاهای مشترک {comparables[0].name} و {comparables[1].name}
            </p>
            {compareRows.length === 0 ? (
              <p className="text-[14px] text-text-secondary text-center py-8">
                کالای مشترکی برای مقایسه نیست.
              </p>
            ) : (
              <div className="space-y-3">
                {compareRows.map((row) => {
                  const leftWins = row.left.price <= row.right.price;
                  return (
                    <div key={row.product.id} className="uber-card-soft p-3.5">
                      <div className="text-[14px] font-medium mb-2.5">{row.product.name}</div>
                      <div className="grid grid-cols-2 gap-2.5">
                        <button
                          type="button"
                          onClick={() => navigate(`/distributors/${row.leftDistributor.id}`)}
                          className={`rounded-[12px] p-3 text-right transition-colors ${
                            leftWins ? "bg-ink text-inverse" : "bg-card text-text-primary"
                          }`}
                        >
                          <div className="text-[11px] opacity-75">{row.leftDistributor.name}</div>
                          <div className="font-bold text-[14px] mt-1">
                            {toFaNum(row.left.price)} تومان
                          </div>
                        </button>
                        <button
                          type="button"
                          onClick={() => navigate(`/distributors/${row.rightDistributor.id}`)}
                          className={`rounded-[12px] p-3 text-right transition-colors ${
                            !leftWins ? "bg-ink text-inverse" : "bg-card text-text-primary"
                          }`}
                        >
                          <div className="text-[11px] opacity-75">{row.rightDistributor.name}</div>
                          <div className="font-bold text-[14px] mt-1">
                            {toFaNum(row.right.price)} تومان
                          </div>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            <button
              type="button"
              onClick={() => setCompareOpen(false)}
              className="w-full min-h-11 mt-5 rounded-[999px] bg-fill font-medium text-text-primary hover:bg-[#e2e2e2]"
            >
              بستن
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="max-w-[1200px] mx-auto px-4 md:px-8 pt-5 pb-10">
          {/* Search & Distributor Switcher */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 mb-6">
            <button
              type="button"
              onClick={() => navigate("/search")}
              className="flex-1 min-h-12 bg-fill hover:bg-[#e2e2e2] rounded-[999px] px-4 py-2.5 flex items-center gap-3 text-text-secondary text-[15px] transition-colors"
            >
              <IconSearch size={18} />
              <span className="truncate">
                جستجو در {selectedDist?.name ?? "شرکت انتخاب‌شده"}...
              </span>
            </button>
            <button
              type="button"
              onClick={() => navigate("/distributors")}
              className="min-h-12 px-5 rounded-[999px] bg-[#1e40af] text-white text-[14px] font-medium hover:bg-[#172554] flex items-center justify-center gap-1.5 shrink-0"
            >
              <span>تغییر شرکت پخش</span>
              <IconChevronLeft size={15} />
            </button>
          </div>

          {/* Uber Alternating White / Soft / Black Promo Cards */}
          <section className="mb-8" aria-label="بنرهای تبلیغاتی">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {banners.map((banner, index) => {
                const img = banner.imageUrl ?? HOME_BANNERS[index % HOME_BANNERS.length]?.imageUrl;
                const isDark = index % 2 === 0;
                return (
                  <article
                    key={banner.id}
                    className={`rounded-[16px] overflow-hidden flex flex-col justify-between ${
                      isDark ? "bg-[#172554] text-white" : "uber-card-soft"
                    }`}
                  >
                    {img ? (
                      <div className="aspect-[16/9] w-full overflow-hidden">
                        <img
                          src={img}
                          alt={banner.title}
                          className="w-full h-full object-cover"
                        />
                      </div>
                    ) : null}
                    <div className="p-5 flex-1 flex flex-col justify-between">
                      <h2 className="uber-display-md text-[22px] leading-7">{banner.title}</h2>
                      <p className={`text-[13px] mt-2 leading-5 ${isDark ? "text-[#bfdbfe]" : "text-text-secondary"}`}>
                        {banner.subtitle}
                      </p>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>

          {/* Category Pills (category-button) */}
          {sections.length > 0 && (
            <section className="mb-8" dir="rtl" aria-label="دسته‌بندی محصولات">
              <div className="flex gap-2.5 overflow-x-auto no-scrollbar pb-1">
                {sections.map((section) => (
                  <button
                    key={section.title}
                    type="button"
                    onClick={() => navigate(`/category/${encodeURIComponent(section.title)}`)}
                    className="shrink-0 min-h-10 px-4 py-2 rounded-[999px] bg-fill text-ink text-[14px] font-medium hover:bg-ink hover:text-inverse transition-colors"
                  >
                    {section.title}
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Deals Section */}
          {deals.length > 0 && (
            <section className="mb-10" dir="rtl">
              <div className="flex flex-wrap items-center justify-between mb-4 gap-3">
                <div className="flex items-center gap-3">
                  <h2 className="uber-display-lg text-[26px] md:text-[32px]">کالاهای تخفیف‌دار</h2>
                  <span className="bg-fill text-text-primary rounded-[999px] text-[12px] font-medium px-3 py-1">
                    {toFaNum(deals.length)} کالا
                  </span>
                </div>
                {(comparables.length >= 2 || cityHasMarketplace) && (
                  <button
                    type="button"
                    onClick={() => {
                      if (!canComparePrices(plan)) {
                        openPlanUpsell();
                        return;
                      }
                      setCompareOpen(true);
                    }}
                    className="min-h-10 px-4 py-2 rounded-[999px] bg-fill text-ink text-[13px] font-medium hover:bg-ink hover:text-inverse transition-colors"
                  >
                    مقایسه قیمت شرکت‌ها
                  </button>
                )}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5">
                {deals.map((product) => (
                  <DealTile
                    key={product.id}
                    product={product}
                    count={counts[product.id] ?? 0}
                    disabled={addBlocked || isOos(product)}
                    onOpen={() => setOpenProduct(product)}
                    onAdd={() => {
                      if (!isOos(product)) tryAdd(product);
                    }}
                  />
                ))}
              </div>
            </section>
          )}

          {/* Category Sections */}
          {sections.map((section) => (
            <section key={section.title} className="pt-6 pb-8 border-t border-border/60" dir="rtl">
              <div className="flex items-baseline justify-between mb-4">
                <button
                  type="button"
                  onClick={() => navigate(`/category/${encodeURIComponent(section.title)}`)}
                  className="text-right group"
                >
                  <h2 className="uber-display-md text-[24px] group-hover:underline underline-offset-4">
                    {section.title}
                  </h2>
                </button>
                <button
                  type="button"
                  onClick={() => navigate(`/category/${encodeURIComponent(section.title)}`)}
                  className="rounded-[999px] bg-fill text-[12px] font-medium px-3 py-1 hover:bg-[#e2e2e2]"
                >
                  {toFaNum(section.products.length)} کالا
                </button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5">
                {section.products.map((product) => (
                  <DealTile
                    key={product.id}
                    product={product}
                    count={counts[product.id] ?? 0}
                    disabled={addBlocked || isOos(product)}
                    onOpen={() => setOpenProduct(product)}
                    onAdd={() => {
                      if (!isOos(product)) tryAdd(product);
                    }}
                  />
                ))}
              </div>
            </section>
          ))}

          {catalogId && catalog.length === 0 && (
            <div className="uber-card-soft p-6 text-[14px] text-text-secondary">
              کالایی از {selectedDist?.name ?? "شرکت پخش انتخاب‌شده"} برای نمایش نیست.
            </div>
          )}

          {cityMismatch && (
            <section className="pt-4" dir="rtl">
              <div className="uber-card-dark p-6 text-right">
                <div className="uber-display-sm text-[18px] text-white">
                  شرکت پخش اصلی این شهر را پوشش نمی‌دهد
                </div>
                <p className="text-[14px] text-[#afafaf] leading-6 mt-1.5">
                  آدرس را به شهری که شرکت اصلی پوشش می‌دهد برگردانید، یا اشتراک حرفه‌ای بگیرید تا شرکت دیگری انتخاب کنید.
                </p>
                <div className="flex flex-wrap gap-3 mt-4">
                  <button
                    type="button"
                    onClick={() => navigate("/addresses")}
                    className="min-h-11 px-5 rounded-[999px] bg-white text-black text-[14px] font-medium"
                  >
                    تغییر آدرس
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate("/subscription")}
                    className="min-h-11 px-5 rounded-[999px] bg-[#282828] text-white text-[14px] font-medium"
                  >
                    اشتراک حرفه‌ای
                  </button>
                </div>
              </div>
            </section>
          )}
        </div>

        {/* Midnight Navy footer */}
        <footer className="bg-[#172554] text-white text-[13px] py-8 px-4 md:px-8">
          <div className="max-w-[1200px] mx-auto flex flex-wrap items-center justify-between gap-4">
            <span className="font-bold text-[15px]">ویزیتور — سامانه تأمین عمده</span>
            <div className="flex items-center gap-6 text-[#bfdbfe]">
              <button type="button" onClick={() => navigate("/distributors")} className="hover:text-white">
                شرکت‌های پخش
              </button>
              <button type="button" onClick={() => navigate("/subscription")} className="hover:text-white">
                طرح حرفه‌ای
              </button>
              <button type="button" onClick={() => navigate("/support")} className="hover:text-white">
                پشتیبانی
              </button>
            </div>
          </div>
        </footer>
      </div>

      {qty > 0 && (
        <div className="shrink-0 uber-glass border-t px-4 md:px-8 py-3">
          <div className="max-w-[1200px] mx-auto flex flex-col gap-2">
            <div className="flex justify-between items-center text-[13px] gap-3">
              <span>
                {minMet ? (
                  <span className="font-medium text-text-primary">حداقل سفارش تامین شد</span>
                ) : (
                  <span>
                    <strong className="font-bold">{toFaNum(remaining)}</strong> تومان تا ثبت سفارش
                  </span>
                )}
              </span>
              <div className="flex items-center gap-3">
                <span className="text-text-secondary">
                  حداقل سفارش {toFaNum(Math.min(100, Math.round((total / minOrder) * 100)))}٪
                </span>
                {minMet && (
                  <button
                    type="button"
                    onClick={() => navigate("/cart")}
                    className="px-4 py-1.5 rounded-[999px] bg-[#3b82f6] hover:bg-[#2563eb] text-white text-[13px] font-medium"
                  >
                    تکمیل خرید
                  </button>
                )}
              </div>
            </div>
            <div className="h-1.5 rounded-[999px] bg-fill overflow-hidden">
              <div
                className="h-full bg-[#3b82f6] transition-all"
                style={{ width: `${Math.min(100, (total / minOrder) * 100)}%` }}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
