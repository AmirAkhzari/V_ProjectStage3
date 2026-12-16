import { ApiClientError } from "@/lib/adminError";

const TOKEN_KEY = "visitor-admin:http:v1";
const SCOPE_KEY = "visitor-admin:scope:v1";

/**
 * The stored admin login. The only credential is `accessToken` (sent as Bearer); there is no
 * second token inside `session`, which mirrors the backend's session body.
 */
export type AdminBundle = {
  accessToken: string;
  refreshToken: string;
  session: {
    staff: {
      id: string;
      name: string;
      phone: string;
      role: "super_admin" | "distributor_admin";
      roleLabel: string;
      distributorId?: string;
      lastLoginAt?: string;
      active: boolean;
    };
    permissions: string[];
  };
};

/**
 * The backend's public `/v1` base. Dev: `/v1`, same-origin, forwarded by the Vite proxy. Production
 * builds must set `VITE_API_BASE_URL`; a missing base fails the first call instead of guessing.
 */
export function apiBase() {
  const configured = import.meta.env.VITE_API_BASE_URL as string | undefined;
  if (configured) return configured.replace(/\/$/, "");
  if (import.meta.env.DEV) return "/v1";
  throw new Error("VITE_API_BASE_URL is required in production builds");
}

export function readBundle(): AdminBundle | null {
  try {
    const raw = localStorage.getItem(TOKEN_KEY);
    return raw ? (JSON.parse(raw) as AdminBundle) : null;
  } catch {
    return null;
  }
}

export function writeBundle(bundle: AdminBundle | null) {
  if (!bundle) localStorage.removeItem(TOKEN_KEY);
  else localStorage.setItem(TOKEN_KEY, JSON.stringify(bundle));
}

export function readScope(): string | null {
  return localStorage.getItem(SCOPE_KEY);
}

export function writeScope(id: string | null) {
  if (!id) localStorage.removeItem(SCOPE_KEY);
  else localStorage.setItem(SCOPE_KEY, id);
}

export function errorMessage(data: unknown, fallback = "خطای شبکه") {
  if (data && typeof data === "object" && "error" in data) {
    const err = (data as { error: unknown }).error;
    if (typeof err === "string") return err;
    if (
      err &&
      typeof err === "object" &&
      "message" in err &&
      typeof (err as { message: unknown }).message === "string"
    ) {
      return (err as { message: string }).message;
    }
  }
  return fallback;
}

let refreshInflight: Promise<boolean> | null = null;

async function refreshTokens() {
  if (refreshInflight) return refreshInflight;
  refreshInflight = (async () => {
    const bundle = readBundle();
    if (!bundle?.refreshToken) return false;
    const res = await fetch(`${apiBase()}/admin/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: bundle.refreshToken }),
    });
    if (!res.ok) {
      writeBundle(null);
      return false;
    }
    const data = (await res.json()) as { accessToken: string; refreshToken?: string };
    writeBundle({
      ...bundle,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken ?? bundle.refreshToken,
    });
    return true;
  })().finally(() => {
    refreshInflight = null;
  });
  return refreshInflight;
}

export function extractErrorCode(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  if ("code" in data && typeof (data as { code?: unknown }).code === "string") {
    return (data as { code: string }).code;
  }
  if ("error" in data) {
    const err = (data as { error: unknown }).error;
    if (typeof err === "string") return err;
    if (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
      return (err as { code: string }).code;
    }
  }
  return undefined;
}

export async function apiFetch<T>(
  path: string,
  init: RequestInit & { json?: unknown; idempotency?: boolean; scope?: boolean } = {},
): Promise<T> {
  const { json, idempotency, scope: withScope, headers: extra, ...rest } = init;
  const idempotencyKey = idempotency ? crypto.randomUUID() : undefined;
  const run = async (retried: boolean): Promise<T> => {
    const bundle = readBundle();
    const headers = new Headers(extra);
    if (json !== undefined) headers.set("Content-Type", "application/json");
    if (bundle?.accessToken) headers.set("Authorization", `Bearer ${bundle.accessToken}`);
    const scope = readScope();
    if (withScope !== false && scope) headers.set("X-Scope-Distributor", scope);
    if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
    const res = await fetch(`${apiBase()}${path}`, {
      ...rest,
      headers,
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    });
    if (res.status === 401 && !retried && bundle?.refreshToken) {
      const ok = await refreshTokens();
      if (ok) return run(true);
    }
    if (res.status === 204) return undefined as T;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new ApiClientError(
        errorMessage(data, `HTTP ${res.status}`),
        extractErrorCode(data),
        res.status,
        res.headers.get("Retry-After"),
      );
    }
    return data as T;
  };
  return run(false);
}
