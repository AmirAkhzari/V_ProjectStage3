import { useEffect, type ReactNode } from "react";
import { X } from "lucide-react";

export default function BottomSheet({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex flex-col justify-end bg-navy/50 backdrop-blur-[2px] md:items-center md:justify-center md:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="sheet-up w-full rounded-t-[24px] border border-separator bg-card px-5 pt-3 pb-[max(20px,env(safe-area-inset-bottom))] md:max-w-md md:rounded-[24px] md:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-fill-secondary md:hidden" />
        <div className="relative mb-4 flex min-h-8 items-center justify-center">
          <div className="px-9 text-center text-[17px] font-bold text-foreground">{title}</div>
          <button
            type="button"
            onClick={onClose}
            aria-label="بستن"
            className="absolute left-0 flex size-8 items-center justify-center rounded-full border border-separator bg-fill text-label-secondary transition-colors hover:bg-fill-secondary hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
