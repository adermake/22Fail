/**
 * Client half of the server's stale-write guard (backend/src/write-guard.service.ts).
 *
 * Every synced document has a revision. A client remembers the newest one it has seen (from the
 * load's `__rev` and every broadcast's `rev`) and sends it as `baseRev` with each write that
 * REPLACES a list or object. If someone else wrote that key in between, the server refuses the
 * write and answers `writeRejected` with its current value, which the client adopts — so a stale
 * copy can no longer overwrite newer data. Field writes, appends and list ops are never refused.
 */
import { JsonPatch } from '../model/json-patch.model';

export interface RevStamp {
  epoch: string;
  rev: number;
}

export interface WriteRejection {
  doc: 'map' | 'world' | 'character';
  /** Top-level key the refused write targeted. */
  path: string;
  /** The server's current value of that key. */
  value: unknown;
  rev: RevStamp;
  mapId?: string;
  world?: string;
  characterId?: string;
  opId?: string;
}

/** German notice shown when a write was refused. */
export const STALE_WRITE_MESSAGE =
  'Änderung nicht übernommen — jemand anderes hat das gerade geändert. Der aktuelle Stand ist geladen, bitte erneut versuchen.';

/** Same rule as the server: a replaced list/object can carry stale data, a field or append cannot. */
export function isStructuralPatch(patch: JsonPatch): boolean {
  const keys = patch.path.replace(/^\//, '').split(/[./]/);
  if (keys[keys.length - 1] === '-') return false;
  return patch.value !== null && typeof patch.value === 'object';
}

/** Top-level key of a patch path. */
export function topKey(path: string): string {
  return path.replace(/^\//, '').split(/[./]/)[0] ?? '';
}

/** The newer of two stamps; a stamp from a different server start replaces the old one. */
export function newerRev(current: RevStamp | null | undefined, incoming: RevStamp | null | undefined): RevStamp | null {
  if (!incoming || typeof incoming.rev !== 'number') return current ?? null;
  if (!current || current.epoch !== incoming.epoch) return incoming;
  return incoming.rev > current.rev ? incoming : current;
}
