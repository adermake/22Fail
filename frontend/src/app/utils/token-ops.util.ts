/**
 * Per-element changes for the lists on a lobby map (tokens, strokes, bitmaps, fog, images, layers,
 * texture tiles, walls) — the client half of backend/src/token-ops.ts. `applyListOps` and
 * `listKeyFor` must behave identically on both sides.
 *
 * These lists used to travel whole. With several people at once, an array built before someone
 * else's change arrived wrote that change back: tokens "teleported", NPC health reset (it lives on
 * the token), and a Strg+Z or an eraser stroke took everyone else's fresh lines with it ("my
 * drawing vanished after a second"). An op names one element by key and carries only what changed,
 * so edits to different elements — or different fields of one element — cannot overwrite each other.
 */
export interface TokenOp {
  /** The element's key: its `id`, or a coordinate key for lists without ids (see `listKeyFor`). */
  id: string;
  /** Remove this element. */
  remove?: true;
  /** Add the element; `set` is the whole element. Without it an op never resurrects a removed one. */
  create?: true;
  /** Fields to overwrite. */
  set?: Record<string, unknown>;
  /** Fields to delete (JSON has no `undefined`). */
  unset?: string[];
}
export type ListOp = TokenOp;

/** Map lists that are written as ops. */
export const MAP_LIST_PATHS = [
  'tokens', 'strokes', 'drawBitmaps', 'fogStrokes', 'textureStrokes',
  'textureTiles', 'images', 'layers', 'walls',
] as const;
export type MapListPath = (typeof MAP_LIST_PATHS)[number];

type KeyFn = (el: any) => string;
const byId: KeyFn = el => el?.id;

/** How elements of a map list are identified. Texture tiles and walls have no id. */
export function listKeyFor(path: string): KeyFn {
  if (path === 'textureTiles') return t => `${t?.x},${t?.y},${t?.layerId ?? ''}`;
  if (path === 'walls') return w => `${w?.q},${w?.r}`;
  return byId;
}

export function applyListOps<T>(list: T[], ops: ListOp[], key: KeyFn = byId): T[] {
  const next = [...(list ?? [])];
  for (const op of ops ?? []) {
    if (!op || typeof op.id !== 'string') continue;
    const i = next.findIndex(el => key(el) === op.id);
    if (op.remove) {
      if (i >= 0) next.splice(i, 1);
      continue;
    }
    if (i >= 0) {
      const merged: Record<string, unknown> = { ...(next[i] as object), ...(op.set ?? {}) };
      for (const k of op.unset ?? []) delete merged[k];
      next[i] = merged as T;
    } else if (op.create && op.set) {
      next.push({ ...op.set } as T);
    }
  }
  return next;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The ops that turn `prev` into `next`. Unchanged fields keep their reference in the store's
 * operations (`{ ...t, position }`), so the comparison is cheap and big fields such as embedded
 * portraits or bitmap data are never re-sent.
 */
export function diffList<T>(prev: T[], next: T[], key: KeyFn = byId): ListOp[] {
  const ops: ListOp[] = [];
  const before = new Map((prev ?? []).map(el => [key(el), el]));
  const kept = new Set<string>();

  for (const el of next ?? []) {
    const k = key(el);
    kept.add(k);
    const old = before.get(k);
    if (old === undefined) {
      ops.push({ id: k, create: true, set: { ...(el as object) } as Record<string, unknown> });
      continue;
    }
    if (old === el) continue;
    const a = old as unknown as Record<string, unknown>;
    const b = el as unknown as Record<string, unknown>;
    const set: Record<string, unknown> = {};
    const unset: string[] = [];
    for (const f of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (f === 'id') continue;
      if (b[f] === undefined) {
        if (a[f] !== undefined) unset.push(f);
      } else if (!sameValue(a[f], b[f])) {
        set[f] = b[f];
      }
    }
    if (Object.keys(set).length || unset.length) {
      ops.push({ id: k, ...(Object.keys(set).length ? { set } : {}), ...(unset.length ? { unset } : {}) });
    }
  }
  for (const el of prev ?? []) {
    const k = key(el);
    if (!kept.has(k)) ops.push({ id: k, remove: true });
  }
  return ops;
}

export function applyTokenOps<T extends { id: string }>(tokens: T[], ops: TokenOp[]): T[] {
  return applyListOps(tokens, ops, byId);
}

export function diffTokens<T extends { id: string }>(prev: T[], next: T[]): TokenOp[] {
  return diffList(prev, next, byId);
}
