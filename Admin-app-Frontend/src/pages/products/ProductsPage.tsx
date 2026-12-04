import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { ColumnDef } from "@tanstack/react-table";
import { MoreHorizontal, Plus, Trash2 } from "lucide-react";
import PageHeader from "@/components/shared/PageHeader";
import Price from "@/components/shared/Price";
import ConfirmDialog from "@/components/shared/ConfirmDialog";
import DataTable from "@/components/data-table/DataTable";
import SearchInput from "@/components/data-table/SearchInput";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useDeleteProduct, useProducts, useSetProductActive, useStock } from "@/features/catalog";
import { useActiveDistributorId, useRole } from "@/store/useSessionStore";
import { CATEGORIES } from "@/services/seed/catalog";
import { normalizePersian, toFaNum } from "@/lib/format";
import { legacyCatalogImage } from "@/catalogOffer/offer";
import { paths } from "@/routes/paths";
import type { Product } from "@/types";

export default function ProductsPage() {
  const navigate = useNavigate();
  const role = useRole();
  const activeDistributorId = useActiveDistributorId();
  const canWrite = role === "super_admin" || role === "distributor_admin";
  const { data: products, isLoading } = useProducts();
  const { data: stock } = useStock();
  const setActive = useSetProductActive();
  const remove = useDeleteProduct();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [status, setStatus] = useState("all");
  const [pending, setPending] = useState<null | {
    kind: "deactivate" | "archive" | "offer";
    product: Product;
    idempotencyKey: string;
  }>(null);
  const owns = (p: Product) => role === "distributor_admin" && p.ownerDistributorId === activeDistributorId;
  const globalForDa = (p: Product) => role === "distributor_admin" && !p.ownerDistributorId;
  const ask = (kind: "deactivate" | "archive" | "offer", product: Product) =>
    setPending({ kind, product, idempotencyKey: crypto.randomUUID() });

  const availability = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of stock ?? []) if (s.available) map.set(s.productId, (map.get(s.productId) ?? 0) + 1);
    return map;
  }, [stock]);

  const rows = useMemo(() => {
    const q = normalizePersian(query.trim());
    return (products ?? []).filter((p) => {
      if (category !== "all" && p.category !== category) return false;
      if (status === "active" && !p.active) return false;
      if (status === "inactive" && p.active) return false;
      if (q && !normalizePersian(`${p.name} ${p.brand} ${p.sku}`).includes(q)) return false;
      return true;
    });
  }, [products, query, category, status]);

  const columns = useMemo<ColumnDef<Product, unknown>[]>(
    () => [
      {
        accessorKey: "name",
        header: "کالا",
        cell: ({ row }) => (
          <div className="flex items-center gap-3">
            {legacyCatalogImage(row.original.img) ? (
              <img
                src={legacyCatalogImage(row.original.img)!}
                alt=""
                className="size-10 shrink-0 rounded-lg bg-fill object-cover"
                loading="lazy"
              />
            ) : (
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-fill text-center text-[10px] leading-3 text-label-tertiary">
                بدون تصویر
              </span>
            )}
            <div className="min-w-0">
              <Link
                to={paths.product(row.original.id)}
                className="block max-w-64 truncate text-[13px] font-medium hover:underline"
                onClick={(e) => e.stopPropagation()}
              >
                {row.original.name}
              </Link>
              <div className="text-[12px] text-label-secondary">
                {row.original.brand} · <span className="ltr inline-block">{row.original.sku}</span>
              </div>
            </div>
          </div>
        ),
      },
      {
        accessorKey: "category",
        header: "دسته",
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-label-secondary">
            {row.original.category} / {row.original.subCategory}
          </span>
        ),
      },
      {
        accessorKey: "unitsPerCarton",
        header: "در کارتن",
        cell: ({ getValue }) => <span className="tabular-nums">{toFaNum(getValue<number>())} عدد</span>,
      },
      {
        accessorKey: "price",
        header: "قیمت پایه",
        cell: ({ row }) => (
          <div className="flex flex-col">
            <Price value={row.original.price} />
            {row.original.disc ? (
              <span className="text-[11px] text-label-tertiary">
                <span className="line-through">{toFaNum(row.original.original ?? 0)}</span> ·{" "}
                {toFaNum(row.original.disc)}٪
              </span>
            ) : null}
          </div>
        ),
      },
      {
        id: "availability",
        header: "پخش‌های فعال",
        accessorFn: (p) => availability.get(p.id) ?? 0,
        cell: ({ getValue }) => {
          const n = getValue<number>();
          return <Badge variant={n ? "neutral" : "muted"}>{n ? `${toFaNum(n)} شرکت` : "بدون موجودی"}</Badge>;
        },
      },
      {
        accessorKey: "active",
        header: "فعال",
        enableSorting: false,
        cell: ({ row }) => {
          const offerOn = stock?.some(
            (s) => s.productId === row.original.id && s.distributorId === activeDistributorId && s.available,
          );
          const checked = globalForDa(row.original) ? Boolean(offerOn) : row.original.active;
          return (
            <Switch
              checked={checked}
              disabled={!canWrite}
              onCheckedChange={(v) => {
                if (!v) ask("deactivate", row.original);
                else setActive.mutate({ id: row.original.id, active: true, idempotencyKey: crypto.randomUUID() });
              }}
              onClick={(e) => e.stopPropagation()}
              aria-label="فعال"
            />
          );
        },
      },
      {
        id: "actions",
        header: "",
        enableHiding: false,
        enableSorting: false,
        cell: ({ row }) => (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" onClick={(e) => e.stopPropagation()} aria-label="عملیات">
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
              <DropdownMenuItem onSelect={() => navigate(paths.product(row.original.id))}>
                {role === "super_admin" || owns(row.original) ? "ویرایش" : "مشاهده"}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => navigate(`${paths.stock}?product=${row.original.id}`)}>
                موجودی در پخش‌ها
              </DropdownMenuItem>
              {canWrite ? (
                <>
                  <DropdownMenuSeparator />
                  {globalForDa(row.original) ? (
                    <DropdownMenuItem destructive onSelect={() => ask("offer", row.original)}>
                      <Trash2 /> حذف از لیست من
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem destructive onSelect={() => ask("archive", row.original)}>
                      <Trash2 /> بایگانی
                    </DropdownMenuItem>
                  )}
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ),
      },
    ],
    [availability, activeDistributorId, canWrite, globalForDa, navigate, owns, role, setActive],
  );

  return (
    <>
      <PageHeader
        title="محصولات"
        description={`${toFaNum(products?.length ?? 0)} کالای قابل مشاهده`}
        actions={
          canWrite ? (
            <>
              {role === "super_admin" ? (
                <Button asChild variant="outline">
                  <Link to={paths.mediaReview}>بررسی تصویرها</Link>
                </Button>
              ) : null}
              <Button asChild>
                <Link to={paths.productNew}>
                  <Plus /> محصول جدید
                </Link>
              </Button>
            </>
          ) : null
        }
      />
      <DataTable
        columns={columns}
        data={rows}
        loading={isLoading}
        onRowClick={(p) => navigate(paths.product(p.id))}
        emptyTitle="محصولی پیدا نشد"
        toolbar={
          <>
            <SearchInput value={query} onChange={setQuery} placeholder="نام، برند یا SKU" />
            <Select value={category} onValueChange={setCategory}>
              <SelectTrigger size="sm" className="w-36 bg-fill">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">همه دسته‌ها</SelectItem>
                {CATEGORIES.map((c) => (
                  <SelectItem key={c} value={c}>
                    {c}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger size="sm" className="w-28 bg-fill">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">همه</SelectItem>
                <SelectItem value="active">فعال</SelectItem>
                <SelectItem value="inactive">غیرفعال</SelectItem>
              </SelectContent>
            </Select>
          </>
        }
      />
      <ConfirmDialog
        open={Boolean(pending)}
        onOpenChange={(v) => !v && setPending(null)}
        title={
          pending?.kind === "deactivate"
            ? "غیرفعال کردن"
            : pending?.kind === "offer"
              ? "حذف از لیست من"
              : "بایگانی محصول"
        }
        description={
          pending
            ? pending.kind === "deactivate"
              ? globalForDa(pending.product)
                ? `پیشنهاد «${pending.product.name}» فقط در لیست شما غیرفعال می‌شود.`
                : `«${pending.product.name}» موقتاً غیرفعال می‌شود و در فروشگاه دیده نمی‌شود.`
              : pending.kind === "offer"
                ? `«${pending.product.name}» از لیست شما حذف می‌شود. کالای سراسری برای دیگران می‌ماند.`
                : `«${pending.product.name}» بایگانی می‌شود. سفارش‌های قبلی می‌مانند.`
            : ""
        }
        confirmLabel={
          pending?.kind === "deactivate" ? "غیرفعال کردن" : pending?.kind === "offer" ? "حذف از لیست من" : "بایگانی"
        }
        destructive
        loading={remove.isPending || setActive.isPending}
        onConfirm={async () => {
          if (!pending) return;
          try {
            if (pending.kind === "deactivate") {
              await setActive.mutateAsync({
                id: pending.product.id,
                active: false,
                idempotencyKey: pending.idempotencyKey,
              });
            } else {
              await remove.mutateAsync({ id: pending.product.id, idempotencyKey: pending.idempotencyKey });
            }
            setPending(null);
          } catch {
            /* The mutation reports this through handleAdminError. */
          }
        }}
      />
    </>
  );
}
