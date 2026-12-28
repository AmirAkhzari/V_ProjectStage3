import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { IconChevronRight, IconSearch } from "@/components/icons";
import DealTile from "@/components/catalog/DealTile";
import ProductSheet from "@/components/catalog/ProductSheet";
import { productToCartItem } from "@/data/catalog";
import type { Product } from "@/types";
import { goBack } from "@/lib/navigation";
import { toFaNum } from "@/lib/format";
import { getDistributor } from "@/lib/distributors";
import { useAppStore, useCartMeta } from "@/store/useAppStore";

export default function CategoryPage() {
  const { name = "نوشیدنی" } = useParams();
  const categoryName = decodeURIComponent(name);
  const navigate = useNavigate();
  const distributorId = useAppStore((s) => s.distributorId);
  const distributors = useAppStore((s) => s.distributors);
  const catalogs = useAppStore((s) => s.catalogs);
  const loadCatalog = useAppStore((s) => s.loadCatalog);
  const addItem = useAppStore((s) => s.addItem);
  const inc = useAppStore((s) => s.inc);
  const distributor = getDistributor(distributorId, distributors);
  const [openProduct, setOpenProduct] = useState<Product | null>(null);

  useEffect(() => {
    void loadCatalog(distributorId);
  }, [distributorId, loadCatalog]);

  const stockCategories = catalogs[distributorId]?.categories ?? [];
  const catalog = useMemo(() => {
    return (catalogs[distributorId]?.products ?? []).filter(
      (product) => categoryName === "همه" || product.category === categoryName,
    );
  }, [catalogs, distributorId, categoryName]);
  const { items, qty, total } = useCartMeta();
  const counts = useMemo(() => Object.fromEntries(items.map((i) => [i.id, i.qty])), [items]);
  const isOos = (product: Product) => product.available === false;

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-page relative">
      {openProduct && (
        <ProductSheet
          product={openProduct}
          cartTotal={total}
          isOos={isOos(openProduct)}
          onClose={() => setOpenProduct(null)}
          onAdd={(count) => {
            if (isOos(openProduct)) return;
            if (counts[openProduct.id]) {
              for (let i = 0; i < count; i++) inc(openProduct.id);
            } else {
              addItem(productToCartItem(openProduct, count));
            }
            setOpenProduct(null);
          }}
        />
      )}
      <div className="bg-card border-b border-border/70">
        <div className="max-w-[1200px] mx-auto px-4 md:px-8 pt-3 pb-2 flex items-center gap-3">
          <button
            type="button"
            onClick={() => goBack(navigate)}
            className="size-11 rounded-[999px] bg-fill hover:bg-[#e2e2e2] flex items-center justify-center text-text-primary shrink-0"
            aria-label="بازگشت"
          >
            <IconChevronRight size={18} />
          </button>
          <button
            type="button"
            onClick={() => navigate("/search")}
            className="flex-1 min-h-11 flex items-center gap-2.5 bg-fill rounded-[999px] px-4 text-text-secondary text-[14px]"
          >
            <IconSearch size={16} /> جستجو در {distributor?.name ?? "شرکت انتخاب‌شده"}
          </button>
        </div>
        <div className="max-w-[1200px] mx-auto flex gap-2 overflow-x-auto no-scrollbar px-4 md:px-8 py-2.5">
          {stockCategories.map((sub) => (
            <button
              key={sub}
              type="button"
              onClick={() => navigate(`/category/${encodeURIComponent(sub)}`)}
              className={`px-4 min-h-9 whitespace-nowrap text-[14px] font-medium rounded-[999px] transition-colors ${
                sub === categoryName
                  ? "bg-[#1e40af] text-white"
                  : "bg-fill text-text-primary hover:bg-[#dbeafe]"
              }`}
            >
              {sub}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-[1200px] mx-auto p-4 md:px-8 pb-24">
          {catalog.length === 0 ? (
            <p className="text-center text-[14px] text-text-secondary pt-12 px-6">
              {categoryName} در موجودی {distributor?.name ?? "این شرکت"} نیست. دسته دیگری را انتخاب کنید یا به فروشگاه بروید.
            </p>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5">
              {catalog.map((p) => {
                const oos = isOos(p);
                return (
                  <DealTile
                    key={p.id}
                    product={p}
                    count={counts[p.id] ?? 0}
                    disabled={oos}
                    onOpen={() => setOpenProduct(p)}
                    onAdd={() => {
                      if (!oos) addItem(productToCartItem(p));
                    }}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>

      {qty > 0 && (
        <div className="sticky bottom-0 inset-x-0 uber-glass border-t px-4 md:px-8 py-3">
          <div className="max-w-[1200px] mx-auto flex items-center justify-between">
            <span className="text-[14px] font-medium">
              {toFaNum(qty)} کارتن · {toFaNum(total)} تومان
            </span>
            <button
              type="button"
              onClick={() => navigate("/cart")}
              className="px-5 py-2 rounded-[999px] bg-ink text-inverse text-[14px] font-medium"
            >
              مشاهده سبد خرید
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
