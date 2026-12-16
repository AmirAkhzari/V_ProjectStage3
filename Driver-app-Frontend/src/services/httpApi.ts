// Fetch adapter for the live /v1/driver endpoints in ../backend.
import type {
  DriverNotification,
  DriverProfile,
  DriverSession,
  DriverStop,
  DriverTask,
  SubmitCodeResult,
  TodaySummary,
} from "@/types";
import { NetworkError, UnauthorizedError, type ChangePasswordError, type DriverApi } from "./api";

/**
 * Dev: relative `/v1`, which the Vite dev server proxies to the backend (see vite.config.ts), so
 * the browser stays same-origin. Production: `VITE_API_BASE_URL` must be the backend's public
 * `/v1` base, and the backend must list this app's origin in `CORS_ALLOWED_ORIGINS`.
 */
const configuredBase = import.meta.env.VITE_API_BASE_URL as string | undefined;
if (import.meta.env.PROD && import.meta.env.VITE_API_MODE === "http" && !configuredBase) {
  throw new Error("VITE_API_BASE_URL is required for a production build with VITE_API_MODE=http");
}
const BASE = (configuredBase ?? "/v1").replace(/\/$/, "");
const SESSION_KEY = "visitor-driver:session:v1";
const TIMEOUT_MS = 15_000;

export function apiBase(): string {
  return BASE;
}

type DriverAuthResponse = {
  accessToken: string;
  accessTokenExpiresAt?: string;
  refreshToken?: string;
  refreshExpiresAt?: string;
  absoluteExpiresAt?: string;
  tokenType?: "Bearer";
  mustChangePassword?: boolean;
  driver: Partial<DriverProfile> & { id: string; distributorId: string; username?: string };
};

type StoredDriverBundle = DriverSession;

type BackendErrorEnvelope = {
  code?: unknown;
  error?: unknown;
  message?: unknown;
};

export function extractErrorCode(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const record = data as BackendErrorEnvelope;
  if (typeof record.error === "string") return record.error;
  if (record.error && typeof record.error === "object") {
    const nested = record.error as { code?: unknown };
    if (typeof nested.code === "string") return nested.code;
  }
  if (typeof record.code === "string") return record.code;
  return undefined;
}

function normalizeDriverProfile(raw: Partial<DriverProfile> | undefined): DriverProfile {
  const username = raw?.username ?? "";
  return {
    id: raw?.id ?? "",
    username: username || (raw?.name ?? ""),
    name: raw?.name ?? (username || ""),
    phone: raw?.phone ?? "",
    distributorId: raw?.distributorId ?? "",
    distributorName: raw?.distributorName ?? "",
    distributorPhone: raw?.distributorPhone ?? "",
    vehicle: raw?.vehicle ?? null,
  };
}

function normalizeStop(raw: DriverStop): DriverStop {
  return {
    ...raw,
    shop: {
      ...raw.shop,
      phone: raw.shop.phone ?? "",
      city: raw.shop.city ?? "",
    },
  };
}

function normalizeTask(raw: DriverTask): DriverTask {
  return {
    ...normalizeStop(raw),
    items: raw.items,
    instructions: raw.instructions ?? null,
    verification: raw.verification,
  };
}

export function readBundle(): StoredDriverBundle | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDriverBundle> & { token?: string };
    const accessToken = parsed.accessToken ?? parsed.token;
    if (!accessToken || !parsed.driver) return null;
    return {
      accessToken,
      accessTokenExpiresAt: parsed.accessTokenExpiresAt ?? "",
      absoluteExpiresAt: parsed.absoluteExpiresAt ?? "",
      tokenType: parsed.tokenType ?? "Bearer",
      mustChangePassword: parsed.mustChangePassword ?? false,
      ...(parsed.refreshToken !== undefined ? { refreshToken: parsed.refreshToken } : {}),
      ...(parsed.refreshExpiresAt !== undefined ? { refreshExpiresAt: parsed.refreshExpiresAt } : {}),
      driver: parsed.driver as DriverProfile,
    };
  } catch {
    return null;
  }
}

export function writeBundle(bundle: StoredDriverBundle | null): void {
  if (!bundle) localStorage.removeItem(SESSION_KEY);
  else localStorage.setItem(SESSION_KEY, JSON.stringify(bundle));
}

function readSession(): DriverSession | null {
  return readBundle();
}

let refreshInflight: Promise<boolean> | null = null;

