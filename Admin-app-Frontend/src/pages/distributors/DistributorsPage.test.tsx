import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import DistributorsPage from "./DistributorsPage";

vi.mock("@/features/catalog", () => ({ useDistributors: () => ({ data: [], isLoading: false }) }));
vi.mock("@/features/orders", () => ({ useOrders: () => ({ data: [] }) }));
vi.mock("@/store/useSessionStore", () => ({ useCan: () => true }));
vi.mock("./components/DistributorFormDialog", () => ({ default: () => null }));

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("distributor creation availability", () => {
  it("disables creation with an explanation in HTTP mode", () => {
    vi.stubEnv("VITE_API_MODE", "http");
    render(
      <MemoryRouter>
        <DistributorsPage />
      </MemoryRouter>,
    );
    expect(screen.getByRole("button", { name: /شرکت پخش جدید/ })).toBeDisabled();
    expect(screen.getByText("ایجاد شرکت پخش هنوز در دسترس نیست.")).toBeInTheDocument();
  });

  it("keeps demo creation available in mock mode", () => {
    vi.stubEnv("VITE_API_MODE", "mock");
    render(
      <MemoryRouter>
        <DistributorsPage />
      </MemoryRouter>,
    );
    expect(screen.getByRole("button", { name: /شرکت پخش جدید/ })).toBeEnabled();
  });
});
