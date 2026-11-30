import { describe, expect, it } from 'vitest';
import { applyListOps, applyTokenOps, diffList, diffTokens, listKeyFor } from './token-ops.util';

type T = { id: string; name?: string; position?: { q: number; r: number }; currentHealth?: number; tag?: string };

const a: T = { id: 'a', name: 'Zoitan', position: { q: 0, r: 0 }, currentHealth: 169 };
const b: T = { id: 'b', name: 'Belphos', position: { q: 1, r: 1 } };

describe('token ops', () => {
  it('a move sends only the moved token and only its position', () => {
    const next = [{ ...a, position: { q: 2, r: 0 } }, b];
    expect(diffTokens([a, b], next)).toEqual([{ id: 'a', set: { position: { q: 2, r: 0 } } }]);
  });

  it('concurrent edits to different tokens both survive (the old whole-array race)', () => {
    // Player moves b while the GM, not having seen that move yet, damages a.
    const playerOps = diffTokens([a, b], [a, { ...b, position: { q: 5, r: 5 } }]);
    const gmOps = diffTokens([a, b], [{ ...a, currentHealth: 52 }, b]);
    const server = applyTokenOps(applyTokenOps([a, b], playerOps), gmOps);
    expect(server.find(t => t.id === 'a')?.currentHealth).toBe(52);
    expect(server.find(t => t.id === 'b')?.position).toEqual({ q: 5, r: 5 });
  });

  it('concurrent edits to different fields of one token both survive', () => {
    const move = diffTokens([a], [{ ...a, position: { q: 3, r: 3 } }]);
    const hit = diffTokens([a], [{ ...a, currentHealth: 100 }]);
    const [t] = applyTokenOps(applyTokenOps([a], move), hit);
    expect(t.position).toEqual({ q: 3, r: 3 });
    expect(t.currentHealth).toBe(100);
  });

  it('adds, removes and unsets', () => {
    const c: T = { id: 'c', name: 'Goblin' };
    const ops = diffTokens([a, b], [{ ...a, currentHealth: undefined }, c]);
    expect(ops).toContainEqual({ id: 'a', unset: ['currentHealth'] });
    expect(ops).toContainEqual({ id: 'c', create: true, set: c });
    expect(ops).toContainEqual({ id: 'b', remove: true });
    const result = applyTokenOps([a, b], ops);
    expect(result.map(t => t.id)).toEqual(['a', 'c']);
    expect('currentHealth' in result[0]).toBe(false);
  });

  it('an update for a token someone else removed does not resurrect it', () => {
    expect(applyTokenOps([b], [{ id: 'a', set: { position: { q: 9, r: 9 } } }])).toEqual([b]);
  });

  it('is idempotent, so a re-applied echo changes nothing', () => {
    const ops = diffTokens([a, b], [{ ...a, position: { q: 4, r: 4 } }, b]);
    const once = applyTokenOps([a, b], ops);
    expect(applyTokenOps(once, ops)).toEqual(once);
  });

  it('no change, no ops', () => {
    expect(diffTokens([a, b], [a, { ...b }])).toEqual([]);
  });
});

describe('list ops (strokes, tiles, walls)', () => {
  type S = { id: string; author: string };
  const mine: S = { id: 's1', author: 'me' };
  const theirs: S = { id: 's2', author: 'them' };

  it('undo of my stroke never removes a stroke someone else drew meanwhile', () => {
    // I draw s1; the undo step stores the inverse of exactly that change.
    const before: S[] = [];
    const afterMine = [mine];
    const inverse = diffList(afterMine, before);
    // Someone else's stroke arrives before I press Strg+Z.
    const current = applyListOps(afterMine, diffList(afterMine, [mine, theirs]));
    const undone = applyListOps(current, inverse);
    expect(undone).toEqual([theirs]);
  });

  it('erasing one stroke from a stale view does not drop a newer one', () => {
    // The eraser diffs against the store's current list, so only s1 is removed.
    const ops = diffList([mine, theirs], [theirs]);
    expect(ops).toEqual([{ id: 's1', remove: true }]);
    const server = applyListOps([mine, theirs, { id: 's3', author: 'late' }], ops);
    expect(server.map(s => s.id)).toEqual(['s2', 's3']);
  });

  it('texture tiles and walls are keyed by coordinates', () => {
    const tileKey = listKeyFor('textureTiles');
    const t1 = { x: 1, y: 2, imageId: 'a', layerId: 'L' };
    const ops = diffList([t1], [{ ...t1, imageId: 'b' }], tileKey);
    expect(ops).toEqual([{ id: '1,2,L', set: { imageId: 'b' } }]);
    expect(applyListOps([t1], ops, tileKey)).toEqual([{ ...t1, imageId: 'b' }]);

    const wallKey = listKeyFor('walls');
    const w = { q: 3, r: -1 };
    expect(applyListOps([w], diffList([w], [], wallKey), wallKey)).toEqual([]);
    expect(applyListOps([], diffList([], [w], wallKey), wallKey)).toEqual([w]);
  });
});
