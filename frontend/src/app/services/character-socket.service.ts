import { Injectable, inject, signal } from '@angular/core';
import { NotificationService } from './notification.service';
import { Subject } from 'rxjs';
import { io, Socket } from 'socket.io-client';
import { identityAuth } from './identity';
import { JsonPatch } from '../model/json-patch.model';
import { applyJsonPatchTo } from '../utils/json-patch.util';
import type { SocketState } from './lobby-socket.service';
import {
  RevStamp, STALE_WRITE_MESSAGE, WriteRejection, isStructuralPatch, newerRev, topKey,
} from './write-guard';

export interface CharacterPatchEvent {
  characterId: string;
  patch: JsonPatch;
}

/**
 * Every character write in the app — sheet, lobby panel, token actions, GM view, turn upkeep —
 * goes out through `sendPatch` here, which makes it the one place to keep two guarantees:
 *
 * 1. Leben/Mana/Ausdauer go out as single fields. Many callers write the whole `statuses` array
 *    from their own copy; sent as-is, that put back any value someone else had changed in the
 *    meantime (GM damage undone by a spell cast on the sheet a moment later). The array is
 *    compared against the last server-confirmed copy and only the changed fields are sent.
 * 2. Every other replaced list/object carries the revision its copy reflects; the server refuses
 *    it when someone else changed that key since, and the refusal comes back through `patches$`
 *    as the server's value, so every view adopts it.
 */
@Injectable({ providedIn: 'root' })
export class CharacterSocketService {
  private socket?: Socket;
  private notifications = inject(NotificationService);
  private patchSubject = new Subject<CharacterPatchEvent>();
  private localUpdateSubject = new Subject<void>();
  private reconnectedSubject = new Subject<void>();
  private rejectedSubject = new Subject<WriteRejection>();
  /**
   * Every character room this client asked for. Socket.IO forgets room membership when the
   * connection drops, so without re-joining on reconnect the page silently stopped receiving
   * patches (sheet ↔ lobby drifted apart after any network blip, sleep or server restart).
   */
  private joinedRooms = new Set<string>();
  private hasConnectedOnce = false;

  /** Newest revision seen per character. */
  private revs = new Map<string, RevStamp>();
  /** Last server-confirmed `statuses` per character (deep copy). */
  private knownStatuses = new Map<string, unknown[]>();

  patches$ = this.patchSubject.asObservable();
  /** Fires immediately when the local UI mutates character data (before server echo). */
  localUpdate$ = this.localUpdateSubject.asObservable();
  /** Fires after a RE-connect (not the first connect): patches may have been missed, reload state. */
  reconnected$ = this.reconnectedSubject.asObservable();
  /** The server refused one of our writes as stale (already applied to `patches$`). */
  rejected$ = this.rejectedSubject.asObservable();
  /** For the "Verbindung unterbrochen" overlay. */
  readonly state = signal<SocketState>('idle');

  notifyLocalUpdate(): void { this.localUpdateSubject.next(); }

  connect() {
    if (this.socket) return;
    this.socket = io(window.location.origin, {
      path: '/socket.io',
      auth: { ...(identityAuth() ?? {}), client: 'character', page: window.location.pathname },
      transports: ['websocket'],
    });

    this.socket.on('connect', () => {
      this.state.set('connected');
      for (const id of this.joinedRooms) this.socket?.emit('joinCharacter', id);
      if (this.hasConnectedOnce) {
        // For the server's event journal: this tab re-reads its sheets now.
        this.socket?.emit('clientLog', { event: 'reconnected', rooms: this.joinedRooms.size });
        this.reconnectedSubject.next();
      }
      this.hasConnectedOnce = true;
    });

    this.socket.on('disconnect', (reason) => {
      if (reason !== 'io client disconnect') this.state.set('down');
      if (reason === 'io server disconnect') this.socket?.connect();
    });

    this.socket.on('characterPatched', (data: CharacterPatchEvent & { rev?: RevStamp }) => {
      this.noteRev(data.characterId, data.rev);
      this.trackStatuses(data.characterId, data.patch);
      this.patchSubject.next(data);
    });

    this.socket.on('writeRejected', (r: WriteRejection) => {
      if (r.doc !== 'character' || !r.characterId) return;
      console.warn('[CharacterSocket] Write refused as stale:', r.characterId, r.path);
      this.noteRev(r.characterId, r.rev);
      const patch = { path: r.path, value: r.value };
      this.trackStatuses(r.characterId, patch);
      // Every view of this character takes the server's value, like any incoming patch.
      this.patchSubject.next({ characterId: r.characterId, patch });
      this.rejectedSubject.next(r);
      this.notifications.warning(STALE_WRITE_MESSAGE, 6000);
      this.socket?.emit('clientLog', { event: 'writeRejected', doc: 'character', characterId: r.characterId, path: r.path });
    });
  }

