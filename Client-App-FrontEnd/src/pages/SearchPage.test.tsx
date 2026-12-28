import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import SearchPage from "./SearchPage";
import type { Product } from "@/types";

const mocks = vi.hoisted(() => ({ searchProducts: vi.fn(), loadCatalog: vi.fn() }));
vi.mock("@/services/client", () => ({ api: { searchProducts: mocks.searchProducts } }));
vi.mock("@/services/http", () => ({ shouldUseHttpApi: () => true }));
vi.mock("@/store/useAppStore", () => ({
  useAppStore: (select: (s: unknown) => unknown) => select({
    distributorId: "d1", distributors: [], catalogs: {}, config: null, loadCatalog: mocks.loadCatalog,
  }),
}));

function product(id: string, name: string): Product {
  return { id, name, size: "", price: 100, img: "", brand: "brand", category: "food", subCategory: "food", sku: id, unitsPerCarton: 1, minOrderQty: 1 };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function openSearch() {
  mocks.loadCatalog.mockResolvedValue({ products: [], categories: [] });
  render(<MemoryRouter><SearchPage /></MemoryRouter>);
  return screen.getByRole("textbox");
}

afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe("search UI", () => {
  it("shows a failure instead of a misleading empty result", async () => {
    mocks.searchProducts.mockRejectedValue(new Error("unavailable"));
    fireEvent.change(openSearch(), { target: { value: "milk" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("دریافت نتایج جستجو");
    expect(screen.queryByText("در این شرکت پیدا نشد")).not.toBeInTheDocument();
  });

  it.each(["success", "failure"] as const)("ignores a late %s from an older query", async (outcome) => {
    const old = deferred<Product[]>();
    const current = deferred<Product[]>();
    mocks.searchProducts.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const input = openSearch();
    fireEvent.change(input, { target: { value: "old" } });
    await waitFor(() => expect(mocks.searchProducts).toHaveBeenCalledWith("old", "d1"));
    fireEvent.change(input, { target: { value: "new" } });
    await waitFor(() => expect(mocks.searchProducts).toHaveBeenCalledWith("new", "d1"));
    await act(async () => current.resolve([product("new", "Current Product")]));
    expect(await screen.findByText("Current Product")).toBeInTheDocument();
    await act(async () => {
      if (outcome === "success") old.resolve([product("old", "Stale Product")]);
      else old.reject(new Error("late failure"));
    });
    expect(screen.getByText("Current Product")).toBeInTheDocument();
    expect(screen.queryByText("Stale Product")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
