/**
 * Test-only shop simulation. It is not on AdminApi, so a signed-in admin cannot
 * pass another tenant id through the app client.
 */
import { notFoundError } from "@/lib/adminError";
import { readLiveImage } from "@/media/live";
import { productOwner } from "./access";
import { legacyCatalogImage } from "./offer";
import type { Product, StockEntry } from "@/types";

const KEY = "visitor-admin:db:v1";

function stored() {
  const raw = localStorage.getItem(KEY);
  return JSON.parse(raw ?? "{}") as { products?: Product[]; stock?: StockEntry[] };
}

export async function shopProducts(distributorId: string): Promise<Product[]> {
  const data = stored();
  return (data.products ?? [])
    .filter((product) => {
      const owner = productOwner(product);
      if (product.archivedAt || !product.active || (owner !== null && owner !== distributorId)) return false;
      return (data.stock ?? []).some(
        (row) => row.distributorId === distributorId && row.productId === product.id && row.available,
      );
    })
    .map((product) => ({
      ...product,
      img: readLiveImage(product.id, distributorId) || legacyCatalogImage(product.img) || "",
    }));
}

export async function shopOrder(distributorId: string, productId: string) {
  const visible = (await shopProducts(distributorId)).some((product) => product.id === productId);
  if (!visible) throw notFoundError();
}
