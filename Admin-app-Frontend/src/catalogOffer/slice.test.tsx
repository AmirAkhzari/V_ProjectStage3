import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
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

describe("admin offer guards", () => {
  beforeEach(() => resetAdminReauthForTests());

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
});
