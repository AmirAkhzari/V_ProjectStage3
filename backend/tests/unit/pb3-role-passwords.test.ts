import { describe, expect, it } from 'vitest';
import { generatePassword } from '../../scripts/pb3-role-passwords.mjs';

describe('PB-3 password generator (dry run only)', () => {
  it('returns 40 characters by default, all from the unquoted alphabet', () => {
    const pw = generatePassword();
    expect(pw).toHaveLength(40);
    expect(pw).toMatch(/^[A-Za-z0-9]+$/);
  });

  it('gives a different value on every call', () => {
    const seen = new Set(Array.from({ length: 50 }, () => generatePassword()));
    expect(seen.size).toBe(50);
  });

  it('honours an explicit length', () => {
    expect(generatePassword(12)).toHaveLength(12);
  });
});
