import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/services/http";
import { toAsciiDigits } from "@/lib/format";
import { useScopeKey } from "@/features/keys";
import { useCan } from "@/store/useSessionStore";

type Draft = { revision: number; deliveryMinutes: number; deliveryFee: number; minimumBasket: number };
type Profile = { name: string; deliveryDraft: Draft | null };
const integer = (text: string): number | null => {
  const value = toAsciiDigits(text).trim();
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
};
export default function DeliveryDraft({ distributorId }: { distributorId: string }) {
  const canManage = useCan("distributors.manage");
  const canView = useCan("distributors.view");
  const scope = useScopeKey();
  const qc = useQueryClient();
  const key = ["delivery-draft", scope, distributorId];
  const query = useQuery({
    queryKey: key,
    enabled: canView,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const profile = await apiFetch<Profile>(`/admin/distributors/${encodeURIComponent(distributorId)}`);
      if (!("deliveryDraft" in profile)) throw new Error("Delivery drafts unavailable");
      return profile;
    },
  });
  const [minutes, setMinutes] = useState("");
  const [fee, setFee] = useState("");
  const [minimum, setMinimum] = useState("");
  useEffect(() => {
    const draft = query.data?.deliveryDraft;
    setMinutes(draft ? String(draft.deliveryMinutes) : "");
    setFee(draft ? String(draft.deliveryFee) : "");
    setMinimum(draft ? String(draft.minimumBasket) : "");
  }, [query.data]);
  const duration = integer(minutes),
    deliveryFee = integer(fee),
    minimumBasket = integer(minimum);
  const valid =
    duration !== null && duration >= 1 && duration <= 1440 && deliveryFee !== null && minimumBasket !== null;
  const save = useMutation({
    mutationFn: () => {
      if (!valid || !query.data) throw new Error("Invalid draft");
      return apiFetch(`/admin/distributors/${encodeURIComponent(distributorId)}`, {
        method: "PUT",
        json: {
          name: query.data.name,
          deliveryDraft: {
            revision: query.data.deliveryDraft?.revision ?? 0,
            deliveryMinutes: duration,
            deliveryFee,
            minimumBasket,
          },
        },
      });
    },
    onSettled: async () => {
      await qc.invalidateQueries({ queryKey: key });
    },
  });
  if (!canView) return null;
  return (
    <section className="mt-4 rounded-lg border p-4">
      <h2 className="font-semibold">پیش‌نویس تنظیمات تحویل</h2>
      <p className="mb-3 text-sm text-label-secondary">
        این مقادیر فقط پیش‌نویس‌اند و هنوز در سفارش، هزینه ارسال یا فعال‌سازی اعمال نمی‌شوند.
      </p>
      {query.isError ? (
        <p role="alert">دریافت پیش‌نویس ناموفق بود.</p>
      ) : query.isLoading ? (
        <p>در حال بارگذاری…</p>
      ) : (
        <>
          {!query.data?.deliveryDraft && <p className="mb-2 text-sm">پیش‌نویسی ثبت نشده است.</p>}
          <div className="grid gap-3 sm:grid-cols-3">
            <label>
              زمان تحویل (دقیقه)
              <Input
                aria-label="زمان تحویل (دقیقه)"
                inputMode="numeric"
                value={minutes}
                disabled={!canManage || query.isFetching || save.isPending}
                onChange={(e) => setMinutes(e.target.value)}
              />
            </label>
            <label>
              هزینه ارسال (تومان)
              <Input
                aria-label="هزینه ارسال (تومان)"
                inputMode="numeric"
                value={fee}
                disabled={!canManage || query.isFetching || save.isPending}
                onChange={(e) => setFee(e.target.value)}
              />
            </label>
            <label>
              حداقل سبد (تومان)
              <Input
                aria-label="حداقل سبد (تومان)"
                inputMode="numeric"
                value={minimum}
                disabled={!canManage || query.isFetching || save.isPending}
                onChange={(e) => setMinimum(e.target.value)}
              />
            </label>
          </div>
          {canManage && (
            <Button
              className="mt-3"
              disabled={!valid || query.isFetching || save.isPending}
              onClick={() => save.mutate()}
            >
              ذخیره پیش‌نویس
            </Button>
          )}
          {save.isError && <p role="alert">ذخیره ناموفق بود یا اطلاعات تغییر کرده است؛ فهرست دوباره بارگذاری شد.</p>}
        </>
      )}
    </section>
  );
}