async function refreshDriverSession(): Promise<boolean> {
  if (refreshInflight) return refreshInflight;
  refreshInflight = (async () => {
    const bundle = readBundle();
    if (!bundle?.refreshToken) return false;
    const res = await fetch(`${apiBase()}/driver/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: bundle.refreshToken }),
    }).catch(() => null);
    if (!res || !res.ok) {
      if (res && (res.status === 401 || res.status === 403)) writeBundle(null);
      return false;
    }
    const data = (await res.json()) as DriverAuthResponse;
    writeBundle({
      accessToken: data.accessToken,
      accessTokenExpiresAt: data.accessTokenExpiresAt ?? bundle.accessTokenExpiresAt,
      absoluteExpiresAt: data.absoluteExpiresAt ?? bundle.absoluteExpiresAt,
      tokenType: data.tokenType ?? bundle.tokenType ?? "Bearer",
      mustChangePassword: data.mustChangePassword ?? bundle.mustChangePassword,
      ...((data.refreshToken ?? bundle.refreshToken) ? { refreshToken: data.refreshToken ?? bundle.refreshToken } : {}),
      ...((data.refreshExpiresAt ?? bundle.refreshExpiresAt)
        ? { refreshExpiresAt: data.refreshExpiresAt ?? bundle.refreshExpiresAt }
        : {}),
      driver: {
        ...bundle.driver,
        ...data.driver,
        id: data.driver.id ?? bundle.driver.id,
        distributorId: data.driver.distributorId ?? bundle.driver.distributorId,
      } as DriverProfile,
    });
    return true;
  })().finally(() => {
    refreshInflight = null;
  });
  return refreshInflight;
}

type RequestOptions = RequestInit & {
  skipAuth?: boolean;
};

function mergeHeaders(
  extra: HeadersInit | undefined,
  extras: Record<string, string | undefined>,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (extra) {
    new Headers(extra).forEach((value, key) => {
      result[key] = value;
    });
  }
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

async function request<T>(path: string, init: RequestOptions = {}): Promise<{ status: number; body: T }> {
  if (typeof navigator !== "undefined" && !navigator.onLine) throw new NetworkError("offline");
  const { skipAuth, ...fetchInit } = init;

  const run = async (retried: boolean): Promise<{ status: number; body: T }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const bundle = readBundle();
    const hasContentType = fetchInit.headers !== undefined && new Headers(fetchInit.headers).has("Content-Type");
    const headers = mergeHeaders(fetchInit.headers, {
      "Content-Type": fetchInit.body !== undefined && !hasContentType ? "application/json" : undefined,
      Authorization: !skipAuth && bundle?.accessToken ? `Bearer ${bundle.accessToken}` : undefined,
    });
    try {
      const res = await fetch(`${apiBase()}${path}`, {
        ...fetchInit,
        signal: controller.signal,
        headers,
      });
      if (res.status === 401 && !skipAuth) {
        if (!retried && bundle?.refreshToken && (await refreshDriverSession())) {
          return run(true);
        }
        writeBundle(null);
        throw new UnauthorizedError("expired");
      }
      const parsed = (await res.json().catch(() => ({}))) as T;
      if (!skipAuth && res.status === 403 && extractErrorCode(parsed) === "driver_inactive") {
        writeBundle(null);
        throw new UnauthorizedError("inactive");
      }
      if (res.status >= 500) throw new NetworkError("server");
      return { status: res.status, body: parsed };
    } catch (err) {
      if (err instanceof UnauthorizedError || err instanceof NetworkError) throw err;
      if ((err as Error).name === "AbortError") throw new NetworkError("timeout");
      throw new NetworkError("offline");
    } finally {
      clearTimeout(timer);
    }
  };

  return run(false);
}

function assertOk<T>(status: number, body: T): T {
  if (status >= 200 && status < 300) return body;
  const code = extractErrorCode(body);
  throw new Error(code ?? `HTTP ${status}`);
}

export const httpApi: DriverApi = {
  async login(username, password) {
    const { status, body } = await request<DriverAuthResponse | BackendErrorEnvelope>("/driver/auth/login", {
      method: "POST",
      skipAuth: true,
      body: JSON.stringify({ username, password }),
    });
    if (status === 429 || extractErrorCode(body) === "too_many_attempts") {
      return { ok: false, error: "too_many_attempts" };
    }
    if (status === 403 || extractErrorCode(body) === "driver_inactive") {
      return { ok: false, error: "inactive" };
    }
    if (status !== 200 || !("accessToken" in body)) {
      return { ok: false, error: "invalid_credentials" };
    }
    const session: DriverSession = {
      accessToken: body.accessToken,
      accessTokenExpiresAt: body.accessTokenExpiresAt ?? "",
      absoluteExpiresAt: body.absoluteExpiresAt ?? "",
      tokenType: body.tokenType ?? "Bearer",
      mustChangePassword: body.mustChangePassword ?? false,
      ...(body.refreshToken !== undefined ? { refreshToken: body.refreshToken } : {}),
      ...(body.refreshExpiresAt !== undefined ? { refreshExpiresAt: body.refreshExpiresAt } : {}),
      driver: body.driver.name !== undefined ? (body.driver as DriverProfile) : normalizeDriverProfile(body.driver),
    };
    writeBundle(session);
    return { ok: true, data: session };
  },

  async changePassword(currentPassword, newPassword) {
    const { status, body } = await request<DriverAuthResponse | BackendErrorEnvelope>("/driver/auth/password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    if (status !== 200 || !("accessToken" in body)) {
      const code = extractErrorCode(body);
      const mapped: ChangePasswordError =
        code === "CURRENT_PASSWORD_INVALID" ||
        code === "PASSWORD_TOO_SHORT" ||
        code === "PASSWORD_REUSED" ||
        code === "PASSWORD_BREACHED" ||
        code === "VALIDATION_FAILED"
          ? code
          : "VALIDATION_FAILED";
      return { ok: false, error: mapped };
    }
    const existing = readBundle();
    const driver = existing
      ? normalizeDriverProfile({
          ...existing.driver,
          ...body.driver,
        })
      : normalizeDriverProfile(body.driver);
    const session: DriverSession = {
      accessToken: body.accessToken,
      accessTokenExpiresAt: body.accessTokenExpiresAt ?? existing?.accessTokenExpiresAt ?? "",
      absoluteExpiresAt: body.absoluteExpiresAt ?? existing?.absoluteExpiresAt ?? "",
      tokenType: body.tokenType ?? existing?.tokenType ?? "Bearer",
      mustChangePassword: body.mustChangePassword ?? false,
      ...((body.refreshToken ?? existing?.refreshToken)
        ? { refreshToken: body.refreshToken ?? existing?.refreshToken }
        : {}),
      ...((body.refreshExpiresAt ?? existing?.refreshExpiresAt)
        ? { refreshExpiresAt: body.refreshExpiresAt ?? existing?.refreshExpiresAt }
        : {}),
      driver,
    };
    writeBundle(session);
    return { ok: true, data: session };
  },

  async logout() {
    await request("/driver/auth/logout", { method: "POST" }).catch(() => undefined);
    writeBundle(null);
  },

  getSession: readSession,

  async getMe() {
    const { status, body } = await request<DriverProfile>("/driver/me");
    return normalizeDriverProfile(assertOk(status, body));
  },

  async getToday() {
    const { status, body } = await request<TodaySummary>("/driver/today");
    const summary = assertOk(status, body);
    return { ...summary, stops: summary.stops.map(normalizeStop) };
  },

  async getTask(deliveryId) {
    const { status, body } = await request<DriverTask>(`/driver/deliveries/${encodeURIComponent(deliveryId)}`);
    if (status === 404) return null;
    return normalizeTask(assertOk(status, body));
  },

  async submitDeliveryCode(deliveryId, code, idempotencyKey) {
    const { status, body } = await request<SubmitCodeResult>(
      `/driver/deliveries/${encodeURIComponent(deliveryId)}/verification`,
      { method: "POST", headers: { "Idempotency-Key": idempotencyKey }, body: JSON.stringify({ code }) },
    );
    const result = assertOk(status, body);
    return result.ok ? { ...result, task: normalizeTask(result.task) } : result;
  },

  async getHistory(filter) {
    const { status, body } = await request<DriverStop[]>(`/driver/deliveries?scope=history&status=${filter}`);
    return assertOk(status, body).map(normalizeStop);
  },

  async getNotifications() {
    const { status, body } = await request<DriverNotification[]>("/driver/notifications");
    return assertOk(status, body);
  },

  async markNotificationsRead(ids) {
    const { status, body } = await request("/driver/notifications/read", {
      method: "POST",
      body: JSON.stringify({ ids: ids ?? null }),
    });
    assertOk(status, body);
  },
};
