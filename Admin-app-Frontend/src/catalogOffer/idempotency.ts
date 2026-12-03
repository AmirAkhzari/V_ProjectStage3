import { useRef } from "react";

/** One key per form mount. Remounting with `key={targetId}` starts a fresh key. */
export function useIdempotencyKey() {
  const key = useRef(typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `idem-${Date.now()}`);
  return key.current;
}
