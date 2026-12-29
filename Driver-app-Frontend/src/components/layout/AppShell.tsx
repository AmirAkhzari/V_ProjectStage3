import type { ReactNode } from "react";
import OfflineBanner from "./OfflineBanner";

/** Full-width responsive shell matching the Client PWA/Desktop canvas. */
export default function AppShell({ children }: { children: ReactNode }) {
  return (
    <div className="app-frame relative flex min-h-dvh w-full flex-col bg-page pt-[env(safe-area-inset-top)] text-foreground">
      <OfflineBanner />
      {children}
    </div>
  );
}
