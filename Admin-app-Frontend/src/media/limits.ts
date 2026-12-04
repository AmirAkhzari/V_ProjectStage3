/** Placeholders until the real media limits are set. One file on purpose. */
export const MEDIA_LIMITS = {
  maxBytes: 5 * 1024 * 1024,
  minEdge: 400,
  maxEdge: 4096,
  maxPixels: 16_000_000,
  attestationVersion: "2026-11-30",
  attestationText: "تأیید می‌کنم حق استفاده از این تصویر را دارم",
} as const;

export const MEDIA_STATUSES = ["uploading", "processing", "pending_review", "approved", "rejected"] as const;
export type MediaStatus = (typeof MEDIA_STATUSES)[number];

export const MEDIA_STATUS_LABELS: Record<MediaStatus, string> = {
  uploading: "در حال بارگذاری",
  processing: "در حال پردازش",
  pending_review: "در انتظار بررسی",
  approved: "تأیید شده",
  rejected: "رد شده",
};
