import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnauthorizedError } from "./api";
import { httpApi, readBundle, writeBundle } from "./httpApi";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// The body the backend's C1 returns (`DriverAuthSession`), copied field-for-field.
const C1_BODY = {
  accessToken: "eyJhbGciOi.test-access",
  accessTokenExpiresAt: "2026-12-04T10:15:00.000Z",
  absoluteExpiresAt: "2026-12-04T20:00:00.000Z",
  tokenType: "Bearer" as const,
  mustChangePassword: false,
  refreshToken: "r".repeat(64),
  refreshExpiresAt: "2026-12-04T20:00:00.000Z",
  driver: {
    id: "d1",
    name: "راننده",
    phone: "09120000000",
    distributorId: "dist-1",
    distributorName: "پخش",
    distributorPhone: "02100000000",
    vehicle: null,
  },
};

describe("Driver httpApi backend parity", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("navigator", { onLine: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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

  it("logs in via C1 DriverAuthSession, normalizes C4 profile nulls, and sends empty C3 logout", async () => {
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
      expect(login.data.accessToken).toBe("drv-acc-1");
      expect(login.data.mustChangePassword).toBe(true);
    }
    expect(httpApi.getSession()?.accessToken).toBe("drv-acc-1");

    const profile = await httpApi.getMe();
    expect(profile).toEqual({
      id: "d-1",
      username: "ali.rezaei",
      name: "ali.rezaei",
      phone: "",
      distributorId: "dist-1",
      distributorName: "پخش البرز",
      distributorPhone: "",
      vehicle: null,
    });

    await httpApi.logout();
    const logoutInit = fetchMock.mock.calls[2]?.[1];
    expect(fetchMock.mock.calls[2]?.[0]).toBe("/v1/driver/auth/logout");
    expect(logoutInit?.body).toBeUndefined();
    expect(new Headers(logoutInit?.headers).has("Content-Type")).toBe(false);
    expect(readBundle()).toBeNull();
  });

  it("refreshes via C2 keeping refreshToken on grace replay and preserves Idempotency-Key across retry", async () => {
    writeBundle({
      accessToken: "expired-tok",
      accessTokenExpiresAt: "2026-12-09T10:15:00.000Z",
      absoluteExpiresAt: "2026-12-09T20:00:00.000Z",
      tokenType: "Bearer",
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
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/v1/driver/auth/refresh");
    expect(readBundle()?.refreshToken).toBe("grace-rt-1".repeat(6));
    expect(new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get("Authorization")).toBe("Bearer fresh-tok");
    expect(new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get("Idempotency-Key")).toBe("idem-key-0123456789abcdef");
  });

  it("supports C11 changePassword and detects 403 driver_inactive from error.code", async () => {
    writeBundle({
      accessToken: "drv-acc",
      accessTokenExpiresAt: "2026-12-09T10:15:00.000Z",
      absoluteExpiresAt: "2026-12-09T20:00:00.000Z",
      tokenType: "Bearer",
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

  it("stores the backend session as sent and sends its accessToken as the Bearer credential", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(C1_BODY), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(C1_BODY.driver), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await httpApi.login("driver", "pw");
    expect(result.ok).toBe(true);

    const stored = JSON.parse(localStorage.getItem("visitor-driver:session:v1") ?? "null");
    expect(stored).toEqual(C1_BODY);
    expect(httpApi.getSession()?.accessToken).toBe(C1_BODY.accessToken);

    await httpApi.getMe();
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/v1/driver/me");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${C1_BODY.accessToken}`);
  });

  it("sends no Authorization header when no session is stored", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await httpApi.getMe();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });
});
