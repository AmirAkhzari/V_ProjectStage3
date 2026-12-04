import type { ReactNode } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mockApi } from "@/services/mockApi";
import { useSessionStore } from "@/store/useSessionStore";
import { SEED_PRODUCTS } from "@/services/seed/catalog";
import ProductFormPage from "@/pages/products/ProductFormPage";
import ProductsPage from "@/pages/products/ProductsPage";

function shell(node: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

describe("distributor controls on a global product", () => {
  beforeEach(async () => {
    localStorage.clear();
    await mockApi.resetDemoData();
    const session = await mockApi.loginDemo("distributor_admin");
    useSessionStore.getState().setSession(session.data);
  });

  it("shows remove on the list and a read-only form", async () => {
    shell(
      <MemoryRouter initialEntries={["/products"]}>
        <ProductsPage />
      </MemoryRouter>,
    );
    const row = (await screen.findByRole("link", { name: SEED_PRODUCTS[0].name })).closest("tr")!;
    fireEvent.pointerDown(row.querySelector('[aria-label="عملیات"]')!, { button: 0, ctrlKey: false });
    expect(screen.getByRole("menuitem", { name: "مشاهده", hidden: true })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "حذف از لیست من", hidden: true })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { hidden: true, name: "بایگانی" })).toBeNull();
    cleanup();
    shell(
      <MemoryRouter initialEntries={[`/products/${SEED_PRODUCTS[0].id}`]}>
        <Routes>
          <Route path="/products/:id" element={<ProductFormPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByLabelText("نام کالا")).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: "ذخیره تغییرات" })).toBeNull();
  });
});
