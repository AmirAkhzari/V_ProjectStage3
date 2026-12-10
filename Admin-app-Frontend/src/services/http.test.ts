import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch, readBundle, type AdminBundle } from "./http";

const TOKEN_KEY = "visitor-admin:http:v1";
const API = "https://api.example.com/v1";

const seeded: AdminBundle = {
  accessToken: "old-access",
  refreshToken: "old-refresh",
  session: {
    staff: {
      id: "staff-1",
      name: "Admin",
      phone: "09120000000",
      role: "distributor_admin",
      roleLabel: "مدیر",
      distributorId: "dist-1",
      active: true,
    },
    permissions: [],
  },
} as unknown as AdminBundle;

describe("admin http token handling", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_API_BASE_URL", API);
    localStorage.setItem(TOKEN_KEY, JSON.stringify(seeded));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("refreshes after a 401 and retries with the new accessToken, storing one token pair", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "expired" }), { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "new-access", refreshToken: "new-refresh" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await apiFetch<{ ok: boolean }>("/admin/dashboard");
    expect(result).toEqual({ ok: true });

    const [refreshUrl, refreshInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(refreshUrl).toBe(`${API}/admin/auth/refresh`);
    expect(JSON.parse(refreshInit.body as string)).toEqual({ refreshToken: "old-refresh" });

    const [, retryInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect((retryInit.headers as Headers).get("Authorization")).toBe("Bearer new-access");

    const stored = readBundle();
    expect(stored?.accessToken).toBe("new-access");
    expect(stored?.refreshToken).toBe("new-refresh");
    expect(stored?.session).not.toHaveProperty("token");
  });

  it("refuses to guess an API base in a production build without VITE_API_BASE_URL", async () => {
    vi.stubEnv("VITE_API_BASE_URL", "");
    vi.stubEnv("DEV", false);
    vi.stubGlobal("fetch", vi.fn());
    await expect(apiFetch("/admin/dashboard")).rejects.toThrow(/VITE_API_BASE_URL is required/);
  });
});
