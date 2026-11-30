/** Bundle probe. Production code must not import this module. */
export const ADMIN_MEDIA_MOCK_MARKER = "ADMIN_MEDIA_SLICE_MOCK_v1";

/** 1×1 solid red PNG, built as bytes in this file. Not a scraped asset. */
export function solidPng() {
  const hex =
    "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cf0000000300010005fe02fe0c0000000049454e44ae426082";
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
