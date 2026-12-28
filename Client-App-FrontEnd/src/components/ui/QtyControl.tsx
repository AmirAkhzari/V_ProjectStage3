import { IconMinus, IconPlus } from "@/components/icons";
import { toFaNum } from "@/lib/format";
import { cn } from "@/lib/cn";

export default function QtyControl({
  count,
  onAdd,
  onSub,
  compact = false,
}: {
  count: number;
  onAdd: () => void;
  onSub: () => void;
  compact?: boolean;
}) {
  if (count === 0) {
    return (
      <button
        type="button"
        onClick={onAdd}
        className={cn(
          "w-full rounded-[999px] bg-fill text-ink font-medium flex items-center justify-center gap-1.5 min-h-[44px] px-4 hover:bg-[#e2e2e2] transition-colors",
          compact ? "text-[13px]" : "text-[15px]",
        )}
      >
        <IconPlus size={compact ? 14 : 15} /> افزودن کارتن
      </button>
    );
  }
  return (
    <div className="w-full min-h-[44px] rounded-[999px] bg-ink text-inverse flex items-center justify-between p-1">
      <button
        type="button"
        onClick={onAdd}
        className="size-9 rounded-[999px] bg-inverse/15 flex items-center justify-center hover:bg-inverse/25"
        aria-label="افزایش کارتن"
      >
        <IconPlus size={14} />
      </button>
      <span className="font-medium text-sm px-2">{toFaNum(count)}</span>
      <button
        type="button"
        onClick={onSub}
        className="size-9 rounded-[999px] bg-inverse/15 flex items-center justify-center hover:bg-inverse/25"
        aria-label="کاهش کارتن"
      >
        <IconMinus />
      </button>
    </div>
  );
}
