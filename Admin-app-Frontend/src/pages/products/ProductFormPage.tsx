import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import PageHeader from "@/components/shared/PageHeader";
import FormField from "@/components/shared/FormField";
import EmptyState from "@/components/shared/EmptyState";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useProduct, useSaveProduct } from "@/features/catalog";
import { useSession, useSessionStore } from "@/store/useSessionStore";
import { CATEGORIES, SUB_CATEGORIES } from "@/services/seed/catalog";
import { toAsciiDigits, toFaNum } from "@/lib/format";
import { paths } from "@/routes/paths";
import { legacyCatalogImage } from "@/catalogOffer/offer";
import { useIdempotencyKey } from "@/catalogOffer/idempotency";
import { handleAdminError, submitBlocked, type AdminNotice } from "@/lib/adminError";
import ImageUpload from "@/media/ImageUpload";

const numeric = (msg: string) =>
  z.preprocess(
    (v) => (typeof v === "string" ? Number(toAsciiDigits(v).replace(/[^\d.]/g, "")) : v),
    z.number({ error: msg }).nonnegative(msg),
  );

const schema = z.object({
  name: z.string().trim().min(3, "نام کالا حداقل ۳ کاراکتر"),
  brand: z.string().trim().min(1, "برند را وارد کنید"),
  sku: z.string().trim().min(2, "SKU را وارد کنید"),
  category: z.string().min(1, "دسته را انتخاب کنید"),
  subCategory: z.string().min(1, "زیردسته را انتخاب کنید"),
  size: z.string().trim().min(1, "اندازه/حجم را وارد کنید"),
  unitsPerCarton: numeric("عدد معتبر وارد کنید").pipe(z.number().int().min(1, "حداقل ۱")),
  minOrderQty: numeric("عدد معتبر وارد کنید").pipe(z.number().int().min(1, "حداقل ۱")),
  price: numeric("قیمت معتبر وارد کنید").pipe(z.number().min(1000, "قیمت باید بیشتر از ۱٬۰۰۰ تومان باشد")),
  original: numeric("قیمت معتبر وارد کنید").optional(),
  description: z.string().trim().optional(),
  active: z.boolean(),
});

type FormValues = z.input<typeof schema>;
type Parsed = z.output<typeof schema>;

export default function ProductFormPage() {
  const { id } = useParams<{ id?: string }>();
  return <ProductEditor key={id ?? "new"} id={id} />;
}

