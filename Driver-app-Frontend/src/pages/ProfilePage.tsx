import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { KeyRound, LogOut, Moon, Phone, RotateCcw, Sun } from "lucide-react";
import LargeHeader from "@/components/layout/LargeHeader";
import Button from "@/components/ui/Button";
import { useMe } from "@/features/queries";
import { initials } from "@/lib/format";
import { formatPhoneDisplay } from "@/lib/phone";
import { isMockMode } from "@/services/client";
import { resetMockDb } from "@/services/mockApi";
import { useSessionStore } from "@/store/useSessionStore";
import { useUiStore } from "@/store/useUiStore";
import type { ReactNode } from "react";

export default function ProfilePage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const session = useSessionStore((s) => s.session);
  const logout = useSessionStore((s) => s.logout);
  const { data: me } = useMe();
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const driver = me ?? session?.driver;
  if (!driver) return null;

  return (
    <div className="mx-auto w-full max-w-4xl flex-1 px-4 pt-4 pb-8 md:px-6 md:py-6">
      <LargeHeader title="پروفایل" />
      <div className="space-y-5">
        <section className="flex items-center gap-4 rounded-[24px] border border-separator bg-fill p-5">
          <span className="flex size-16 shrink-0 items-center justify-center rounded-full bg-accent text-[22px] font-black text-inverse shadow-xs">
            {initials(driver.name)}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <div className="truncate text-[20px] font-extrabold text-foreground">{driver.name}</div>
              <span className="rounded-full border border-separator bg-card px-2.5 py-0.5 text-[11px] font-bold text-accent">
                راننده فعال
              </span>
            </div>
            <div className="mt-1 text-[14px] text-label-secondary">{driver.distributorName}</div>
          </div>
        </section>

        <div className="grid gap-5 md:grid-cols-2">
          <Group title="اطلاعات حساب">
            <Row label="شناسه راننده" value={<span className="ltr font-bold text-accent">{driver.username}</span>} />
            <Row label="موبایل" value={<span className="ltr">{formatPhoneDisplay(driver.phone)}</span>} />
            <Row label="شرکت پخش" value={driver.distributorName} />
            <Row label="خودرو" value={driver.vehicle ? driver.vehicle.type : "ثبت نشده"} />
            {driver.vehicle ? <Row label="پلاک" value={driver.vehicle.plate} /> : null}
          </Group>

          <div className="space-y-5">
            <Group title="پشتیبانی">
              <a
                href={`tel:${driver.distributorPhone}`}
                className="flex min-h-[54px] items-center justify-between px-4 transition-colors hover:bg-fill/50"
              >
                <span className="flex items-center gap-3 text-[15px] font-medium text-foreground">
                  <Phone className="size-5 text-accent" aria-hidden /> تماس با شرکت پخش
                </span>
                <span className="ltr text-[14px] font-semibold text-accent">
                  {formatPhoneDisplay(driver.distributorPhone)}
                </span>
              </a>
              <div className="flex items-start gap-3 px-4 py-3.5 text-[13px] leading-6 text-label-secondary">
                <KeyRound className="mt-0.5 size-5 shrink-0 text-accent" aria-hidden />
                برای تغییر رمز عبور یا اطلاعات حساب، از مدیر شرکت پخش درخواست کنید.
              </div>
            </Group>

            <Group title="نمایش">
              <button
                type="button"
                onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
                className="flex min-h-[54px] w-full items-center justify-between px-4 text-[15px] font-medium text-foreground transition-colors hover:bg-fill/50"
              >
                <span className="flex items-center gap-3">
                  {theme === "dark" ? <Moon className="size-5 text-accent" /> : <Sun className="size-5 text-accent" />}
                  حالت تیره
                </span>
                <span
                  className={`flex h-[31px] w-[51px] items-center rounded-full p-0.5 transition-colors ${
                    theme === "dark" ? "bg-accent" : "bg-fill-secondary"
                  }`}
                  aria-hidden
                >
                  <span
                    className={`size-[27px] rounded-full bg-white shadow transition-transform ${
                      theme === "dark" ? "-translate-x-5" : ""
                    }`}
                  />
                </span>
              </button>
            </Group>
          </div>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row">
          {isMockMode ? (
            <Button
              variant="secondary"
              pill
              onClick={async () => {
                resetMockDb();
                await qc.invalidateQueries();
              }}
            >
              <RotateCcw /> بازنشانی داده‌های نمایشی
            </Button>
          ) : null}

          <Button
            variant="danger"
            pill
            onClick={async () => {
              await logout();
              qc.clear();
              navigate("/login", { replace: true });
            }}
          >
            <LogOut /> خروج از حساب
          </Button>
        </div>
      </div>
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-2 px-1 text-[13px] font-bold text-label-secondary">{title}</h2>
      <div className="card-elev divide-y divide-separator overflow-hidden rounded-[20px]">{children}</div>
    </section>
  );
}

function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex min-h-[52px] items-center justify-between gap-3 px-4 text-[14px]">
      <span className="text-label-secondary">{label}</span>
      <span className="truncate font-semibold text-foreground">{value}</span>
    </div>
  );
}
