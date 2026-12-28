import { useNavigate } from "react-router-dom";
import { IconChevronRight } from "@/components/icons";
import { goBack } from "@/lib/navigation";

export default function BackHeader({ title, onBack }: { title?: string; onBack?: () => void }) {
  const navigate = useNavigate();
  return (
    <header
      dir="rtl"
      className="sticky top-0 z-20 uber-glass border-b shrink-0"
    >
      <div className="max-w-[1200px] mx-auto relative flex items-center justify-between px-4 md:px-8 py-3">
        <button
          type="button"
          onClick={onBack ?? (() => goBack(navigate))}
          className="min-h-10 px-4 rounded-[999px] bg-fill hover:bg-[#e2e2e2] flex items-center justify-center gap-1 text-text-primary text-[14px] font-medium"
          aria-label="بازگشت"
        >
          <IconChevronRight size={16} />
          <span>بازگشت</span>
        </button>
        <span className="text-[16px] font-bold text-text-primary truncate px-3">
          {title}
        </span>
        <div className="w-20" />
      </div>
    </header>
  );
}
