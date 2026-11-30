/**
 * Lobby Socket Service
 *
 * WebSocket communication for real-time lobby sync.
 * Handles patch broadcasting and room management.
 */

import { Injectable, signal } from '@angular/core';
import { Subject } from 'rxjs';
import { io, Socket } from 'socket.io-client';
import { identityAuth } from './identity';
import { JsonPatch } from '../model/json-patch.model';
import { LobbyData, LobbyIndexOp, MeasurementLine } from '../model/lobby.model';
import { PingBroadcast } from '../shared/ping/ping.model';
import { ListOp, TokenOp } from '../utils/token-ops.util';
import { RevStamp, WriteRejection } from './write-guard';

/** A map patch as broadcast by the server; `mapId` says which map it belongs to. */
export interface LobbyPatchEvent extends JsonPatch {
  mapId?: string;
  /** Sender's id for this change — the sender recognises its own echo by it. */
  opId?: string;
  /** Map revision after this write (WriteGuardService). */
  rev?: RevStamp;
}

/** Field-level token changes as broadcast by the server. */
export interface LobbyTokenOpsEvent {
  mapId: string;
  ops: TokenOp[];
  opId?: string;
  rev?: RevStamp;
}

/** Per-element changes to another map list (strokes, bitmaps, fog, images, layers, tiles, walls). */
export interface LobbyListOpsEvent {
  mapId: string;
  path: string;
  ops: ListOp[];
  opId?: string;
  rev?: RevStamp;
}

/** Connection as the UI sees it: never connected yet / up / lost after having been up. */
export type SocketState = 'idle' | 'connected' | 'down';

type OutboxEntry =
  | { event: 'patchBattleMap'; payload: { worldName: string; battleMapId: string; patch: JsonPatch; opId?: string; baseRev?: RevStamp } }
  | { event: 'tokenOps'; payload: { worldName: string; mapId: string; ops: TokenOp[]; opId?: string } }
  | { event: 'listOps'; payload: { worldName: string; mapId: string; path: string; ops: ListOp[]; opId?: string } };

@Injectable({ providedIn: 'root' })
export class LobbySocketService {
  private socket?: Socket;
  private isConnected = false;
  private hasConnectedOnce = false;
  private stateSync?: ReturnType<typeof setInterval>;
  /** Changes made while disconnected, sent in order on the next connect */
  private outbox: OutboxEntry[] = [];

  /**
   * The rooms this client is in. Socket.IO forgets room membership whenever the connection
   * drops, and this service never re-joined: after any reconnect the client kept SENDING map
   * patches (they name their map, so the server applied them) but stopped RECEIVING everyone
   * else's. Its view froze, and every token move it made wrote that frozen `tokens` array back —
   * tokens jumping to old places, NPC health resetting, and a reload could not undo it because
   * the server's copy was what had been overwritten.
   */
  private lobbyWorld = '';
  private mapRoom: { worldName: string; mapId: string } | null = null;

  // Subjects for observables
  private patchSubject = new Subject<LobbyPatchEvent>();
  private tokenOpsSubject = new Subject<LobbyTokenOpsEvent>();
  private listOpsSubject = new Subject<LobbyListOpsEvent>();
  private rejectedSubject = new Subject<WriteRejection>();
  /** For the "Verbindung unterbrochen" overlay, which blocks input while this is 'down'. */
  readonly state = signal<SocketState>('idle');
  private indexChangedSubject = new Subject<Partial<LobbyData>>();
  /** The map index (folders, player locations, background) changed on the server. */
  indexChanged$ = this.indexChangedSubject.asObservable();
  private measurementSubject = new Subject<MeasurementLine[]>();
  private pingSubject = new Subject<PingBroadcast>();
  private connectionReadySubject = new Subject<void>();
  private reconnectedSubject = new Subject<void>();
  private mainViewChangedSubject = new Subject<{ mapId: string }>();

  // Public observables
  patches$ = this.patchSubject.asObservable();
  tokenOps$ = this.tokenOpsSubject.asObservable();
  listOps$ = this.listOpsSubject.asObservable();
  /** The server refused one of our whole-list writes as built on an outdated copy. */
  rejected$ = this.rejectedSubject.asObservable();
  measurements$ = this.measurementSubject.asObservable();
  pings$ = this.pingSubject.asObservable();
  connectionReady$ = this.connectionReadySubject.asObservable();
  /** A RE-connect (not the first connect): rooms are re-joined, but anything broadcast meanwhile was missed — reload. */
  reconnected$ = this.reconnectedSubject.asObservable();
  mainViewChanged$ = this.mainViewChangedSubject.asObservable();

