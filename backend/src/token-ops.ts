/**
 * Per-element changes for lobby map lists — the server half of
 * frontend/src/app/utils/token-ops.util.ts. `applyListOps` and `listKeyFor` must behave
 * identically on both sides.
 *
 * Lists used to travel whole on every change. An array built before someone else's change arrived
 * wrote that change back: tokens jumped, NPC health reset (it lives on the token), a Strg+Z or an
 * eraser stroke removed everyone else's fresh lines. An op names one element by key and carries only
 * the changed fields, so concurrent edits to different elements no longer overwrite each other.
 */
export interface TokenOp {
  /** The element's key: its `id`, or a coordinate key for lists without ids. */
  id: string;
  remove?: true;
  /** Add the element (`set` is the whole element). Without it an op never resurrects a removed one. */
  create?: true;
  set?: Record<string, unknown>;
  /** Fields to delete (JSON has no `undefined`). */
  unset?: string[];
}
export type ListOp = TokenOp;

/** Map lists that accept ops; anything else is refused. */
export const MAP_LIST_PATHS = new Set([
  'tokens', 'strokes', 'drawBitmaps', 'fogStrokes', 'textureStrokes',
  'textureTiles', 'images', 'layers', 'walls',
]);

type KeyFn = (el: any) => string;
const byId: KeyFn = (el) => el?.id;

export function listKeyFor(path: string): KeyFn {
  if (path === 'textureTiles') return (t) => `${t?.x},${t?.y},${t?.layerId ?? ''}`;
  if (path === 'walls') return (w) => `${w?.q},${w?.r}`;
  return byId;
}

export function applyListOps<T>(list: T[], ops: ListOp[], key: KeyFn = byId): T[] {
  const next = [...(list ?? [])];
  for (const op of ops ?? []) {
    if (!op || typeof op.id !== 'string') continue;
    const i = next.findIndex((el) => key(el) === op.id);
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

export function applyTokenOps<T extends { id: string }>(tokens: T[], ops: TokenOp[]): T[] {
  return applyListOps(tokens, ops, byId);
}
