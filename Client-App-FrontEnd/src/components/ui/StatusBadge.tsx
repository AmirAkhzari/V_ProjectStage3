import { cn } from "@/lib/cn";
import type { OrderStatus } from "@/types";

const MAP: Record<OrderStatus, { label: string; className: string }> = {
  current: { label: "جاری", className: "bg-ink text-inverse" },
  delivered: { label: "تحویل شده", className: "bg-fill text-text-secondary" },
  cancelled: { label: "لغو شده", className: "bg-fill text-error" },
};

export default function StatusBadge({ status }: { status: OrderStatus }) {
  const item = MAP[status];
  return (
    <span className={cn("text-[12px] font-medium px-3 py-1 rounded-[999px]", item.className)}>
      {item.label}
    </span>
  );
}
