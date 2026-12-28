import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClientError } from "@/lib/adminError";
import { readBundle, writeBundle, writeScope } from "./http";
import { httpApi } from "./httpApi";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("Admin httpApi auth, refresh, and contract parity", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("normalizes B1/B2 phone to +98 and stores nested staff.permissions from StaffSession", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ status: "sent", expiresInSeconds: 120, resendAfterSeconds: 60 }))
      .mockResolvedValueOnce(
        jsonResponse({
          accessToken: "adm-acc-1",
          refreshToken: "adm-ref-1",
          tokenType: "Bearer",
          staff: {
            id: "st-1",
            phone: "+989123456789",
            role: "distributor_admin",
            distributorId: "dist-1",
            permissions: ["orders.view", "deliveries.confirm"],
          },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const otp = await httpApi.sendOtp("۰۹۱۲۳۴۵۶۷۸۹");
    expect(otp).toEqual({ ok: true, data: { phone: "09123456789" } });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ phone: "+989123456789" });

    const verified = await httpApi.verifyOtp("09123456789", "۱۲۳۴۵۶");
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.data.permissions).toEqual(["orders.view", "deliveries.confirm"]);
      expect(verified.data.staff.roleLabel).toBeTruthy();
      expect(verified.data.staff.active).toBe(true);
    }
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      phone: "+989123456789",
      code: "123456",
    });
  });

  it("sends empty body on B5 demo login and B4 logout", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          accessToken: "adm-demo",
          refreshToken: "adm-ref-demo",
          staff: {
            id: "st-demo",
            phone: "+989120000001",
            role: "super_admin",
            distributorId: null,
            permissions: ["orders.view"],
          },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ status: "ok" }));
    vi.stubGlobal("fetch", fetchMock);

    const demo = await httpApi.loginDemo("super_admin");
    expect(demo.data.permissions).toEqual(["orders.view"]);
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined();

    await httpApi.logout();
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/v1/admin/auth/logout");
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBeUndefined();
    expect(readBundle()).toBeNull();
  });

  it("preserves refreshToken on B3 grace replay, reuses Idempotency-Key across retry, and parses error.code", async () => {
    writeBundle({
      accessToken: "expired-acc",
      refreshToken: "grace-ref-tok",
      session: {
        staff: {
          id: "st-1",
          name: "مدیر",
          phone: "+989123456789",
          role: "super_admin",
          roleLabel: "سوپرادمین",
          active: true,
        },
        permissions: ["deliveries.cancel"],
      },
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: { code: "UNAUTHENTICATED", message: "expired" } }, 401))
      .mockResolvedValueOnce(jsonResponse({ accessToken: "fresh-acc", tokenType: "Bearer" }))
      .mockResolvedValueOnce(jsonResponse({ id: "dl-1", status: "cancelled", closedReason: "admin_cancelled" }))
      .mockResolvedValueOnce(
        jsonResponse({ error: { code: "DELIVERY_NOT_ACTIVE", message: "Delivery is not active" } }, 409),
      );
    vi.stubGlobal("fetch", fetchMock);

    const cancelled = await httpApi.cancelDelivery?.("dl-1", "تغییر برنامه ارسال");
    expect(cancelled?.ok).toBe(true);
    expect(readBundle()?.refreshToken).toBe("grace-ref-tok");
    expect(readBundle()?.accessToken).toBe("fresh-acc");

    const k1 = new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Idempotency-Key");
    const k2 = new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get("Idempotency-Key");
    expect(k1).toBeTruthy();
    expect(k2).toBe(k1);

    const errRes = await httpApi.adjustWallet("ret-1", 50000, "تست");
    expect(errRes).toEqual({ ok: false, error: "Delivery is not active" });
    expect(new Headers(fetchMock.mock.calls[3]?.[1]?.headers).get("Idempotency-Key")).toBeTruthy();
  });

  it("keeps real distributor creation disabled without making a request", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      httpApi.saveDistributor({
        name: "New distributor",
        logoText: "ND",
        logoTone: "accent",
        status: "active",
        deliveryMins: 45,
        deliveryFee: "free",
        priceMultiplier: 1,
        cities: ["تهران"],
        rating: 4.5,
        minBasket: 500000,
      }),
    ).rejects.toThrow("ایجاد شرکت پخش هنوز در دسترس نیست");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends strictly { name } on B27 distributor edit and extracts error.code on ApiClientError", async () => {
    writeBundle({
      accessToken: "adm-acc",
      refreshToken: "adm-ref",
      session: {
        staff: {
          id: "st-1",
          name: "مدیر",
          phone: "+989123456789",
          role: "super_admin",
          roleLabel: "سوپرادمین",
          active: true,
        },
        permissions: ["distributors.manage"],
      },
    });
    writeScope("dist-1");
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ id: "dist-1", name: "پخش البرز نو", status: "active" }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: "FORBIDDEN", message: "Forbidden" } }, 403));
    vi.stubGlobal("fetch", fetchMock);

    const saved = await httpApi.saveDistributor({
      id: "dist-1",
      name: "پخش البرز نو",
      logoText: "AL",
      logoTone: "accent",
      status: "active",
      deliveryMins: 45,
      deliveryFee: "free",
      priceMultiplier: 1,
      cities: ["تهران"],
      rating: 4.5,
      minBasket: 500000,
    });
    expect(saved.name).toBe("پخش البرز نو");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ name: "پخش البرز نو" });

    await expect(httpApi.getDistributors()).rejects.toMatchObject({
      name: ApiClientError.name,
      code: "FORBIDDEN",
      status: 403,
    });
  });
  it("does not present a paused or unknown distributor as active", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          items: [
            { id: "one", name: "One", status: "paused" },
            { id: "two", name: "Two", status: "active" },
            { id: "three", name: "Three" },
          ],
        }),
      ),
    );
    expect((await httpApi.getDistributors()).map((d) => d.status)).toEqual(["full", "active", "full"]);
  });
});