  joinCharacter(characterId: string) {
    this.joinedRooms.add(characterId);
    this.socket?.emit('joinCharacter', characterId);
  }

  /** A freshly loaded (or just fully saved) sheet: its revision and `statuses` are confirmed. */
  noteLoaded(characterId: string, sheet: { __rev?: RevStamp; statuses?: unknown[] }): void {
    this.noteRev(characterId, sheet?.__rev);
    if (Array.isArray(sheet?.statuses)) {
      this.knownStatuses.set(characterId, structuredClone(sheet.statuses));
    }
  }

  sendPatch(characterId: string, patch: JsonPatch) {
    for (const p of this.narrowStatuses(characterId, patch)) {
      const baseRev = isStructuralPatch(p) ? this.revs.get(characterId) : undefined;
      this.trackStatuses(characterId, p);
      // The ack carries our write's revision (we get no echo of our own patches).
      this.socket?.emit('patchCharacter', { characterId, patch: p, baseRev },
        (ack?: { rev?: RevStamp }) => this.noteRev(characterId, ack?.rev));
    }
  }

  private noteRev(characterId: string, rev: RevStamp | undefined): void {
    const next = newerRev(this.revs.get(characterId), rev);
    if (next) this.revs.set(characterId, next);
  }

  /** Keep the confirmed `statuses` copy in step with every write that touches it. */
  private trackStatuses(characterId: string, patch: JsonPatch): void {
    if (topKey(patch.path) !== 'statuses') return;
    const known = this.knownStatuses.get(characterId);
    if (!known) {
      if (Array.isArray(patch.value) && topKey(patch.path) === patch.path.replace(/^\//, '')) {
        this.knownStatuses.set(characterId, structuredClone(patch.value));
      }
      return;
    }
    const holder = { statuses: known };
    applyJsonPatchTo(holder, { path: patch.path, value: structuredClone(patch.value) });
    this.knownStatuses.set(characterId, holder.statuses);
  }

  /**
   * A whole `statuses` array becomes one patch per changed field
   * (`statuses.0.statusCurrent`). Anything else — or a `statuses` array whose shape changed —
   * goes out unchanged (and guarded).
   */
  private narrowStatuses(characterId: string, patch: JsonPatch): JsonPatch[] {
    const path = patch.path.replace(/^\//, '').replace(/\//g, '.');
    const known = this.knownStatuses.get(characterId);
    if (path !== 'statuses' || !Array.isArray(patch.value) || !known
        || known.length !== patch.value.length) {
      return [patch];
    }
    const out: JsonPatch[] = [];
    patch.value.forEach((next: Record<string, unknown> | null, i: number) => {
      const prev = known[i] as Record<string, unknown> | null;
      if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') {
        if (JSON.stringify(prev) !== JSON.stringify(next)) out.push({ path: `statuses.${i}`, value: next });
        return;
      }
      for (const k of Object.keys(next)) {
        if (JSON.stringify(prev[k]) !== JSON.stringify(next[k])) {
          out.push({ path: `statuses.${i}.${k}`, value: next[k] });
        }
      }
    });
    return out;
  }
}
