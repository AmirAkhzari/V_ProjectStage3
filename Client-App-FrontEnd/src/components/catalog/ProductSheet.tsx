import { useState } from "react";
import type { Product } from "@/types";
import { MIN_ORDER } from "@/types";
import { toFaNum } from "@/lib/format";
import ProductImage from "@/components/ui/ProductImage";
import Price from "@/components/ui/Price";
import { IconHeart, IconX } from "@/components/icons";

export default function ProductSheet({
  product,
  onClose,
  onAdd,
  cartTotal,
  isOos,
  disabled,
  seller,
}: {
  product: Product;
  onClose: () => void;
  onAdd: (qty: number) => void;
  cartTotal: number;
  isOos?: boolean;
  disabled?: boolean;
  seller?: string;
}) {
  const [qty, setQty] = useState(product.minOrderQty);
  const remaining = Math.max(0, MIN_ORDER - cartTotal);
  const blocked = Boolean(isOos || disabled);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-end md:items-center justify-center p-0 md:p-6"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg bg-card rounded-t-[16px] md:rounded-[16px] max-h-[92%] overflow-y-auto sheet-up uber-elev-2"
        dir="rtl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="relative bg-surface-gray">
          <div className="md:hidden w-10 h-1 rounded-full bg-border mx-auto absolute top-3 inset-x-0 z-10" />
          <ProductImage src={product.img} alt={product.name} className="w-full h-64 p-6" />
          <button
            type="button"
            onClick={onClose}
            className="absolute top-3.5 left-3.5 size-11 rounded-[999px] uber-glass border flex items-center justify-center uber-elev-3"
            aria-label="بستن"
          >
            <IconX />
          </button>
          <button
            type="button"
            className="absolute top-3.5 right-3.5 size-11 rounded-[999px] uber-glass border flex items-center justify-center uber-elev-3"
            aria-label="علاقه‌مندی"
          >
            <IconHeart filled={false} />
          </button>
        </div>

        <div className="p-6">
          <div className="flex flex-wrap items-center gap-2 mb-2">
            {seller ? (
              <span className="bg-fill text-text-primary rounded-[999px] text-[12px] font-medium px-3 py-1">
                {seller}
              </span>
            ) : null}
            {product.disc ? (
              <span className="bg-ink text-inverse rounded-[999px] text-[12px] font-medium px-3 py-1">
                {toFaNum(product.disc)}٪ تخفیف
              </span>
            ) : null}
          </div>

          <h2 className="uber-display-md text-[22px] text-text-primary mb-1">{product.name}</h2>
          <div className="text-[13px] text-text-secondary mb-4">
            {product.brand} · {product.category} · {product.size}
          </div>

          <p className="text-[14px] text-text-secondary leading-6 mb-5">
            {product.subCategory} از برند {product.brand}، بسته‌بندی {product.size}. هر کارتن شامل {toFaNum(product.unitsPerCarton)} عدد است.
            {product.lastOrder
              ? ` آخرین سفارش شما ${toFaNum(product.lastOrder.cartons)} کارتن، ${toFaNum(product.lastOrder.daysAgo)} روز پیش.`
              : ""}
          </p>

          <div className="uber-card-soft px-4 py-3.5 flex justify-between items-center mb-4">
            <span className="text-[13px] font-medium text-text-secondary">تعداد در هر کارتن</span>
            <span className="text-[18px] font-bold text-text-primary">{toFaNum(product.unitsPerCarton)} عدد</span>
          </div>

          <div className="text-[12px] font-mono text-text-secondary mb-3">SKU: {product.sku}</div>

          <div className="uber-card-soft p-4 mb-4 flex items-center justify-between">
            <div className="text-[13px] text-text-secondary">قیمت هر کارتن</div>
            <Price value={product.price} original={product.original} size="lg" />
          </div>

          {remaining > 0 && (
            <p className="text-[12px] text-text-secondary bg-fill rounded-[12px] px-3.5 py-2.5 mb-4">
              {toFaNum(remaining)} تومان تا حداقل سفارش باقی مانده است.
            </p>
          )}

          <div className="flex items-center justify-between mb-5">
            <span className="text-[14px] font-medium text-text-primary">تعداد کارتن</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setQty((value) => Math.max(product.minOrderQty, value - 1))}
                className="size-11 rounded-[999px] bg-fill font-medium hover:bg-[#e2e2e2]"
                aria-label="کاهش کارتن"
              >
                −
              </button>
              <span className="font-bold w-10 text-center text-[16px]">{toFaNum(qty)}</span>
              <button
                type="button"
                onClick={() => setQty((value) => value + 1)}
                className="size-11 rounded-[999px] bg-[#3b82f6] text-white font-medium hover:bg-[#2563eb]"
                aria-label="افزایش کارتن"
              >
                +
              </button>
            </div>
          </div>

          <button
            type="button"
            disabled={blocked}
            onClick={() => onAdd(qty)}
            className="w-full min-h-[48px] px-6 py-3 rounded-[999px] bg-[#3b82f6] text-white font-medium text-[16px] hover:bg-[#2563eb] disabled:bg-fill disabled:text-label-tertiary transition-colors"
          >
            {isOos ? "ناموجود نزد این شرکت پخش" : `افزودن ${toFaNum(qty)} کارتن به سبد`}
          </button>
        </div>
      </div>
    </div>
  );
}
