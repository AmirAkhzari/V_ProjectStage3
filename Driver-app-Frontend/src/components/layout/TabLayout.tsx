import { Link, NavLink, Outlet } from "react-router-dom";
import { CalendarDays, ChevronLeft, Moon, Navigation, Sun } from "lucide-react";
import NotificationBell from "@/components/NotificationBell";
import VisitorLogo from "@/components/ui/VisitorLogo";
import { useToday } from "@/features/queries";
import { findNextStop } from "@/lib/deliveryStatus";
import { toFaNum } from "@/lib/format";
import { formatJalali } from "@/lib/jalali";
import { cn } from "@/lib/utils";
import { useSessionStore } from "@/store/useSessionStore";
import { useUiStore } from "@/store/useUiStore";
import TabBar, { DRIVER_TABS } from "./TabBar";

export default function TabLayout() {
  const driver = useSessionStore((s) => s.session?.driver);
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const { data: today } = useToday();
  const next = today ? findNextStop(today.stops) : null;
  const activeCount = today?.stops.filter((s) => s.status !== "cancelled").length ?? 0;
  const todayLabel = formatJalali(new Date(), { withWeekday: true, withYear: false });

  return (
    <div className="flex min-h-dvh flex-1 flex-col">
      <header className="sticky top-0 z-30 border-b border-[var(--border-header)] bg-[var(--surface-header)] backdrop-blur-xl">
        {/* Desktop Header */}
        <div className="mx-auto hidden h-[68px] max-w-6xl items-center justify-between gap-4 px-6 md:flex">
          <div className="flex min-w-0 items-center gap-3">
            <Link to="/" className="shrink-0">
              <VisitorLogo size="sm" suffix="راننده" />
            </Link>
            {driver ? (
              <span className="hidden truncate text-[13px] text-label-secondary lg:inline">
                {driver.name} · {driver.distributorName}
              </span>
            ) : null}
          </div>

          <nav aria-label="ناوبری اصلی" className="flex items-center gap-1">
            {DRIVER_TABS.map(({ to, label, end }) => (
              <NavLink key={to} to={to} end={end} className="outline-none">
                {({ isActive }) => (
                  <span
                    className={cn(
                      "inline-flex h-10 items-center rounded-full px-4 text-[15px] transition-colors",
                      isActive
                        ? "bg-accent font-semibold text-inverse"
                        : "font-medium text-foreground hover:bg-fill-secondary/60",
                    )}
                  >
                    {label}
                  </span>
                )}
              </NavLink>
            ))}
          </nav>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              aria-label={theme === "dark" ? "حالت روشن" : "حالت تیره"}
              className="flex size-10 items-center justify-center rounded-full border border-separator bg-card text-foreground transition-colors hover:bg-fill"
            >
              {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
            </button>
            <NotificationBell compact />
            {next ? (
              <Link
                to={`/tasks/${next.id}`}
                className="inline-flex h-10 items-center gap-1.5 rounded-full bg-cta px-4 text-[14px] font-semibold text-white transition-colors hover:bg-cta-hover"
              >
                <Navigation className="size-4" aria-hidden />
                <span>توقف {toFaNum(next.sequence)}</span>
              </Link>
            ) : null}
          </div>
        </div>

        {/* Mobile Two-Tier Compact Header matching Client PWA */}
        <div className="md:hidden">
          <div className="flex items-center justify-between gap-3 px-4 py-2.5">
            <Link to="/">
              <VisitorLogo size="sm" suffix="راننده" />
            </Link>
            <div className="flex items-center gap-2">
              <span className="inline-flex h-9 items-center gap-1.5 rounded-full border border-separator bg-card px-3 text-[12px] font-medium text-label-secondary">
                <CalendarDays className="size-3.5 text-accent" aria-hidden />
                {todayLabel}
              </span>
              <NotificationBell compact />
            </div>
          </div>
          {driver ? (
            <div className="flex items-center justify-between gap-3 border-t border-[var(--border-header)] px-4 py-2 text-[13px]">
              <span className="truncate font-semibold text-foreground">{driver.name}</span>
              <Link to="/route" className="flex shrink-0 items-center gap-1 text-label-secondary">
                <span className="truncate">
                  {driver.distributorName}
                  {activeCount > 0 ? ` · ${toFaNum(activeCount)} توقف` : ""}
                </span>
                <ChevronLeft className="size-3.5 text-accent" aria-hidden />
              </Link>
            </div>
          ) : null}
        </div>
      </header>

      <main className="flex flex-1 flex-col">
        <Outlet />
      </main>
      <TabBar />
    </div>
  );
}
