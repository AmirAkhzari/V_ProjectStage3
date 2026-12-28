import { NavLink, useNavigate } from "react-router-dom";
import VisitorLogo from "@/components/ui/VisitorLogo";
import { IconBag, IconChevronLeft, IconMapPin, IconSearch } from "@/components/icons";
import { getDistributor, userCity } from "@/lib/distributors";
import { toFaNum } from "@/lib/format";
import { useAppStore, useCartMeta } from "@/store/useAppStore";

const DESKTOP_NAV = [
  { to: "/", label: "خانه", end: true },
  { to: "/distributors", label: "شرکت‌های پخش" },
  { to: "/orders", label: "سفارش‌ها" },
  { to: "/subscription", label: "اشتراک حرفه‌ای" },
];

export default function BrandHeader() {
  const navigate = useNavigate();
  const session = useAppStore((s) => s.session);
  const distributorId = useAppStore((s) => s.distributorId);
  const primaryDistributorId = useAppStore((s) => s.primaryDistributorId);
  const distributors = useAppStore((s) => s.distributors);
  const addresses = useAppStore((s) => s.addresses);
  const selectedAddressId = useAppStore((s) => s.selectedAddressId);
  const plan = useAppStore((s) => s.plan);
  const { qty } = useCartMeta();

  const active =
    getDistributor(distributorId, distributors) ??
    getDistributor(primaryDistributorId ?? "", distributors);
  const shopName = session?.user.name?.trim() ?? "";
  const distributorName = active?.name?.trim() ?? "";
  const city = userCity(addresses, selectedAddressId);

  return (
    <header className="shrink-0 uber-glass border-b z-20" dir="rtl">
      <div className="max-w-[1200px] mx-auto px-4 md:px-8 py-3.5 flex items-center justify-between gap-4">
        <div className="flex items-center gap-4 min-w-0">
          <button
            type="button"
            onClick={() => navigate("/")}
            className="shrink-0 flex items-center text-right"
          >
            <VisitorLogo size="sm" />
          </button>
          <div className="hidden sm:flex items-center gap-2 min-w-0 text-[13px] text-text-secondary">
            {shopName ? <span className="truncate font-medium text-text-primary">{shopName}</span> : null}
            {shopName && distributorName ? <span aria-hidden>·</span> : null}
            {distributorName ? <span className="truncate">{distributorName}</span> : null}
          </div>
        </div>

        <nav className="hidden md:flex items-center gap-1" aria-label="منوی اصلی">
          {DESKTOP_NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                `px-4 py-2 rounded-[999px] text-[15px] font-medium transition-colors whitespace-nowrap ${
                  isActive
                    ? "bg-[#1e40af] text-white"
                    : "text-text-primary hover:bg-fill"
                }`
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => navigate("/addresses")}
            className="min-h-10 px-4 py-2 rounded-[999px] bg-fill hover:bg-[#e2e2e2] flex items-center gap-1.5 text-[14px] font-medium text-text-primary max-w-[180px]"
          >
            <IconMapPin size={14} />
            <span className="truncate">{city || "ثبت آدرس"}</span>
          </button>

          <button
            type="button"
            onClick={() => navigate("/search")}
            aria-label="جستجو"
            className="hidden md:flex size-10 rounded-[999px] bg-fill hover:bg-[#e2e2e2] items-center justify-center text-text-primary"
          >
            <IconSearch size={16} />
          </button>

          <button
            type="button"
            onClick={() => navigate("/profile")}
            className="hidden md:inline-flex min-h-10 px-4 py-2 rounded-[999px] bg-fill hover:bg-[#e2e2e2] text-[14px] font-medium text-text-primary items-center"
          >
            <span>{plan === "pro" ? "حساب Pro" : "پروفایل"}</span>
          </button>

          <button
            type="button"
            onClick={() => navigate("/cart")}
            className="hidden md:inline-flex min-h-10 px-4 py-2 rounded-[999px] bg-[#3b82f6] text-white text-[14px] font-medium hover:bg-[#2563eb] items-center gap-2"
          >
            <IconBag active />
            <span>سبد خرید</span>
            {qty > 0 ? (
              <span className="min-w-5 h-5 px-1.5 rounded-[999px] bg-[#172554] text-white text-[11px] font-bold flex items-center justify-center">
                {toFaNum(qty)}
              </span>
            ) : null}
          </button>
        </div>
      </div>

      <div className="sm:hidden border-t border-border/60 px-4 py-2 flex items-center justify-between gap-2 text-[12px] bg-fill/50">
        <span className="font-medium text-text-primary truncate">{shopName || "فروشگاه شما"}</span>
        <button
          type="button"
          onClick={() => navigate("/distributors")}
          className="inline-flex items-center gap-1 text-text-secondary hover:text-text-primary truncate"
        >
          <span className="truncate">{distributorName || "انتخاب پخش"}</span>
          <IconChevronLeft size={13} />
        </button>
      </div>
    </header>
  );
}
