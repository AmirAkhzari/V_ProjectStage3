import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ApiClientError } from "@/lib/adminError";
import { api } from "@/services/client";
import type { Distributor, Product, PublicationCommandInput, StockEntry } from "@/types";
import { keys, useScopeKey } from "./keys";
import { useActiveDistributorId } from "@/store/useSessionStore";

export function useProducts() {
  const scope = useScopeKey();
  return useQuery({
    queryKey: keys.products(scope),
    queryFn: () => api.getProducts(),
  });
}

export function useProduct(id: string | undefined) {
  const scope = useScopeKey();
  return useQuery({
    queryKey: keys.product(id ?? "", scope),
    queryFn: () => api.getProduct(id!),
    enabled: Boolean(id),
  });
}

export function useSaveProduct() {
  const qc = useQueryClient();
  const scope = useScopeKey();
  return useMutation({
    mutationFn: (input: Omit<Product, "id" | "createdAt"> & { id?: string }) => api.saveProduct(input),
    onSuccess: (product) => {
      void qc.invalidateQueries({ queryKey: keys.products() });
      void qc.invalidateQueries({ queryKey: ["stock"] });
      qc.setQueryData(keys.product(product.id, scope), product);
      toast.success("محصول ذخیره شد");
    },
    onError: (error) =>
      toast.error(
        error instanceof ApiClientError && error.status === 409
          ? "محصول تغییر کرده است؛ صفحه را دوباره بارگذاری کنید."
          : "خطا در ذخیره محصول",
      ),
  });
}

export function useSetProductActive() {
  const qc = useQueryClient();
  const scope = useScopeKey();
  return useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) => api.setProductActive(id, active),
    onMutate: async ({ id, active }) => {
      await qc.cancelQueries({ queryKey: keys.products(scope) });
      const prev = qc.getQueryData<Product[]>(keys.products(scope));
      qc.setQueryData<Product[]>(keys.products(scope), (old) => old?.map((p) => (p.id === id ? { ...p, active } : p)));
      return { prev };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(keys.products(scope), ctx.prev);
      toast.error("خطا در به‌روزرسانی");
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.products() }),
  });
}

export function useDeleteProduct() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteProduct(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.products() });
      void qc.invalidateQueries({ queryKey: ["stock"] });
      toast.success("محصول حذف شد");
    },
  });
}

export function useUploadProductImage() {
  return useMutation({
    mutationFn: (file: File) => api.uploadProductImage(file),
    onSuccess: () => {
      toast.success("تصویر با موفقیت آپلود شد");
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "خطا در آپلود تصویر");
    },
  });
}

export function useStock() {
  const scope = useScopeKey();
  const distributorId = useActiveDistributorId();
  return useQuery({
    queryKey: keys.stock(scope),
    queryFn: () => api.getStock(),
    enabled: import.meta.env.VITE_API_MODE !== "http" || Boolean(distributorId),
  });
}

export function useUpdateStock() {
  const qc = useQueryClient();
  const scope = useScopeKey();
  return useMutation({
    mutationFn: (entries: Array<Pick<StockEntry, "distributorId" | "productId"> & Partial<StockEntry>>) =>
      api.updateStock(entries),
    onMutate: async (entries) => {
      await qc.cancelQueries({ queryKey: keys.stock(scope) });
      const prev = qc.getQueryData<StockEntry[]>(keys.stock(scope));
      qc.setQueryData<StockEntry[]>(keys.stock(scope), (old) =>
        old?.map((s) => {
          const patch = entries.find((e) => e.distributorId === s.distributorId && e.productId === s.productId);
          return patch ? { ...s, ...patch } : s;
        }),
      );
      return { prev };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(keys.stock(scope), ctx.prev);
      toast.error("خطا در ذخیره موجودی");
    },
    onSettled: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["stock"] }),
        qc.invalidateQueries({ queryKey: ["dashboard"] }),
      ]);
    },
  });
}

export function useSetPriceMultiplier() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ distributorId, multiplier }: { distributorId: string; multiplier: number }) =>
      api.setPriceMultiplier(distributorId, multiplier),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["distributors"] });
      toast.success("ضریب قیمت ذخیره شد");
    },
  });
}

export function usePublications() {
  const scope = useScopeKey();
  const distributorId = useActiveDistributorId();
  return useQuery({
    queryKey: keys.publications(scope),
    queryFn: () => api.getPublications(),
    enabled: import.meta.env.VITE_API_MODE !== "http" || Boolean(distributorId),
  });
}

export function usePublishOffer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: PublicationCommandInput) => api.publishOffer(input),
    onSuccess: async (res) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["publications"] }),
        qc.invalidateQueries({ queryKey: ["stock"] }),
      ]);
      toast.success(res.published ? "کالا با موفقیت منتشر شد" : "کالا از نمایش مشتری مخفی شد");
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "خطا در تغییر وضعیت انتشار؛ صفحه را بازخوانی کنید");
    },
  });
}

export function useDistributors() {
  const scope = useScopeKey();
  return useQuery({
    queryKey: keys.distributors(scope),
    queryFn: () => api.getDistributors(),
  });
}

/** Unscoped list for switchers/filters (SuperAdmin). */
export function useAllDistributors() {
  return useQuery({
    queryKey: ["distributors", "__all"],
    queryFn: () => api.getDistributors({ all: true }),
  });
}

export function useDistributor(id: string | undefined) {
  return useQuery({
    queryKey: keys.distributor(id ?? ""),
    queryFn: () => api.getDistributor(id!),
    enabled: Boolean(id),
  });
}

export function useSaveDistributor() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Omit<Distributor, "id" | "createdAt"> & { id?: string }) => api.saveDistributor(input),
    onSuccess: (d) => {
      void qc.invalidateQueries({ queryKey: ["distributors"] });
      void qc.invalidateQueries({ queryKey: ["stock"] });
      qc.setQueryData(keys.distributor(d.id), d);
      toast.success("شرکت پخش ذخیره شد");
    },
  });
}
