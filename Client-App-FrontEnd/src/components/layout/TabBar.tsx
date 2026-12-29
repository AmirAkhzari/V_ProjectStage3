import { NavLink } from "react-router-dom";
import { IconBag, IconHome, IconPerson, IconReceipt, IconStore } from "@/components/icons";
import { useCartMeta } from "@/store/useAppStore";
import { toFaNum } from "@/lib/format";

const tabs = [
  { to: "/profile", label: "پروفایل", Icon: IconPerson },
  { to: "/cart", label: "سبد", Icon: IconBag, badge: true },
  { to: "/orders", label: "سفارش‌ها", Icon: IconReceipt },
  { to: "/distributors", label: "پخش‌ها", Icon: IconStore },
  { to: "/", label: "خانه", Icon: IconHome, end: true },
];

export default function TabBar() {
  const { qty } = useCartMeta();
  return (
    <nav
      dir="ltr"
      className="md:hidden relative z-20 uber-glass border-t flex shrink-0 px-2 pt-1.5 pb-[max(8px,env(safe-area-inset-bottom))]"
      aria-label="ناوبری پایین"
    >
      {tabs.map(({ to, label, Icon, end, badge }) => (
        <NavLink key={to} to={to} end={end} className="flex-1 outline-none">
          {({ isActive }) => (
            <span
              className={`flex flex-col items-center justify-center min-h-11 py-1 mx-0.5 rounded-[999px] transition-colors gap-0.5 ${
                isActive ? "bg-[#1e40af] text-white" : "text-text-secondary"
              }`}
            >
              <span className="relative">
                <Icon active={isActive} />
                {badge && qty > 0 && (
                  <span
                    className={`absolute -top-1.5 -left-2 min-w-4 h-4 px-1 rounded-[999px] text-[10px] font-bold flex items-center justify-center ${
                      isActive ? "bg-[#172554] text-white" : "bg-[#3b82f6] text-white"
                    }`}
                  >
                    {toFaNum(qty)}
                  </span>
                )}
              </span>
              <span className="text-[11px] font-medium">{label}</span>
            </span>
          )}
        </NavLink>
      ))}
    </nav>
  );
}
