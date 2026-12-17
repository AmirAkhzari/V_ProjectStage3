import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import DeliverySlotSheet from "./DeliverySlotSheet";

const getSlots = vi.hoisted(() => vi.fn());
vi.mock("@/services/client", () => ({ api: { getSlots } }));
const saved = { distributorId: "d", dayKey: "day", dayTitle: "Tomorrow", dateLabel: "date", time: "10:00", label: "old" };
const props = { distributorId: "d", fee: "free" as const, saved, onClose: vi.fn(), onSave: vi.fn() };

afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe("delivery slot availability", () => {
  it("reports loading failures and cannot save a previously selected slot", async () => {
    getSlots.mockRejectedValue(new Error("not available"));
    render(<DeliverySlotSheet {...props} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("دریافت زمان‌های تحویل");
    expect(screen.getByRole("button", { name: "تایید و ذخیره" })).toBeDisabled();
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it("requires a saved time to still be present in the latest availability", async () => {
    getSlots.mockResolvedValue([{ key: "day", offset: 1, title: "Tomorrow", dateLabel: "date", available: true, times: [{ id: "11", time: "11:00", minutes: 660 }] }]);
    render(<DeliverySlotSheet {...props} />);
    const slot = await screen.findByRole("button", { name: /۱۱:۰۰/ });
    expect(screen.getByRole("button", { name: "تایید و ذخیره" })).toBeDisabled();
    fireEvent.click(slot);
    fireEvent.click(screen.getByRole("button", { name: "تایید و ذخیره" }));
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ distributorId: "d", dayKey: "day", time: "11:00" }));
  });
});
