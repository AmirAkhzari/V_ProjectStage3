import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { mockApi } from "@/services/mockApi";
import { mediaMock } from "@/media/mock/mediaMock";
import { ADMIN_MEDIA_MOCK_MARKER, solidPng } from "@/media/mock/fixtures";
import { MEDIA_LIMITS, MEDIA_STATUSES } from "@/media/limits";
import { checkImageFile } from "@/media/fileCheck";
import { putFile } from "@/media/put";
import { displayImage, mediaLabel, plainReason } from "@/media/status";
import { notFoundError, publicError, unavailableError } from "@/lib/adminError";
import { httpMedia } from "@/media/api";
import * as fileCheck from "@/media/fileCheck";
import ImageUpload from "@/media/ImageUpload";
import MediaReviewPage from "@/pages/media/MediaReviewPage";
import { useSessionStore } from "@/store/useSessionStore";
import { SEED_PRODUCTS } from "@/services/seed/catalog";
import { shopProducts } from "@/catalogOffer/shopPreview";

const idem = "0123456789abcdef";
const globalId = SEED_PRODUCTS[0].id;

async function asRole(role: "super_admin" | "distributor_admin") {
  const res = await mockApi.loginDemo(role);
  mockApi.setScope({ distributorId: res.data.staff.distributorId ?? null });
  return res.data;
}

const uploadInput = {
  productId: globalId,
  mime: "image/jpeg",
  bytes: 1000,
  attestation: true,
  attestationVersion: MEDIA_LIMITS.attestationVersion,
  idempotencyKey: idem,
};

function jpeg(size = 32) {
  const bytes = new Uint8Array(size);
  bytes.set([0xff, 0xd8, 0xff]);
  return new File([bytes], "note.bin", { type: "image/jpeg" });
}

