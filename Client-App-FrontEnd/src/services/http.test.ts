import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { httpApiReachable, readBundle, writeBundle } from "./http";
import { httpApi } from "./httpApi";

describe("httpApiReachable", () => {
  it("stays on mock unless API mode is http", () => {
    expect(httpApiReachable("mock", "https://api.example.com/v1", "https:")).toBe(false);
    expect(httpApiReachable(undefined, "https://api.example.com/v1", "https:")).toBe(false);
  });

  it("allows local http API during local development", () => {
    expect(httpApiReachable("http", "http://localhost:8787/v1", "http:")).toBe(true);
  });

  it("does not call localhost HTTP from a HTTPS deploy", () => {
    expect(httpApiReachable("http", "http://localhost:8787/v1", "https:")).toBe(false);
    expect(httpApiReachable("http", "http://127.0.0.1:8787/v1", "https:")).toBe(false);
  });

  it("keeps a public HTTPS API in http mode", () => {
    expect(httpApiReachable("http", "https://api.example.com/v1", "https:")).toBe(true);
  });
});

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("Client httpApi backend parity", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("normalizes A1/A2 phone to +98 and stores empty user name when omitted", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ status: "sent", expiresInSeconds: 120, resendAfterSeconds: 60 }))
      .mockResolvedValueOnce(
        jsonResponse({
          accessToken: "acc-1",
          refreshToken: "ref-1",
          tokenType: "Bearer",
          user: { id: "u-1", phone: "+989123456789", isNewAccount: true },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const otp = await httpApi.sendOtp("۰۹۱۲۳۴۵۶۷۸۹");
    expect(otp).toEqual({ ok: true, data: { phone: "09123456789" } });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:8787/v1/app/auth/otp/send");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ phone: "+989123456789" });

    const session = await httpApi.verifyOtp("09123456789", "۱۲۳۴۵۶");
    expect(session).toEqual({
      ok: true,
      data: { token: "acc-1", user: { id: "u-1", name: "", phone: "+989123456789" } },
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://localhost:8787/v1/app/auth/otp/verify");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      phone: "+989123456789",
      code: "123456",
    });
  });

  it("sends empty body on A5 demo login and refreshToken on A4 logout", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          accessToken: "acc-demo",
          refreshToken: "ref-demo",
          user: { id: "u-demo", phone: "+989120000000", isNewAccount: false },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ status: "ok" }));
    vi.stubGlobal("fetch", fetchMock);

    const demo = await httpApi.loginDemo();
    expect(demo.data.user.name).toBe("");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:8787/v1/app/auth/demo");
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined();

    await httpApi.logout();
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://localhost:8787/v1/app/auth/logout");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ refreshToken: "ref-demo" });
    expect(readBundle()).toBeNull();
  });

  it("preserves refreshToken on A3 grace replay and reuses Idempotency-Key across 401 retry", async () => {
    writeBundle({
      accessToken: "expired-access",
      refreshToken: "grace-refresh-token",
      user: { id: "u-1", name: "", phone: "+989123456789" },
      selectedAddressId: null,
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: { code: "UNAUTHENTICATED", message: "expired" } }, 401))
      .mockResolvedValueOnce(
        jsonResponse({
          accessToken: "fresh-access",
          tokenType: "Bearer",
          user: { id: "u-1", phone: "+989123456789", isNewAccount: false },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ paymentId: "pay-1", amount: 1490000 }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await httpApi.checkoutSubscription();
    expect(res).toEqual({ paymentId: "pay-1", amount: 1490000 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://localhost:8787/v1/app/auth/refresh");
    expect(readBundle()?.refreshToken).toBe("grace-refresh-token");
    expect(readBundle()?.accessToken).toBe("fresh-access");

    const firstKey = new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Idempotency-Key");
    const retryKey = new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get("Idempotency-Key");
    expect(firstKey).toBeTruthy();
    expect(retryKey).toBe(firstKey);
  });

  it("routes A7/A8/A9/A10/A11/A12/A14/A16/A17/A18 under /app and guards blank A8 names", async () => {
    writeBundle({
      accessToken: "acc-1",
      refreshToken: "ref-1",
      user: { id: "u-1", name: "", phone: "+989123456789" },
      selectedAddressId: null,
    });
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/app/me")) {
        return jsonResponse({ user: { id: "u-1", name: "سوپر البرز", phone: "+989123456789" } });
      }
      if (url.includes("/app/me/addresses/addr-1")) {
        return jsonResponse({
          id: "addr-1",
          title: "فروشگاه",
          fullAddress: "تهران",
          plaque: "۱۲",
          unit: "۱",
          tag: "store",
          branchName: null,
          cityName: "تهران",
          lat: 35.7,
          lng: 51.4,
          streetLabel: "ولیعصر",
        });
      }
      if (url.endsWith("/app/distributors")) {
        return jsonResponse([{ id: "d-1", name: "پخش اول", status: "active", isPrimary: true, locked: false }]);
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(await httpApi.updateProfile({ name: "   " })).toEqual({
      ok: false,
      error: "نام فروشگاه نمی‌تواند خالی باشد",
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const updated = await httpApi.updateProfile({ name: " سوپر البرز " });
    expect(updated).toEqual({ ok: true, data: { id: "u-1", name: "سوپر البرز", phone: "+989123456789" } });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ name: "سوپر البرز" });

    const addr = await httpApi.saveAddress({
      id: "addr-1",
      title: "فروشگاه",
      fullAddress: "تهران",
      plaque: "۱۲",
      unit: "۱",
      tag: "store",
      city: "تهران",
      lat: 35.7,
      lng: 51.4,
      streetLabel: "ولیعصر",
    });
    expect(addr.branchName).toBeUndefined();
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://localhost:8787/v1/app/me/addresses/addr-1");
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("PUT");

    const dists = await httpApi.getDistributors();
    expect(dists[0]?.isPrimary).toBe(true);
    expect(fetchMock.mock.calls[2]?.[0]).toBe("http://localhost:8787/v1/app/distributors");
  });
});
