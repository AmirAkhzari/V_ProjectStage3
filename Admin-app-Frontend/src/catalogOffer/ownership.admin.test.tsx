import type { ReactNode } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mockApi } from "@/services/mockApi";
import { useSessionStore } from "@/store/useSessionStore";
import { SEED_PRODUCTS } from "@/services/seed/catalog";
import ProductsPage from "@/pages/products/ProductsPage";

function shell(node: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

describe("platform admin product controls", () => {
  beforeEach(async () => {
    localStorage.clear();
    await mockApi.resetDemoData();
    const session = await mockApi.loginDemo("super_admin");
    useSessionStore.getState().setSession(session.data);
  });

  it("shows edit and archive on a global product", async () => {
    shell(
      <MemoryRouter initialEntries={["/products"]}>
        <ProductsPage />
      </MemoryRouter>,
    );
    const row = (await screen.findByRole("link", { name: SEED_PRODUCTS[0].name })).closest("tr")!;
    fireEvent.pointerDown(row.querySelector('[aria-label="عملیات"]')!, { button: 0, ctrlKey: false });
    expect(screen.getByRole("menuitem", { name: "ویرایش", hidden: true })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "بایگانی", hidden: true })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { hidden: true, name: "حذف از لیست من" })).toBeNull();
  });
});
