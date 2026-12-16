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

const SESSION_KEY = "visitor-driver:session:v1";
const TIMEOUT_MS = 15_000;

export function apiBase(): string {
  const raw = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "http://localhost:8787/v1";
  return raw.replace(/\/$/, "");
}

type DriverAuthResponse = {
  accessToken: string;
  accessTokenExpiresAt?: string;
  refreshToken?: string;
  refreshExpiresAt?: string;
  absoluteExpiresAt?: string;
  mustChangePassword?: boolean;
  driver: { id: string; username: string; distributorId: string };
};

type StoredDriverBundle = {
  accessToken: string;
  refreshToken?: string;
  accessTokenExpiresAt?: string;
  refreshExpiresAt?: string;
  absoluteExpiresAt?: string;
  mustChangePassword?: boolean;
  driver: DriverProfile;
};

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

function normalizeDriverProfile(
  raw: Partial<DriverProfile> & { id: string; username: string; distributorId: string },
): DriverProfile {
  return {
    id: raw.id,
    username: raw.username,
    name: raw.name ?? raw.username,
    phone: raw.phone ?? "",
    distributorId: raw.distributorId,
    distributorName: raw.distributorName ?? "",
    distributorPhone: raw.distributorPhone ?? "",
    vehicle: raw.vehicle ?? null,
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
    const parsed = JSON.parse(raw) as Partial<StoredDriverBundle> & Partial<DriverSession>;
    const accessToken = parsed.accessToken ?? parsed.token;
    if (!accessToken || !parsed.driver) return null;
    return {
      accessToken,
      refreshToken: parsed.refreshToken,
      accessTokenExpiresAt: parsed.accessTokenExpiresAt,
      refreshExpiresAt: parsed.refreshExpiresAt,
      absoluteExpiresAt: parsed.absoluteExpiresAt,
      mustChangePassword: parsed.mustChangePassword,
      driver: normalizeDriverProfile(parsed.driver),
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
  const bundle = readBundle();
  if (!bundle) return null;
  return {
    token: bundle.accessToken,
    driver: bundle.driver,
    ...(bundle.mustChangePassword !== undefined ? { mustChangePassword: bundle.mustChangePassword } : {}),
  };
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
      refreshToken: data.refreshToken ?? bundle.refreshToken,
      accessTokenExpiresAt: data.accessTokenExpiresAt ?? bundle.accessTokenExpiresAt,
      refreshExpiresAt: data.refreshExpiresAt ?? bundle.refreshExpiresAt,
      absoluteExpiresAt: data.absoluteExpiresAt ?? bundle.absoluteExpiresAt,
      mustChangePassword: data.mustChangePassword ?? bundle.mustChangePassword,
      driver: {
        ...bundle.driver,
        id: data.driver.id,
        username: data.driver.username,
        distributorId: data.driver.distributorId,
      },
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

async function request<T>(path: string, init: RequestOptions = {}): Promise<{ status: number; body: T }> {
  if (typeof navigator !== "undefined" && !navigator.onLine) throw new NetworkError("offline");
  const { skipAuth, ...fetchInit } = init;

  const run = async (retried: boolean): Promise<{ status: number; body: T }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const bundle = readBundle();
    const headers = new Headers(fetchInit.headers);
    if (fetchInit.body !== undefined && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    if (!skipAuth && bundle?.accessToken) {
      headers.set("Authorization", `Bearer ${bundle.accessToken}`);
    }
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
    let profile = normalizeDriverProfile(body.driver);
    writeBundle({
      accessToken: body.accessToken,
      refreshToken: body.refreshToken,
      accessTokenExpiresAt: body.accessTokenExpiresAt,
      refreshExpiresAt: body.refreshExpiresAt,
      absoluteExpiresAt: body.absoluteExpiresAt,
      mustChangePassword: body.mustChangePassword,
      driver: profile,
    });
    try {
      profile = await this.getMe();
      const latest = readBundle();
      if (latest) writeBundle({ ...latest, driver: profile });
    } catch {
      /* login succeeded; profile hydration can retry via useMe */
    }
    return {
      ok: true,
      data: {
        token: body.accessToken,
        driver: profile,
        ...(body.mustChangePassword !== undefined ? { mustChangePassword: body.mustChangePassword } : {}),
      },
    };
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
      ? {
          ...existing.driver,
          id: body.driver.id,
          username: body.driver.username,
          distributorId: body.driver.distributorId,
        }
      : normalizeDriverProfile(body.driver);
    writeBundle({
      accessToken: body.accessToken,
      refreshToken: body.refreshToken,
      accessTokenExpiresAt: body.accessTokenExpiresAt,
      refreshExpiresAt: body.refreshExpiresAt,
      absoluteExpiresAt: body.absoluteExpiresAt,
      mustChangePassword: body.mustChangePassword,
      driver,
    });
    return {
      ok: true,
      data: {
        token: body.accessToken,
        driver,
        ...(body.mustChangePassword !== undefined ? { mustChangePassword: body.mustChangePassword } : {}),
      },
    };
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
