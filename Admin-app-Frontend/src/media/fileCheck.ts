import { ApiClientError, validationError } from "@/lib/adminError";
import { MEDIA_LIMITS } from "./limits";

const MIME = { "image/jpeg": "image/jpeg", "image/png": "image/png", "image/webp": "image/webp" } as const;

function sniff(bytes: Uint8Array) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.every((b, i) => bytes[i] === b)) return "image/png";
  const tag = String.fromCharCode(...bytes);
  if (bytes.length >= 12 && tag.slice(0, 4) === "RIFF" && tag.slice(8, 12) === "WEBP") return "image/webp";
  return null;
}

export async function defaultDecode(file: Blob) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    const size = await new Promise<{ width: number; height: number }>((resolve, reject) => {
      img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => reject(new Error("decode"));
      img.src = url;
    });
    return size;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** UX only. Size, then 12 magic bytes, then MIME agreement, then a decode. Any error rejects. */
export async function checkImageFile(
  file: { size: number; type: string; slice: Blob["slice"] },
  decode: (file: Blob) => Promise<{ width: number; height: number }> = defaultDecode,
) {
  if (file.size <= 0 || file.size > MEDIA_LIMITS.maxBytes) {
    throw new ApiClientError("حجم فایل بیشتر از حد مجاز است.", "VALIDATION_FAILED", 413);
  }
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const magic = sniff(head);
  if (!magic || file.type !== magic || !(file.type in MIME)) {
    throw new ApiClientError("این قالب تصویر پذیرفته نمی‌شود.", "VALIDATION_FAILED", 415);
  }
  let size: { width: number; height: number };
  try {
    size = await decode(file.slice(0, file.size) as Blob);
  } catch {
    throw validationError();
  }
  const pixels = size.width * size.height;
  if (
    size.width < MEDIA_LIMITS.minEdge ||
    size.height < MEDIA_LIMITS.minEdge ||
    size.width > MEDIA_LIMITS.maxEdge ||
    size.height > MEDIA_LIMITS.maxEdge ||
    pixels > MEDIA_LIMITS.maxPixels ||
    !Number.isFinite(pixels)
  ) {
    throw validationError();
  }
  return { mime: magic };
}
