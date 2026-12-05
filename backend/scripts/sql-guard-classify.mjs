import { readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
/**
 * MR-1 GUC guard classifier — decision logic for `check-sql-guards.mjs`.
 *
 * `current_setting(name, true)` returns NULL when unset. `NULL = 'on'` is NULL and `IF NOT NULL`
 * does not raise, so such a guard fails OPEN. Anything not provably safe is UNSAFE — no "review"
 * bucket. Matching spans the whole file, so a decision keyword on a previous line is seen (L-29-1),
 * and `true` is case-insensitive.
 *
 * APPROVED PATTERNS
 *
 * 1. Boolean bypass guard (plpgsql). The default MUST differ from the compared literal:
 *      bypass boolean := COALESCE(current_setting(guc, true), 'off') = 'on';
 *      IF bypass THEN RETURN; END IF;   -- unset => 'off' = 'on' => false => checks run
 *    A default EQUAL to the compared value fails OPEN (L-29-R1 / MR1-9), as does IS NOT DISTINCT
 *    FROM with a matching default:
 *      COALESCE(current_setting(guc, true), 'on') = 'on'   -- unset => true => bypassed. REJECTED.
 *
 * 2. Null-safe comparison where NULL is an intended outcome:
 *      current_setting(guc, true) IS [NOT] DISTINCT FROM 'on'
 *    Never use IS NOT DISTINCT FROM to match a tenant id: it treats NULL = NULL as a match.
 *
 * 3. RLS row predicates compare a COLUMN to the GUC value, e.g. the frozen migrations'
 *      tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
 *    These fail CLOSED — an unset GUC yields NULL, matching no row, so access is denied. The lint
 *    still labels NULLIF unsafe because it cannot prove context; those 47 sites are byte-frozen and
 *    exempt. Do not copy the shape into new SQL: use pattern 1, and keep NULL out of tenant matching.
 *
 * 4. Bare SELECT-list value read (L-32-7) — the only COALESCE allowed WITHOUT a comparison, and only
 *    via sql-guard-allowlist.json (file + full normalized statement + setting + occurrence count):
 *      SELECT COALESCE(current_setting('vproject.allow_missing_roles', true), '') AS setting
 *    It decides nothing in SQL; the TS caller compares `=== 'on'`. Adding a comparison, a second copy,
 *    or moving it to another file all stop matching the allowlist.
 *
 * MR1-9 tightens pattern 1: a PLAIN literal default, compared with `=` or `IS NOT DISTINCT FROM` to
 * another PLAIN literal differing case-insensitively. E'...', casts, lower()/trim(), IN and reversed
 * comparisons are rejected.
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

/** MR1-9 exception table. JSON data, so the guard does not scan its own rules. */
export const VALUE_READ_ALLOWLIST = JSON.parse(
  readFileSync(new URL('./sql-guard-allowlist.json', import.meta.url), 'utf8'),
).valueReads;

/** Collapse whitespace so formatting cannot change what the allowlist pins. */
export const normalizeSql = (sql) => sql.replace(/\s+/g, ' ').trim();

/** Keywords that would turn a value read into a decision. */
const DECISION_CONTEXT = /\b(?:WHERE|CHECK|POLICY|CASE|WHEN|IF)\b/i;

/** Exact, non-overlapping occurrences of `needle` in `haystack`. */
const countOccurrences = (haystack, needle) => haystack.split(needle).length - 1;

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
 * MR1-12 / L-29-R3: an EXACT db/migrations/<name> match. A subfolder copy, an unpinned file, or
 * anything outside that directory is linted whatever its number.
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

/**
 * L-32-3: exported so scan targets and the isExemptMigration wiring can be tested on a temp tree
 * instead of only via the CLI's exit code. Recurses db/ (.sql) and src/ (.ts), plus scripts/ (.mjs).
 * @param {string} root backend directory
 * @param {{pinned: Record<string,string>, lintExemptThrough: number}} fixture
 */
export async function buildTargets(root, fixture) {
  const out = [];
  const walk = async (dir, prefix, ext) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const label = `${prefix}${e.name}`;
      if (e.isDirectory()) await walk(join(dir, e.name), `${label}/`, ext);
      else if (e.name.endsWith(ext))
        out.push({ path: join(dir, e.name), label, exempt: isExemptMigration(label, fixture) });
    }
  };
  for (const [dir, ext] of [
    ['db', '.sql'],
    ['src', '.ts'],
    ['scripts', '.mjs'],
  ]) {
    await walk(join(root, dir), `${dir}/`, ext);
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}
