import { Injectable, inject } from '@angular/core';
import { NotificationService } from './notification.service';
import { RevStamp, STALE_WRITE_MESSAGE, isStructuralPatch, newerRev, topKey } from './write-guard';
import { BehaviorSubject } from 'rxjs';
import { WorldApiService } from './world-api.service';
import { WorldSocketService } from './world-socket.service';
import { WorldData, createEmptyWorld } from '../model/world.model';
import { JsonPatch } from '../model/json-patch.model';

/** Whether a path segment addresses an array position ('-' appends, a number indexes). */
function isWorldArrayKey(key: string | undefined): boolean {
  return key === '-' || (key !== undefined && !isNaN(parseInt(key, 10)));
}

@Injectable({ providedIn: 'root' })
export class WorldStoreService {
  private worldSubject = new BehaviorSubject<WorldData | null>(null);
  world$ = this.worldSubject.asObservable();

  worldName!: string;
  /**
   * Own patches still waiting for their server echo: path -> expiry timestamps, one per send.
   * A Set only remembered "some patch on this path is pending", so two quick patches on the same
   * path (spamming "Nächster Zug") skipped the first echo and APPLIED the second one later —
   * briefly rolling local state back to an older value.
   */
  private pendingEchoes = new Map<string, number[]>();
  private static readonly ECHO_TIMEOUT_MS = 5000;

  get worldValue(): WorldData | null {
    return this.worldSubject.value;
  }

  constructor(
    private api: WorldApiService,
    private socket: WorldSocketService
  ) {
    this.socket.patches$.subscribe((patch) => {
      const world = this.worldSubject.value;
      if (!world) return;

      // Seen, ours or not: later whole-list writes are based on it.
      this.worldRev = newerRev(this.worldRev, (patch as { rev?: RevStamp }).rev);

      // Skip if this is an echo of our own patch
      if (this.consumePendingEcho(patch.path)) {
        console.log('[WORLD STORE] Skipping echo of own patch:', patch.path);
        return;
      }

      this.applyJsonPatch(world, patch);
      this.worldSubject.next({ ...world });
    });

    // Patches broadcast while the socket was down never arrive. Without a reload this tab kept
    // its old battle tracker and wrote it back with the next whole-array patch (Nächster Zug, …).
    this.socket.reconnected$.subscribe(async () => {
      if (!this.worldName || !this.worldSubject.value) return;
      const name = this.worldName;
      const fresh = await this.api.loadWorld(name);
      if (!fresh || this.worldName !== name) return;
      this.pendingEchoes.clear();
      this.worldRev = newerRev(null, (fresh as { __rev?: RevStamp }).__rev);
      this.worldSubject.next(fresh);
      this.socket.log('worldResynced', { world: name });
    });

    // A whole-list write of ours was refused as stale: take the server's value for that key.
    this.socket.rejected$.subscribe((r) => {
      const world = this.worldSubject.value;
      if (r.doc !== 'world' || r.world !== this.worldName || !world) return;
      this.worldRev = newerRev(this.worldRev, r.rev);
      for (const key of [...this.pendingEchoes.keys()]) {
        if (topKey(key) === r.path) this.pendingEchoes.delete(key);
      }
      (world as unknown as Record<string, unknown>)[r.path] = r.value;
      this.worldSubject.next({ ...world });
      this.notifications.warning(STALE_WRITE_MESSAGE, 6000);
      this.socket.log('writeRejected', { doc: 'world', path: r.path });
    });
  }

  /** Newest world revision seen — sent with whole-list writes (stale-write guard). */
  private worldRev: RevStamp | null = null;
  private notifications = inject(NotificationService);

  async save(): Promise<void> {
    const world = this.worldSubject.value;
    if (!world) {
      console.warn('[WORLD STORE] No world loaded, cannot save.');
      return;
    }

    if (!this.worldName) {
      console.error('[WORLD STORE] No worldName set, cannot save.');
      return;
    }

    // Debug logs removed to prevent memory issues with large data
    try {
      const res = await this.api.saveWorld(this.worldName, world);
      // Our copy is now the stored state; the save counts as a write of everything.
      this.worldRev = newerRev(this.worldRev, res?.rev);
      console.log('[WORLD STORE] World saved successfully');
    } catch (err) {
      console.error('[WORLD STORE] Failed to save world:', err);
    }
  }

