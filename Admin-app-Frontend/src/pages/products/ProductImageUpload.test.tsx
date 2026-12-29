import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ProductImageUpload from "./ProductImageUpload";

describe("ProductImageUpload", () => {
  it("validates file type and size before calling onUpload", async () => {
    const onUpload = vi.fn();
    const onChange = vi.fn();
    render(<ProductImageUpload value="" onChange={onChange} onUpload={onUpload} />);

    const input = screen.getByLabelText("انتخاب فایل تصویر محصول") as HTMLInputElement;
    const badFile = new File(["text"], "notes.txt", { type: "text/plain" });
    fireEvent.change(input, { target: { files: [badFile] } });

    expect(screen.getByRole("alert").textContent).toContain("فرمت مجاز");
    expect(onUpload).not.toHaveBeenCalled();

    const bigFile = new File([new Uint8Array(6 * 1024 * 1024)], "huge.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [bigFile] } });

    expect(screen.getByRole("alert").textContent).toContain("۵ مگابایت");
    expect(onUpload).not.toHaveBeenCalled();
  });

  it("uploads valid image file and updates value", async () => {
    const onUpload = vi.fn().mockResolvedValue({ url: "https://cdn.example.com/milk.webp" });
    const onChange = vi.fn();
    render(<ProductImageUpload value="" onChange={onChange} onUpload={onUpload} />);

    const input = screen.getByLabelText("انتخاب فایل تصویر محصول") as HTMLInputElement;
    const validFile = new File(["binary"], "milk.webp", { type: "image/webp" });
    fireEvent.change(input, { target: { files: [validFile] } });

    await waitFor(() => expect(onUpload).toHaveBeenCalledWith(validFile));
    expect(onChange).toHaveBeenCalledWith("https://cdn.example.com/milk.webp");
  });

  it("hides upload controls when disabled", () => {
    const onUpload = vi.fn();
    const onChange = vi.fn();
    render(<ProductImageUpload value="/img.png" onChange={onChange} onUpload={onUpload} disabled />);

    expect(screen.queryByText("تغییر تصویر")).toBeNull();
    expect(screen.getByDisplayValue("/img.png")).toHaveAttribute("readonly");
  });
});
