import { Injectable } from '@nestjs/common';
import { pathKeys } from './patch-summary';

/**
 * Stale-write guard: rejects a whole-structure write that was built on an outdated copy.
 *
 * Every synced document (lobby map, world, character) gets a revision counter that every write
 * bumps, remembering which top-level key it touched and which socket sent it. A client sends the
 * revision it has seen (`baseRev`) with each write that REPLACES a list or object. If another
 * socket wrote the same top-level key after that revision, the write was built without that
 * change and would silently undo it — it is refused, and the sender gets the server's current
 * value for that key back (event `writeRejected`).
 *
 * Field-level writes (`statuses.0.statusCurrent = 12`), appends and list ops say exactly what they
 * change and are never refused; they only bump the revision.
 *
 * In memory only. `epoch` changes with every server start, and a base from another epoch (or none
 * at all — an older bundle) is let through and journaled as unguarded: after a restart every
 * client reconnects and reloads, which brings a fresh revision.
 */
export interface RevStamp {
  epoch: string;
  rev: number;
}

interface DocState {
  rev: number;
  recent: { rev: number; top: string; sid: string }[];
}

const HISTORY = 2000;
/** A full-document save touches everything. */
export const ALL_KEYS = '*';

export type GuardVerdict = 'ok' | 'stale' | 'unguarded';

@Injectable()
export class WriteGuardService {
  readonly epoch = Date.now().toString(36);
  private docs = new Map<string, DocState>();

  static mapKey(world: string, mapId: string): string {
    return `map:${world}/${mapId}`;
  }
  static worldKey(world: string): string {
    return `world:${world}`;
  }
  static characterKey(id: string): string {
    return `char:${id}`;
  }

  /** The top-level key a patch path writes into. */
  static topOf(path: string): string {
    return pathKeys(path)[0] ?? '';
  }

  /** Whether a patch replaces a whole list/object — the kind that can carry stale data. */
  static isStructural(patch: { path: string; value: unknown }): boolean {
    const keys = pathKeys(patch.path);
    if (keys[keys.length - 1] === '-') return false;
    return patch.value !== null && typeof patch.value === 'object';
  }

  stamp(key: string): RevStamp {
    return { epoch: this.epoch, rev: this.docs.get(key)?.rev ?? 0 };
  }

  check(key: string, top: string, base: RevStamp | undefined, sid: string): GuardVerdict {
    if (!base || base.epoch !== this.epoch || typeof base.rev !== 'number') return 'unguarded';
    const doc = this.docs.get(key);
    if (!doc || base.rev >= doc.rev) return 'ok';
    // History no longer reaches back to the base: far too old to trust.
    if (doc.recent.length && doc.recent[0].rev > base.rev + 1) return 'stale';
    for (const w of doc.recent) {
      if (w.rev <= base.rev || w.sid === sid) continue;
      if (w.top === top || w.top === ALL_KEYS || top === ALL_KEYS) return 'stale';
    }
    return 'ok';
  }

  /** Record a write that happened; returns the new revision. */
  record(key: string, top: string, sid: string): RevStamp {
    let doc = this.docs.get(key);
    if (!doc) {
      doc = { rev: 0, recent: [] };
      this.docs.set(key, doc);
    }
    doc.rev++;
    doc.recent.push({ rev: doc.rev, top, sid });
    if (doc.recent.length > HISTORY) doc.recent.splice(0, doc.recent.length - HISTORY);
    return { epoch: this.epoch, rev: doc.rev };
  }
}
