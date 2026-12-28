import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { IconChevronRight, IconSearch, IconX } from "@/components/icons";
import { SEARCH_CATEGORIES, TRENDING } from "@/data/catalog";
import { api } from "@/services/client";
import { shouldUseHttpApi } from "@/services/http";
import { goBack } from "@/lib/navigation";
import { toFaNum } from "@/lib/format";
import { getDistributor } from "@/lib/distributors";
import type { Product } from "@/types";
import ProductImage from "@/components/ui/ProductImage";
import EmptyState from "@/components/ui/EmptyState";
import Skeleton from "@/components/ui/Skeleton";
import { IlluSearch } from "@/components/illustrations";
import { useAppStore } from "@/store/useAppStore";

export default function SearchPage() {
  const navigate = useNavigate();
  const distributorId = useAppStore((s) => s.distributorId);
  const distributors = useAppStore((s) => s.distributors);
  const catalogs = useAppStore((s) => s.catalogs);
  const config = useAppStore((s) => s.config);
  const loadCatalog = useAppStore((s) => s.loadCatalog);
  const distributor = getDistributor(distributorId, distributors);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Product[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void loadCatalog(distributorId).catch(() => {});
  }, [distributorId, loadCatalog]);

  const stockCategories = useMemo(
    () => new Set(catalogs[distributorId]?.categories ?? []),
    [catalogs, distributorId],
  );
  const fallbackImages = useMemo(
    () => Object.fromEntries(SEARCH_CATEGORIES.map((cat) => [cat.label, cat.img])),
    [],
  );
  const categories = (
    config?.categories
      .filter((cat) => cat.showInSearch)
      .map((cat) => ({
        label: cat.name,
        img: cat.imageUrl || fallbackImages[cat.name] || SEARCH_CATEGORIES[0].img,
      })) ?? SEARCH_CATEGORIES
  ).filter((cat) => stockCategories.has(cat.label));

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    let active = true;
    setSearchError(false);
    setResults([]);
    if (!query.trim()) {
      setLoading(false);
      return () => { active = false; };
    }
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const found = await api.searchProducts(query, distributorId);
        if (active) setResults(found);
      } catch {
        if (active) setSearchError(true);
      } finally {
        if (active) setLoading(false);
      }
    }, 120);
    return () => { active = false; clearTimeout(t); };
  }, [query, distributorId]);

  return (
    <div className="flex-1 flex flex-col bg-page min-h-0">
      <div className="border-b border-border/70 bg-card">
        <div className="max-w-[1200px] mx-auto p-3 sm:px-8 flex items-center gap-3">
          <button
            type="button"
            onClick={() => goBack(navigate)}
            className="size-11 rounded-[999px] bg-fill hover:bg-[#e2e2e2] flex items-center justify-center text-text-primary shrink-0"
            aria-label="بازگشت"
          >
            <IconChevronRight size={18} />
          </button>
          <div className="flex-1 flex items-center gap-2.5 bg-fill rounded-[8px] border-2 border-transparent focus-within:border-ink px-4 min-h-12">
            <IconSearch size={18} />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`جستجو در ${distributor?.name ?? "شرکت انتخاب‌شده"}`}
              className="flex-1 bg-transparent outline-none min-h-11 text-[16px]"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="size-9 rounded-[999px] hover:bg-[#e2e2e2] flex items-center justify-center"
                aria-label="پاک کردن"
              >
                <IconX size={16} />
              </button>
            )}
          </div>
        </div>
      </div>

      {query.trim() ? (
        <div className="flex-1 overflow-y-auto">
          <div className="max-w-[1200px] mx-auto p-4 sm:px-8">
            {shouldUseHttpApi() && (
              <p className="text-[12px] text-text-secondary mb-3">
                جستجو در حداکثر ۱۰۰۰ کالای کاتالوگ این شرکت انجام می‌شود.
              </p>
            )}
            {loading && (
              <div className="space-y-3">
                <Skeleton className="h-20 rounded-[16px]" />
                <Skeleton className="h-20 rounded-[16px]" />
                <Skeleton className="h-20 rounded-[16px]" />
              </div>
            )}
            {!loading && searchError && (
              <p role="alert" className="text-center text-[13px] text-text-secondary py-8">
                دریافت نتایج جستجو امکان‌پذیر نیست. لطفاً دوباره تلاش کنید.
              </p>
            )}
            {!loading && !searchError && results.length === 0 && (
              <EmptyState
                icon={<IlluSearch />}
                title="در این شرکت پیدا نشد"
                body={`${distributor?.name ?? "شرکت انتخاب‌شده"} این کالا را موجود ندارد.`}
              />
            )}
            {!loading && results.length > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {results.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => navigate(`/distributors/${distributorId}?q=${encodeURIComponent(p.name)}`)}
                    className="w-full flex items-center gap-3.5 p-3.5 rounded-[16px] border border-border/70 bg-card hover:uber-elev-1 transition-shadow text-right"
                  >
                    <ProductImage src={p.img} alt={p.name} className="w-[64px] h-[64px] rounded-[12px] bg-surface-gray p-1 shrink-0" />
                    <div className="flex-1 min-w-0">
                      <div className="font-medium text-[14px] truncate">{p.name}</div>
                      <div className="text-[12px] text-text-secondary mt-0.5">
                        {p.brand} · <span className="font-mono">{p.sku}</span> · {toFaNum(p.unitsPerCarton)} عدد / کارتن
                      </div>
                      <div className="font-bold text-text-primary text-[14px] mt-1">
                        {toFaNum(p.price)} <span className="text-[11px] font-normal text-text-secondary">تومان / کارتن</span>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          <div className="max-w-[1200px] mx-auto p-5 sm:px-8">
            <p className="text-[13px] text-text-secondary mb-5">
              نتایج فقط از موجودی {distributor?.name ?? "شرکت انتخاب‌شده"} نمایش داده می‌شود.
            </p>
            <h2 className="uber-display-sm text-[20px] mb-3">جستجوهای پرطرفدار</h2>
            <div className="flex flex-wrap gap-2 mb-8">
              {TRENDING.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setQuery(t)}
                  className="min-h-10 px-4 py-2 rounded-[999px] bg-fill text-ink hover:bg-ink hover:text-inverse text-[14px] font-medium transition-colors"
                >
                  {t}
                </button>
              ))}
            </div>
            <h2 className="uber-display-sm text-[20px] mb-3">دسته‌بندی‌های این شرکت</h2>
            {categories.length === 0 ? (
              <p className="text-[13px] text-text-secondary">برای این شرکت دسته‌بندی موجود نیست.</p>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3.5">
                {categories.map((cat) => (
                  <button
                    key={cat.label}
                    type="button"
                    onClick={() => navigate(`/category/${encodeURIComponent(cat.label)}`)}
                    className="rounded-[16px] bg-card border border-border/70 hover:uber-elev-1 overflow-hidden text-right transition-shadow"
                  >
                    <span className="text-[14px] font-medium p-3 block">{cat.label}</span>
                    <img src={cat.img} alt={cat.label} className="aspect-square w-full object-cover bg-surface-gray" />
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
