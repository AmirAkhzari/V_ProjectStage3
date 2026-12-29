import { NavLink } from "react-router-dom";
import { History, House, Route, UserRound } from "lucide-react";
import { cn } from "@/lib/utils";

export const DRIVER_TABS = [
  { to: "/", label: "امروز", Icon: House, end: true },
  { to: "/route", label: "مسیر", Icon: Route },
  { to: "/history", label: "تاریخچه", Icon: History },
  { to: "/profile", label: "پروفایل", Icon: UserRound },
];

export default function TabBar() {
  return (
    <nav
      aria-label="ناوبری پایین"
      className="sticky bottom-0 z-30 flex shrink-0 gap-1 border-t border-separator bg-[var(--surface-tab)] px-2 pt-1.5 pb-[max(8px,env(safe-area-inset-bottom))] backdrop-blur-xl md:hidden"
    >
      {DRIVER_TABS.map(({ to, label, Icon, end }) => (
        <NavLink key={to} to={to} end={end} className="flex-1 outline-none">
          {({ isActive }) => (
            <span
              className={cn(
                "flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-full px-2 py-1.5 transition-colors",
                isActive ? "bg-accent text-inverse shadow-xs" : "text-label-secondary hover:bg-fill/70",
              )}
            >
              <Icon className="size-5" strokeWidth={isActive ? 2.2 : 1.8} aria-hidden />
              <span className="text-[11px] font-semibold">{label}</span>
            </span>
          )}
        </NavLink>
      ))}
    </nav>
  );
}
