import { ApiClientError, errorCode } from "@/lib/apiError";

const TOKEN_KEY = "visitor:http:v1";

export type TokenBundle = {
  accessToken: string;
  refreshToken: string;
  user: { id: string; name: string; phone: string };
  selectedAddressId: string | null;
};

/**
 * The backend's public `/v1` base. Dev: `/v1`, same-origin, forwarded to the backend by the Vite
 * proxy. Production: `VITE_API_BASE_URL` must be set. Empty means "no API": the app stays on mock
 * and never calls its own host (Vercel would answer `/v1/...` with the SPA's index.html).
 */
export function apiBase() {
  const configured = import.meta.env.VITE_API_BASE_URL;
  if (configured) return configured.replace(/\/$/, "");
  return import.meta.env.DEV ? "/v1" : "";
}

/** Customer routes are mounted under `/v1/app` on the backend (A1..A42). */
export function appApiBase() {
  return `${apiBase()}/app`;
}

/**
 * Whether http mode may be used. Same-origin `/v1` is fine (dev proxy). An empty base is never
 * reachable. HTTPS pages cannot reach a localhost HTTP API (mixed content / Failed to fetch).
 */
export function httpApiReachable(
  mode: string | undefined,
  baseUrl: string,
  locationProtocol: string,
) {
  if (mode !== "http") return false;
  if (baseUrl === "") return false;
  if (baseUrl.startsWith("/")) return true;
  if (locationProtocol !== "https:") return true;
  try {
    const url = new URL(baseUrl);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    return !(url.protocol === "http:" && local);
  } catch {
    return false;
  }
}

export function shouldUseHttpApi() {
  const protocol = typeof window === "undefined" ? "http:" : window.location.protocol;
  return httpApiReachable(import.meta.env.VITE_API_MODE, apiBase(), protocol);
}

export function readBundle(): TokenBundle | null {
  try {
    const raw = localStorage.getItem(TOKEN_KEY);
    return raw ? (JSON.parse(raw) as TokenBundle) : null;
  } catch {
    return null;
  }
}

export function writeBundle(bundle: TokenBundle | null) {
  if (!bundle) localStorage.removeItem(TOKEN_KEY);
  else localStorage.setItem(TOKEN_KEY, JSON.stringify(bundle));
}

export function errorMessage(data: unknown, fallback = "خطای شبکه") {
  if (data && typeof data === "object" && "error" in data) {
    const err = (data as { error: unknown }).error;
    if (typeof err === "string") return err;
    if (err && typeof err === "object" && "message" in err && typeof (err as { message: unknown }).message === "string") {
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
    const res = await fetch(`${appApiBase()}/auth/refresh`, {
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

export async function apiFetch<T>(path: string, init: RequestInit & { json?: unknown; idempotency?: boolean } = {}): Promise<T> {
  const { json, idempotency, headers: extra, ...rest } = init;
  const idempotencyKey = idempotency ? crypto.randomUUID() : undefined;
  const run = async (retried: boolean): Promise<T> => {
    const bundle = readBundle();
    const headers = new Headers(extra);
    if (json !== undefined) headers.set("Content-Type", "application/json");
    if (bundle?.accessToken) headers.set("Authorization", `Bearer ${bundle.accessToken}`);
    if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
    const res = await fetch(`${appApiBase()}${path}`, {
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
        errorCode(data),
        res.status,
        data,
        res.headers.get("Retry-After") ?? undefined,
      );
    }
    return data as T;
  };
  return run(false);
}
