import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import Button from "@/components/ui/Button";
import Spinner from "@/components/ui/Spinner";
import { cityIdFromName, distributorsInCity, userCity } from "@/lib/distributors";
import { toFaNum } from "@/lib/format";
import { ApiClientError } from "@/lib/apiError";
import { api } from "@/services/client";
import { DISTRIBUTORS } from "@/data/catalog";
import type { Distributor } from "@/types";
import { useAppStore } from "@/store/useAppStore";

export default function PrimaryDistributorPage() {
  const navigate = useNavigate();
  const primaryDistributorId = useAppStore((s) => s.primaryDistributorId);
  const addresses = useAppStore((s) => s.addresses);
  const selectedAddressId = useAppStore((s) => s.selectedAddressId);
  const config = useAppStore((s) => s.config);
  const refreshEntitlement = useAppStore((s) => s.refreshEntitlement);
  const setToast = useAppStore((s) => s.setToast);
  const city = userCity(addresses, selectedAddressId);
  const [options, setOptions] = useState<Distributor[]>([]);
  const [picked, setPicked] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (primaryDistributorId) {
      navigate("/", { replace: true });
    }
  }, [primaryDistributorId, navigate]);

  useEffect(() => {
    if (!city) {
      setReady(true);
      return;
    }
    let live = true;
    void (async () => {
      const cityId = cityIdFromName(city, config?.cities ?? []);
      try {
        const rows = await api.getDistributors(cityId ?? undefined);
        if (!live) return;
        setOptions(rows.length ? rows : distributorsInCity(city, DISTRIBUTORS));
      } catch {
        if (live) setOptions(distributorsInCity(city, DISTRIBUTORS));
      } finally {
        if (live) setReady(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [city, config]);

  const submit = async () => {
    if (!picked) {
      setError("یک شرکت پخش را انتخاب کنید");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.setPrimaryDistributor(picked);
      await refreshEntitlement();
      setToast("شرکت پخش اصلی ثبت شد");
      navigate("/", { replace: true });
    } catch (err) {
      if (err instanceof ApiClientError && err.code === "DISTRIBUTOR_LOCKED") {
        await refreshEntitlement();
        setToast("شرکت پخش اصلی قبلاً ثبت شده است");
        navigate("/", { replace: true });
        return;
      }
      setError(err instanceof Error ? err.message : "ثبت شرکت پخش ناموفق بود");
      setBusy(false);
    }
  };

  if (!ready) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-text-secondary bg-page">
        <Spinner className="size-7 text-accent" />
        <span className="text-sm">در حال بارگذاری شرکت‌های پخش...</span>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-page" dir="rtl">
      <div className="bg-card border-b border-border/70 px-5 py-5 text-center">
        <h1 className="uber-display-md text-[24px]">انتخاب شرکت پخش اصلی</h1>
      </div>

      <div className="max-w-2xl mx-auto p-5 md:py-10">
        <p className="text-[15px] text-text-secondary leading-6 mb-6">
          این انتخاب فقط یک‌بار انجام می‌شود. با طرح رایگان فقط از همین شرکت خرید می‌کنید. برای دیدن بقیه بازار به اشتراک حرفه‌ای نیاز دارید.
        </p>

        {!city && (
          <div className="uber-card-soft p-6 text-center">
            <p className="font-medium text-[16px] mb-2">اول آدرس فروشگاه را ثبت کنید</p>
            <p className="text-[14px] text-text-secondary mb-5">
              شرکت پخش اصلی از روی شهر همان آدرس مشخص می‌شود.
            </p>
            <Button onClick={() => navigate("/addresses")}>انتخاب آدرس</Button>
          </div>
        )}

        {city && options.length === 0 && (
          <p className="text-[14px] text-text-secondary text-center py-8">
            در {city} شرکت پخش فعالی نیست.
          </p>
        )}

        <div className="space-y-3">
          {options.map((company) => {
            const selected = company.id === picked;
            return (
              <button
                key={company.id}
                type="button"
                onClick={() => {
                  setPicked(company.id);
                  setError("");
                }}
                className={`w-full text-right rounded-[16px] p-4 transition-colors ${
                  selected ? "uber-card-dark" : "uber-card-soft hover:bg-[#e2e2e2]"
                }`}
              >
                <div className="flex items-center gap-3.5">
                  <div
                    className={`size-14 rounded-[12px] text-[11px] font-bold flex items-center justify-center text-center whitespace-pre-line ${
                      selected
                        ? "bg-white text-black"
                        : company.logoTone === "accent"
                          ? "bg-ink text-inverse"
                          : "bg-card text-text-primary"
                    }`}
                  >
                    {company.logoText}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="font-bold text-[16px]">{company.name}</div>
                    <div className={`text-[13px] mt-1 ${selected ? "text-[#afafaf]" : "text-text-secondary"}`}>
                      تا {toFaNum(company.deliveryMins)} دقیقه · {company.cities.join("، ")}
                    </div>
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        {error && <p className="text-error text-[13px] mt-4 text-center">{error}</p>}
        {city && options.length > 0 && (
          <div className="mt-6">
            <Button variant="large-rounded" loading={busy} disabled={!picked} onClick={submit}>
              ثبت شرکت پخش اصلی
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
