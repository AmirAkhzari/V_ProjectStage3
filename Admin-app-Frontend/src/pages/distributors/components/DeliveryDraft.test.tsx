import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "@/services/http";
import DeliveryDraft from "./DeliveryDraft";
vi.mock("@/services/http", () => ({ apiFetch: vi.fn() }));
vi.mock("@/store/useSessionStore", () => ({ useCan: () => true, useActiveDistributorId: () => "scope-1" }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const renderPanel = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DeliveryDraft distributorId="d1" />
    </QueryClientProvider>,
  );
describe("delivery settings draft", () => {
  it("starts blank, saves version zero, and warns that it is not live", async () => {
    vi.mocked(apiFetch).mockImplementation(async (_url, init) =>
      init?.method === "PUT" ? {} : { name: "Distributor", deliveryDraft: null },
    );
    renderPanel();
    expect(await screen.findByText("پیش‌نویسی ثبت نشده است.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "ذخیره پیش‌نویس" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("زمان تحویل (دقیقه)"), { target: { value: "۴۵" } });
    fireEvent.change(screen.getByLabelText("هزینه ارسال (تومان)"), { target: { value: "۰" } });
    fireEvent.change(screen.getByLabelText("حداقل سبد (تومان)"), { target: { value: "500000" } });
    fireEvent.click(screen.getByRole("button", { name: "ذخیره پیش‌نویس" }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith("/admin/distributors/d1", {
        method: "PUT",
        json: {
          name: "Distributor",
          deliveryDraft: { revision: 0, deliveryMinutes: 45, deliveryFee: 0, minimumBasket: 500000 },
        },
      }),
    );
    expect(screen.getByText(/این مقادیر فقط پیش‌نویس‌اند/)).toBeInTheDocument();
  });
  it("fails closed when draft support is absent", async () => {
    vi.mocked(apiFetch).mockResolvedValue({ name: "Distributor" });
    renderPanel();
    expect(await screen.findByRole("alert")).toHaveTextContent("دریافت پیش‌نویس ناموفق بود");
    expect(screen.queryByRole("button", { name: "ذخیره پیش‌نویس" })).not.toBeInTheDocument();
  });
});
