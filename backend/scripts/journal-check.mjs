/**
 * C2: pure journal checks for the db-migrate plan job. No I/O, so unit tests drive every failure.
 * The plan fails closed on any mismatch between the drizzle journal in the database and this checkout.
 * drizzle applies by created_at and silently skips a gap, so the applied set must be an exact prefix.
 */
const TAG = /^\d{4}_[a-z0-9_]+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PLAN_ROLE = 'vproject_plan';

/** Validates meta/_journal.json. A malformed entry is a failure, never skipped. */
export function readJournal(journal) {
  if (!journal || typeof journal !== 'object' || !Array.isArray(journal.entries)) {
    throw new Error('malformed journal: entries is not an array');
  }
  if (journal.entries.length === 0) throw new Error('malformed journal: no entries');
  const entries = journal.entries.map((entry, i) => {
    if (!entry || typeof entry !== 'object')
      throw new Error(`malformed journal entry ${i}: not an object`);
    if (entry.idx !== i)
      throw new Error(`malformed journal entry ${i}: idx is ${entry.idx}, expected ${i}`);
    if (typeof entry.tag !== 'string' || !TAG.test(entry.tag)) {
      throw new Error(`malformed journal entry ${i}: tag is not NNNN_name`);
    }
    if (!Number.isSafeInteger(entry.when) || entry.when <= 0) {
      throw new Error(
        `malformed journal entry ${i} (${entry.tag}): when is not a positive integer`,
      );
    }
    return { idx: i, tag: entry.tag, when: entry.when };
  });
  if (new Set(entries.map((e) => e.tag)).size !== entries.length) {
    throw new Error('malformed journal: duplicate tag');
  }
  return entries;
}

/**
 * Compares the database rows with the journal (entries carry a sha256 `hash` of their file). Returns the
 * pending entries. Throws on an unknown hash, a malformed or duplicate row, a created_at that does not match
 * the journal, or any gap: the applied set must be exactly entries[0..n-1].
 */
export function checkApplied(entries, rows) {
  const byHash = new Map(entries.map((e) => [e.hash, e]));
  const seen = new Set();
  const applied = new Set();
  for (const row of rows) {
    if (typeof row.hash !== 'string' || !SHA256.test(row.hash)) {
      throw new Error('malformed applied row: hash is not a sha256');
    }
    const entry = byHash.get(row.hash);
    if (!entry) {
      throw new Error(
        'unknown applied hash: no migration file in this checkout matches a recorded row',
      );
    }
    if (seen.has(entry.idx)) throw new Error(`duplicate applied row for ${entry.tag}`);
    seen.add(entry.idx);
    if (!/^\d+$/.test(String(row.created_at)) || Number(row.created_at) !== entry.when) {
      throw new Error(
        `applied row for ${entry.tag} has created_at ${row.created_at}, journal says ${entry.when}`,
      );
    }
    applied.add(entry.idx);
  }
  for (let i = 0; i < applied.size; i++) {
    if (!applied.has(i)) {
      throw new Error(
        `gap in applied migrations: ${entries[i].tag} is not applied, but later migrations are (drizzle would skip it)`,
      );
    }
  }
  return entries.slice(applied.size);
}

/** Production plans must connect as the read-only plan role, not as any other role that happens to pass. */
export function assertPlanRoleName(currentUser, nodeEnv) {
  if (nodeEnv === 'production' && currentUser !== PLAN_ROLE) {
    throw new Error(`production plan must connect as ${PLAN_ROLE} (connected as ${currentUser})`);
  }
}
