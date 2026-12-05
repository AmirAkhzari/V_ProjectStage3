import { readFileSync } from 'node:fs';
/**
 * MR-1 GUC guard classifier — decision logic for `check-sql-guards.mjs`.
 *
 * `current_setting(name, true)` returns NULL when unset. `NULL = 'on'` is NULL and `IF NOT NULL`
 * does not raise, so such a guard fails OPEN. Anything not provably safe is UNSAFE — there is no
 * "review" bucket. Matching spans the whole file, so a decision keyword on a previous line is
 * seen (L-29-1), and `true` is case-insensitive.
 *
 * APPROVED PATTERNS
 *
 * 1. Boolean bypass guard (plpgsql). The default MUST differ from the compared literal:
 *      bypass boolean := COALESCE(current_setting(guc, true), 'off') = 'on';
 *      IF bypass THEN RETURN; END IF;   -- unset => 'off' = 'on' => false => checks run
 *    A default EQUAL to the compared value fails OPEN (L-29-R1 / MR1-9):
 *      COALESCE(current_setting(guc, true), 'on') = 'on'   -- unset => true => bypassed. REJECTED.
 *    Verified on PG16. `IS NOT DISTINCT FROM` with a matching default is the same defect.
 *
 * 2. Null-safe comparison where NULL is an intended outcome:
 *      current_setting(guc, true) IS [NOT] DISTINCT FROM 'on'
 *    Never use IS NOT DISTINCT FROM to match a tenant id: it treats NULL = NULL as a match.
 *
 * 3. RLS row predicates compare a COLUMN to the GUC value, e.g. the frozen migrations'
 *      tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
 *    These fail CLOSED — an unset GUC yields NULL, which matches no row, so access is denied.
 *    The lint still labels NULLIF unsafe because it cannot prove the surrounding context; those
 *    47 sites live only in the byte-frozen migrations and are exempt. Do not copy the shape into
 *    new SQL: for a boolean decision use pattern 1, and keep NULL out of tenant matching.
 *
 * 4. Bare SELECT-list value read (L-32-7). The only COALESCE form allowed WITHOUT a comparison, and
 *    only via the anchored allowlist in sql-guard-allowlist.json (file + full normalized statement +
 *    setting name + occurrence count):
 *      SELECT COALESCE(current_setting('vproject.allow_missing_roles', true), '') AS setting
 *    It decides nothing in SQL; the TypeScript caller compares strictly `=== 'on'`. The '' default
 *    differs from 'on', so it can never satisfy a comparison if one is later added — and adding a
 *    comparison, a second copy, or moving it to another file all stop matching the allowlist.
 *
 * MR1-9 tightens pattern 1: the default must be a PLAIN literal, compared directly with `=` or
 * `IS NOT DISTINCT FROM` to another PLAIN literal that differs case-insensitively. E'...', casts,
 * lower()/trim() wrappers, IN lists and reversed comparisons are all rejected.
 *
 * NULLIF is never a fix for a boolean guard (A-29-2): NULLIF(NULL, 'off') is still NULL.
 */

/** Case-insensitive `true`: current_setting(x, TRUE) is the same call. */
const GUC_RE = /current_setting\(\s*'([^']+)'\s*,\s*true\s*\)/gi;
const COALESCE_BEFORE = /\bCOALESCE\(\s*$/i;
/** MR1-9: the default must be a PLAIN literal; `E'on'`, `'on'::text` and expressions do not match. */
const COALESCE_TAIL = /^\s*,\s*'([^']*)'\s*\)([\s\S]*)$/i;
/** Only `=` or `IS NOT DISTINCT FROM` followed by a plain literal. No IN, no <>, no cast. */
const COMPARED_LITERAL = /^\s*(?:=|IS\s+NOT\s+DISTINCT\s+FROM)\s*'([^']*)'\s*(?:;|$|\n)/i;
/** `'on' = COALESCE(x, ...)` — the comparison is on the left, so the tail rule cannot see it. */
const REVERSED_COMPARE = /'\s*(?:=|IS\s+NOT\s+DISTINCT\s+FROM)\s*COALESCE\(\s*$/i;

/**
 * MR1-9 exception, anchored by file path, full normalized statement, setting name and occurrence
 * count: a second copy, a copy elsewhere, or an added comparison all fail. JSON data, so the guard
 * does not scan its own rule table.
 */
export const VALUE_READ_ALLOWLIST = JSON.parse(
  readFileSync(new URL('./sql-guard-allowlist.json', import.meta.url), 'utf8'),
).valueReads;

/** Collapse whitespace so formatting cannot change what the allowlist pins. */
export const normalizeSql = (sql) => sql.replace(/\s+/g, ' ').trim();

/** Keywords that would turn a value read into a decision. */
const DECISION_CONTEXT = /\b(?:WHERE|CHECK|POLICY|CASE|WHEN|IF)\b/i;

