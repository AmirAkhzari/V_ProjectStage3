import { toAsciiDigits } from "@/lib/format";
import { validationError } from "@/lib/adminError";

export type OfferDraft = { price: number; cartons: number; barcode: string; moq: number };

/** UX and mock share one check. The server stays the authority when it exists. */
export function parseOfferDraft(input: OfferDraft): OfferDraft {
  const barcode = toAsciiDigits(input.barcode).replace(/\D/g, "");
  const ok =
    Number.isInteger(input.price) &&
    input.price >= 1000 &&
    input.price <= 1_000_000_000 &&
    Number.isInteger(input.cartons) &&
    input.cartons >= 0 &&
    input.cartons <= 100_000 &&
    Number.isInteger(input.moq) &&
    input.moq >= 1 &&
    input.moq <= 10_000 &&
    barcode.length >= 8 &&
    barcode.length <= 32;
  if (!ok) throw validationError();
  return { price: input.price, cartons: input.cartons, barcode, moq: input.moq };
}

/** Relative catalog art already stored on the master. New writes never set this. */
export function legacyCatalogImage(src: string | null | undefined): string | null {
  if (!src) return null;
  if (!src.startsWith("/images/") || src.includes("..") || src.includes("\\") || src.includes(":")) return null;
  return src;
}
