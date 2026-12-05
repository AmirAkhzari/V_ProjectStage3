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
 * NULLIF is never a fix for a boolean guard (A-29-2): NULLIF(NULL, 'off') is still NULL.
 */

/** Case-insensitive `true`: current_setting(x, TRUE) is the same call. */
const GUC_RE = /current_setting\(\s*'([^']+)'\s*,\s*true\s*\)/gi;
const COALESCE_BEFORE = /\bCOALESCE\(\s*$/i;
/** Captures the COALESCE default and whatever follows the closing paren. */
const COALESCE_TAIL = /^\s*,\s*'([^']*)'\s*\)([\s\S]*)$/i;
/** A literal comparison against the coalesced value. */
const COMPARED_LITERAL = /^\s*(?:=|<>|!=|IS\s+(?:NOT\s+)?DISTINCT\s+FROM)\s*'([^']*)'/i;
const NULLIF_BEFORE = /\bNULLIF\(\s*$/i;
const SAFE_AFTER = /^\s*IS\s+(?:NOT\s+)?DISTINCT\s+FROM\b/i;
const BOOL_CAST_AFTER = /^\s*::\s*(?:bool|boolean)\b/i;
const BOOL_ASSIGN_BEFORE = /\bboolean\s*:=\s*$/i;
const DECISION_AFTER = /^\s*(?:=|<>|!=|<|>|(?:NOT\s+)?IN\s*\()/i;
const DECISION_BEFORE = /\b(?:IF|ELSIF|NOT|AND|OR|WHERE|WHEN|CASE)\s*$/i;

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
 * @returns {{ line: number, guc: string, category: string, safe: boolean }[]}
 */
export function classify(text) {
  const stripped = stripComments(text);
  const found = [];
  for (const match of stripped.matchAll(GUC_RE)) {
    const before = stripped.slice(0, match.index);
    const after = stripped.slice(match.index + match[0].length);
    const line = before.split('\n').length;
    let category;
    let safe = false;
    if (COALESCE_BEFORE.test(before)) {
      // L-29-R1 / MR1-9: COALESCE only fails closed if the default differs from the compared
      // value. COALESCE(x,'on')='on' is true when unset, which bypasses the guard.
      const tail = COALESCE_TAIL.exec(after);
      const compared = tail ? COMPARED_LITERAL.exec(tail[2]) : null;
      if (tail && compared && compared[1] === tail[1]) {
        category = 'UNSAFE:coalesce-default-matches';
      } else {
        category = 'safe:coalesce';
        safe = true;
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