/** Exact, non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack, needle) {
  let n = 0;
  for (
    let i = haystack.indexOf(needle);
    i !== -1;
    i = haystack.indexOf(needle, i + needle.length)
  ) {
    n += 1;
  }
  return n;
}

/** Enclosing statement at `index`: a TS template literal, else the `;`-delimited SQL. */
function enclosingSql(text, index) {
  let best = null;
  for (const q of ['`', '"', "'"]) {
    const open = text.lastIndexOf(q, index);
    const close = text.indexOf(q, index);
    if (open !== -1 && close > open && (best === null || open > best.open)) best = { open, close };
  }
  if (best) return text.slice(best.open + 1, best.close);
  const start = text.lastIndexOf(';', index) + 1;
  const end = text.indexOf(';', index);
  return text.slice(start, end === -1 ? text.length : end);
}
const NULLIF_BEFORE = /\bNULLIF\(\s*$/i;
const SAFE_AFTER = /^\s*IS\s+(?:NOT\s+)?DISTINCT\s+FROM\b/i;
const BOOL_CAST_AFTER = /^\s*::\s*(?:bool|boolean)\b/i;
const BOOL_ASSIGN_BEFORE = /\bboolean\s*:=\s*$/i;
const DECISION_AFTER = /^\s*(?:=|<>|!=|<|>|(?:NOT\s+)?IN\s*\()/i;
const DECISION_BEFORE = /\b(?:IF|ELSIF|NOT|AND|OR|WHERE|WHEN|CASE)\s*$/i;

/**
 * MR1-12 / L-29-R3: exemption is an EXACT db/migrations/<name> match — a subfolder copy, an unpinned
 * file, or anything outside that directory is linted whatever its number.
 * @param {string} label repo-relative path
 * @param {{ pinned: Record<string, string>, lintExemptThrough: number }} fixture
 */
export function isExemptMigration(label, fixture) {
  const match = /^db\/migrations\/([^/]+)$/.exec(label);
  if (!match) return false;
  const name = match[1];
  return (
    Object.hasOwn(fixture.pinned, name) && Number(name.slice(0, 4)) <= fixture.lintExemptThrough
  );
}

/** Blank comments, preserving offsets and line numbers, so a quoted example is not a finding. */
export function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/--[^"\n]*$/gm, (m) => ' '.repeat(m.length))
    .replace(/(^|[^:\w])\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
}

/**
 * Classify every nullable GUC read. Context comes from the whole stripped file so multi-line
 * expressions keep theirs; the reported line is the read's own.
 * @param {string} text
 * @param {string} [file] repo-relative label, used only for the value-read allowlist
 * @returns {{ line: number, guc: string, category: string, safe: boolean }[]}
 */
export function classify(text, file = '') {
  const stripped = stripComments(text);
  const found = [];
  for (const match of stripped.matchAll(GUC_RE)) {
    const before = stripped.slice(0, match.index);
    const after = stripped.slice(match.index + match[0].length);
    const line = before.split('\n').length;
    let category;
    let safe = false;
    if (COALESCE_BEFORE.test(before)) {
      // MR1-9: safe ONLY when the default is a plain literal, directly compared with = or
      // IS NOT DISTINCT FROM to another plain literal, and the two differ case-insensitively.
      const tail = COALESCE_TAIL.exec(after);
      const compared = tail ? COMPARED_LITERAL.exec(tail[2]) : null;
      if (tail && compared) {
        if (compared[1].toLowerCase() === tail[1].toLowerCase()) {
          category = 'UNSAFE:coalesce-default-matches';
        } else {
          category = 'safe:coalesce';
          safe = true;
        }
      } else if (REVERSED_COMPARE.test(before)) {
        category = 'UNSAFE:coalesce-reversed';
      } else {
        const statement = normalizeSql(enclosingSql(stripped, match.index));
        const allowed = VALUE_READ_ALLOWLIST.some(
          (e) =>
            e.file === file &&
            e.statement === statement &&
            e.statement.includes(e.setting) &&
            !DECISION_CONTEXT.test(statement) &&
            countOccurrences(normalizeSql(stripped), e.statement) === e.count,
        );
        if (allowed) {
          category = 'safe:allowlisted-value-read';
          safe = true;
        } else {
          category = 'UNSAFE:coalesce-form';
        }
      }
    } else if (SAFE_AFTER.test(after)) {
      category = 'safe:is-distinct-from';
      safe = true;
    } else if (NULLIF_BEFORE.test(before)) {
      category = 'UNSAFE:nullif';
    } else if (BOOL_ASSIGN_BEFORE.test(before)) {
      category = 'UNSAFE:boolean-assign';
    } else if (BOOL_CAST_AFTER.test(after)) {
      category = 'UNSAFE:bool-cast';
    } else if (DECISION_AFTER.test(after) || DECISION_BEFORE.test(before)) {
      category = 'UNSAFE:bare-comparison';
    } else {
      category = 'UNSAFE:unclassified';
    }
    found.push({ line, guc: match[1], category, safe });
  }
  return found;
}
