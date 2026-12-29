import { useEffect, useMemo, useRef, useState } from "react";
import { Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import DeliverySlotSheet from "@/components/catalog/DeliverySlotSheet";
import ProductSheet from "@/components/catalog/ProductSheet";
import BrandedWaitScreen from "@/components/ui/BrandedWaitScreen";
import ProductImage from "@/components/ui/ProductImage";
import Spinner from "@/components/ui/Spinner";
import {
  IconBag,
  IconCalendar,
  IconChevronRight,
  IconClock,
  IconInfo,
  IconMapPin,
  IconMinus,
  IconPlus,
  IconSearch,
  IconTrash,
} from "@/components/icons";
import { productToCartItem } from "@/data/catalog";
import { storeSlotNotice } from "@/lib/delivery";
import { goBack } from "@/lib/navigation";
import { toFaDigits, toFaNum, normalizePersian } from "@/lib/format";
import { distributorServesCity, getDistributor, userCity } from "@/lib/distributors";
import { canAccessDistributor } from "@/lib/plan";
import type { Product } from "@/types";
import { useAppStore, useCartMeta } from "@/store/useAppStore";

const START_SECONDS = 37 * 60 + 51;

type StoreTab = "menu" | "info";

export default function DistributorStorePage() {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const distributors = useAppStore((s) => s.distributors);
  const catalogs = useAppStore((s) => s.catalogs);
  const ensureDistributor = useAppStore((s) => s.ensureDistributor);
  const loadCatalog = useAppStore((s) => s.loadCatalog);
  const distributor = getDistributor(id, distributors);
  const { items, qty, total, minMet, minOrder } = useCartMeta();
  const addItem = useAppStore((s) => s.addItem);
  const inc = useAppStore((s) => s.inc);
  const dec = useAppStore((s) => s.dec);
  const remove = useAppStore((s) => s.remove);
  const distributorId = useAppStore((s) => s.distributorId);
  const setDistributor = useAppStore((s) => s.setDistributor);
  const setToast = useAppStore((s) => s.setToast);
  const rememberStore = useAppStore((s) => s.rememberStore);
  const deliverySlot = useAppStore((s) => s.deliverySlot);
  const setDeliverySlot = useAppStore((s) => s.setDeliverySlot);
  const addresses = useAppStore((s) => s.addresses);
  const selectedAddressId = useAppStore((s) => s.selectedAddressId);

  const [ready, setReady] = useState(Boolean(distributor && catalogs[id]));
  const [missing, setMissing] = useState(false);
  const [query, setQuery] = useState(params.get("q") ?? "");
  const [activeTab, setActiveTab] = useState<StoreTab>("menu");
  const [activeCategory, setActiveCategory] = useState<string>("");
  const [sheet, setSheet] = useState<"info" | "switch" | "delivery" | "product" | null>(null);
  const [pendingProduct, setPendingProduct] = useState<Product | null>(null);
  const [pendingQty, setPendingQty] = useState(1);
  const [openProduct, setOpenProduct] = useState<Product | null>(null);
  const [remain, setRemain] = useState(START_SECONDS);
  const [switching, setSwitching] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const sectionRefs = useRef<Record<string, HTMLElement | null>>({});

  const plan = useAppStore((s) => s.plan);
  const primaryDistributorId = useAppStore((s) => s.primaryDistributorId);
  const city = userCity(addresses, selectedAddressId);
  const servesCity = distributor ? distributorServesCity(distributor, city) : false;
  const selected = distributor?.id === distributorId;
  const full = distributor?.status === "full";
  const addBlocked = !distributor || full || (Boolean(city) && !servesCity);
  const selectedSlot = deliverySlot?.distributorId === distributor?.id ? deliverySlot : null;
  const marketplaceLocked = Boolean(id) && !canAccessDistributor(plan, primaryDistributorId, id);
  const cartDistributor = getDistributor(distributorId, distributors);

  useEffect(() => {
    if (distributor) rememberStore(distributor.id);
  }, [distributor, rememberStore]);

  useEffect(() => {
    if (marketplaceLocked) return;
    let live = true;
    void (async () => {
      const found = await ensureDistributor(id);
      if (!live) return;
      if (!found) {
        setMissing(true);
        return;
      }
      await loadCatalog(id, true);
      if (live) setReady(true);
    })();
    return () => {
      live = false;
    };
  }, [id, ensureDistributor, loadCatalog, marketplaceLocked]);

  useEffect(() => {
    const timer = window.setInterval(() => setRemain((value) => (value > 0 ? value - 1 : 0)), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const catalog = catalogs[id]?.products ?? [];
  const categories = catalogs[id]?.categories ?? [];
  const deals = useMemo(
    () => catalog.filter((product) => product.disc).sort((a, b) => (b.disc ?? 0) - (a.disc ?? 0)),
    [catalog],
  );
  const counts = useMemo(() => Object.fromEntries(items.map((item) => [item.id, item.qty])), [items]);
  const remaining = Math.max(0, minOrder - total);
  const needle = normalizePersian(query.trim());

  const visible = (product: Product) => {
    if (!needle) return true;
    return [product.name, product.brand, product.category, product.subCategory].some((value) =>
      normalizePersian(value).includes(needle),
    );
  };

  const visibleDeals = deals.filter(visible);

  const navCategories = useMemo(() => {
    const list: string[] = [];
    if (visibleDeals.length > 0) list.push("پیشنهادهای ویژه");
    for (const cat of categories) {
      const hasAny = catalog.some(
        (p) => p.category === cat && visible(p) && !visibleDeals.some((d) => d.id === p.id),
      );
      if (hasAny) list.push(cat);
    }
    return list;
  }, [categories, catalog, visibleDeals, needle]);

  useEffect(() => {
    if (!activeCategory && navCategories.length > 0) {
      setActiveCategory(navCategories[0]);
    }
  }, [navCategories, activeCategory]);

  const scrollToCategory = (cat: string) => {
    setActiveCategory(cat);
    setActiveTab("menu");
    const el = sectionRefs.current[cat];
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const commitAdd = async (product: Product, clearCart = false, addQty = pendingQty) => {
    if (!distributor) return;
    const switchingNow = distributor.id !== distributorId;
    if (switchingNow) setSwitching(true);
    try {
      if (switchingNow && !setDistributor(distributor.id, clearCart)) return;
      addItem(productToCartItem(product, addQty));
      if (switchingNow) await loadCatalog(distributor.id, true);
      setPendingProduct(null);
      setPendingQty(1);
      setOpenProduct(null);
      setSheet(null);
    } finally {
      if (switchingNow) setSwitching(false);
    }
  };

  const tryAdd = (product: Product, addQty = 1) => {
    if (!distributor) return;
    if (product.available === false) {
      setToast("این کالا فعلاً موجود نیست");
      return;
    }
    if (full) {
      setToast("ظرفیت امروز این شرکت پخش تکمیل شده");
      return;
    }
    if (city && !servesCity) {
      setToast("این شرکت پخش در شهر شما فعال نیست");
      return;
    }
    if (distributor.id !== distributorId && items.length) {
      setPendingProduct(product);
      setPendingQty(addQty);
      setOpenProduct(null);
      setSheet("switch");
      return;
    }
    commitAdd(product, false, addQty);
  };

  if (marketplaceLocked) return <Navigate to="/subscription" replace />;
  if (missing) return <Navigate to="/" replace />;
  if (!distributor || !ready) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-text-secondary bg-page">
        <Spinner className="size-7 text-accent" />
        <span className="text-sm">در حال بارگذاری فروشگاه...</span>
      </div>
    );
  }

  const deliveryFeeValue = distributor.deliveryFee === "free" ? 0 : distributor.deliveryFee;
  const basketTotal = total + deliveryFeeValue;
  const progress = Math.min(100, (total / minOrder) * 100);

  return (
    <div className="relative flex-1 min-h-0 flex flex-col bg-page">
      {switching && <BrandedWaitScreen overlay />}

      {sheet === "info" && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-end md:items-center justify-center p-0 md:p-6"
          onClick={() => setSheet(null)}
        >
          <div
            className="w-full max-w-md bg-card rounded-t-[16px] md:rounded-[16px] p-6 sheet-up uber-elev-2"
            dir="rtl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="uber-display-md text-[22px] text-center mb-4">مشخصات شرکت پخش</div>
            <dl className="space-y-3 text-[14px]">
              <Row label="نام" value={distributor.name} />
              <Row label="محدوده" value={distributor.area || "—"} />
              <Row label="شهرهای پوشش" value={distributor.cities.join("، ")} />
              <Row label="امتیاز" value={toFaNum(distributor.rating)} />
              <Row label="زمان ارسال" value={`تا ${toFaNum(distributor.deliveryMins)} دقیقه`} />
              <Row label="حداقل سبد" value={`${toFaNum(distributor.minBasket)} تومان`} />
              <Row
                label="هزینه ارسال"
                value={distributor.deliveryFee === "free" ? "رایگان" : `${toFaNum(distributor.deliveryFee)} تومان`}
              />
              <Row label="وضعیت" value={full ? "ظرفیت امروز تکمیل" : "فعال"} />
            </dl>
            <button
              type="button"
              onClick={() => setSheet(null)}
              className="w-full min-h-11 mt-6 rounded-[999px] bg-fill font-medium text-text-primary hover:bg-[#e2e2e2]"
            >
              بستن
            </button>
          </div>
        </div>
      )}

      {sheet === "switch" && pendingProduct && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-end md:items-center justify-center p-0 md:p-6"
          onClick={() => {
            setSheet(null);
            setPendingProduct(null);
          }}
        >
          <div
            className="w-full max-w-md bg-card rounded-t-[16px] md:rounded-[16px] p-6 sheet-up uber-elev-2"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="uber-display-md text-[22px] text-center mb-3">تغییر شرکت پخش</div>
            <p className="text-[14px] text-text-secondary leading-6 mb-5">
              سبد خرید مربوط به شرکت پخش دیگری است. قیمت‌ها با این شرکت هماهنگ می‌شوند یا سبد خالی می‌شود.
            </p>
            <button
              type="button"
              onClick={() => commitAdd(pendingProduct)}
              className="w-full min-h-[48px] rounded-[999px] bg-ink text-inverse font-medium mb-2.5"
            >
              اعمال شرکت جدید و افزودن
            </button>
            <button
              type="button"
              onClick={() => commitAdd(pendingProduct, true)}
              className="w-full min-h-[48px] rounded-[999px] bg-fill text-error font-medium mb-2"
            >
              خالی کردن سبد و افزودن
            </button>
            <button
              type="button"
              onClick={() => {
                setSheet(null);
                setPendingProduct(null);
              }}
              className="w-full h-11 rounded-[999px] text-text-secondary"
            >
              انصراف
            </button>
          </div>
        </div>
      )}

      {sheet === "product" && openProduct && (
        <ProductSheet
          product={openProduct}
          seller={distributor.name}
          cartTotal={total}
          disabled={addBlocked}
          onClose={() => {
            setSheet(null);
            setOpenProduct(null);
          }}
          onAdd={(count) => tryAdd(openProduct, count)}
        />
      )}

      {sheet === "delivery" && (
        <DeliverySlotSheet
          distributorId={distributor.id}
          fee={distributor.deliveryFee}
          saved={selectedSlot}
          onClose={() => setSheet(null)}
          onSave={(slot) => {
            setDeliverySlot(slot);
            setSheet(null);
          }}
        />
      )}

      {/* Top Glass Bar */}
      <div className="uber-glass border-b shrink-0 z-30" dir="rtl">
        <div className="max-w-[1200px] mx-auto px-4 md:px-8 py-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => goBack(navigate)}
              className="size-10 rounded-[999px] bg-fill flex items-center justify-center text-text-primary hover:bg-[#e2e2e2] shrink-0"
              aria-label="بازگشت"
            >
              <IconChevronRight size={18} />
            </button>
            <span className="font-bold text-[15px] truncate">{distributor.name}</span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setSheet("delivery")}
              className="min-h-10 px-3.5 rounded-[999px] bg-fill hover:bg-[#e2e2e2] flex items-center gap-1.5 text-[13px] font-medium"
              aria-label="انتخاب زمان تحویل"
            >
              <IconCalendar />
              <span className="hidden sm:inline">{selectedSlot ? selectedSlot.dayTitle : "زمان تحویل"}</span>
            </button>
            <button
              type="button"
              onClick={() => setSheet("info")}
              className="size-10 rounded-[999px] bg-fill flex items-center justify-center text-text-primary hover:bg-[#e2e2e2]"
              aria-label="مشخصات"
            >
              <IconInfo />
            </button>
          </div>
        </div>
      </div>

      {/* Main Scrollable Storefront */}
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto pb-16" dir="rtl">
        {/* Just Eat-inspired Storefront Hero Banner (Midnight Navy) */}
        <section className="relative bg-[#172554] text-white overflow-hidden">
          <img
            src="/images/banners/distributor-cover.jpg"
            alt=""
            aria-hidden
            className="absolute inset-0 w-full h-full object-cover opacity-35"
          />
          <div
            aria-hidden
            className="absolute inset-0 bg-gradient-to-t from-[#172554] via-[#172554]/80 to-[#172554]/55"
          />
          <div className="relative z-10 max-w-[1200px] mx-auto px-4 md:px-8 pt-6 pb-8">
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-6">
              <div className="flex items-start gap-4">
                <div
                  className={`size-18 sm:size-20 rounded-[16px] text-[13px] font-bold flex items-center justify-center text-center whitespace-pre-line shrink-0 border border-white/20 ${
                    distributor.logoTone === "accent"
                      ? "bg-white text-[#1e40af]"
                      : "bg-[#1e40af] text-white"
                  }`}
                >
                  {distributor.logoText}
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2 mb-2">
                    {distributor.pro && (
                      <span className="rounded-[999px] bg-[#3b82f6] text-white text-[11px] font-bold px-2.5 py-0.5">
                        Pro
                      </span>
                    )}
                    {(distributor.isPrimary || distributor.id === primaryDistributorId) && (
                      <span className="rounded-[999px] bg-[#1e40af] text-white text-[11px] font-medium px-3 py-0.5">
                        شرکت پخش اصلی
                      </span>
                    )}
                    {selected && (
                      <span className="rounded-[999px] border border-white/35 text-white text-[11px] font-medium px-3 py-0.5">
                        انتخاب فعلی
                      </span>
                    )}
                    <span
                      className={`rounded-[999px] text-[11px] font-medium px-3 py-0.5 ${
                        full ? "bg-error/25 text-[#fca5a5]" : "bg-white/15 text-[#dbeafe]"
                      }`}
                    >
                      {full ? "ظرفیت امروز تکمیل" : "آماده پذیرش سفارش"}
                    </span>
                  </div>
                  <h1 className="uber-display-xl text-[26px] sm:text-[36px] text-white">
                    {distributor.name}
                    {distributor.area ? ` — ${distributor.area}` : ""}
                  </h1>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px] text-[#afafaf] mt-2">
                    <span className="text-white font-medium">★ {toFaNum(distributor.rating)}</span>
                    <span className="inline-flex items-center gap-1">
                      <IconClock size={14} /> تحویل تا {toFaNum(distributor.deliveryMins)} دقیقه
                    </span>
                    <span>
                      {distributor.deliveryFee === "free"
                        ? "ارسال رایگان"
                        : `هزینه ارسال ${toFaNum(distributor.deliveryFee)} تومان`}
                    </span>
                    <span>حداقل سبد {toFaNum(distributor.minBasket)} تومان</span>
                  </div>
                </div>
              </div>

              {/* Delivery Slot Quick Pill */}
              {!full && servesCity && (
                <button
                  type="button"
                  onClick={() => setSheet("delivery")}
                  className="uber-glass-dark rounded-[16px] px-4 py-3 text-right hover:bg-white/15 transition-colors shrink-0 max-w-sm"
                >
                  <div className="text-[11px] text-[#afafaf] mb-0.5">بازه تحویل در فروشگاه</div>
                  <div className="text-[13px] font-medium text-white">
                    {selectedSlot ? storeSlotNotice(selectedSlot) : "انتخاب روز و ساعت تحویل ←"}
                  </div>
                </button>
              )}
            </div>

            {/* Storefront Tabs (Menu vs Info) */}
            <div className="flex items-center gap-2 mt-6 pt-4 border-t border-white/15">
              <button
                type="button"
                onClick={() => setActiveTab("menu")}
                className={`px-5 py-2 rounded-[999px] text-[14px] font-medium transition-colors ${
                  activeTab === "menu"
                    ? "bg-[#3b82f6] text-white"
                    : "bg-white/10 text-white hover:bg-white/20"
                }`}
              >
                لیست کالاها ({toFaNum(catalog.length)})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("info")}
                className={`px-5 py-2 rounded-[999px] text-[14px] font-medium transition-colors ${
                  activeTab === "info"
                    ? "bg-[#3b82f6] text-white"
                    : "bg-white/10 text-white hover:bg-white/20"
                }`}
              >
                پروفایل و شرایط شرکت
              </button>
            </div>
          </div>
        </section>

        {/* Status Alerts */}
        {(full || (city && !servesCity)) && (
          <div className="max-w-[1200px] mx-auto px-4 md:px-8 pt-4">
            {full && (
              <p className="text-[13px] text-error bg-fill rounded-[12px] px-4 py-3">
                ظرفیت امروز این شرکت تکمیل شده؛ می‌توانید کالاها را ببینید ولی فعلاً قابل سفارش نیست.
              </p>
            )}
            {city && !servesCity && (
              <p className="text-[13px] text-error bg-fill rounded-[12px] px-4 py-3">
                این شرکت پخش در شهر شما ({city}) فعال نیست.
              </p>
            )}
          </div>
        )}

        {activeTab === "info" ? (
          /* Distributor Profile & Info Tab */
          <div className="max-w-[1200px] mx-auto px-4 md:px-8 py-8 grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="uber-card-soft p-6 space-y-4">
              <h2 className="uber-display-md text-[22px]">مشخصات رسمی شرکت پخش</h2>
              <dl className="space-y-3 text-[14px]">
                <Row label="نام شرکت" value={distributor.name} />
                <Row label="منطقه فعالیت" value={distributor.area || "مرکزی"} />
                <Row label="امتیاز فروشگاه‌ها" value={`★ ${toFaNum(distributor.rating)}`} />
                <Row label="حداقل مبلغ سبد" value={`${toFaNum(distributor.minBasket)} تومان`} />
                <Row
                  label="هزینه ارسال"
                  value={distributor.deliveryFee === "free" ? "رایگان" : `${toFaNum(distributor.deliveryFee)} تومان`}
                />
                <Row label="میانگین زمان ارسال" value={`تا ${toFaNum(distributor.deliveryMins)} دقیقه`} />
              </dl>
            </div>

            <div className="uber-card-content border border-border/70 p-6 space-y-4">
              <h2 className="uber-display-md text-[22px]">شهرهای تحت پوشش و خدمات</h2>
              <div className="flex flex-wrap gap-2">
                {distributor.cities.map((c) => (
                  <span key={c} className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[999px] bg-fill text-[13px] font-medium">
                    <IconMapPin size={13} /> {c}
                  </span>
                ))}
              </div>
              <div className="pt-2 space-y-2 text-[13px] text-text-secondary leading-6">
                <p>• ارسال مستقیم توسط ناوگان شرکت پخش تا درب فروشگاه</p>
                <p>• امکان انتخاب بازه زمانی تحویل پیش از ثبت نهایی سفارش</p>
                {distributor.pro && <p>• دارای نشان Pro: اولویت ظرفیت و ارسال سریع‌تر</p>}
              </div>
              <button
                type="button"
                onClick={() => setActiveTab("menu")}
                className="w-full min-h-11 rounded-[999px] bg-ink text-inverse font-medium text-[14px]"
              >
                بازگشت به لیست کالاها
              </button>
            </div>
          </div>
        ) : (
          /* Just Eat 2-Column Layout: Menu (Left/Start 8 cols) + Sticky Basket Sidebar (Right/End 4 cols) */
          <>
            {/* Sticky Search & Category Anchor Strip */}
            <div className="sticky top-0 z-20 uber-glass border-b">
              <div className="max-w-[1200px] mx-auto px-4 md:px-8 py-3 flex flex-col sm:flex-row sm:items-center gap-3">
                <label className="sm:w-72 bg-fill rounded-[999px] px-4 py-2 flex items-center gap-2.5 text-text-secondary text-[14px] shrink-0">
                  <IconSearch size={16} />
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={`جستجو در ${distributor.name}...`}
                    className="flex-1 bg-transparent outline-none text-text-primary placeholder:text-text-secondary min-w-0"
                  />
                </label>

                <div className="flex items-center gap-2 overflow-x-auto no-scrollbar py-0.5">
                  {navCategories.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => scrollToCategory(cat)}
                      className={`shrink-0 px-4 py-1.5 rounded-[999px] text-[13px] font-medium transition-colors whitespace-nowrap ${
                        activeCategory === cat
                          ? "bg-[#1e40af] text-white"
                          : "bg-fill text-text-primary hover:bg-[#dbeafe]"
                      }`}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="max-w-[1200px] mx-auto px-4 md:px-8 py-6 grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
              {/* Central Menu Column (8 cols) */}
              <div className="lg:col-span-8 space-y-8">
                {visibleDeals.length > 0 && (
                  <section
                    ref={(el) => { sectionRefs.current["پیشنهادهای ویژه"] = el; }}
                    className="scroll-mt-24"
                  >
                    <div className="uber-card-dark px-5 py-3.5 mb-4 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <img
                          src="/images/banners/offer-deals.jpg"
                          alt="تخفیف‌های ویژه"
                          className="size-12 rounded-[10px] object-cover shrink-0 border border-white/15"
                        />
                        <div className="min-w-0">
                          <h2 className="uber-display-sm text-[18px] truncate">ویژه خرید اول و تخفیف‌ها</h2>
                          <p className="text-[12px] text-[#afafaf] truncate">کالاهای تخفیف‌دار امروز این شرکت پخش</p>
                        </div>
                      </div>
                      <div
                        className="flex items-center gap-1.5 text-[13px] font-medium tabular-nums"
                        aria-label="شمارنده تخفیف"
                      >
                        <TimeBox value={Math.floor(remain / 3600)} />
                        <span>:</span>
                        <TimeBox value={Math.floor((remain % 3600) / 60)} />
                        <span>:</span>
                        <TimeBox value={remain % 60} />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                      {visibleDeals.map((product) => (
                        <MenuItemCard
                          key={product.id}
                          product={product}
                          count={selected ? (counts[product.id] ?? 0) : 0}
                          disabled={addBlocked || product.available === false}
                          onOpen={() => { setOpenProduct(product); setSheet("product"); }}
                          onAdd={() => { if (product.available !== false) tryAdd(product); }}
                        />
                      ))}
                    </div>
                  </section>
                )}

                {categories.map((category) => {
                  const products = catalog.filter(
                    (product) =>
                      product.category === category &&
                      visible(product) &&
                      !visibleDeals.some((deal) => deal.id === product.id),
                  );
                  if (!products.length) return null;
                  return (
                    <section
                      key={category}
                      ref={(el) => { sectionRefs.current[category] = el; }}
                      className="scroll-mt-24 pt-4 border-t border-border/60"
                    >
                      <div className="flex items-baseline justify-between mb-4">
                        <h2 className="uber-display-md text-[22px]">{category}</h2>
                        <span className="bg-fill text-text-secondary rounded-[999px] text-[12px] font-medium px-3 py-1">
                          {toFaNum(products.length)} کالا
                        </span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                        {products.map((product) => (
                          <MenuItemCard
                            key={product.id}
                            product={product}
                            count={selected ? (counts[product.id] ?? 0) : 0}
                            disabled={addBlocked || product.available === false}
                            onOpen={() => { setOpenProduct(product); setSheet("product"); }}
                            onAdd={() => { if (product.available !== false) tryAdd(product); }}
                          />
                        ))}
                      </div>
                    </section>
                  );
                })}

                {needle && !catalog.some(visible) && (
                  <p className="text-center text-[14px] text-text-secondary px-4 py-12">
                    کالایی با این جستجو در این شرکت پیدا نشد.
                  </p>
                )}
              </div>

              {/* Sticky Basket Sidebar on Desktop (4 cols — Just Eat Basket Pattern) */}
              <aside className="hidden lg:block lg:col-span-4 sticky top-20">
                <div className="uber-card-content border border-border uber-elev-1 p-5 space-y-4">
                  <div className="flex items-center justify-between border-b border-border/70 pb-3.5">
                    <div>
                      <h3 className="uber-display-sm text-[18px]">سبد خرید شما</h3>
                      <p className="text-[12px] text-text-secondary mt-0.5">{distributor.name}</p>
                    </div>
                    <span className="size-10 rounded-[999px] bg-fill flex items-center justify-center">
                      <IconBag active={qty > 0 && selected} />
                    </span>
                  </div>

                  {!selected && items.length > 0 ? (
                    <div className="uber-card-soft p-4 space-y-3 text-[13px]">
                      <p className="text-text-secondary leading-6">
                        سبد فعلی شما شامل {toFaNum(qty)} کارتن از{" "}
                        <strong className="text-text-primary">{cartDistributor?.name ?? "شرکت دیگر"}</strong>{" "}
                        است. با افزودن کالا از این شرکت می‌توانید سبد را جابه‌جا کنید.
                      </p>
                      <button
                        type="button"
                        onClick={() => navigate("/cart")}
                        className="w-full py-2.5 rounded-[999px] bg-ink text-inverse font-medium"
                      >
                        مشاهده سبد فعلی
                      </button>
                    </div>
                  ) : items.length === 0 ? (
                    <div className="py-10 text-center space-y-2">
                      <div className="text-[15px] font-medium text-text-primary">سبد خرید خالی است</div>
                      <p className="text-[13px] text-text-secondary">
                        برای شروع سفارش، کالاها را از لیست اضافه کنید.
                      </p>
                    </div>
                  ) : (
                    <>
                      {!minMet && (
                        <div className="uber-card-soft p-3 text-[12px]">
                          <div className="text-text-secondary mb-2">
                            <strong className="text-text-primary">{toFaNum(remaining)} تومان</strong> تا حداقل سفارش مانده
                          </div>
                          <div className="h-1.5 rounded-[999px] bg-card overflow-hidden">
                            <div className="h-full bg-[#3b82f6] transition-all" style={{ width: `${progress}%` }} />
                          </div>
                        </div>
                      )}

                      <div className="max-h-[280px] overflow-y-auto divide-y divide-border/60 pr-1">
                        {items.map((item) => (
                          <div key={item.id} className="py-2.5 flex items-center justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="text-[13px] font-medium truncate">{item.name}</div>
                              <div className="text-[12px] text-text-secondary mt-0.5">
                                {toFaNum(item.price * item.qty)} تومان
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => (item.qty > 1 ? dec(item.id) : remove(item.id))}
                                className="size-7 rounded-[999px] bg-fill hover:bg-[#e2e2e2] flex items-center justify-center text-xs"
                                aria-label="کاهش"
                              >
                                {item.qty > 1 ? <IconMinus color="currentColor" /> : <IconTrash />}
                              </button>
                              <span className="w-6 text-center text-[13px] font-bold">{toFaNum(item.qty)}</span>
                              <button
                                type="button"
                                onClick={() => inc(item.id)}
                                className="size-7 rounded-[999px] bg-[#3b82f6] text-white flex items-center justify-center text-xs hover:bg-[#2563eb]"
                                aria-label="افزایش"
                              >
                                <IconPlus size={12} />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="border-t border-border pt-3 space-y-2 text-[13px]">
                        <div className="flex justify-between text-text-secondary">
                          <span>جمع کالاها ({toFaNum(qty)} کارتن)</span>
                          <span>{toFaNum(total)} تومان</span>
                        </div>
                        <div className="flex justify-between text-text-secondary">
                          <span>هزینه ارسال</span>
                          <span>
                            {distributor.deliveryFee === "free"
                              ? "رایگان"
                              : `${toFaNum(distributor.deliveryFee)} تومان`}
                          </span>
                        </div>
                        <div className="flex justify-between text-[15px] font-bold pt-2 border-t border-border/60">
                          <span>مبلغ کل</span>
                          <span>{toFaNum(basketTotal)} تومان</span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => navigate(minMet ? "/checkout" : "/cart")}
                        className="w-full min-h-[48px] rounded-[999px] bg-[#3b82f6] text-white font-medium text-[15px] hover:bg-[#2563eb] transition-colors"
                      >
                        {minMet ? "ادامه و تسویه حساب" : "مشاهده سبد خرید"}
                      </button>
                    </>
                  )}
                </div>
              </aside>
            </div>
          </>
        )}
      </div>

      {/* Mobile Floating Glass Basket Bar */}
      {qty > 0 && selected && (
        <div className="lg:hidden shrink-0 uber-glass border-t px-4 py-3">
          <button
            type="button"
            onClick={() => navigate("/cart")}
            className="w-full flex items-center justify-between gap-4"
          >
            <span className="text-[14px] font-medium">
              {toFaNum(qty)} کارتن · {toFaNum(total)} تومان
            </span>
            <span className="px-5 py-2 rounded-[999px] bg-ink text-inverse text-[13px] font-medium">
              {minMet ? "تکمیل خرید" : `${toFaNum(remaining)} تومان تا ثبت`}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

function MenuItemCard({
  product,
  count,
  disabled,
  onOpen,
  onAdd,
}: {
  product: Product;
  count: number;
  disabled: boolean;
  onOpen: () => void;
  onAdd: () => void;
}) {
  const oos = product.available === false;
  return (
    <div className="bg-card border border-border/70 rounded-[16px] p-3.5 flex items-stretch justify-between gap-3 hover:uber-elev-1 transition-shadow">
      <button type="button" onClick={onOpen} className="flex-1 min-w-0 text-right flex flex-col justify-between">
        <div>
          <div className="flex items-center gap-1.5 mb-1">
            {product.brand ? (
              <span className="text-[11px] text-text-secondary truncate">{product.brand}</span>
            ) : null}
            {product.disc ? (
              <span className="uber-glass-dark text-[10px] font-medium px-2 py-0.5 rounded-[999px]">
                {toFaNum(product.disc)}٪ تخفیف
              </span>
            ) : null}
          </div>
          <h3 className="text-[14px] font-medium leading-5 line-clamp-2 text-text-primary">
            {product.name}
          </h3>
          <div className="text-[11px] text-text-secondary mt-1">
            {product.size ? `${product.size} · ` : ""}× {toFaNum(product.unitsPerCarton)} عدد / کارتن
          </div>
        </div>

        <div className="mt-3 flex items-baseline gap-2">
          <span className="text-[14px] font-bold text-text-primary">
            {toFaNum(product.price)}{" "}
            <span className="text-[11px] font-normal text-text-secondary">تومان</span>
          </span>
          {product.original ? (
            <span className="text-[11px] text-label-tertiary line-through">
              {toFaNum(product.original)}
            </span>
          ) : null}
        </div>
      </button>

      <div className="relative size-[92px] shrink-0 rounded-[12px] bg-surface-gray overflow-hidden">
        <button
          type="button"
          onClick={onOpen}
          className="w-full h-full p-2 flex items-center justify-center"
          aria-label={`مشاهده ${product.name}`}
        >
          <ProductImage src={product.img} alt={product.name} className="w-full h-full rounded-[8px]" />
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={onAdd}
          className="absolute bottom-1.5 left-1.5 z-10 min-w-9 h-9 px-2 rounded-[999px] bg-[#3b82f6] text-white flex items-center justify-center text-[12px] font-bold hover:bg-[#2563eb] disabled:bg-fill disabled:text-label-tertiary transition-colors"
          aria-label={oos ? "ناموجود" : `افزودن یک کارتن ${product.name}`}
        >
          {count ? toFaNum(count) : <IconPlus size={15} />}
        </button>
      </div>
    </div>
  );
}

function TimeBox({ value }: { value: number }) {
  return (
    <span className="min-w-[28px] h-7 px-1.5 rounded-[999px] bg-[#3b82f6] text-white flex items-center justify-center">
      {toFaDigits(String(value).padStart(2, "0"))}
    </span>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 border-b border-border/50 last:border-0">
      <dt className="text-text-secondary shrink-0">{label}</dt>
      <dd className="font-medium text-left">{value}</dd>
    </div>
  );
}
