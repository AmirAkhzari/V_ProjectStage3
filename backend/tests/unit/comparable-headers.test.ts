import { describe, expect, it } from 'vitest';
import { comparableHeaders } from '../helpers/comparableHeaders.js';

/**
 * The uniformity checks (TEN-404, FIX-PR1) compare a forbidden resource's response headers with a
 * missing resource's. These tests pin which headers the shared helper may ignore — and, just as
 * importantly, which it must not.
 */
describe('comparableHeaders', () => {
  it('treats two 404s answered a second apart as identical (PR #25 regression)', () => {
    // The exact shape CI reported: only `date` differed, and the assertion failed.
    const foreign = {
      connection: 'keep-alive',
      'content-length': '61',
      'content-type': 'application/json; charset=utf-8',
      date: 'Fri, 04 Dec 2026 22:13:11 GMT',
      'x-request-id': 'req-foreign',
    };
    const missing = {
      ...foreign,
      date: 'Fri, 04 Dec 2026 22:13:10 GMT',
      'x-request-id': 'req-missing',
    };
    expect(comparableHeaders(foreign)).toEqual(comparableHeaders(missing));
  });

  it('drops exactly the per-request id and the per-response date', () => {
    const headers = {
      'x-request-id': 'req-1',
      date: 'Fri, 04 Dec 2026 22:13:10 GMT',
      'content-type': 'application/json; charset=utf-8',
    };
    expect(comparableHeaders(headers)).toEqual({
      'content-type': 'application/json; charset=utf-8',
    });
  });

  it('still fails when a header that describes the response differs', () => {
    // Guards against "fix the flake" turning into "ignore everything": a body-length or cache-policy
    // difference between the two 404s is a real uniformity bug and must not be masked.
    const a = {
      'content-length': '61',
      'cache-control': 'no-store',
      date: 'x',
      'x-request-id': '1',
    };
    const longer = { ...a, 'content-length': '62' };
    const cached = { ...a, 'cache-control': 'public, max-age=60' };
    expect(comparableHeaders(a)).not.toEqual(comparableHeaders(longer));
    expect(comparableHeaders(a)).not.toEqual(comparableHeaders(cached));
  });

  it('matches whole header names, not substrings', () => {
    const headers = {
      'last-modified': 'Fri, 04 Dec 2026 22:00:00 GMT',
      'x-delivery-date': '2026-12-04',
      'x-request-id-parent': 'upstream-1',
    };
    expect(comparableHeaders(headers)).toEqual(headers);
  });

  it('does not mutate the caller’s headers', () => {
    const headers = { date: 'x', 'x-request-id': '1', 'content-type': 'application/json' };
    const snapshot = { ...headers };
    comparableHeaders(headers);
    expect(headers).toEqual(snapshot);
  });

  it('copes with responses that carry neither volatile header', () => {
    expect(comparableHeaders({})).toEqual({});
    expect(comparableHeaders({ 'content-length': '0' })).toEqual({ 'content-length': '0' });
  });
});
