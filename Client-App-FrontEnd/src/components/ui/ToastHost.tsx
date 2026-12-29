import { useEffect } from "react";
import { useAppStore } from "@/store/useAppStore";

export default function ToastHost() {
  const toast = useAppStore((s) => s.toast);
  const toastAction = useAppStore((s) => s.toastAction);
  const setToast = useAppStore((s) => s.setToast);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), toastAction ? 4500 : 2800);
    return () => clearTimeout(t);
  }, [toast, toastAction, setToast]);

  if (!toast) return null;

  return (
    <div className="absolute top-4 inset-x-4 z-50 pointer-events-none">
      <div className="toast-in pointer-events-auto mx-auto max-w-md rounded-[16px] uber-glass text-text-primary uber-elev-2 border px-5 py-3 text-[14px] font-medium flex items-center justify-center gap-3">
        <span className="text-center">{toast}</span>
        {toastAction ? (
          <button
            type="button"
            className="shrink-0 rounded-[999px] bg-ink text-inverse px-3.5 py-1 text-[12px] font-medium"
            onClick={() => {
              toastAction.onClick();
              setToast("");
            }}
          >
            {toastAction.label}
          </button>
        ) : null}
      </div>
    </div>
  );
}