describe("admin media", () => {
  beforeEach(async () => {
    localStorage.clear();
    await mockApi.resetDemoData();
    await mockApi.logout();
  });

  it("rejects files closed, in order, and keeps the marker local", async () => {
    expect(ADMIN_MEDIA_MOCK_MARKER).toContain("ADMIN_MEDIA");
    expect(solidPng().slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    const huge = {
      size: MEDIA_LIMITS.maxBytes + 1,
      type: "image/jpeg",
      slice: () => {
        throw new Error("read");
      },
    };
    await expect(checkImageFile(huge as never)).rejects.toMatchObject({ status: 413 });
    await expect(
      checkImageFile(new File([Uint8Array.from([0x47, 0x49, 0x46, 0x38])], "a.bin", { type: "image/gif" })),
    ).rejects.toMatchObject({ status: 415 });
    await expect(
      checkImageFile(
        new File([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "a.bin", { type: "image/jpeg" }),
      ),
    ).rejects.toMatchObject({ status: 415 });
    await expect(
      checkImageFile(jpeg(), async () => {
        throw new Error("boom");
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(checkImageFile(jpeg(), async () => ({ width: 10, height: 10 }))).rejects.toMatchObject({
      status: 422,
    });
    await expect(checkImageFile(jpeg(), async () => ({ width: 5000, height: 5000 }))).rejects.toMatchObject({
      status: 422,
    });
    await expect(checkImageFile(jpeg(), async () => ({ width: 800, height: 800 }))).resolves.toEqual({
      mime: "image/jpeg",
    });
  });

  it("forwards only content-type and never a bearer token", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    await putFile(
      "https://upload.invalid/u/1",
      new Blob(["x"]),
      { "Content-Type": "image/jpeg", Authorization: "Bearer secret", "X-Evil": "1" },
      {
        fetchImpl,
        allowOrigins: ["https://upload.invalid"],
      },
    );
    const init = (fetchImpl.mock.calls as unknown as [string, RequestInit][])[0][1];
    const headers = new Headers(init.headers);
    expect(headers.get("content-type")).toBe("image/jpeg");
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("x-evil")).toBeNull();
    expect(init.credentials).toBe("omit");
    await expect(
      putFile(
        "http://upload.invalid/u/1",
        new Blob(["x"]),
        {},
        { fetchImpl, allowOrigins: ["https://upload.invalid"] },
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("shows only an approved https image", () => {
    const urls = [
      "https://upload.invalid/a.png",
      "http://upload.invalid/a.png",
      "javascript:alert(1)",
      "data:image/png,xx",
      "blob:https://app/1",
    ];
    for (const status of [...MEDIA_STATUSES, "nope"]) {
      for (const url of urls) {
        const src = displayImage({
          offer: { status, url },
          master: { status: "approved", url: "https://upload.invalid/master.png" },
        });
        if (status === "approved" && url.startsWith("https:")) expect(src).toBe(url);
        else if (status !== "approved") expect(src).toBe("https://upload.invalid/master.png");
        else expect(src).toBe("https://upload.invalid/master.png");
      }
    }
    expect(
      displayImage({
        offer: { status: "rejected", url: "https://upload.invalid/no.png" },
        legacy: "/images/dairy/x.webp",
      }),
    ).toBe("/images/dairy/x.webp");
    expect(mediaLabel("nope")).toBe("نامشخص");
    expect(plainReason("x".repeat(200)).length).toBe(160);
    expect(plainReason("<b>رد شد</b>")).toBe("bرد شد/b");
  });

  it("keeps a distributor upload pending and tenant scoped", async () => {
    await asRole("distributor_admin");
    const before = (await shopProducts("d2")).find((row) => row.id === globalId)?.img;
    await expect(mediaMock.createUpload({ ...uploadInput, distributorId: "d1" })).rejects.toEqual(
      expect.objectContaining(publicError(notFoundError())),
    );
    await expect(mediaMock.getReviewQueue()).rejects.toEqual(expect.objectContaining(publicError(notFoundError())));
    const created = await mediaMock.createUpload(uploadInput);
    expect((await mediaMock.createUpload(uploadInput)).uploadId).toBe(created.uploadId);
    expect(created.headers).toEqual({ "Content-Type": "image/jpeg" });
    expect(JSON.stringify(created)).not.toContain("note.bin");
    await mediaMock.putFile(created.putUrl, jpeg(), created.headers);
    expect(await mediaMock.completeUpload(created.uploadId)).toEqual({ status: "pending_review" });
    expect((await shopProducts("d2")).find((row) => row.id === globalId)?.img).toBe(before);
    expect(localStorage.getItem("visitor-admin:db:v1") ?? "").not.toContain(ADMIN_MEDIA_MOCK_MARKER);
    await asRole("super_admin");
    const queue = await mediaMock.getReviewQueue();
    expect(queue.map((item) => item.tenantId)).toEqual(["d2"]);
    await mediaMock.approve(created.uploadId);
    await asRole("distributor_admin");
    const second = await mediaMock.createUpload({ ...uploadInput, idempotencyKey: `${idem}b` });
    await mediaMock.putFile(second.putUrl, jpeg(), second.headers);
    await mediaMock.completeUpload(second.uploadId);
    expect((await mediaMock.getEditorState(globalId))?.live?.url).toBe(`https://upload.invalid/u/${created.uploadId}`);
    await asRole("super_admin");
    await mediaMock.reject(second.uploadId, "<b>رد</b>");
    const state = await mediaMock.getEditorState(globalId);
    expect(state?.pending?.status).toBe("rejected");
    expect(state?.live?.url).toBe(`https://upload.invalid/u/${created.uploadId}`);
    const audit = await mockApi.getCatalogAudit();
    expect(audit.some((row) => row.action === "upload")).toBe(true);
    expect(audit.some((row) => row.action === "approve")).toBe(true);
    expect(audit.some((row) => row.action === "reject")).toBe(true);
    expect(JSON.stringify(audit)).not.toContain("0912");
  });

  it("auto-approves a super admin and revokes the local preview", async () => {
    await asRole("super_admin");
    const created = await mediaMock.createUpload(uploadInput);
    await mediaMock.putFile(created.putUrl, jpeg(), created.headers);
    expect(await mediaMock.completeUpload(created.uploadId)).toEqual({ status: "approved" });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    function Probe() {
      useEffect(() => () => undefined, []);
      return <ImageUpload productId={globalId} api={mediaMock} legacy={null} />;
    }
    const view = render(
      <MemoryRouter>
        <Probe />
      </MemoryRouter>,
    );
    const input = document.querySelector("input[type=file]") as HTMLInputElement;
    await userEvent.upload(input, jpeg());
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(screen.getByRole("button", { name: "بارگذاری تصویر" })).toBeDisabled();
    expect(screen.getByLabelText("فایل تصویر")).toBe(input);
    view.unmount();
    expect(revoke).toHaveBeenCalled();
    await expect(httpMedia.createUpload(uploadInput)).rejects.toMatchObject({ status: 503 });
  });

  it("refuses a put or a replay that does not match the open slot", async () => {
    await asRole("super_admin");
    const created = await mediaMock.createUpload(uploadInput);
    const before = created.uploadId;
    await expect(mediaMock.completeUpload(created.uploadId)).rejects.toMatchObject({ status: 404 });
    expect(created.uploadId).toBe(before);
    await expect(mediaMock.createUpload({ ...uploadInput, mime: "image/png" })).rejects.toMatchObject({ status: 422 });
    await mediaMock.putFile(created.putUrl, jpeg(), created.headers);
    await mediaMock.completeUpload(created.uploadId);
    const approved = (await mediaMock.getEditorState(globalId))?.live?.status;
    await expect(mediaMock.putFile(created.putUrl, jpeg(), created.headers)).rejects.toMatchObject({ status: 404 });
    expect((await mediaMock.getEditorState(globalId))?.live?.status).toBe(approved);
    await asRole("distributor_admin");
    await expect(mediaMock.putFile(created.putUrl, jpeg(), created.headers)).rejects.toMatchObject({ status: 404 });
    expect((await mediaMock.getEditorState(globalId))?.live?.status).toBe("approved");
    const cleared = mockApi.getSession();
    if (cleared) cleared.staff = { ...cleared.staff, distributorId: "" };
    await expect(mediaMock.completeUpload(created.uploadId)).rejects.toMatchObject({ status: 404 });
    expect(await mediaMock.getEditorState(globalId)).toBeNull();
    await asRole("distributor_admin");
    const pending = await mediaMock.createUpload({ ...uploadInput, idempotencyKey: `${idem}c` });
    await mediaMock.putFile(pending.putUrl, jpeg(), pending.headers);
    await mediaMock.completeUpload(pending.uploadId);
    await asRole("super_admin");
    const reviewer = mockApi.getSession();
    if (reviewer) reviewer.permissions = reviewer.permissions.filter((item) => item !== "products.manage");
    await expect(mediaMock.approve(pending.uploadId)).rejects.toMatchObject({ status: 404 });
    await expect(mediaMock.reject(pending.uploadId, "رد")).rejects.toMatchObject({ status: 404 });
    await expect(mediaMock.getReviewQueue()).rejects.toMatchObject({ status: 404 });
    expect((await mediaMock.getEditorState(globalId))?.pending?.status).toBe("pending_review");
  });

  it("renders only an approved live image", async () => {
    const url = "https://upload.invalid/p.png";
    for (const status of ["uploading", "processing", "pending_review", "rejected", "nope"]) {
      const view = render(
        <MemoryRouter>
          <ImageUpload
            productId={globalId}
            legacy={null}
            api={{
              ...mediaMock,
              getEditorState: async () => ({ url, pending: { status } }) as { pending: { status: string } },
            }}
          />
        </MemoryRouter>,
      );
      await waitFor(() => expect(screen.getByRole("status").textContent).not.toBe("بدون تصویر"));
      expect(screen.queryByRole("img")).toBeNull();
      view.unmount();
    }
    render(
      <MemoryRouter>
        <ImageUpload
          productId={globalId}
          legacy={null}
          api={{
            ...mediaMock,
            getEditorState: async () => ({ live: { status: "approved" as const, url } }),
          }}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("img")).toHaveAttribute("src", url);
  });

  it("mints a new key for a second file and clears the attestation", async () => {
    await asRole("super_admin");
    vi.spyOn(fileCheck, "checkImageFile").mockResolvedValue({ mime: "image/jpeg" });
    const ids: string[] = [];
    const api = {
      ...mediaMock,
      createUpload: async (input: Parameters<typeof mediaMock.createUpload>[0]) => {
        const created = await mediaMock.createUpload(input);
        ids.push(created.uploadId);
        return created;
      },
    };
    render(
      <MemoryRouter>
        <ImageUpload productId={globalId} api={api} legacy={null} />
      </MemoryRouter>,
    );
    const input = document.querySelector("input[type=file]") as HTMLInputElement;
    const button = screen.getByRole("button", { name: "بارگذاری تصویر" });
    await userEvent.upload(input, jpeg());
    expect(button).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(button);
    await waitFor(() => expect(ids).toHaveLength(1));
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(button).toBeDisabled();
    await userEvent.upload(input, jpeg(40));
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(button);
    await waitFor(() => expect(ids).toHaveLength(2));
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("confirms a reject with that item's own reason", async () => {
    const session = await asRole("super_admin");
    useSessionStore.getState().setSession(session);
    const reject = vi.fn(async () => undefined);
    render(
      <MemoryRouter>
        <MediaReviewPage
          api={{
            ...mediaMock,
            getReviewQueue: async () => [
              { uploadId: "a", productId: globalId, tenantId: "d2", status: "pending_review" },
              { uploadId: "b", productId: globalId, tenantId: "d1", status: "pending_review" },
            ],
            approve: async () => undefined,
            reject,
          }}
        />
      </MemoryRouter>,
    );
    const boxes = await screen.findAllByRole("textbox");
    expect(boxes[0]).toHaveAttribute("maxLength", "160");
    fireEvent.change(boxes[0], { target: { value: "دلیل الف" } });
    fireEvent.click(screen.getAllByRole("button", { name: "رد تصویر" })[1]);
    fireEvent.click(screen.getByRole("button", { name: "رد کردن" }));
    await waitFor(() => expect(reject).toHaveBeenCalledWith("b", ""));
  });

  it("shows the unavailable copy when review cannot load", async () => {
    const session = await asRole("super_admin");
    useSessionStore.getState().setSession(session);
    render(
      <MemoryRouter>
        <MediaReviewPage api={{ ...mediaMock, getReviewQueue: async () => Promise.reject(unavailableError()) }} />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("این قابلیت هنوز در دسترس نیست");
    expect(screen.queryByText("موردی برای بررسی نیست")).toBeNull();
  });
});
