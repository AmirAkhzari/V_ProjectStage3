import { MEDIA_STATUSES, MEDIA_STATUS_LABELS, type MediaStatus } from "./limits";

export function mediaLabel(status: string) {
  return (MEDIA_STATUSES as readonly string[]).includes(status) ? MEDIA_STATUS_LABELS[status as MediaStatus] : "نامشخص";
}

/** Only an approved https URL may be an image src. Blob URLs stay in the local preview. */
export function approvedHttps(status: string | undefined, url: string | undefined) {
  if (status !== "approved" || !url) return null;
  try {
    if (new URL(url).protocol !== "https:") return null;
  } catch {
    return null;
  }
  return url;
}

export function displayImage(input: {
  offer?: { status?: string; url?: string } | null;
  master?: { status?: string; url?: string } | null;
  legacy?: string | null;
}) {
  return (
    approvedHttps(input.offer?.status, input.offer?.url) ||
    approvedHttps(input.master?.status, input.master?.url) ||
    input.legacy ||
    null
  );
}

export function plainReason(value: string | undefined) {
  return (value ?? "").replace(/[\u0000-\u001f<>]/g, "").slice(0, 160);
}
