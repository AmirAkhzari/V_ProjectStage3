import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnauthorizedError } from "./api";
import { httpApi, readBundle, writeBundle } from "./httpApi";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Driver httpApi backend parity", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("handles C1 login errors cleanly without throwing 401 as expired", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: { code: "invalid_credentials", message: "Invalid" } }, 401))
      .mockResolvedValueOnce(jsonResponse({ error: { code: "too_many_attempts", message: "Slow down" } }, 429));
    vi.stubGlobal("fetch", fetchMock);

    expect(await httpApi.login("ali.rezaei", "wrong")).toEqual({ ok: false, error: "invalid_credentials" });
    expect(await httpApi.login("ali.rezaei", "wrong")).toEqual({ ok: false, error: "too_many_attempts" });
  });

  it("logs in via C1 DriverAuthSession, hydrates C4 profile with nulls normalized, and sends empty C3 logout", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          accessToken: "drv-acc-1",
          accessTokenExpiresAt: "2026-12-09T12:15:00.000Z",
          refreshToken: "drv-ref-1".repeat(6),
          refreshExpiresAt: "2026-12-09T22:00:00.000Z",
          absoluteExpiresAt: "2026-12-09T22:00:00.000Z",
          tokenType: "Bearer",
          mustChangePassword: true,
          driver: { id: "d-1", username: "ali.rezaei", distributorId: "dist-1" },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: "d-1",
          username: "ali.rezaei",
          name: null,
          phone: null,
          distributorId: "dist-1",
          distributorName: "پخش البرز",
          distributorPhone: null,
          vehicle: null,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ status: "ok" }));
    vi.stubGlobal("fetch", fetchMock);

    const login = await httpApi.login("ali.rezaei", "pass1234");
    expect(login.ok).toBe(true);
    if (login.ok) {
      expect(login.data.token).toBe("drv-acc-1");
      expect(login.data.mustChangePassword).toBe(true);
      expect(login.data.driver).toEqual({
        id: "d-1",
        username: "ali.rezaei",
        name: "ali.rezaei",
        phone: "",
        distributorId: "dist-1",
        distributorName: "پخش البرز",
        distributorPhone: "",
        vehicle: null,
      });
    }
    expect(httpApi.getSession()?.token).toBe("drv-acc-1");

    await httpApi.logout();
    const logoutInit = fetchMock.mock.calls[2]?.[1];
    expect(fetchMock.mock.calls[2]?.[0]).toBe("http://localhost:8787/v1/driver/auth/logout");
    expect(logoutInit?.body).toBeUndefined();
    expect(new Headers(logoutInit?.headers).has("Content-Type")).toBe(false);
    expect(readBundle()).toBeNull();
  });

  it("refreshes via C2 keeping refreshToken on grace replay and preserves Idempotency-Key across retry", async () => {
    writeBundle({
      accessToken: "expired-tok",
      refreshToken: "grace-rt-1".repeat(6),
      mustChangePassword: false,
      driver: {
        id: "d-1",
        username: "ali.rezaei",
        name: "علی رضایی",
        phone: "",
        distributorId: "dist-1",
        distributorName: "",
        distributorPhone: "",
        vehicle: null,
      },
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: { code: "UNAUTHENTICATED", message: "expired" } }, 401))
      .mockResolvedValueOnce(
        jsonResponse({
          accessToken: "fresh-tok",
          tokenType: "Bearer",
          mustChangePassword: false,
          driver: { id: "d-1", username: "ali.rezaei", distributorId: "dist-1" },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          outcome: "valid",
          task: {
            id: "dl-1",
            sequence: 1,
            orderId: "ord-1",
            orderNumber: "1001",
            orderStatus: "shipped",
            status: "awaiting_confirmation",
            closedReason: null,
            shop: { name: "فروشگاه", phone: null, address: "تهران", city: null, lat: null, lng: null },
            deliveryDate: "2026-12-09",
            deliverySlot: "10:00",
            itemsCount: 1,
            cartons: 2,
            assignedAt: "2026-12-09T10:00:00.000Z",
            submittedAt: "2026-12-09T11:00:00.000Z",
            confirmedAt: null,
            rejectedAt: null,
            rejectionReason: null,
            updatedAt: "2026-12-09T11:00:00.000Z",
            items: [],
            instructions: null,
            verification: {
              codeLength: 6,
              canSubmitCode: false,
              blockedReason: "awaiting_confirmation",
              attemptsRemaining: 5,
              lockedUntil: null,
            },
          },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const res = await httpApi.submitDeliveryCode("dl-1", "123456", "idem-key-0123456789abcdef");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.task.shop.phone).toBe("");
      expect(res.task.shop.city).toBe("");
    }
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://localhost:8787/v1/driver/auth/refresh");
    expect(readBundle()?.refreshToken).toBe("grace-rt-1".repeat(6));
    expect(new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get("Authorization")).toBe("Bearer fresh-tok");
    expect(new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get("Idempotency-Key")).toBe("idem-key-0123456789abcdef");
  });

  it("supports C11 changePassword and detects 403 driver_inactive from error.code", async () => {
    writeBundle({
      accessToken: "drv-acc",
      refreshToken: "drv-ref".repeat(7),
      mustChangePassword: true,
      driver: {
        id: "d-1",
        username: "ali.rezaei",
        name: "ali.rezaei",
        phone: "",
        distributorId: "dist-1",
        distributorName: "",
        distributorPhone: "",
        vehicle: null,
      },
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          accessToken: "drv-acc-2",
          refreshToken: "drv-ref-2".repeat(6),
          mustChangePassword: false,
          driver: { id: "d-1", username: "ali.rezaei", distributorId: "dist-1" },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ error: { code: "driver_inactive", message: "Inactive" } }, 403));
    vi.stubGlobal("fetch", fetchMock);

    const changed = await httpApi.changePassword?.("oldpass123", "newstrongpass123");
    expect(changed?.ok).toBe(true);
    if (changed?.ok) expect(changed.data.mustChangePassword).toBe(false);
    expect(readBundle()?.accessToken).toBe("drv-acc-2");

    await expect(httpApi.getToday()).rejects.toEqual(new UnauthorizedError("inactive"));
    expect(readBundle()).toBeNull();
  });
});
