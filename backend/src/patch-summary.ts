/**
 * Human-readable "what did this write change" summaries for the event journal.
 *
 * The 2026-11-29 session lost token positions and NPC health to whole-array overwrites, and the
 * old logs could not say who wrote what: they had no timestamps, no sender, and either nothing or
 * the entire multi-megabyte payload. A summary line such as
 *   tokens[Zoitan 1].currentHealth: 52 → 169
 * next to the sender's name is what makes such a revert attributable.
 *
 * Pure functions, no Nest — callers pass the document as it was BEFORE the write.
 */

const MAX_LINES = 40;
const SHORT_LEN = 120;

export interface ChangeSummary {
  /** One line per changed leaf, capped at MAX_LINES. */
  lines: string[];
  /** Elements changed in the first array level (a token move touches 1; a stale overwrite many). */
  changedElements: number;
  added: number;
  removed: number;
  truncated: boolean;
}

/** Normalise a patch path the same way every applyJsonPatch does: '/a/0' and 'a.0' are equal. */
export function pathKeys(rawPath: string): string[] {
  let p = (rawPath ?? '').trim();
  if (p.startsWith('/')) p = p.substring(1);
  return p.replace(/\//g, '.').split('.').filter((k) => k !== '');
}

/** The value a patch is about to replace; undefined for an append ('-') or a missing path. */
export function valueAtPath(root: unknown, rawPath: string): unknown {
  let cur: any = root;
  for (const key of pathKeys(rawPath)) {
    if (key === '-' || cur === null || typeof cur !== 'object') return undefined;
    cur = Array.isArray(cur) ? cur[parseInt(key, 10)] : cur[key];
  }
  return cur;
}

/** Rough payload size in characters, without serialising megabytes of base64 just to measure. */
export function approxSize(value: unknown, budget = 50_000_000): number {
  let total = 0;
  const stack: unknown[] = [value];
  while (stack.length && total < budget) {
    const v = stack.pop();
    if (typeof v === 'string') total += v.length + 2;
    else if (v === null || typeof v !== 'object') total += 6;
    else if (Array.isArray(v)) {
      total += 2;
      for (const x of v) stack.push(x);
    } else {
      total += 2;
      for (const k of Object.keys(v)) {
        total += k.length + 4;
        stack.push((v as Record<string, unknown>)[k]);
      }
    }
  }
  return total;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object' || a === null || b === null) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** Short printable form of a leaf: big strings (portraits, PNGs) collapse to their size. */
export function short(v: unknown): string {
  if (v === undefined) return '∅';
  if (typeof v === 'string') {
    if (v.startsWith('data:') || v.length > SHORT_LEN) return `<${v.length} chars>`;
    return JSON.stringify(v);
  }
  let s: string;
  try {
    s = JSON.stringify(v);
  } catch {
    return '<unserialisable>';
  }
  if (s === undefined) return String(v);
  if (s.length > SHORT_LEN) {
    return Array.isArray(v) ? `<array ${v.length}, ${s.length} chars>` : `<object ${s.length} chars>`;
  }
  return s;
}

/** A readable name for an array element: token/participant/status names, plus a token's tag. */
function elementLabel(el: unknown, fallback: string): string {
  if (!isPlainObject(el)) return fallback;
  const name =
    el['name'] ?? el['characterName'] ?? el['statusName'] ?? el['title'] ?? el['label'];
  const tag = el['tag'];
  if (typeof name === 'string' && name) return tag ? `${name} ${String(tag)}` : name;
  if (typeof el['id'] === 'string') return el['id'];
  return fallback;
}

/** Elements carry ids (tokens, participants, strokes)? Then match by id, otherwise by index. */
function keyOf(el: unknown, index: number): string {
  return isPlainObject(el) && typeof el['id'] === 'string' ? `id:${el['id']}` : `ix:${index}`;
}

/**
 * Diff `before` against `after`, descending `depth` levels into arrays/objects.
 * depth 2 on a token array yields `tokens[Name].field: old → new`.
 */
export function summarizeChange(
  before: unknown,
  after: unknown,
  label: string,
  depth = 2,
): ChangeSummary {
  const out: ChangeSummary = { lines: [], changedElements: 0, added: 0, removed: 0, truncated: false };
  let topArraySeen = false;

  const push = (line: string) => {
    if (out.lines.length < MAX_LINES) out.lines.push(line);
    else out.truncated = true;
  };

  const walk = (a: unknown, b: unknown, lbl: string, d: number) => {
    if (same(a, b)) return;

    if (d > 0 && Array.isArray(a) && Array.isArray(b)) {
      const isTop = !topArraySeen;
      topArraySeen = true;
      const aMap = new Map<string, { el: unknown; i: number }>();
      a.forEach((el, i) => aMap.set(keyOf(el, i), { el, i }));
      const seen = new Set<string>();
      b.forEach((el, i) => {
        const k = keyOf(el, i);
        seen.add(k);
        const prev = aMap.get(k);
        const name = elementLabel(el, String(i));
        if (!prev) {
          if (isTop) out.added++;
          push(`${lbl} + ${name}`);
          return;
        }
        if (same(prev.el, el)) return;
        if (isTop) out.changedElements++;
        walk(prev.el, el, `${lbl}[${name}]`, d - 1);
      });
      for (const [k, { el, i }] of aMap) {
        if (seen.has(k)) continue;
        if (isTop) out.removed++;
        push(`${lbl} - ${elementLabel(el, String(i))}`);
      }
      return;
    }

    if (d > 0 && isPlainObject(a) && isPlainObject(b)) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const k of keys) walk(a[k], b[k], lbl ? `${lbl}.${k}` : k, d - 1);
      return;
    }

    push(`${lbl}: ${short(a)} → ${short(b)}`);
  };

  walk(before, after, label, depth);
  return out;
}

/** Summary for a `{ path, value }` patch against the document it is about to be applied to. */
export function summarizePatch(
  root: unknown,
  patch: { path: string; value: unknown },
): ChangeSummary & { path: string } {
  const keys = pathKeys(patch.path);
  const label = keys.join('.');
  if (keys[keys.length - 1] === '-') {
    const s: ChangeSummary = {
      lines: [`${label} append ${short(patch.value)}`],
      changedElements: 0, added: 1, removed: 0, truncated: false,
    };
    return { ...s, path: label };
  }
  const before = valueAtPath(root, patch.path);
  return { ...summarizeChange(before, patch.value, label, 2), path: label };
}
