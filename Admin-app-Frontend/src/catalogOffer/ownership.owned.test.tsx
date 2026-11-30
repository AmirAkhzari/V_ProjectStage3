import type { ReactNode } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mockApi } from "@/services/mockApi";
import { useSessionStore } from "@/store/useSessionStore";
import ProductsPage from "@/pages/products/ProductsPage";

function shell(node: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

describe("distributor controls on an owned product", () => {
  beforeEach(async () => {
    localStorage.clear();
    await mockApi.resetDemoData();
  });

  it("shows edit and archive", async () => {
    const session = await mockApi.loginDemo("distributor_admin");
    useSessionStore.getState().setSession(session.data);
    await mockApi.saveProduct({
      name: "کالای اختصاصی پخش",
      brand: "نمونه",
      sku: "ZZ-UI",
      category: "لبنیات",
      subCategory: "شیر",
      size: "۱ لیتر",
      unitsPerCarton: 6,
      minOrderQty: 1,
      price: 12_000,
      active: true,
      idempotencyKey: "0123456789abcdefui",
    });
    shell(
      <MemoryRouter initialEntries={["/products"]}>
        <ProductsPage />
      </MemoryRouter>,
    );
    const row = (await screen.findByRole("link", { name: "کالای اختصاصی پخش" })).closest("tr")!;
    fireEvent.pointerDown(row.querySelector('[aria-label="عملیات"]')!, { button: 0, ctrlKey: false });
    expect(screen.getByRole("menuitem", { name: "ویرایش", hidden: true })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "بایگانی", hidden: true })).toBeInTheDocument();
  });
});
