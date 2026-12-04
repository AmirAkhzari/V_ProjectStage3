import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mockApi } from "@/services/mockApi";
import { httpApi, productWriteBody } from "@/services/httpApi";
import { writeBundle } from "@/services/http";
import { useSessionStore } from "@/store/useSessionStore";
import ProductFormPage from "@/pages/products/ProductFormPage";
import ProductsPage from "@/pages/products/ProductsPage";
import {
  ApiClientError,
  clearAdminErrorCache,
  handleAdminError,
  notFoundError,
  registerAdminErrorCleaner,
  resetAdminReauthForTests,
  submitBlocked,
} from "@/lib/adminError";
import { canSeeProduct, createOwner, editScope } from "./access";
import { useIdempotencyKey } from "./idempotency";
import { assertProductionMockOff } from "./mockGate";
import { ADMIN_OFFER_MOCK_MARKER } from "./mockMarker";
import { legacyCatalogImage, parseOfferDraft } from "./offer";
import type { AdminSession, Permission } from "@/types";

function session(role: "super_admin" | "distributor_admin", distributorId?: string): AdminSession {
  const permissions: Permission[] = role === "super_admin" ? ["products.manage"] : ["stock.manage"];
  return {
    token: "demo",
    staff: { id: "st", name: "نمونه", phone: "09000000000", role, roleLabel: "نمونه", distributorId, active: true },
    permissions,
  };
}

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

describe("admin offer guards", () => {
  beforeEach(async () => {
    localStorage.clear();
    resetAdminReauthForTests();
    await mockApi.resetDemoData();
    await mockApi.logout();
    cleanup();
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
    }
    expect((await handleAdminError(notFoundError(), { logout, redirect, now })).message).toBe(
      (await handleAdminError(new ApiClientError("other", "NOT_FOUND", 404), { logout, redirect, now })).message,
    );
    clearAdminErrorCache();
  });

  it("derives ownership from the session and never from a form value", () => {
    expect(createOwner(session("distributor_admin", "d2"))).toBe("d2");
    expect(createOwner(session("super_admin"))).toBeNull();
    expect(canSeeProduct(session("distributor_admin", "d2"), { ownerDistributorId: "d1" })).toBe(false);
    expect(canSeeProduct(session("distributor_admin", "d2"), { ownerDistributorId: null })).toBe(true);
    expect(editScope(session("distributor_admin", "d2"), { ownerDistributorId: null })).toBe("offer");
    expect(editScope(session("distributor_admin", "d2"), { ownerDistributorId: "d2" })).toBe("product");
    expect(editScope(session("distributor_admin", "d2"), { ownerDistributorId: "d1" })).toBe("none");
    expect(legacyCatalogImage("/images/dairy/milk.webp")).toBe("/images/dairy/milk.webp");
    expect(legacyCatalogImage("https://cdn.example/a.png")).toBeNull();
    expect(parseOfferDraft({ price: 1000, cartons: 1, barcode: "۱۲۳۴۵۶۷۸", moq: 1 }).barcode).toBe("12345678");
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
    const global = await mockApi.saveProduct({
      ...draft,
      name: "کالای سراسری تازه",
      sku: "ZZ-3",
      idempotencyKey: `${idem}3`,
      ownerDistributorId: "d2",
    });
    expect(global.ownerDistributorId).toBeNull();
    await mockApi.verifyOtp("09131112233", "12345");
    expect((await mockApi.getProducts()).some((row) => row.id === owned.id)).toBe(false);
    await expect(mockApi.getProduct(owned.id)).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    await expect(mockApi.getProduct("missing-product")).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(sa.data.staff.role).toBe("super_admin");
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
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("shows new-product to a distributor and drops the url field", async () => {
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
  });
});
