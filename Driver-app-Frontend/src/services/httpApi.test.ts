import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The body the backend's C1 returns (`DriverAuthSession`), copied field-for-field.
const C1_BODY = {
  accessToken: "eyJhbGciOi.test-access",
  accessTokenExpiresAt: "2026-12-04T10:15:00.000Z",
  absoluteExpiresAt: "2026-12-04T20:00:00.000Z",
  tokenType: "Bearer",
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

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
    clear: () => map.clear(),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
}

describe("driver httpApi session", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("localStorage", memoryStorage());
    vi.stubGlobal("navigator", { onLine: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("stores the backend session as sent and sends its accessToken as the Bearer credential", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(C1_BODY), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(C1_BODY.driver), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const { httpApi } = await import("./httpApi");
    const result = await httpApi.login("driver", "pw");
    expect(result.ok).toBe(true);

    const stored = JSON.parse(localStorage.getItem("visitor-driver:session:v1") ?? "null");
    expect(stored).toEqual(C1_BODY);
    expect(httpApi.getSession()?.accessToken).toBe(C1_BODY.accessToken);

    await httpApi.getMe();
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/v1/driver/me");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${C1_BODY.accessToken}`,
    );
  });

  it("sends no Authorization header when no session is stored", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { httpApi } = await import("./httpApi");
    await httpApi.getMe();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });
});
