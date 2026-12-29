import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { IconMinus, IconPlus, IconTrash } from "@/components/icons";
import { productToCartItem } from "@/data/catalog";
import { toFaNum } from "@/lib/format";
import { getDistributor } from "@/lib/distributors";
import { useAppStore, useCartMeta } from "@/store/useAppStore";
import Button from "@/components/ui/Button";
import EmptyState from "@/components/ui/EmptyState";
import { IlluCart } from "@/components/illustrations";
import ProductImage from "@/components/ui/ProductImage";
import Price from "@/components/ui/Price";

export default function CartPage() {
  const navigate = useNavigate();
  const { items, total, minMet, qty, minOrder } = useCartMeta();
  const inc = useAppStore((s) => s.inc);
  const dec = useAppStore((s) => s.dec);
  const remove = useAppStore((s) => s.remove);
  const addItem = useAppStore((s) => s.addItem);
  const distId = useAppStore((s) => s.distributorId);
  const distributors = useAppStore((s) => s.distributors);
  const catalogs = useAppStore((s) => s.catalogs);
  const loadCatalog = useAppStore((s) => s.loadCatalog);
  const cityMismatch = useAppStore((s) => s.cityMismatch);
  const dist = getDistributor(distId, distributors);

  useEffect(() => {
    if (distId) void loadCatalog(distId);
  }, [distId, loadCatalog]);

  const prev =
    items.length > 0
      ? (catalogs[distId]?.products ?? []).filter((p) => p.lastOrder).slice(0, 4)
      : [];
  const progress = Math.min(total / minOrder, 1);

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-page" dir="rtl">
      <div className="bg-card px-4 md:px-8 py-4 border-b border-border/70">
        <div className="max-w-4xl mx-auto">
          <div className="text-[12px] text-text-secondary">سبد خرید از</div>
          <div className="uber-display-md text-[24px] text-text-primary mt-0.5">
            {dist?.name ?? "شرکت پخش"}
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto pb-6">
        <div className="max-w-4xl mx-auto p-4 md:p-8">
          {items.length === 0 && (
            <EmptyState
              icon={<IlluCart />}
              title="سبد خرید شما خالی است"
              body="کالای مورد نظر را از فروشگاه شرکت پخش انتخاب کنید"
            />
          )}

          {items.length > 0 && (
            <div className="space-y-4">
              {cityMismatch && (
                <div className="uber-card-dark p-4 text-[13px] leading-6">
                  شرکت پخش اصلی این شهر را پوشش نمی‌دهد. آدرس را عوض کنید یا اشتراک حرفه‌ای بگیرید.
                </div>
              )}

              {!minMet && (
                <div className="uber-card-soft p-4">
                  <div className="text-[13px] text-text-secondary mb-2.5">
                    تا حداقل سفارش: <strong className="text-text-primary font-bold">{toFaNum(minOrder - total)}</strong> تومان مانده
                  </div>
                  <div className="h-2 rounded-[999px] bg-card overflow-hidden">
                    <div className="h-full bg-ink transition-all" style={{ width: `${progress * 100}%` }} />
                  </div>
                </div>
              )}

              <div className="uber-card-content border border-border/70 overflow-hidden divide-y divide-border/70">
                {items.map((item) => (
                  <div key={item.id} className="flex items-center gap-4 p-4">
                    <ProductImage
                      src={item.img}
                      alt={item.name}
                      className="w-[72px] h-[72px] rounded-[12px] bg-surface-gray p-1 shrink-0"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="text-[14px] font-medium line-clamp-2">{item.name}</div>
                      <div className="text-[12px] text-text-secondary mt-0.5">
                        {toFaNum(item.unitsPerCarton)} عدد / کارتن
                      </div>
                      <div className="mt-1">
                        <Price value={item.price * item.qty} size="sm" />
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => (item.qty > 1 ? dec(item.id) : remove(item.id))}
                        className="size-10 rounded-[999px] bg-fill text-error flex items-center justify-center hover:bg-[#e2e2e2]"
                        aria-label="کاهش کارتن"
                      >
                        {item.qty > 1 ? <IconMinus color="currentColor" /> : <IconTrash />}
                      </button>
                      <div className="text-center font-bold text-[15px] min-w-10">
                        {toFaNum(item.qty)}
                        <div className="text-[10px] font-normal text-text-secondary">کارتن</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => inc(item.id)}
                        className="size-10 rounded-[999px] bg-[#3b82f6] text-white flex items-center justify-center hover:bg-[#2563eb]"
                        aria-label="افزایش کارتن"
                      >
                        <IconPlus size={16} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {prev.length > 0 && (
            <div className="mt-8">
              <div className="flex justify-between mb-3 items-center min-h-11">
                <span className="uber-display-sm text-[18px]">خریدهای قبلی همین شرکت</span>
                <button
                  type="button"
                  onClick={() => navigate(dist ? `/distributors/${dist.id}` : "/")}
                  className="text-xs font-medium px-4 py-2 rounded-[999px] bg-fill hover:bg-[#e2e2e2]"
                >
                  مشاهده فروشگاه
                </button>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {prev.map((p) => (
                  <div key={p.id} className="uber-card-soft p-3.5 flex items-center gap-3">
                    <ProductImage src={p.img} alt={p.name} className="w-14 h-14 rounded-[12px] bg-card p-1" />
                    <div className="flex-1 min-w-0">
                      <div className="text-[13px] font-medium line-clamp-1">{p.name}</div>
                      <div className="text-[11px] text-text-secondary">
                        × {toFaNum(p.unitsPerCarton)} عدد / کارتن
                      </div>
                      <div className="text-[13px] font-bold mt-0.5">
                        {toFaNum(p.price)} تومان / کارتن
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => addItem(productToCartItem(p))}
                      className="size-10 rounded-[999px] flex items-center justify-center bg-[#3b82f6] text-white hover:bg-[#2563eb]"
                      aria-label="افزودن کارتن"
                    >
                      <IconPlus size={16} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="bg-card border-t border-border p-4 md:px-8">
        <div className="max-w-4xl mx-auto">
          {items.length > 0 && (
            <div className="flex justify-between items-baseline mb-3">
              <span className="text-[14px] text-text-secondary">جمع کل ({toFaNum(qty)} کارتن)</span>
              <div className="uber-display-md text-[24px]">
                {toFaNum(total)} <span className="text-xs font-normal text-text-secondary">تومان</span>
              </div>
            </div>
          )}
          <Button
            variant="large-rounded"
            disabled={items.length > 0 && !cityMismatch && !minMet}
            onClick={() => {
              if (!items.length) navigate(dist ? `/distributors/${dist.id}` : "/");
              else if (cityMismatch) navigate("/subscription");
              else if (minMet) navigate("/checkout");
            }}
          >
            {!items.length
              ? "رفتن به فروشگاه"
              : cityMismatch
                ? "رفع محدودیت شهر"
                : minMet
                  ? "ادامه فرآیند خرید"
                  : "تکمیل سبد تا حداقل سفارش"}
          </Button>
        </div>
      </div>
    </div>
  );
}
