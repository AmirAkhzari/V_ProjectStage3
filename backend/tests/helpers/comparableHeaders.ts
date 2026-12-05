/**
 * Response headers minus the two that legitimately differ between otherwise identical responses.
 *
 * The TEN-404 / FIX-PR1 uniformity checks assert that a forbidden resource's response is
 * indistinguishable from a missing one's. Each side comes from its own injected request, so:
 *
 * - `x-request-id` is per-request by design;
 * - `date` is stamped at second resolution, so two requests that straddle a second boundary differ.
 *
 * Neither header carries information about whether the resource exists, which is the property under
 * test. Comparing them makes the check fail at random — it did exactly that on PR #25, where the two
 * 404s were answered a second apart.
 *
 * Everything else (`content-type`, `content-length`, `cache-control`, …) stays compared strictly, and
 * callers still assert status and body separately. Do not add further exclusions without a reason of
 * the same kind: a header that varies with the resource's existence must keep failing the check.
 *
 * This lives in one place because it previously existed as four hand-copied helpers, and the `date`
 * fix reached only one of them.
 */
export function comparableHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const { 'x-request-id': _requestId, date: _date, ...rest } = headers;
  return rest;
}
