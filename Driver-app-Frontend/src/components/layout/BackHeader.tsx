import type { ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronRight } from "lucide-react";

export default function BackHeader({
  title,
  onBack,
  trailing,
}: {
  title?: string;
  onBack?: () => void;
  trailing?: ReactNode;
}) {
  const navigate = useNavigate();
  const back = onBack ?? (() => (window.history.length > 1 ? navigate(-1) : navigate("/")));
  return (
    <header className="sticky top-0 z-30 shrink-0 border-b border-[var(--border-header)] bg-[var(--surface-header)] backdrop-blur-xl">
      <div className="relative mx-auto flex h-16 max-w-5xl items-center justify-between gap-2 px-4 md:px-6">
        <button
          type="button"
          onClick={back}
          className="inline-flex h-10 items-center gap-1 rounded-full border border-separator bg-card pr-2.5 pl-3.5 text-[14px] font-semibold text-accent transition-colors hover:bg-fill"
          aria-label="بازگشت"
        >
          <ChevronRight className="size-4" strokeWidth={2.4} aria-hidden />
          <span>بازگشت</span>
        </button>
        <span className="pointer-events-none absolute inset-x-28 truncate text-center text-[17px] font-bold text-foreground">
          {title}
        </span>
        <div className="flex min-w-16 justify-end">{trailing}</div>
      </div>
    </header>
  );
}
