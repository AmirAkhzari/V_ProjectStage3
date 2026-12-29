import { NavLink } from "react-router-dom";
import { paths } from "@/routes/paths";
import { useCan } from "@/store/useSessionStore";
import { cn } from "@/lib/utils";

export default function SettingsTabs() {
  const canStaff = useCan("staff.manage");
  const canAudit = useCan("audit.view");
  const canSettings = useCan("settings.manage");
  const tabs = [
    canSettings && { to: paths.settings, label: "عمومی" },
    canStaff && { to: paths.staff, label: "کارکنان" },
    canAudit && { to: paths.audit, label: "گزارش فعالیت" },
  ].filter(Boolean) as { to: string; label: string }[];
  return (
    <nav className="mb-5 inline-flex h-10 items-center gap-1 rounded-full border border-border bg-fill p-1">
      {tabs.map((t) => (
        <NavLink
          key={t.to}
          to={t.to}
          className={({ isActive }) =>
            cn(
              "inline-flex h-8 items-center rounded-full px-4 text-[12px] font-semibold text-label-secondary transition-colors",
              isActive && "bg-royal text-white shadow-xs",
            )
          }
        >
          {t.label}
        </NavLink>
      ))}
    </nav>
  );
}