  async load(name: string) {
    this.worldName = name;
    console.log('[WORLD STORE] Loading world:', name);
    let world: any = await this.api.loadWorld(name);
    this.worldRev = newerRev(null, world?.__rev);

    if (!world) {
      console.log('[WORLD STORE] No world found, creating new');
      world = createEmptyWorld(name);
      this.worldSubject.next(world);
      this.save();
    } else {
      // CRITICAL: Migrate old world format to new format
      let needsSave = false;

      // Old format had 'characters' instead of 'characterIds'
      if (world.characters && !world.characterIds) {
        console.log('[WORLD STORE] Migrating: characters -> characterIds');
        world.characterIds = world.characters;
        delete world.characters;
        needsSave = true;
      }

      // Old format had 'party' instead of 'partyIds'
      if (world.party && !world.partyIds) {
        console.log('[WORLD STORE] Migrating: party -> partyIds');
        world.partyIds = world.party;
        delete world.party;
        needsSave = true;
      }

      // Old format had 'library' object instead of separate library arrays
      if (world.library) {
        console.log('[WORLD STORE] Migrating: library object -> separate libraries');
        world.itemLibrary = world.library.items || [];
        world.runeLibrary = world.library.runes || [];
        world.spellLibrary = world.library.spells || [];
        world.skillLibrary = world.library.skills || [];
        delete world.library;
        needsSave = true;
      }

      // Add new fields if missing
      if (!world.name) {
        world.name = name;
        needsSave = true;
      }
      if (world.worldClockMinutes === undefined || world.worldClockMinutes === null) {
        console.log('[WORLD STORE] Migrating: adding worldClockMinutes');
        world.worldClockMinutes = Math.floor(Date.now() / 60000);
        needsSave = true;
      }
      if (!world.worldClock) {
        console.log('[WORLD STORE] Migrating: adding worldClock');
        world.worldClock = {
          year: 321,
          day: 1,
          hour: 8,
          minute: 0,
        };
        needsSave = true;
      }
      if (!world.encounterTimer) {
        console.log('[WORLD STORE] Migrating: adding encounterTimer');
        const startHour = ((world.worldClock.year * 360 + (world.worldClock.day - 1)) * 24) + world.worldClock.hour;
        world.encounterTimer = {
          enabled: false,
          intervalHours: 4,
          nextTriggerAtHour: startHour + 4,
        };
        needsSave = true;
      }
      if (!world.battleParticipants) {
        console.log('[WORLD STORE] Migrating: adding battleParticipants');
        world.battleParticipants = [];
        needsSave = true;
      }
      if (world.currentTurnIndex === undefined) {
        console.log('[WORLD STORE] Migrating: adding currentTurnIndex');
        world.currentTurnIndex = 0;
        needsSave = true;
      }
      if (!world.gmDesk) {
        console.log('[WORLD STORE] Migrating: adding gmDesk');
        world.gmDesk = [];
        needsSave = true;
      }
      if (!world.skillLibrary) {
        console.log('[WORLD STORE] Migrating: adding skillLibrary');
        world.skillLibrary = [];
        needsSave = true;
      }
      if (!world.trash) {
        console.log('[WORLD STORE] Migrating: adding trash');
        world.trash = [];
        needsSave = true;
      }
      if (!world.currentEvents) {
        console.log('[WORLD STORE] Migrating: adding currentEvents');
        world.currentEvents = [];
        needsSave = true;
      }

      console.log('[WORLD STORE] Setting loaded world with', world.battleParticipants?.length || 0, 'battle participants');
      this.worldSubject.next(world);

      // Save migrated world to backend
      if (needsSave) {
        console.log('[WORLD STORE] Saving migrated world to backend');
        await this.save();
      }
    }

    this.socket.connect();
    this.socket.joinWorld(name);
  }

  private inFlight?: { name: string; promise: Promise<void> };

  /**
   * Load `name` unless it is already loaded or on its way — for views where several components
   * only read the world (Weltkarte: party panel and clock) and would otherwise each load it.
   */
  ensureLoaded(name: string): Promise<void> {
    if (this.inFlight?.name === name) return this.inFlight.promise;
    if (this.worldName === name && this.worldValue) return Promise.resolve();
    const promise = this.load(name).finally(() => {
      if (this.inFlight?.promise === promise) this.inFlight = undefined;
    });
    this.inFlight = { name, promise };
    return promise;
  }

  applyPatch(patch: JsonPatch) {
    // Apply optimistically
    const world = this.worldSubject.value;
    if (world) {
      this.applyJsonPatch(world, patch);
      this.worldSubject.next({ ...world });
    }

    // Expect exactly one echo per send; entries expire in case the echo never arrives.
    const pending = this.pendingEchoes.get(patch.path) ?? [];
    pending.push(Date.now() + WorldStoreService.ECHO_TIMEOUT_MS);
    this.pendingEchoes.set(patch.path, pending);

    // A replaced list/object carries the revision it was built on (stale-write guard).
    this.socket.sendPatch(
      this.worldName, patch, isStructuralPatch(patch) ? this.worldRev ?? undefined : undefined,
    );
  }

  /** True (and one pending entry used up) if this incoming patch is the echo of our own send. */
  private consumePendingEcho(path: string): boolean {
    const pending = this.pendingEchoes.get(path);
    if (!pending) return false;
    const now = Date.now();
    while (pending.length > 0 && pending[0] < now) pending.shift();
    const isEcho = pending.length > 0;
    if (isEcho) pending.shift();
    if (pending.length === 0) this.pendingEchoes.delete(path);
    return isEcho;
  }

  private applyJsonPatch(target: any, patch: JsonPatch) {
    // Normalize path: remove leading slash, replace slashes with dots
    let normalizedPath = patch.path.trim();
    if (normalizedPath.startsWith('/')) {
      normalizedPath = normalizedPath.substring(1);
    }
    normalizedPath = normalizedPath.replace(/\//g, '.');
    
    const keys = normalizedPath.split('.');
    let current = target;

    for (let i = 0; i < keys.length - 1; i++) {
      const key = keys[i];
      const index = parseInt(key, 10);

      // Check if it's an array index
      if (!isNaN(index) && Array.isArray(current)) {
        current = current[index];
      } else {
        // A missing container has to match what the NEXT segment addresses: '-' or a number
        // means an array. Creating {} there loses the value under a literal '-' key.
        current[key] ??= isWorldArrayKey(keys[i + 1]) ? [] : {};
        current = current[key];
      }
    }

    const finalKey = keys[keys.length - 1];
    
    // Handle array append operation: '-' means append to array
    if (finalKey === '-' && Array.isArray(current)) {
      current.push(patch.value);
      return;
    }
    
    const finalIndex = parseInt(finalKey, 10);

    // Handle final key - could also be an array index
    if (!isNaN(finalIndex) && Array.isArray(current)) {
      current[finalIndex] = patch.value;
    } else {
      current[finalKey] = patch.value;
    }
  }
}
