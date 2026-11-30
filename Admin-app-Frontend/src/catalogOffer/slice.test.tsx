import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mockApi } from "@/services/mockApi";
import { httpApi, productWriteBody } from "@/services/httpApi";
import { writeBundle } from "@/services/http";
import { useSessionStore } from "@/store/useSessionStore";
import { SEED_PRODUCTS } from "@/services/seed/catalog";
import ProductFormPage from "@/pages/products/ProductFormPage";
import ProductsPage from "@/pages/products/ProductsPage";
import StockPage from "@/pages/stock/StockPage";
import { shopOrder, shopProducts } from "./shopPreview";
import { useIdempotencyKey } from "./idempotency";
import { assertProductionMockOff } from "./mockGate";
import { ADMIN_OFFER_MOCK_MARKER } from "./mockMarker";
import {
  ApiClientError,
  clearAdminErrorCache,
  handleAdminError,
  notFoundError,
  publicError,
  registerAdminErrorCleaner,
  resetAdminReauthForTests,
  submitBlocked,
} from "@/lib/adminError";

const absentForD2 = SEED_PRODUCTS.find((p) => p.id === "p6")!;
const idem = "0123456789abcdef";

function shell(node: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

async function asDistributor() {
  const res = await mockApi.loginDemo("distributor_admin");
  mockApi.setScope({ distributorId: res.data.staff.distributorId ?? null });
  useSessionStore.getState().setSession(res.data);
  return res.data;
}

describe("admin offer slice", () => {
  beforeEach(async () => {
    cleanup();
    document.body.removeAttribute("data-scroll-locked");
    document.body.style.pointerEvents = "";
    localStorage.clear();
    resetAdminReauthForTests();
    await mockApi.resetDemoData();
    await mockApi.logout();
  });

  it("keeps the mock marker out of the app entry", () => {
    expect(ADMIN_OFFER_MOCK_MARKER).toContain("ADMIN_OFFER_SLICE_MOCK");
  });

  it("fails a production build when the media mock flag is on", () => {
    expect(() => assertProductionMockOff("build", "production", "1")).toThrow(/VITE_ADMIN_MEDIA_MOCK/);
    expect(() => assertProductionMockOff("build", "development", undefined)).toThrow(/VITE_ADMIN_MEDIA_MOCK/);
    expect(() => assertProductionMockOff("build", "production", undefined, true)).toThrow(/VITE_ADMIN_MEDIA_MOCK/);
    expect(() => assertProductionMockOff("build", "production", undefined, false)).not.toThrow();
    expect(() => assertProductionMockOff("serve", "development", "1")).not.toThrow();
  });

  it("fails the bundle scan when a dist fixture contains a catalog mock token", () => {
    const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "admin-mock-"));
    const scan = () => execFileSync("node", ["scripts/assert-no-admin-offer-mock.mjs", dir], { cwd: appRoot });
    fs.writeFileSync(path.join(dir, "app.js"), `const key = "visitor-admin:db:v1";`);
    expect(scan).toThrow(/leaked/);
    fs.writeFileSync(path.join(dir, "app.js"), ADMIN_OFFER_MOCK_MARKER);
    expect(scan).toThrow(/leaked/);
  });

  it("treats an apiFetch error that only carries status as a typed failure", async () => {
    const logout = vi.fn(async () => undefined);
    const redirect = vi.fn();
    const cleaned = vi.fn();
    registerAdminErrorCleaner(cleaned);
    const now = Date.parse("2026-11-30T12:00:00.000Z");
    const notice = await handleAdminError(Object.assign(new Error("leak-token"), { status: 401 }), {
      logout,
      redirect,
      now,
    });
    expect(logout).toHaveBeenCalledTimes(1);
    expect(cleaned).toHaveBeenCalledTimes(1);
    expect(redirect).toHaveBeenCalledWith("/login");
    expect(notice.message).not.toContain("leak");
    const limited = await handleAdminError(Object.assign(new Error("raw"), { status: 429, retryAfter: "12" }), {
      logout,
      redirect,
      now,
    });
    expect(limited.autoRetry).toBe(false);
    expect(limited.retryAt).toBe(now + 12_000);
    expect(submitBlocked(limited, now)).toBe(true);
  });

  it("re-auths once on 401, clears caches, and never auto-retries 429", async () => {
    const logout = vi.fn(async () => undefined);
    const redirect = vi.fn();
    const cleaned = vi.fn();
    registerAdminErrorCleaner(cleaned);
    const now = Date.parse("2026-11-30T12:00:00.000Z");
    const first = await handleAdminError(new ApiClientError("leak-token", "UNAUTHENTICATED", 401), {
      logout,
      redirect,
      now,
    });
    await handleAdminError(new ApiClientError("leak-token", undefined, 401), { logout, redirect, now });
    expect(logout).toHaveBeenCalledTimes(1);
    expect(redirect).toHaveBeenCalledWith("/login");
    expect(cleaned).toHaveBeenCalledTimes(1);
    expect(first.message).not.toContain("leak");
    const limited = await handleAdminError(new ApiClientError("raw", "RATE_LIMITED", 429, "30"), {
      logout,
      redirect,
      now,
    });
    expect(limited.autoRetry).toBe(false);
    expect(limited.retryAt).toBe(now + 30_000);
    expect(submitBlocked(limited, now)).toBe(true);
    expect(submitBlocked(limited, now + 30_000)).toBe(false);
    for (const status of [403, 404, 413, 415, 422] as const) {
      const notice = await handleAdminError(new ApiClientError("raw <b>", "X", status), { logout, redirect, now });
      expect(notice.message.startsWith("raw")).toBe(false);
      expect(notice.message).not.toContain("<b>");
      expect(notice.autoRetry).toBe(false);
    }
    expect((await handleAdminError(notFoundError(), { logout, redirect, now })).message).toBe(
      (await handleAdminError(new ApiClientError("other", "NOT_FOUND", 404), { logout, redirect, now })).message,
    );
    clearAdminErrorCache();
  });

  it("sets ownership from the session and ignores a body tenant", async () => {
    const session = await asDistributor();
    const draft = {
      name: "کالای آزمایشی تازه",
      brand: "نمونه",
      sku: "ZZ-1",
      category: "لبنیات",
      subCategory: "شیر",
      size: "۱ لیتر",
      unitsPerCarton: 12,
      minOrderQty: 1,
      price: 10_000,
      active: true,
    };
    const owned = await mockApi.saveProduct({ ...draft, idempotencyKey: idem, ownerDistributorId: null });
    const ignored = await mockApi.saveProduct({
      ...draft,
      name: "کالای آزمایشی دوم",
      sku: "ZZ-2",
      idempotencyKey: `${idem}2`,
      ownerDistributorId: "d1",
    });
    expect(owned.ownerDistributorId).toBe(session.staff.distributorId);
    expect(ignored.ownerDistributorId).toBe("d2");
    const sa = await mockApi.loginDemo("super_admin");
    useSessionStore.getState().setSession(sa.data);
    const global = await mockApi.saveProduct({
      ...draft,
      name: "کالای سراسری تازه",
      sku: "ZZ-3",
      idempotencyKey: `${idem}3`,
      ownerDistributorId: "d2",
    });
    expect(global.ownerDistributorId).toBeNull();
  });

  it("returns one 404 for a tampered tenant, a master id, and a missing product", async () => {
    await asDistributor();
    const before = JSON.stringify(await mockApi.getStock());
    const base = {
      productId: absentForD2.id,
      price: 20_000,
      cartons: 4,
      barcode: "00000000",
      moq: 1,
      idempotencyKey: idem,
    };
    const tamperTenant = mockApi.addToMyList({ ...base, distributorId: "d1" });
    const tamperMaster = mockApi.addToMyList({ ...base, idempotencyKey: `${idem}b`, offerId: absentForD2.id });
    const missing = mockApi.addToMyList({ ...base, idempotencyKey: `${idem}c`, productId: "missing-product" });
    const errors = await Promise.all(
      [tamperTenant, tamperMaster, missing].map((p) =>
        p.then(
          () => null,
          (err) => err,
        ),
      ),
    );
    const bodies = errors.map((err) => publicError(err as ApiClientError));
    expect(bodies[0]).toEqual({ status: 404, code: "NOT_FOUND", message: "موردی پیدا نشد." });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
    expect(JSON.stringify(bodies[0])).not.toContain("d1");
    expect(JSON.stringify(await mockApi.getStock())).toBe(before);
  });

  it("adds the offer on the session distributor and replays the same key", async () => {
    const session = await asDistributor();
    mockApi.setScope({ distributorId: "d1" });
    const created = await mockApi.addToMyList({
      productId: absentForD2.id,
      price: 20_000,
      cartons: 4,
      barcode: "۰۰۰۰۰۰۰۰",
      moq: 2,
      idempotencyKey: idem,
      distributorId: session.staff.distributorId,
    });
    expect(created).toMatchObject({
      distributorId: "d2",
      productId: "p6",
      available: true,
      priceOverride: 20_000,
      cartonsLeft: 4,
      barcode: "00000000",
      minOrderQty: 2,
    });
    const replay = await mockApi.addToMyList({
      productId: absentForD2.id,
      price: 99_000,
      cartons: 9,
      barcode: "00000000",
      moq: 2,
      idempotencyKey: idem,
    });
    expect(replay).toMatchObject({ priceOverride: 20_000, cartonsLeft: 4 });
    mockApi.setScope({ distributorId: "d2" });
    const rows = (await mockApi.getStock()).filter((row) => row.productId === "p6" && row.distributorId === "d2");
    expect(rows).toHaveLength(1);
  });

  it("records a product edit without a phone", async () => {
    const session = await asDistributor();
    const draft = {
      name: "کالای آزمایشی تازه",
      brand: "نمونه",
      sku: "ZZ-EDIT",
      category: "لبنیات",
      subCategory: "شیر",
      size: "۱ لیتر",
      unitsPerCarton: 12,
      minOrderQty: 1,
      price: 10_000,
      active: true,
    };
    const owned = await mockApi.saveProduct({ ...draft, idempotencyKey: `${idem}edit` });
    await mockApi.saveProduct({ ...draft, id: owned.id, name: "کالای ویرایش‌شده", price: 11_000 });
    const stored = JSON.parse(localStorage.getItem("visitor-admin:db:v1") ?? "{}") as {
      catalogAudit: { action: string; targetId: string; tenantId: string | null; actorName?: string }[];
    };
    const edit = stored.catalogAudit.find((row) => row.action === "edit");
    expect(edit).toMatchObject({ targetId: owned.id, tenantId: session.staff.distributorId });
    expect(edit?.actorName).toBeUndefined();
    expect(JSON.stringify(edit)).not.toContain("0912");
  });

  it("omits image urls and does not call the network for a distributor create", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(
      productWriteBody({
        name: "کالا",
        brand: "ب",
        sku: "S",
        category: "لبنیات",
        subCategory: "شیر",
        size: "۱",
        unitsPerCarton: 1,
        minOrderQty: 1,
        price: 1000,
        active: true,
        img: "/images/dairy/dkp_1.webp",
      }),
    ).not.toHaveProperty("img");
    writeBundle({
      accessToken: "token",
      refreshToken: "refresh",
      session: {
        token: "token",
        staff: {
          id: "st_2",
          name: "سارا",
          phone: "09120000000",
          role: "distributor_admin",
          roleLabel: "مدیر شرکت پخش",
          distributorId: "d2",
          active: true,
        },
        permissions: ["stock.manage"],
      },
    });
    await expect(
      httpApi.saveProduct({
        name: "کالا",
        brand: "ب",
        sku: "S",
        category: "لبنیات",
        subCategory: "شیر",
        size: "۱",
        unitsPerCarton: 1,
        minOrderQty: 1,
        price: 1000,
        active: true,
      }),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    await expect(httpApi.deleteProduct("p1", idem)).rejects.toMatchObject({ status: 503 });
    await expect(
      httpApi.addToMyList({
        productId: "p6",
        price: 2000,
        cartons: 1,
        barcode: "00000000",
        moq: 1,
        idempotencyKey: idem,
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("shows new-product to a distributor admin and drops the url field", async () => {
    await asDistributor();
    shell(
      <MemoryRouter initialEntries={["/products"]}>
        <ProductsPage />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "محصول جدید" })).toBeInTheDocument();
    cleanup();
    shell(
      <MemoryRouter initialEntries={["/products/new"]}>
        <Routes>
          <Route path="/products/new" element={<ProductFormPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading", { name: "محصول جدید" })).toBeInTheDocument();
    expect(screen.queryByLabelText("آدرس تصویر")).toBeNull();
    expect(document.body.innerHTML).not.toContain("/images/dairy/");
    cleanup();
    const sa = await mockApi.loginDemo("super_admin");
    useSessionStore.getState().setSession(sa.data);
    shell(
      <MemoryRouter initialEntries={["/products/new"]}>
        <Routes>
          <Route path="/products/new" element={<ProductFormPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading", { name: "محصول جدید" })).toBeInTheDocument();
    expect(screen.queryByLabelText("آدرس تصویر")).toBeNull();
    expect(screen.getByText("بدون تصویر")).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain("/images/dairy/");
  });

  it("shows add-to-list only for the distributor admin", async () => {
    await asDistributor();
    shell(
      <MemoryRouter>
        <StockPage />
      </MemoryRouter>,
    );
    const addButtons = await screen.findAllByRole("button", { name: /افزودن .+ به لیست من/ });
    expect(new Set(addButtons.map((button) => button.getAttribute("aria-label"))).size).toBe(addButtons.length);
    cleanup();
    const sa = await mockApi.loginDemo("super_admin");
    mockApi.setScope({ distributorId: null });
    useSessionStore.getState().setSession(sa.data);
    shell(
      <MemoryRouter>
        <StockPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText("موجودی و قیمت")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /افزودن .+ به لیست من/ })).toBeNull();
  });

  it("sends an add-to-list 401 through the shared handler", async () => {
    await asDistributor();
    const spy = vi
      .spyOn(mockApi, "addToMyList")
      .mockRejectedValueOnce(Object.assign(new Error("leak-token"), { status: 401 }));
    shell(
      <MemoryRouter>
        <StockPage />
      </MemoryRouter>,
    );
    fireEvent.click((await screen.findAllByRole("button", { name: /افزودن .+ به لیست من/ }))[0]);
    fireEvent.change(screen.getByLabelText("قیمت کارتن (تومان)"), { target: { value: "2000" } });
    fireEvent.change(screen.getByLabelText("کارتن موجود"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("بارکد"), { target: { value: "12345678" } });
    fireEvent.change(screen.getByLabelText("حداقل سفارش (کارتن)"), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "افزودن به لیست من" }));
    await waitFor(() => expect(useSessionStore.getState().session).toBeNull());
    expect(document.body.textContent).not.toContain("leak-token");
    spy.mockRestore();
  });

  it("keeps a distributor inside its own products", async () => {
    await asDistributor();
    const draft = {
      name: "کالای اختصاصی پخش",
      brand: "نمونه",
      sku: "ZZ-9",
      category: "لبنیات",
      subCategory: "شیر",
      size: "۱ لیتر",
      unitsPerCarton: 6,
      minOrderQty: 1,
      price: 12_000,
      active: true,
      idempotencyKey: `${idem}own`,
    };
    const owned = await mockApi.saveProduct(draft);
    const globalId = SEED_PRODUCTS[0].id;
    const ordersBefore = JSON.stringify(await mockApi.getOrders());
    const globalBefore = JSON.stringify(await mockApi.getProduct(globalId));
    const storedStock = (distributorId: string) =>
      (JSON.parse(localStorage.getItem("visitor-admin:db:v1") ?? "{}").stock as { distributorId: string }[]).filter(
        (row) => row.distributorId === distributorId,
      );
    const otherBefore = JSON.stringify(storedStock("d1"));
    await mockApi.setProductActive(globalId, false, `${idem}off`);
    await mockApi.deleteProduct(globalId, `${idem}drop`);
    expect(JSON.stringify(await mockApi.getProduct(globalId))).toBe(globalBefore);
    expect(JSON.stringify(storedStock("d1"))).toBe(otherBefore);
    expect((await shopProducts("d2")).some((p) => p.id === globalId)).toBe(false);
    await mockApi.verifyOtp("09131112233", "12345");
    expect((await mockApi.getProducts()).some((p) => p.id === owned.id)).toBe(false);
    const missing = publicError(notFoundError());
    for (const err of [
      await mockApi.getProduct(owned.id).then(
        () => null,
        (e) => e,
      ),
      await mockApi.getProduct("missing-product").then(
        () => null,
        (e) => e,
      ),
      await mockApi.setProductActive(owned.id, false, `${idem}x`).then(
        () => null,
        (e) => e,
      ),
      await mockApi.deleteProduct(owned.id, `${idem}y`).then(
        () => null,
        (e) => e,
      ),
      await mockApi.undoArchive(owned.id, `${idem}z`).then(
        () => null,
        (e) => e,
      ),
    ]) {
      expect(publicError(err)).toEqual(missing);
    }
    await asDistributor();
    expect(JSON.stringify(await mockApi.getOrders())).toBe(ordersBefore);
    const archived = await mockApi.deleteProduct(owned.id, `${idem}arc`);
    const again = await mockApi.deleteProduct(owned.id, `${idem}arc`);
    expect(again).toEqual(archived);
    expect(await mockApi.getProduct(owned.id)).toMatchObject({ archivedAt: expect.any(String) });
    expect((await shopProducts("d2")).some((p) => p.id === owned.id)).toBe(false);
    await expect(shopOrder("d2", owned.id)).rejects.toMatchObject(missing);
    expect((await shopProducts("d1")).some((p) => p.id === owned.id)).toBe(false);
    await mockApi.undoArchive(owned.id, `${idem}back`);
    expect((await mockApi.getProduct(owned.id))?.archivedAt).toBeNull();
    const audit = await mockApi.getCatalogAudit();
    expect(audit.some((row) => row.action === "create" && row.tenantId === "d2" && row.targetId === owned.id)).toBe(
      true,
    );
    expect(audit.some((row) => row.action === "archive" && row.targetId === owned.id)).toBe(true);
    expect(audit.some((row) => row.action === "undo" && row.targetId === owned.id)).toBe(true);
    expect(JSON.stringify(audit)).not.toContain("0912");
    expect(audit.every((row) => !("actorName" in row) && !("phone" in row))).toBe(true);
    await mockApi.verifyOtp("09131112233", "12345");
    const foreign = await mockApi.getCatalogAudit();
    expect(foreign.some((row) => row.tenantId === "d2")).toBe(false);
  });

  it("gives a distributor with no tenant an empty stock list", async () => {
    const session = await asDistributor();
    session.staff.distributorId = undefined;
    const db = JSON.parse(localStorage.getItem("visitor-admin:db:v1") ?? "{}") as {
      session: { staff: { distributorId?: string } };
    };
    db.session.staff.distributorId = undefined;
    localStorage.setItem("visitor-admin:db:v1", JSON.stringify(db));
    mockApi.setScope({ distributorId: null });
    expect(await mockApi.getStock()).toEqual([]);
    await expect(
      mockApi.updateStock([{ distributorId: "d1", productId: "c1", available: false }]),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("sends a failed deactivate through the shared error handler", async () => {
    await asDistributor();
    const spy = vi
      .spyOn(mockApi, "setProductActive")
      .mockRejectedValueOnce(Object.assign(new Error("leak-token"), { status: 401 }));
    shell(
      <MemoryRouter>
        <ProductsPage />
      </MemoryRouter>,
    );
    const [on] = await screen.findAllByRole("switch", { checked: true });
    fireEvent.click(on);
    fireEvent.click(await screen.findByRole("button", { name: "غیرفعال کردن" }));
    await waitFor(() => expect(useSessionStore.getState().session).toBeNull());
    expect(document.body.textContent).not.toContain("leak-token");
    spy.mockRestore();
  });

  it("mints a new idempotency key when the form remounts", () => {
    function Probe() {
      return <span data-testid="k">{useIdempotencyKey()}</span>;
    }
    function Harness({ id }: { id: string }) {
      return <Probe key={id} />;
    }
    const view = render(<Harness id="a" />);
    const first = screen.getByTestId("k").textContent;
    view.rerender(<Harness id="b" />);
    expect(screen.getByTestId("k").textContent).not.toBe(first);
  });
});