function ProductEditor({ id }: { id?: string }) {
  const isNew = !id;
  const navigate = useNavigate();
  const session = useSession();
  const idempotencyKey = useIdempotencyKey();
  const [notice, setNotice] = useState<AdminNotice | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const { data: product, isLoading, isError } = useProduct(id);
  const save = useSaveProduct();

  const form = useForm<FormValues, unknown, Parsed>({
    resolver: zodResolver(schema),
    defaultValues: {
      name: "",
      brand: "",
      sku: "",
      category: "",
      subCategory: "",
      size: "",
      unitsPerCarton: 12,
      minOrderQty: 1,
      price: 0,
      original: undefined,
      description: "",
      active: true,
    },
  });

  useEffect(() => {
    if (!notice?.retryAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [notice?.retryAt]);

  useEffect(() => {
    if (product) {
      const { img: _img, createdAt: _createdAt, id: _id, ...rest } = product;
      void _img;
      void _createdAt;
      void _id;
      form.reset({
        ...rest,
        original: product.original ?? undefined,
        description: product.description ?? "",
      });
    }
  }, [product, form]);

  const category = form.watch("category");
  const price = Number(form.watch("price")) || 0;
  const original = Number(form.watch("original")) || 0;
  const shownImage = legacyCatalogImage(product?.img);
  const disc = original > price && price > 0 ? Math.round(((original - price) / original) * 100) : undefined;

  const isSa = session?.staff.role === "super_admin";
  const isDa = session?.staff.role === "distributor_admin";
  const ownsExisting = Boolean(
    product?.ownerDistributorId && product.ownerDistributorId === session?.staff.distributorId,
  );
  const canEdit = isNew ? isSa || isDa : Boolean(isSa || ownsExisting);

  if (!isNew && isLoading) return <Skeleton className="h-96" />;
  if (!isNew && (isError || !product)) {
    return (
      <EmptyState
        title="محصول پیدا نشد"
        className="py-32"
        action={
          <Button asChild variant="secondary">
            <Link to={paths.products}>بازگشت</Link>
          </Button>
        }
      />
    );
  }

  const onSubmit = async (values: Parsed) => {
    try {
      const saved = await save.mutateAsync({
        ...values,
        id,
        idempotencyKey,
        original: values.original && values.original > values.price ? values.original : undefined,
        disc,
        description: values.description || undefined,
      });
      navigate(paths.product(saved.id), { replace: true });
    } catch (err) {
      setNotice(
        await handleAdminError(err, {
          logout: () => useSessionStore.getState().logout(),
          redirect: (path) => navigate(path),
        }),
      );
    }
  };

  const errors = form.formState.errors;
  const readOnly = !canEdit;

  return (
    <form onSubmit={form.handleSubmit(onSubmit)}>
      <PageHeader
        crumbs={[{ label: "محصولات", to: paths.products }, { label: isNew ? "محصول جدید" : product!.name }]}
        title={isNew ? "محصول جدید" : product!.name}
        actions={
          canEdit ? (
            <>
              <Button type="submit" loading={save.isPending} disabled={submitBlocked(notice, now)}>
                {isNew ? "ایجاد محصول" : "ذخیره تغییرات"}
              </Button>
              <Button type="button" variant="ghost" onClick={() => navigate(paths.products)}>
                انصراف
              </Button>
            </>
          ) : null
        }
      />

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="flex flex-col gap-4 lg:col-span-2">
          <Card>
            <CardHeader>
              <CardTitle>مشخصات</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2">
              <FormField label="نام کالا" htmlFor="name" error={errors.name?.message} className="sm:col-span-2">
                <Input id="name" readOnly={readOnly} {...form.register("name")} />
              </FormField>
              <FormField label="برند" htmlFor="brand" error={errors.brand?.message}>
                <Input id="brand" readOnly={readOnly} {...form.register("brand")} />
              </FormField>
              <FormField label="SKU" htmlFor="sku" error={errors.sku?.message}>
                <Input id="sku" dir="ltr" readOnly={readOnly} {...form.register("sku")} />
              </FormField>
              <FormField label="دسته" error={errors.category?.message}>
                <Select
                  value={category}
                  disabled={readOnly}
                  onValueChange={(v) => {
                    form.setValue("category", v, { shouldValidate: true });
                    form.setValue("subCategory", "", { shouldValidate: false });
                  }}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="انتخاب دسته" />
                  </SelectTrigger>
                  <SelectContent>
                    {CATEGORIES.map((c) => (
                      <SelectItem key={c} value={c}>
                        {c}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FormField>
              <FormField label="زیردسته" error={errors.subCategory?.message}>
                <Select
                  value={form.watch("subCategory")}
                  disabled={readOnly || !category}
                  onValueChange={(v) => form.setValue("subCategory", v, { shouldValidate: true })}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="انتخاب زیردسته" />
                  </SelectTrigger>
                  <SelectContent>
                    {(SUB_CATEGORIES[category] ?? []).map((c) => (
                      <SelectItem key={c} value={c}>
                        {c}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FormField>
              <FormField label="اندازه / حجم" htmlFor="size" error={errors.size?.message} hint="مثال: ۳۳۰ میلی لیتری">
                <Input id="size" readOnly={readOnly} {...form.register("size")} />
              </FormField>
              <FormField label="تعداد در کارتن" htmlFor="upc" error={errors.unitsPerCarton?.message}>
                <Input id="upc" inputMode="numeric" readOnly={readOnly} {...form.register("unitsPerCarton")} />
              </FormField>
              <FormField label="توضیحات" htmlFor="description" className="sm:col-span-2">
                <Textarea id="description" readOnly={readOnly} {...form.register("description")} />
              </FormField>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>قیمت و سفارش</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-3">
              <FormField label="قیمت کارتن (تومان)" htmlFor="price" error={errors.price?.message}>
                <Input id="price" inputMode="numeric" readOnly={readOnly} {...form.register("price")} />
              </FormField>
              <FormField
                label="قیمت قبل از تخفیف"
                htmlFor="original"
                error={errors.original?.message}
                hint={disc ? `${toFaNum(disc)}٪ تخفیف` : "اختیاری"}
              >
                <Input id="original" inputMode="numeric" readOnly={readOnly} {...form.register("original")} />
              </FormField>
              <FormField label="حداقل سفارش (کارتن)" htmlFor="moq" error={errors.minOrderQty?.message}>
                <Input id="moq" inputMode="numeric" readOnly={readOnly} {...form.register("minOrderQty")} />
              </FormField>
            </CardContent>
          </Card>
        </div>

        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>تصویر</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3">
              {(isSa || isDa) && product ? (
                <>
                  {isDa && !product.ownerDistributorId ? (
                    <p className="text-[12px] text-label-secondary">فقط برای لیست شما</p>
                  ) : null}
                  <ImageUpload key={product.id} productId={product.id} legacy={shownImage} />
                </>
              ) : (
                <div className="flex aspect-square items-center justify-center overflow-hidden rounded-xl bg-fill">
                  {shownImage ? (
                    <img src={shownImage} alt="" className="size-full object-cover" />
                  ) : (
                    <span className="text-[13px] text-label-secondary">بدون تصویر</span>
                  )}
                </div>
              )}
              {notice ? (
                <p role="alert" className="text-[12px] text-destructive">
                  {notice.message}
                </p>
              ) : null}
            </CardContent>
          </Card>
          <Card>
            <CardContent className="flex items-center justify-between pt-5">
              <div>
                <div className="text-[13px] font-medium">نمایش در اپ فروشگاه‌ها</div>
                <div className="text-[12px] text-label-secondary">محصول غیرفعال در کاتالوگ دیده نمی‌شود</div>
              </div>
              <Switch
                checked={form.watch("active")}
                disabled={readOnly}
                onCheckedChange={(v) => form.setValue("active", v)}
              />
            </CardContent>
          </Card>
        </div>
      </div>
    </form>
  );
}