  /**
   * Connect to the WebSocket server.
   */
  connect(): void {
    if (this.socket?.connected && this.isConnected) {
      return;
    }
    // A socket that is already (re)connecting by itself needs no replacement.
    if (this.socket?.active) return;

    // Clean up any existing socket first
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = undefined;
    }

    try {
      this.socket = io(window.location.origin, {
        path: '/socket.io',
        auth: { ...(identityAuth() ?? {}), client: 'lobby', page: window.location.pathname },
        transports: ['polling', 'websocket'], // Polling first for reliability
        reconnection: true,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
        timeout: 10000,
        forceNew: true, // Force new connection
      });
    } catch (error) {
      console.error('[LobbySocket] Error creating socket:', error);
      this.socket = undefined;
      this.isConnected = false;
      return;
    }

    this.socket.on('connect', () => {
      console.log('[LobbySocket] Connected:', this.socket?.id);
      this.isConnected = true;
      this.state.set('connected');
      // Rooms first: queued changes and the resync below must happen as a member again.
      if (this.lobbyWorld) this.socket?.emit('joinLobby', { worldName: this.lobbyWorld });
      if (this.mapRoom) this.socket?.emit('joinMap', this.mapRoom);
      const queued = this.outbox.length;
      this.flushOutbox();
      if (this.hasConnectedOnce) {
        this.log('reconnected', { queued, map: this.mapRoom?.mapId });
        this.reconnectedSubject.next();
      }
      this.hasConnectedOnce = true;
      this.connectionReadySubject.next();
    });

    this.socket.on('disconnect', (reason) => {
      console.log('[LobbySocket] Disconnected:', reason);
      this.isConnected = false;
      if (reason !== 'io client disconnect') this.state.set('down');
      // The one case Socket.IO does not retry by itself.
      if (reason === 'io server disconnect') this.socket?.connect();
    });

    this.socket.on('connect_error', (error) => {
      console.error('[LobbySocket] Connection error:', error.message);
      this.isConnected = false;
    });

    // Periodically sync our flag with the actual socket state
    if (this.stateSync) clearInterval(this.stateSync);
    this.stateSync = setInterval(() => {
      if (this.socket && this.socket.connected !== this.isConnected) {
        this.isConnected = this.socket.connected;
      }
    }, 1000);

    // Legacy event for backward compatibility (MAIN EVENT FOR NOW)
    this.socket.on('battleMapPatched', (patch: LobbyPatchEvent) => {
      this.patchSubject.next(patch);
    });

    this.socket.on('mapTokenOps', (event: LobbyTokenOpsEvent) => {
      this.tokenOpsSubject.next(event);
    });

    this.socket.on('mapListOps', (event: LobbyListOpsEvent) => {
      this.listOpsSubject.next(event);
    });

    this.socket.on('writeRejected', (event: WriteRejection) => {
      console.warn('[LobbySocket] Write refused as stale:', event.path);
      this.rejectedSubject.next(event);
    });

    this.socket.on('lobbyIndexChanged', (index: Partial<LobbyData>) => {
      this.indexChangedSubject.next(index);
    });

    // Measurement updates
    this.socket.on('measurementUpdate', (measurements: MeasurementLine[]) => {
      this.measurementSubject.next(measurements);
    });

    // Radial ping broadcasts
    this.socket.on('lobbyPing', (ping: PingBroadcast) => {
      this.pingSubject.next(ping);
    });

