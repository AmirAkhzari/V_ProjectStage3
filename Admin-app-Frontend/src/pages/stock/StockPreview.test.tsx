import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import StockPreview from "./StockPreview";
import type { StockEntry } from "@/types";
afterEach(cleanup);
const entry: StockEntry = {
  distributorId: "d1",
  productId: "p1",
  available: true,
  cartonsLeft: 2,
  revision: 3,
  preview: {
    productRevision: 2,
    stockRevision: 3,
    productActive: false,
    effectivePrice: 1000,
    available: true,
    categoryMapping: "ambiguous",
  },
};
describe("draft stock preview", () => {
  it("warns about inactive products and ambiguous categories without claiming publication", () => {
    render(<StockPreview entry={entry} pending={false} />);
    expect(screen.getByText("کالای پایه غیرفعال است.")).toBeInTheDocument();
    expect(screen.getByText("دسته‌بندی مرجع تکراری است.")).toBeInTheDocument();
    expect(screen.getByText("این پیش‌نمایش انتشار نیست.")).toBeInTheDocument();
  });
  it("fails closed for stale and missing previews", () => {
    const { rerender } = render(<StockPreview entry={{ ...entry, revision: 4 }} pending={false} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    rerender(<StockPreview entry={entry} productRevision={3} pending={false} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    rerender(<StockPreview entry={entry} pending />);
    expect(screen.getByText("در حال به‌روزرسانی…")).toBeInTheDocument();
    rerender(<StockPreview pending={false} />);
    expect(screen.getByText("ابتدا پیش‌نویس موجودی را ذخیره کنید.")).toBeInTheDocument();
  });
});
