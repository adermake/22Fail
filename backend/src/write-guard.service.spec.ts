import { ALL_KEYS, WriteGuardService } from './write-guard.service';

describe('WriteGuardService', () => {
  const key = WriteGuardService.characterKey('belphos');

  it('lets a write through when nobody else touched that key since its base', () => {
    const g = new WriteGuardService();
    const base = g.record(key, 'inventory', 'gm');
    g.record(key, 'statuses', 'gm'); // different key
    expect(g.check(key, 'inventory', base, 'player')).toBe('ok');
  });

  it('refuses a whole-list write built before someone else changed the same key', () => {
    const g = new WriteGuardService();
    const base = g.stamp(key);
    g.record(key, 'statuses', 'gm'); // GM damage
    expect(g.check(key, 'statuses', base, 'player')).toBe('stale');
  });

  it("does not count the sender's own in-flight writes against it", () => {
    const g = new WriteGuardService();
    const base = g.stamp(key);
    g.record(key, 'battleParticipants', 'gm');
    g.record(key, 'battleParticipants', 'gm');
    expect(g.check(key, 'battleParticipants', base, 'gm')).toBe('ok');
  });

  it('a full save makes every older base stale', () => {
    const g = new WriteGuardService();
    const base = g.stamp(key);
    g.record(key, ALL_KEYS, 'rest');
    expect(g.check(key, 'anything', base, 'player')).toBe('stale');
  });

  it('passes unguarded writes (no base, or a base from before a server restart)', () => {
    const g = new WriteGuardService();
    g.record(key, 'statuses', 'gm');
    expect(g.check(key, 'statuses', undefined, 'p')).toBe('unguarded');
    expect(g.check(key, 'statuses', { epoch: 'old', rev: 0 }, 'p')).toBe('unguarded');
  });

  it('classifies patches', () => {
    expect(WriteGuardService.isStructural({ path: 'statuses', value: [] })).toBe(true);
    expect(WriteGuardService.isStructural({ path: 'statuses.0.statusCurrent', value: 3 })).toBe(false);
    expect(WriteGuardService.isStructural({ path: '/strokes/-', value: { id: 'x' } })).toBe(false);
    expect(WriteGuardService.topOf('/statuses/0/statusCurrent')).toBe('statuses');
  });
});
