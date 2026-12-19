import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import HttpCitiesPage from "./HttpCitiesPage";
import { apiFetch } from "@/services/http";

vi.mock("@/services/http", () => ({ apiFetch: vi.fn() }));
vi.mock("@/store/useSessionStore", () => ({ useCan: () => true }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
describe("city reference", () => {
  it("loads all pages and creates only a name in platform scope", async () => {
    vi.mocked(apiFetch).mockImplementation(async (url, options) => {
      if (options?.method === "POST") return { id: "3", name: "Qom" };
      if (String(url).includes("after="))
        return { items: [{ id: "2", name: "Shiraz" }], hasMore: false, nextAfter: null };
      return { items: [{ id: "1", name: "Tehran" }], hasMore: true, nextAfter: "1" };
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <HttpCitiesPage />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Shiraz")).toBeInTheDocument();
    expect(screen.getByText("Tehran")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("نام شهر"), { target: { value: " Qom " } });
    fireEvent.click(screen.getByRole("button", { name: "افزودن شهر" }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith("/admin/cities", { method: "POST", json: { name: "Qom" }, scope: false }),
    );
    expect(screen.getByText(/پوشش شرکت‌های پخش هنوز پیکربندی نشده/)).toBeInTheDocument();
  });
  it("does not show an empty list as a success when loading fails", async () => {
    vi.mocked(apiFetch).mockRejectedValue(new Error("network"));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <HttpCitiesPage />
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("دریافت فهرست شهرها ناموفق بود");
  });
});
