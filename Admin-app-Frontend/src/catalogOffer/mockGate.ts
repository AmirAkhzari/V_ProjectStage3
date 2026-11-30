/**
 * A build is allowed only when the mode is production, the media-mock flag is off,
 * and DEV is false. `vite build --mode development` is refused. The dev server is allowed.
 */
export function assertProductionMockOff(command: string, mode: string, flag: string | undefined, dev = false) {
  if (command !== "build") return;
  if (mode === "production" && flag !== "1" && dev !== true) return;
  throw new Error("VITE_ADMIN_MEDIA_MOCK cannot be enabled for a non-development build");
}
