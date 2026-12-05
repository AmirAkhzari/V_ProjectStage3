/**
 * MR-1 GUC guard classifier — decision logic for `check-sql-guards.mjs`.
 *
 * `current_setting(name, true)` returns NULL when unset. `NULL = 'on'` is NULL and `IF NOT NULL`
 * does not raise, so such a guard fails OPEN. Only two forms yield a non-NULL boolean:
 *   COALESCE(current_setting(name, true), 'off') = 'on'
 *   current_setting(name, true) IS [NOT] DISTINCT FROM 'on'
 *
 * NULLIF is NOT safe (A-29-2): NULLIF(NULL,'off') is still NULL. Verified on PG16. Anything not
 * provably one of the two safe forms is UNSAFE — no "review" bucket silently passes.
 * Matching spans the whole file, so a decision keyword on a previous line is seen (L-29-1).
 */

/** Case-insensitive `true`: current_setting(x, TRUE) is the same call. */
const GUC_RE = /current_setting\(\s*'([^']+)'\s*,\s*true\s*\)/gi;
const COALESCE_BEFORE = /\bCOALESCE\(\s*$/i;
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
      category = 'safe:coalesce';
      safe = true;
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
