import { ExternalLink, MapPin } from "lucide-react";
import BottomSheet from "@/components/ui/BottomSheet";
import Button from "@/components/ui/Button";
import { mapTargets } from "@/lib/maps";
import type { ShopInfo } from "@/types";

export default function NavigateSheet({ shop, open, onClose }: { shop: ShopInfo; open: boolean; onClose: () => void }) {
  const targets = mapTargets(shop);
  return (
    <BottomSheet open={open} onClose={onClose} title="مسیریابی تا فروشگاه">
      <div className="mb-4 flex items-start gap-2 rounded-[16px] border border-separator bg-fill px-3.5 py-3 text-[13px] leading-6 text-label-secondary">
        <MapPin className="mt-1 size-4 shrink-0 text-accent" aria-hidden />
        <span>
          <strong className="font-semibold text-foreground">{shop.name}</strong> — {shop.address}
        </span>
      </div>
      <div className="flex flex-col gap-2">
        {targets.map((t) => (
          <a
            key={t.id}
            href={t.href}
            target="_blank"
            rel="noreferrer"
            onClick={onClose}
            className="flex h-[52px] items-center justify-between rounded-[16px] border border-separator bg-surface-2 px-4 text-[15px] font-semibold text-foreground transition-colors hover:bg-fill"
          >
            {t.label}
            <ExternalLink className="size-4 text-accent" aria-hidden />
          </a>
        ))}
        <Button variant="ghost" pill onClick={onClose} className="mt-1">
          انصراف
        </Button>
      </div>
    </BottomSheet>
  );
}