    // Main view sync (DM broadcasts map change to all viewers)
    this.socket.on('mainViewChanged', (data: { mapId: string }) => {
      this.mainViewChangedSubject.next(data);
    });
  }

  /**
   * Check if socket is connected
   */
  get connected(): boolean {
    return !!(this.socket?.connected && this.isConnected);
  }

  /**
   * Get the current socket id (used to filter own measurements from remote broadcasts).
   */
  get socketId(): string | undefined {
    return this.socket?.id;
  }

  /**
   * Disconnect from the WebSocket server.
   */
  disconnect(): void {
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = undefined;
      this.isConnected = false;
      this.hasConnectedOnce = false;
    }
    if (this.stateSync) clearInterval(this.stateSync);
    this.stateSync = undefined;
    this.state.set('idle');
  }

  /**
   * Wait for connection to be ready.
   */
  async ensureConnected(): Promise<void> {
    if (this.isConnected) return;

    return new Promise((resolve) => {
      const sub = this.connectionReady$.subscribe(() => {
        sub.unsubscribe();
        resolve();
      });
    });
  }

  /**
   * Join a lobby room for real-time updates.
   */
  async joinLobby(worldName: string): Promise<void> {
    this.lobbyWorld = worldName;
    await this.ensureConnected();
    this.socket?.emit('joinLobby', { worldName });
  }

  /**
   * Join a specific map room within a lobby.
   */
  async joinMap(worldName: string, mapId: string): Promise<void> {
    this.mapRoom = { worldName, mapId };
    await this.ensureConnected();
    this.socket?.emit('joinMap', { worldName, mapId });
    // Give the server a moment to process the join
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  /**
   * Send a map patch to the server.
   *
   * While the socket is down, patches are queued and sent in order on the next connect. They
   * used to be dropped with a console warning: the change stayed on screen, never reached the
   * map file, and was gone after a reload.
   */
  sendPatch(worldName: string, mapId: string, patch: JsonPatch, opId?: string, baseRev?: RevStamp): void {
    this.send({ event: 'patchBattleMap', payload: { worldName, battleMapId: mapId, patch, opId, baseRev } });
  }

  /** Send field-level token changes (see token-ops.util). Queued like patches while offline. */
  sendTokenOps(worldName: string, mapId: string, ops: TokenOp[], opId?: string): void {
    if (!ops.length) return;
    this.send({ event: 'tokenOps', payload: { worldName, mapId, ops, opId } });
  }

  /** Send per-element changes to another map list. Queued like patches while offline. */
  sendListOps(worldName: string, mapId: string, path: string, ops: ListOp[], opId?: string): void {
    if (!ops.length) return;
    this.send({ event: 'listOps', payload: { worldName, mapId, path, ops, opId } });
  }

  private send(entry: OutboxEntry): void {
    if (!this.socket?.connected) {
      console.warn('[LobbySocket] Not connected — change queued until reconnect:', entry.event);
      this.outbox.push(entry);
      // A live socket is already reconnecting by itself; only a dead one needs a new connection.
      if (!this.socket?.active) this.connect();
      return;
    }
    this.socket.emit(entry.event, entry.payload);
  }

  private flushOutbox(): void {
    if (!this.socket?.connected || this.outbox.length === 0) return;
    const pending = this.outbox;
    this.outbox = [];
    console.log('[LobbySocket] Sending', pending.length, 'queued change(s)');
    for (const message of pending) this.socket.emit(message.event, message.payload);
  }

  /**
   * Report a client-side sync event to the server's event journal (reconnects, resyncs, …) —
   * the half of a desync only the browser can see.
   */
  log(event: string, data: Record<string, unknown> = {}): void {
    if (!this.socket?.connected) return;
    this.socket.emit('clientLog', { event, ...data });
  }

  /**
   * Send a measurement update.
   */
  sendMeasurement(worldName: string, mapId: string, measurement: MeasurementLine | null): void {
    this.socket?.emit('updateMeasurement', { worldName, battleMapId: mapId, measurement });
  }

  sendPing(mapId: string, ping: PingBroadcast): void {
    if (!this.socket?.connected || !mapId) return;
    this.socket.emit('lobbyPing', { mapId, ping });
  }

  /** Map management op; the server applies it and broadcasts `lobbyIndexChanged`. */
  async sendIndexOp(worldName: string, op: LobbyIndexOp): Promise<void> {
    await this.ensureConnected();
    this.socket?.emit('lobbyIndexOp', { worldName, op });
  }

  /**
   * Leave a lobby room.
   */
  leaveLobby(worldName: string): void {
    if (this.lobbyWorld === worldName) {
      this.lobbyWorld = '';
      this.mapRoom = null;
    }
    this.socket?.emit('leaveLobby', { worldName });
  }

  /**
   * Switch the main view for all connected clients (DM action).
   */
  switchMainView(worldName: string, mapId: string): void {
    if (!this.socket?.connected) {
      console.warn('[LobbySocket] Cannot switch main view - not connected');
      return;
    }
    this.socket.emit('switchMainView', { worldName, mapId });
  }
}
