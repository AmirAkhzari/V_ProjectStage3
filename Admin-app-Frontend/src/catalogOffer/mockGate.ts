/** Fails `vite build` when the media mock flag is on. Tests call this directly. */
export function assertProductionMockOff(command: string, mode: string, flag: string | undefined) {
  if (flag === "1" && (command === "build" || mode !== "development")) {
    throw new Error("VITE_ADMIN_MEDIA_MOCK cannot be enabled for a non-development build");
  }
}
