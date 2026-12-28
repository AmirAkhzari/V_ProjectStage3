import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Distributor } from "@/types";
import DistributorFormDialog from "./DistributorFormDialog";

const mutateAsync = vi.fn().mockResolvedValue({});
vi.mock("@/features/catalog", () => ({ useSaveDistributor: () => ({ mutateAsync, isPending: false }) }));
vi.mock("@/features/ops", () => ({ useCities: () => ({ data: [] }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("distributor editing in HTTP mode", () => {
  it("offers only the persisted name field and saves its trimmed value", async () => {
    vi.stubEnv("VITE_API_MODE", "http");
    const onOpenChange = vi.fn();
    const distributor = { id: "one", name: "Old name" } as Distributor;
    render(<DistributorFormDialog open onOpenChange={onOpenChange} distributor={distributor} />);
    expect(screen.getByText(/فقط نام شرکت قابل ویرایش است/)).toBeInTheDocument();
    expect(screen.queryByLabelText("نام مدیر")).not.toBeInTheDocument();
    expect(screen.queryByText("شهرهای تحت پوشش")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("نام شرکت"), { target: { value: " New name " } });
    fireEvent.click(screen.getByRole("button", { name: "ذخیره" }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ ...distributor, name: "New name" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("rejects blank names without calling the API", async () => {
    vi.stubEnv("VITE_API_MODE", "http");
    render(
      <DistributorFormDialog open onOpenChange={vi.fn()} distributor={{ id: "one", name: "Old" } as Distributor} />,
    );
    fireEvent.change(screen.getByLabelText("نام شرکت"), { target: { value: "  " } });
    fireEvent.click(screen.getByRole("button", { name: "ذخیره" }));
    expect(await screen.findByText("نام معتبر وارد کنید")).toBeInTheDocument();
    expect(mutateAsync).not.toHaveBeenCalled();
  });
});
