import type { ReactNode } from "react";
import ToastHost from "@/components/ui/ToastHost";

export default function AppShell({
  children,
  surface = "light",
  constrained = false,
}: {
  children: ReactNode;
  surface?: "light" | "night";
  constrained?: boolean;
}) {
  const isNight = surface === "night";

  return (
    <div
      className={`app-frame flex justify-center ${
        isNight ? "bg-[#000000] text-white" : "bg-page text-text-primary"
      }`}
    >
      <div
        className={`app-frame w-full flex flex-col relative pt-[env(safe-area-inset-top)] ${
          constrained ? "max-w-lg" : "max-w-none"
        } ${isNight ? "bg-[#000000] text-white" : "bg-page text-text-primary"}`}
      >
        <ToastHost />
        {children}
      </div>
    </div>
  );
}
