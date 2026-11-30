import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import FormField from "@/components/shared/FormField";
import { useAddToMyList } from "@/features/catalog";
import { useIdempotencyKey } from "@/catalogOffer/idempotency";
import { handleAdminError, submitBlocked, validationError, type AdminNotice } from "@/lib/adminError";
import { parseOfferDraft } from "@/catalogOffer/offer";
import { toAsciiDigits, toFaNum } from "@/lib/format";
import { useSessionStore } from "@/store/useSessionStore";
import type { Product } from "@/types";

export default function AddToListDialog({ product, onClose }: { product: Product; onClose: () => void }) {
  const navigate = useNavigate();
  const add = useAddToMyList();
  const idempotencyKey = useIdempotencyKey();
  const [price, setPrice] = useState("");
  const [cartons, setCartons] = useState("۰");
  const [barcode, setBarcode] = useState("");
  const [moq, setMoq] = useState(String(product.minOrderQty));
  const [notice, setNotice] = useState<AdminNotice | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!notice?.retryAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [notice?.retryAt]);

  const digits = (value: string) => toAsciiDigits(value).replace(/\D/g, "");

  const submit = async () => {
    try {
      const draft = parseOfferDraft({
        price: Number(digits(price)),
        cartons: Number(digits(cartons)),
        barcode,
        moq: Number(digits(moq)),
      });
      await add.mutateAsync({ ...draft, productId: product.id, idempotencyKey });
      onClose();
    } catch (err) {
      const resolved = err instanceof Error && err.name !== "ApiClientError" ? validationError() : err;
      setNotice(
        await handleAdminError(resolved, {
          logout: () => useSessionStore.getState().logout(),
          redirect: (path) => navigate(path),
        }),
      );
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>افزودن به لیست من</DialogTitle>
        </DialogHeader>
        <p className="text-[13px] text-label-secondary">{product.name}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <FormField label="قیمت کارتن (تومان)" htmlFor="offer-price">
            <Input
              id="offer-price"
              inputMode="numeric"
              value={price ? toFaNum(Number(digits(price))) : ""}
              onChange={(e) => setPrice(digits(e.target.value))}
            />
          </FormField>
          <FormField label="کارتن موجود" htmlFor="offer-cartons">
            <Input
              id="offer-cartons"
              inputMode="numeric"
              value={cartons ? toFaNum(Number(digits(cartons))) : ""}
              onChange={(e) => setCartons(digits(e.target.value))}
            />
          </FormField>
          <FormField label="بارکد" htmlFor="offer-barcode">
            <Input
              id="offer-barcode"
              inputMode="numeric"
              value={barcode}
              onChange={(e) => setBarcode(digits(e.target.value))}
            />
          </FormField>
          <FormField label="حداقل سفارش (کارتن)" htmlFor="offer-moq">
            <Input
              id="offer-moq"
              inputMode="numeric"
              value={moq ? toFaNum(Number(digits(moq))) : ""}
              onChange={(e) => setMoq(digits(e.target.value))}
            />
          </FormField>
        </div>
        {notice ? (
          <p role="alert" className="text-[12px] text-destructive">
            {notice.message}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            انصراف
          </Button>
          <Button
            type="button"
            loading={add.isPending}
            disabled={submitBlocked(notice, now)}
            onClick={() => void submit()}
          >
            افزودن به لیست من
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
