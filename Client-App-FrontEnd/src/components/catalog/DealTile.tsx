import ProductImage from "@/components/ui/ProductImage";
import { IconChevronLeft, IconPlus } from "@/components/icons";
import { toFaNum } from "@/lib/format";
import type { Product } from "@/types";

export default function DealTile({
  product,
  count,
  onAdd,
  onOpen,
  disabled = false,
  seller,
  browse = false,
}: {
  product: Product;
  count: number;
  onAdd: () => void;
  onOpen?: () => void;
  disabled?: boolean;
  seller?: string;
  browse?: boolean;
}) {
  return (
    <div className="group bg-card border border-border/70 rounded-[16px] p-3 flex flex-col justify-between transition-shadow hover:uber-elev-1 text-right">
      <div>
        <div className="relative bg-surface-gray rounded-[12px] aspect-square mb-2.5 overflow-hidden">
          {product.disc ? (
            <span className="absolute top-2 right-2 z-10 uber-glass-dark text-[11px] font-medium px-2.5 py-0.5 rounded-[999px]">
              {toFaNum(product.disc)}٪ تخفیف
            </span>
          ) : null}
          <button
            type="button"
            onClick={onOpen}
            className="w-full h-full flex items-center justify-center p-2"
            aria-label={`مشاهده ${product.name}`}
          >
            <ProductImage src={product.img} alt={product.name} className="w-full h-full rounded-[8px]" />
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={onAdd}
            className="absolute bottom-2 left-2 z-10 min-w-10 h-10 px-2.5 rounded-[999px] bg-[#3b82f6] text-white flex items-center justify-center text-[13px] font-medium hover:bg-[#2563eb] disabled:bg-fill disabled:text-label-tertiary transition-colors"
            aria-label={
              browse
                ? `مشاهده ${product.name} در ${seller ?? "شرکت پخش"}`
                : `افزودن یک کارتن ${product.name}`
            }
          >
            {browse ? <IconChevronLeft size={16} /> : count ? toFaNum(count) : <IconPlus size={16} />}
          </button>
        </div>

        <button type="button" onClick={onOpen} className="w-full text-right block">
          {product.brand ? (
            <div className="text-[11px] text-text-secondary truncate mb-0.5">{product.brand}</div>
          ) : null}
          <div className="text-[13px] font-medium leading-5 line-clamp-2 min-h-10 text-text-primary">
            {product.name}
          </div>
          <div className="text-[11px] text-text-secondary mt-1">
            × {toFaNum(product.unitsPerCarton)} عدد / کارتن
          </div>
          {seller ? <div className="text-[11px] font-medium text-text-primary mt-1 line-clamp-1">{seller}</div> : null}
        </button>
      </div>

      <button
        type="button"
        onClick={onOpen}
        className="w-full text-right mt-2.5 pt-2 border-t border-border/60 flex items-baseline justify-between gap-1"
      >
        <div className="text-[14px] font-bold text-text-primary">
          {toFaNum(product.price)}{" "}
          <span className="text-[11px] font-normal text-text-secondary">تومان</span>
        </div>
        {product.original ? (
          <div className="text-[11px] text-label-tertiary line-through">{toFaNum(product.original)}</div>
        ) : null}
      </button>
    </div>
  );
}
