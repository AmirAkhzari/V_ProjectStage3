import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "@/services/http";
import ServiceCities from "./ServiceCities";
vi.mock("@/services/http", () => ({ apiFetch: vi.fn() }));
vi.mock("@/store/useSessionStore", () => ({ useCan: () => true }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
describe("service cities", () => {
  it("saves selected city ids with the previously read snapshot", async () => {
    vi.mocked(apiFetch).mockImplementation(async (url, init) => {
      if (init?.method === "PUT") return {};
      if (String(url).startsWith("/admin/cities"))
        return {
          items: [
            { id: "1", name: "Tehran" },
            { id: "2", name: "Shiraz" },
          ],
          hasMore: false,
          nextAfter: null,
        };
      return { serviceCities: [{ id: "1", name: "Tehran" }] };
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ServiceCities distributorId="dist" />
      </QueryClientProvider>,
    );
    const tehran = await screen.findByRole("checkbox", { name: "Tehran" });
    expect(tehran).toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: "Shiraz" }));
    fireEvent.click(screen.getByRole("button", { name: "ذخیره شهرها" }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith("/admin/distributors/dist/cities", {
        method: "PUT",
        scope: false,
        json: { cityIds: ["1", "2"], expectedCityIds: ["1"] },
      }),
    );
    expect(screen.getByText(/هنوز دسترسی مشتری/)).toBeInTheDocument();
  });
});
