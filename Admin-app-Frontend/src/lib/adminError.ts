/**
 * Slice-F error handler for the admin catalog slice.
 * 401 re-auths once and clears registered caches. 403 and 404 each map to one
 * Persian sentence. 429 honours Retry-After and never schedules a retry.
 */

export class ApiClientError extends Error {
  constructor(
    message: string,
    public code?: string,
    public status?: number,
    public retryAfter?: string | null,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

export const NOT_FOUND_BODY = { code: "NOT_FOUND", message: "موردی پیدا نشد." } as const;

export function notFoundError() {
  return new ApiClientError(NOT_FOUND_BODY.message, NOT_FOUND_BODY.code, 404);
}

export function unavailableError() {
  return new ApiClientError("این قابلیت هنوز در دسترس نیست.", "SERVICE_UNAVAILABLE", 503);
}

export function validationError() {
  return new ApiClientError("اطلاعات واردشده معتبر نیست.", "VALIDATION_FAILED", 422);
}

const GENERIC = "خطایی رخ داد. دوباره تلاش کنید.";

const STATUS_MESSAGE: Partial<Record<number, string>> = {
  401: "برای ادامه باید دوباره وارد شوید.",
  403: "اجازه این کار را ندارید.",
  404: NOT_FOUND_BODY.message,
  413: "حجم فایل بیشتر از حد مجاز است.",
  415: "این قالب تصویر پذیرفته نمی‌شود.",
  422: "اطلاعات واردشده معتبر نیست.",
  429: "تعداد درخواست بیش از حد مجاز است.",
  503: "بعداً دوباره تلاش کنید.",
};

export function parseRetryAfter(header: string | null | undefined, now: number) {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return now + Number(trimmed) * 1000;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

export type AdminNotice = {
  message: string;
  disableSubmit: boolean;
  autoRetry: false;
  retryAt: number | null;
  reauth: boolean;
};

const cleaners = new Set<() => void>();
let reauthStarted = false;

export function registerAdminErrorCleaner(fn: () => void) {
  cleaners.add(fn);
  return () => {
    cleaners.delete(fn);
  };
}

export function clearAdminErrorCache() {
  for (const fn of cleaners) fn();
}

export function resetAdminReauthForTests() {
  reauthStarted = false;
}

export function submitBlocked(notice: AdminNotice | null, now: number) {
  if (!notice?.disableSubmit) return false;
  if (notice.retryAt == null) return true;
  return notice.retryAt > now;
}

/** ApiClientError and the plain Error shape apiFetch used to throw. */
export function readHttpFailure(err: unknown): { status?: number; retryAfter?: string | null } {
  if (!err || typeof err !== "object") return {};
  const row = err as { status?: unknown; retryAfter?: unknown };
  return {
    status: typeof row.status === "number" ? row.status : undefined,
    retryAfter: typeof row.retryAfter === "string" ? row.retryAfter : null,
  };
}

export function publicError(err: ApiClientError) {
  return { status: err.status, code: err.code, message: err.message };
}

export async function handleAdminError(
  err: unknown,
  deps: { logout: () => Promise<void> | void; redirect: (path: string) => void; now?: number },
): Promise<AdminNotice> {
  const failure = readHttpFailure(err);
  const status = failure.status;
  const now = deps.now ?? Date.now();
  const retryAt = parseRetryAfter(failure.retryAfter, now);
  const message = (status != null && STATUS_MESSAGE[status]) || GENERIC;
  if (status === 401) {
    if (!reauthStarted) {
      reauthStarted = true;
      clearAdminErrorCache();
      await deps.logout();
      deps.redirect("/login");
    }
    return { message, disableSubmit: true, autoRetry: false, retryAt: null, reauth: true };
  }
  if (status === 429) {
    return { message, disableSubmit: true, autoRetry: false, retryAt, reauth: false };
  }
  return { message, disableSubmit: false, autoRetry: false, retryAt: null, reauth: false };
}
