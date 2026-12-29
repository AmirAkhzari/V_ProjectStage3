import { Toaster as Sonner, type ToasterProps } from "sonner";
import { useUiStore } from "@/store/useUiStore";

export function Toaster(props: ToasterProps) {
  const theme = useUiStore((s) => s.theme);
  return (
    <Sonner
      theme={theme}
      position="top-center"
      dir="rtl"
      duration={3000}
      toastOptions={{
        classNames: {
          toast:
            "!bg-hero !text-white !border !border-white/15 !rounded-2xl !text-[13px] !font-medium !shadow-[var(--shadow-elev-2)]",
          description: "!text-white/75",
          error: "!bg-destructive !text-white !border-0",
          actionButton: "!bg-cta !text-white",
        },
      }}
      {...props}
    />
  );
}
