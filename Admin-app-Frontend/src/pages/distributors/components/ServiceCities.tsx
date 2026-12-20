import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { apiFetch } from "@/services/http";
import { useCan } from "@/store/useSessionStore";

type City = { id: string; name: string };
async function cityOptions(): Promise<City[]> {
  let cursor: string | null = null;
  const result: City[] = [];
  for (let i = 0; i < 100; i++) {
    const page: { items: City[]; hasMore: boolean; nextAfter: string | null } = await apiFetch(
      `/admin/cities?limit=500${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`,
      { scope: false },
    );
    result.push(...page.items);
    if (!page.hasMore) return result;
    if (!page.nextAfter || page.nextAfter === cursor) throw new Error("Invalid cursor");
    cursor = page.nextAfter;
  }
  throw new Error("Too many cities");
}
export default function ServiceCities({ distributorId }: { distributorId: string }) {
  const canSettings = useCan("settings.manage");
  const canDistributors = useCan("distributors.manage");
  const allowed = canSettings && canDistributors;
  const qc = useQueryClient();
  const key = ["service-cities", distributorId];
  const query = useQuery({
    queryKey: key,
    enabled: allowed,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const [options, distributor] = await Promise.all([
        cityOptions(),
        apiFetch<{ serviceCities: City[] }>(`/admin/distributors/${encodeURIComponent(distributorId)}`, {
          scope: false,
        }),
      ]);
      return { options, assigned: distributor.serviceCities.map((city) => city.id).sort() };
    },
  });
  const [selected, setSelected] = useState<string[]>([]);
  useEffect(() => {
    if (query.data) setSelected(query.data.assigned);
  }, [query.data]);
  const save = useMutation({
    mutationFn: () =>
      apiFetch(`/admin/distributors/${encodeURIComponent(distributorId)}/cities`, {
        method: "PUT",
        scope: false,
        json: { cityIds: selected, expectedCityIds: query.data?.assigned },
      }),
    onSettled: async () => {
      await qc.invalidateQueries({ queryKey: key });
    },
  });
  if (!allowed) return null;
  return (
    <section className="mt-4 rounded-lg border p-4">
      <h2 className="font-semibold">شهرهای خدمات‌رسانی</h2>
      <p className="mb-3 text-sm text-label-secondary">
        این تنظیمات هنوز دسترسی مشتری یا فعال‌سازی شرکت پخش را تغییر نمی‌دهد.
      </p>
      {query.isError ? (
        <p role="alert">دریافت شهرها ناموفق بود.</p>
      ) : query.isLoading ? (
        <p>در حال بارگذاری…</p>
      ) : (
        <>
          {!query.data?.options.length && <p>ابتدا شهرها را در تنظیمات شهرها اضافه کنید.</p>}
          <div className="grid gap-2 sm:grid-cols-2">
            {query.data?.options.map((city) => (
              <label key={city.id} className="flex items-center gap-2">
                <Checkbox
                  checked={selected.includes(city.id)}
                  disabled={query.isFetching || save.isPending}
                  onCheckedChange={(checked) =>
                    setSelected((old) => (checked === true ? [...old, city.id] : old.filter((id) => id !== city.id)))
                  }
                />
                {city.name}
              </label>
            ))}
          </div>
          <Button className="mt-3" disabled={query.isFetching || save.isPending} onClick={() => save.mutate()}>
            ذخیره شهرها
          </Button>
          {save.isError && <p role="alert">ذخیره ناموفق بود یا اطلاعات تغییر کرده است؛ فهرست دوباره بارگذاری شد.</p>}
        </>
      )}
    </section>
  );
}
