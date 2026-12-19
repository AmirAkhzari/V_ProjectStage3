import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import PageHeader from "@/components/shared/PageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/services/http";
import { useCan } from "@/store/useSessionStore";

type City = { id: string; name: string };
async function loadCities(): Promise<City[]> {
  const items: City[] = [];
  let after: string | null = null;
  for (let i = 0; i < 100; i++) {
    const page: { items: City[]; hasMore: boolean; nextAfter: string | null } = await apiFetch(
      `/admin/cities?limit=500${after ? `&after=${encodeURIComponent(after)}` : ""}`,
      { scope: false },
    );
    items.push(...page.items);
    if (!page.hasMore) return items;
    if (!page.nextAfter || page.nextAfter === after) throw new Error("Invalid city cursor");
    after = page.nextAfter;
  }
  throw new Error("City list exceeds supported limit");
}
export default function HttpCitiesPage() {
  const canManage = useCan("settings.manage");
  const [name, setName] = useState("");
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["platform-city-reference"], queryFn: loadCities, enabled: canManage });
  const save = useMutation({
    mutationFn: (value: string) => apiFetch("/admin/cities", { method: "POST", json: { name: value }, scope: false }),
    onSuccess: async () => {
      setName("");
      await qc.invalidateQueries({ queryKey: ["platform-city-reference"] });
    },
  });
  return (
    <>
      <PageHeader title="شهرها" description="فهرست مرجع شهرها؛ پوشش شرکت‌های پخش هنوز پیکربندی نشده است." />
      {!canManage ? (
        <p role="alert">دسترسی مدیریت تنظیمات لازم است.</p>
      ) : (
        <>
          <form
            className="mb-4 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim()) save.mutate(name.trim());
            }}
          >
            <Input aria-label="نام شهر" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
            <Button type="submit" disabled={!name.trim() || save.isPending}>
              افزودن شهر
            </Button>
          </form>
          {save.isError && <p role="alert">ذخیره شهر ناموفق بود؛ نام تکراری یا نامعتبر را بررسی کنید.</p>}
          {list.isError ? (
            <p role="alert">دریافت فهرست شهرها ناموفق بود.</p>
          ) : list.isLoading ? (
            <p>در حال بارگذاری…</p>
          ) : (
            <ul className="grid gap-2">
              {list.data?.map((city) => (
                <li key={city.id}>{city.name}</li>
              ))}
            </ul>
          )}
          <p className="mt-4 text-sm text-label-secondary">
            ویرایش، حذف، اطلاعات استان و محدوده خدمات هنوز در دسترس نیستند.
          </p>
        </>
      )}
    </>
  );
}
