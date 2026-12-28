import type { CartItem, Product } from "@/types";
import { toFaNum } from "@/lib/format";
import ProductImage from "@/components/ui/ProductImage";
import QtyControl from "@/components/ui/QtyControl";
import Price from "@/components/ui/Price";

export default function ProductCard({
  product,
  count,
  onAdd,
  onSub,
  onOpen,
}: {
  product: Product;
  count: number;
  onAdd: () => void;
  onSub: () => void;
  onOpen?: () => void;
}) {
  return (
    <div className="h-full bg-card border border-border/70 rounded-[16px] overflow-hidden flex flex-col transition-shadow hover:uber-elev-1">
      <button type="button" onClick={onOpen} className="w-full text-right flex-1 flex flex-col min-h-0">
        <div className="relative h-[132px] shrink-0 bg-surface-gray">
          {product.disc ? (
            <span className="absolute top-2.5 right-2.5 z-10 uber-glass-dark text-[11px] font-medium px-2.5 py-0.5 rounded-[999px]">
              {toFaNum(product.disc)}٪
            </span>
          ) : null}
          <ProductImage src={product.img} alt={product.name} className="w-full h-full p-2" />
        </div>
        <div className="p-3 flex-1 flex flex-col">
          <div className="text-[11px] text-text-secondary">{product.brand}</div>
          <div className="text-[13px] font-medium line-clamp-2 min-h-9 leading-5 mt-0.5">{product.name}</div>
          <div className="text-[11px] text-text-secondary mt-1">× {toFaNum(product.unitsPerCarton)} عدد / کارتن</div>
          <div className="mt-auto pt-2">
            <Price value={product.price} original={product.original} size="sm" />
          </div>
        </div>
      </button>
      <div className="px-3 pb-3">
        <QtyControl count={count} onAdd={onAdd} onSub={onSub} compact />
      </div>
    </div>
  );
}

export function toCartItem(product: Product, qty = 1): CartItem {
  return {
    id: product.id,
    name: product.name,
    price: product.price,
    img: product.img,
    unitsPerCarton: product.unitsPerCarton,
    qty,
  };
}
