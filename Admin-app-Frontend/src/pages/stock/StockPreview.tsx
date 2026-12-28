import Price from "@/components/shared/Price";
import type { StockEntry } from "@/types";

/** Draft-only calculation: deliberately does not report publication state or enable writes. */
export default function StockPreview({
  entry,
  pending,
  productRevision,
}: {
  entry?: StockEntry;
  pending: boolean;
  productRevision?: number;
}) {
  if (pending) return <span className="text-label-secondary">در حال به‌روزرسانی…</span>;
  if (!entry) return <span className="text-label-secondary">ابتدا پیش‌نویس موجودی را ذخیره کنید.</span>;
  const preview = entry.preview;
  if (
    !preview ||
    preview.stockRevision !== entry.revision ||
    (productRevision !== undefined && preview.productRevision !== productRevision)
  )
    return <span role="alert">پیش‌نمایش در دسترس نیست؛ دوباره بارگذاری کنید.</span>;
  return (
    <div className="grid gap-1 text-xs">
      <span>
        قیمت فرضی: <Price value={preview.effectivePrice} />
      </span>
      <span>{preview.available ? "موجود در پیش‌نمایش" : "ناموجود در پیش‌نمایش"}</span>
      {!preview.productActive && <span>کالای پایه غیرفعال است.</span>}
      {preview.categoryMapping === "missing" && <span>دسته‌بندی مرجع یافت نشد.</span>}
      {preview.categoryMapping === "ambiguous" && <span>دسته‌بندی مرجع تکراری است.</span>}
      <span className="text-label-secondary">این پیش‌نمایش انتشار نیست.</span>
    </div>
  );
}
