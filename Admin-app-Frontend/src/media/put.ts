import { unavailableError, validationError } from "@/lib/adminError";

/** Only Content-Type until a future contract names a checksum header. */
const ALLOWED = new Set(["content-type"]);

export async function putFile(
  putUrl: string,
  body: Blob,
  headers: Record<string, string> | undefined,
  deps?: { fetchImpl?: typeof fetch; allowOrigins?: readonly string[] },
) {
  let url: URL;
  try {
    url = new URL(putUrl);
  } catch {
    throw validationError();
  }
  if (url.protocol !== "https:") throw validationError();
  const allow =
    deps?.allowOrigins ??
    String(import.meta.env.VITE_MEDIA_PUT_ORIGINS ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  if (!allow.includes(url.origin)) throw validationError();
  const forwarded = new Headers();
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (ALLOWED.has(name.toLowerCase())) forwarded.set(name, value);
  }
  const res = await (deps?.fetchImpl ?? fetch)(putUrl, {
    method: "PUT",
    body,
    headers: forwarded,
    credentials: "omit",
  });
  if (!res.ok) throw unavailableError();
}
