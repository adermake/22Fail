/**
 * Lobby Store Service
 * 
 * Centralized state management for the lobby system.
 * Handles all map data, tokens, strokes, images, and walls.
 * Provides optimistic UI updates with server persistence.
 */

import { Injectable, inject, signal, computed } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import { AuthService } from './auth.service';
import { LobbyApiService } from './lobby-api.service';
import { LobbySocketService } from './lobby-socket.service';
import { ImageService } from './image.service';
import { TextureService } from './texture.service';
import { MapStorageService } from './map-storage.service';
import { getDefaultDrawLayerId } from '../lobby/draw-layer.utils';
import {
  LobbyData,
  LobbyMap,
  Token,
  Stroke,
  DrawBitmap,
  MapImage,
  LibraryImage,
  LibraryTexture,
  WallHex,
  MeasurementLine,
  HexCoord,
  TextureStroke,
  TextureTile,
  Layer,
  LayerType,
  generateId,
  isStrokeBy,
  createEmptyLobby,
  createEmptyMap,
  LobbyIndexOp,
} from '../model/lobby.model';
import { LobbyListOpsEvent, LobbyPatchEvent, LobbyTokenOpsEvent } from './lobby-socket.service';
import { JsonPatch } from '../model/json-patch.model';
import { applyJsonPatchTo } from '../utils/json-patch.util';
import {
  ListOp, MapListPath, TokenOp, applyListOps, diffList, listKeyFor,
} from '../utils/token-ops.util';
import { NotificationService } from './notification.service';
import {
  RevStamp, STALE_WRITE_MESSAGE, WriteRejection, isStructuralPatch, newerRev,
} from './write-guard';

/** A remote change waiting for its map to finish loading. */
type BufferedChange =
  | { kind: 'patch'; event: LobbyPatchEvent }
  | { kind: 'tokens'; event: LobbyTokenOpsEvent }
  | { kind: 'list'; event: LobbyListOpsEvent };

/** One of our own changes the server has not echoed back yet. */
interface UnackedChange {
  mapId: string;
  at: number;
  patch?: JsonPatch;
  /** List ops and the list they apply to ('tokens' for token ops). */
  ops?: ListOp[];
  listPath?: string;
}

/** One undo step: inverse list ops, applied in reverse order of recording. */
type UndoStep = { path: MapListPath; inverse: ListOp[] }[];

/** An own change older than this is assumed lost or answered; it is no longer replayed. */
const UNACKED_TTL_MS = 60_000;

@Injectable({ providedIn: 'root' })
export class LobbyStoreService {
  private api = inject(LobbyApiService);
  private socket = inject(LobbySocketService);
  private imageService = inject(ImageService);
  private textureService = inject(TextureService);
  private mapStorage = inject(MapStorageService);
  private auth = inject(AuthService);
  private notifications = inject(NotificationService);

  /** Newest revision of the open map this client has seen — sent with whole-list writes. */
  private mapRev: RevStamp | null = null;

  /** Who this client draws as. Empty when nobody is signed in. */
  currentAuthor(): string { return this.auth.currentUser()?.name ?? ''; }

  // Core state
  private lobbySubject = new BehaviorSubject<LobbyData | null>(null);
  lobby$ = this.lobbySubject.asObservable();

  // Global texture library (shared across all lobbies)
  private textureLibrarySignal = signal<LibraryTexture[]>([]);
  // Global image library (shared across all lobbies - like textures)
  private imageLibrarySignal = signal<LibraryImage[]>([]);

  // Current world and map
  worldName = '';
  currentMapId = '';

  /** GM is about to click the map to place this map's spawn point. */
  readonly placingSpawn = signal(false);

  /** Map being loaded; its patches are buffered until the load lands. */
  private loadingMapId = '';
  private bufferedPatches: BufferedChange[] = [];
  /** Bumped per switch, so a slow load cannot overwrite a newer one. */
  private mapLoadSeq = 0;

  /*
   * Undo history: each step holds the INVERSE ops of this client's own changes, not a snapshot.
   *
   * It used to store a copy of the whole stroke/bitmap list and write it back on Strg+Z — which
   * also deleted every line anyone else had drawn since ("my drawing vanished after a second").
   * Inverse ops touch only the elements this client changed.
   */
  private drawUndoHistory: UndoStep[] = [];
  private textureTileUndoHistory: UndoStep[] = [];
  private readonly MAX_UNDO = 50;

  /**
   * Own changes by op id, until the server echoes them back.
   *
   * Echoes used to be recognised by a hash of path + array length + sorted ids. A token move
   * changes none of those, so after our own move the next `tokens` patch from ANYONE within
   * 10 s counted as "our echo" and was dropped. This client then silently lacked that move and
   * its next move wrote the old position back. The server now returns the sender's op id.
   *
   * Kept until echoed so a resync can replay them on top of the freshly loaded map.
   */
  private unacked = new Map<string, UnackedChange>();

  // Debounced image update system to prevent WebSocket disconnection
  private pendingImageUpdates = new Map<string, Partial<Omit<MapImage, 'id' | 'imageId'>>>();
  private imageUpdateTimeout: any = null;
  private readonly IMAGE_UPDATE_DEBOUNCE_MS = 100; // Debounce image transforms during drag

  // ============================================
  // Getters
  // ============================================

  get lobby(): LobbyData | null {
    return this.lobbySubject.value;
  }

  get currentMap(): LobbyMap | null {
    const lobby = this.lobby;
    if (!lobby || !this.currentMapId) return null;
    return lobby.maps[this.currentMapId] || null;
  }

  get tokens(): Token[] {
    return this.currentMap?.tokens || [];
  }

  get drawBitmaps(): DrawBitmap[] {
    return this.currentMap?.drawBitmaps || [];
  }

  get drawLayers(): Layer[] {
    return (this.currentMap?.layers || []).filter(l => l.type === 'draw');
  }

  /** Resolve the active draw layer, creating one if needed */
  getActiveDrawLayerId(): string {
    const map = this.currentMap;
    if (!map) throw new Error('No current map');

    const layers = map.layers || [];
    const active = layers.find(l => l.id === map.activeLayerId);
    if (active?.type === 'draw') return active.id;

    const drawLayer = layers.find(l => l.type === 'draw');
    if (drawLayer) return drawLayer.id;

    return this.addLayer('draw', 'Drawing');
  }

  isActiveDrawLayerLocked(): boolean {
    const map = this.currentMap;
    if (!map?.layers) return false;
    const id = this.getActiveDrawLayerId();
    const layer = map.layers.find(l => l.id === id);
    return layer?.locked ?? false;
  }

  isLayerLocked(layerId: string | undefined): boolean {
    if (!layerId) return false;
    const map = this.currentMap;
    if (!map?.layers) return false;
    const layer = map.layers.find(l => l.id === layerId);
    return layer?.locked ?? false;
  }

  /** Open a new undo step; the following `commitList(…, 'draw')` calls record into it. */
  private captureDrawSnapshot(): void {
    this.drawUndoHistory.push([]);
    if (this.drawUndoHistory.length > this.MAX_UNDO) this.drawUndoHistory.shift();
  }

  private recordUndo(kind: 'draw' | 'texture', path: MapListPath, inverse: ListOp[]): void {
    const history = kind === 'draw' ? this.drawUndoHistory : this.textureTileUndoHistory;
    if (!inverse.length) return;
    if (!history.length) history.push([]);
    history[history.length - 1].push({ path, inverse });
  }

  /** Apply one step's inverse ops, newest first. Not recorded again. */
  private applyUndoStep(step: UndoStep): void {
    const map = this.currentMap;
    if (!map) return;
    const m = map as unknown as Record<string, unknown[]>;
    // Bitmaps before strokes, as everywhere: a lost second message duplicates, never deletes.
    const ordered = [...step].reverse().sort((a, b) =>
      (a.path === 'drawBitmaps' ? 0 : 1) - (b.path === 'drawBitmaps' ? 0 : 1));
    for (const { path, inverse } of ordered) {
      this.commitList(path, applyListOps(m[path] ?? [], inverse, listKeyFor(path)));
    }
  }

  get strokes(): Stroke[] {
    return this.currentMap?.strokes || [];
  }

  get fogStrokes(): Stroke[] {
    return this.currentMap?.fogStrokes || [];
  }

  get textureStrokes(): TextureStroke[] {
    return this.currentMap?.textureStrokes || [];
  }

  get images(): MapImage[] {
    return this.currentMap?.images || [];
  }

  get walls(): WallHex[] {
    return this.currentMap?.walls || [];
  }

  get imageLibrary(): LibraryImage[] {
    return this.imageLibrarySignal();
  }

  imageLibraryReadonly = this.imageLibrarySignal.asReadonly();

  textureLibrary = this.textureLibrarySignal.asReadonly();

  // ============================================
  // Initialization
  // ============================================

  constructor() {
    // Listen for incoming patches from other clients
    this.socket.patches$.subscribe((patch) => this.receive({ kind: 'patch', event: patch }));
    this.socket.tokenOps$.subscribe((event) => this.receive({ kind: 'tokens', event }));
    this.socket.listOps$.subscribe((event) => this.receive({ kind: 'list', event }));
    this.socket.rejected$.subscribe((r) => this.onRejected(r));

    // Map index (folders, player locations, background) changed on the server.
    this.socket.indexChanged$.subscribe(index => this.applyIndex(index));

    // Anything broadcast while the connection was down never reached us — reload.
    this.socket.reconnected$.subscribe(() => void this.resyncCurrentMap('reconnect'));
  }

  private receive(change: BufferedChange): void {
    const mapId = change.event.mapId;
    // Changes for a map that is still loading wait for it; changes for any other map are not ours.
    if (mapId && mapId === this.loadingMapId) {
      this.bufferedPatches.push(change);
      return;
    }
    if (mapId && mapId !== this.currentMapId) return;

    // Seen, whether ours or not: later whole-list writes are based on it.
    this.mapRev = newerRev(this.mapRev, change.event.rev);

    // Our own change coming back: already applied locally.
    const opId = change.event.opId;
    if (opId && this.unacked.delete(opId)) return;

    if (change.kind === 'patch') this.applyRemotePatch(change.event);
    else if (change.kind === 'tokens') this.applyRemoteListOps('tokens', change.event.ops);
    else this.applyRemoteListOps(change.event.path, change.event.ops);
  }

  /**
   * The server refused one of our whole-list writes: someone else changed that list after the
   * copy it was built from. Take the server's version and tell the user to redo it.
   */
  private onRejected(r: WriteRejection): void {
    if (r.doc !== 'map' || r.mapId !== this.currentMapId) return;
    if (r.opId) this.unacked.delete(r.opId);
    this.mapRev = newerRev(this.mapRev, r.rev);
    const map = this.currentMap;
    if (!map) return;
    (map as unknown as Record<string, unknown>)[r.path] = r.value;
    this.publishLocalChange(map);
    this.notifications.warning(STALE_WRITE_MESSAGE, 6000);
    this.socket.log('writeRejected', { doc: 'map', path: r.path, mapId: r.mapId });
  }

  private alreadyAppended(map: LobbyMap, patch: JsonPatch): boolean {
    const keys = patch.path.replace(/^\//, '').split(/[./]/);
    if (keys[keys.length - 1] !== '-' || keys.length !== 2) return false;
    const id = (patch.value as { id?: unknown } | null)?.id;
    const list = (map as unknown as Record<string, unknown>)[keys[0]];
    return typeof id === 'string' && Array.isArray(list) && list.some((x: { id?: unknown }) => x?.id === id);
  }

  /** Remember an own change until its echo; drop ones that never came back. */
  private trackOwn(change: Omit<UnackedChange, 'at'>): string {
    const now = Date.now();
    for (const [id, c] of this.unacked) {
      if (now - c.at > UNACKED_TTL_MS) this.unacked.delete(id);
    }
    const opId = generateId();
    this.unacked.set(opId, { ...change, at: now });
    return opId;
  }

  /**
   * Re-read the open map (and the index) from the server.
   *
   * Runs after a reconnect: room membership is restored by the socket service, but whatever
   * was broadcast in between is gone, and without this the client kept working on — and
   * writing back — its outdated copy. Own changes the server has not confirmed yet are
   * replayed on top, then anything that arrived during the load.
   */
  async resyncCurrentMap(reason: string): Promise<void> {
    const mapId = this.currentMapId;
    if (!mapId || !this.worldName || this.loadingMapId) return;

    const seq = ++this.mapLoadSeq;
    this.loadingMapId = mapId;
    this.bufferedPatches = [];
    const [map, index] = await Promise.all([
      this.api.loadMap(this.worldName, mapId),
      this.api.loadLobby(this.worldName).catch(() => null),
    ]);
    if (seq !== this.mapLoadSeq) return; // a map switch took over
    this.loadingMapId = '';

    const current = this.lobby;
    if (!current || !map) {
      this.socket.log('resyncFailed', { reason, mapId });
      return;
    }
    if (index) this.applyIndex(index);

    let replayed = 0;
    for (const change of this.unacked.values()) {
      if (change.mapId !== mapId) continue;
      // Replays are idempotent except appends: a stroke the server already stored would double.
      if (change.patch && this.alreadyAppended(map, change.patch)) continue;
      if (change.patch) applyJsonPatchTo(map, change.patch);
      if (change.ops && change.listPath) {
        const m = map as unknown as Record<string, unknown[]>;
        m[change.listPath] = applyListOps(m[change.listPath] ?? [], change.ops, listKeyFor(change.listPath));
      }
      replayed++;
    }

    this.mapRev = newerRev(null, (map as { __rev?: RevStamp }).__rev);
    current.maps = { [mapId]: map };
    this.migrateLobby(current);
    this.lobbySubject.next({ ...current });

    const buffered = this.bufferedPatches;
    this.bufferedPatches = [];
    for (const change of buffered) this.receive(change);

    this.socket.log('resynced', { reason, mapId, replayed, buffered: buffered.length, tokens: map.tokens?.length });
  }

  /**
   * Load or create a lobby for a world.
   */
  async loadLobby(worldName: string): Promise<LobbyData> {
    this.worldName = worldName;
    console.log('[LobbyStore] Loading lobby for:', worldName);

    let lobby = await this.api.loadLobby(worldName);

    if (!lobby) {
      console.log('[LobbyStore] Creating new lobby');
      await this.api.createLobby(worldName);
      // Reload so the server-built index (and default map entry) come back with it.
      lobby = (await this.api.loadLobby(worldName)) ?? createEmptyLobby(worldName);
    }

    // Migrate old data if needed
    lobby = this.migrateLobby(lobby);
    
    this.lobbySubject.next(lobby);

    // Load global texture library
    await this.loadTextureLibrary();
    // Load global image library (NEW: shared across all lobbies)
    await this.loadImageLibrary();

    // Connect socket FIRST before joining rooms
    console.log('[LobbyStore] Connecting to socket...');
    this.socket.connect();
    
    // Wait for socket connection to establish
    let attempts = 0;
    const maxAttempts = 10;
    
    while (attempts < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, 200));
      if (this.socket.connected) {
        break;
      }
      attempts++;
      console.log(`[LobbyStore] Waiting for socket connection... attempt ${attempts}/${maxAttempts}`);
    }
    
    if (attempts >= maxAttempts) {
      console.warn('[LobbyStore] Socket connection timeout, continuing without real-time sync');
    } else {
      console.log('[LobbyStore] ✅ Socket connected successfully');
    }
    
    // NOW join the lobby room
    await this.socket.joinLobby(worldName);
    console.log('[LobbyStore] ✅ Joined lobby room');

    // Open the default map; the lobby component then moves the GM to their map and a player to
    // wherever their character stands.
    await this.switchMap(lobby.activeMapId);

    return this.lobby ?? lobby;
  }

  /**
   * Load the global texture library.
   */
  async loadTextureLibrary(): Promise<void> {
    try {
      const textures = await this.textureService.getTextureLibrary();
      this.textureLibrarySignal.set(textures);
      console.log('[LobbyStore] Loaded global texture library:', textures.length, 'textures');
    } catch (err) {
      console.error('[LobbyStore] Failed to load texture library:', err);
      this.textureLibrarySignal.set([]);
    }
  }

  /**
   * Load the global image library (NEW: same as textures, shared across all lobbies).
   */
  async loadImageLibrary(): Promise<void> {
    try {
      // For now, use localStorage until backend endpoint is created
      const stored = localStorage.getItem('global-image-library');
      if (stored) {
        const images: LibraryImage[] = JSON.parse(stored);
        this.imageLibrarySignal.set(images);
        console.log('[LobbyStore] Loaded global image library:', images.length, 'images');
      } else {
        this.imageLibrarySignal.set([]);
      }
    } catch (err) {
      console.error('[LobbyStore] Failed to load image library:', err);
      this.imageLibrarySignal.set([]);
    }
  }

  /**
   * Save the global image library.
   */
  private saveImageLibrary(): void {
    try {
      localStorage.setItem('global-image-library', JSON.stringify(this.imageLibrarySignal()));
      console.log('[LobbyStore] Saved global image library:', this.imageLibrarySignal().length, 'images');
    } catch (err) {
      console.error('[LobbyStore] Failed to save image library:', err);
    }
  }

  /**
   * Migrate old lobby data to new format.
   */
  private migrateLobby(lobby: LobbyData): LobbyData {
    // Ensure all required fields exist
    // `maps` is a cache of loaded maps only; the list of all maps is the server's `mapIndex`.
    if (!lobby.maps) {
      lobby.maps = {};
    }
    if (!lobby.mapIndex) lobby.mapIndex = [];
    if (!lobby.mapFolders) lobby.mapFolders = [];
    if (!lobby.playerLocations) lobby.playerLocations = {};
    if (!lobby.imageLibrary) {
      lobby.imageLibrary = [];
    }
    if (!lobby.textureLibrary) {
      lobby.textureLibrary = [];
    }
    if (!lobby.activeMapId) {
      lobby.activeMapId = lobby.mapIndex[0]?.id || Object.keys(lobby.maps)[0] || 'default';
    }

    // Migrate each map
    for (const mapId of Object.keys(lobby.maps)) {
      const map = lobby.maps[mapId];
      if (!map.tokens) map.tokens = [];
      if (!map.strokes) map.strokes = [];
      if (!map.textureStrokes) map.textureStrokes = [];
      if (!map.walls) map.walls = [];
      if (!map.images) map.images = [];
      if (!map.measurementLines) map.measurementLines = [];
      
      // Filter out broken images with undefined imageId
      map.images = map.images.filter(img => img.imageId);
      
      // Filter out broken library images
      lobby.imageLibrary = lobby.imageLibrary.filter(img => img.imageId);
      
      // LAYER MIGRATION: Create default layers if none exist
      if (!map.layers || map.layers.length === 0) {
        const defaultImageLayer: Layer = {
          id: generateId(),
          name: 'Images',
          type: 'image',
          visible: true,
          locked: false,
          zIndex: 1,
          createdAt: Date.now(),
        };
        const defaultTextureLayer: Layer = {
          id: generateId(),
          name: 'Textures',
          type: 'texture',
          visible: true,
          locked: false,
          zIndex: 0,
          createdAt: Date.now(),
        };
        map.layers = [defaultImageLayer, defaultTextureLayer];
        map.activeLayerId = defaultImageLayer.id;
        
        // Migrate existing images and texture tiles to default layers
        if (map.images && map.images.length > 0) {
          map.images = map.images.map(img => ({
            ...img,
            layerId: img.layerId || defaultImageLayer.id,
          }));
        }
        if (map.textureTiles && map.textureTiles.length > 0) {
          map.textureTiles = map.textureTiles.map(tile => ({
            ...tile,
            layerId: tile.layerId || defaultTextureLayer.id,
          }));
        }
        
        console.log('[LobbyStore] Migrated map', mapId, 'to layer system');
      }

      // DRAW LAYER MIGRATION: ensure at least one draw layer exists
      if (!map.drawBitmaps) map.drawBitmaps = [];
      const hasDrawLayer = (map.layers || []).some(l => l.type === 'draw');
      if (!hasDrawLayer) {
        const maxZ = map.layers && map.layers.length > 0
          ? Math.max(...map.layers.map(l => l.zIndex))
          : 1;
        const defaultDrawLayer: Layer = {
          id: generateId(),
          name: 'Drawing',
          type: 'draw',
          visible: true,
          locked: false,
          zIndex: maxZ + 1,
          createdAt: Date.now(),
        };
        map.layers = [...(map.layers || []), defaultDrawLayer];
        if (map.strokes && map.strokes.length > 0) {
          map.strokes = map.strokes.map(s => ({
            ...s,
            layerId: s.layerId || defaultDrawLayer.id,
          }));
        }
        console.log('[LobbyStore] Migrated map', mapId, 'with default draw layer');
      } else if (map.strokes && map.strokes.length > 0) {
        const defaultId = getDefaultDrawLayerId(map.layers);
        if (defaultId) {
          map.strokes = map.strokes.map(s => ({
            ...s,
            layerId: s.layerId || defaultId,
          }));
        }
      }

      // Assign chronological drawOrder for layered rendering
      let drawOrder = 0;
      if (map.strokes) {
        map.strokes = map.strokes.map(s => ({
          ...s,
          drawOrder: s.drawOrder ?? drawOrder++,
        }));
      }
      if (map.drawBitmaps) {
        map.drawBitmaps = map.drawBitmaps.map(b => ({
          ...b,
          drawOrder: b.drawOrder ?? drawOrder++,
        }));
      }
    }

    return lobby;
  }

  // ============================================
  // Map Operations
  // ============================================

  /**
   * Open a map on this client. Only the open map lives in memory — its content is fetched on demand,
   * so a lobby with hundreds of maps costs no more than one with a single map.
   *
   * The room is joined BEFORE the fetch and patches for this map are buffered until it lands, so an
   * edit made by someone else in between is neither lost nor applied to the previous map.
   */
  async switchMap(mapId: string): Promise<void> {
    const lobby = this.lobby;
    if (!lobby || !mapId) return;
    if (lobby.mapIndex?.length && !lobby.mapIndex.some(e => e.id === mapId)) {
      console.error('[LobbyStore] Map not found:', mapId);
      return;
    }
    if (mapId === this.currentMapId && lobby.maps[mapId]) return;
    if (mapId === this.loadingMapId) return;

    const seq = ++this.mapLoadSeq;
    this.loadingMapId = mapId;
    this.bufferedPatches = [];
    await this.socket.joinMap(this.worldName, mapId);
    const map = await this.api.loadMap(this.worldName, mapId);
    if (seq !== this.mapLoadSeq) return; // a newer switch took over

    this.loadingMapId = '';
    const current = this.lobby;
    if (!current || !map) {
      console.error('[LobbyStore] Map could not be loaded:', mapId);
      this.bufferedPatches = [];
      return;
    }

    current.maps = { [mapId]: map };
    this.migrateLobby(current);
    this.currentMapId = mapId;
    this.mapRev = newerRev(null, (map as { __rev?: RevStamp }).__rev);
    // Undo history belongs to the map it was recorded on.
    this.drawUndoHistory = [];
    this.textureTileUndoHistory = [];
    this.lobbySubject.next({ ...current });

    const buffered = this.bufferedPatches;
    this.bufferedPatches = [];
    for (const change of buffered) this.receive(change);
  }

  // ─── Map management (server-owned index, see backend lobby-index.ts) ─────
  // Every op goes to the server, which applies it to lobby.json and broadcasts the new index to
  // everyone (including us). No client ever uploads the map list.

  private indexOp(op: LobbyIndexOp): void {
    if (!this.worldName) return;
    void this.socket.sendIndexOp(this.worldName, op);
  }

  /** New empty map in `folderId` (null = top level). Returns its id; the entry arrives by broadcast. */
  createMap(name: string, folderId: string | null = null): string {
    const map = createEmptyMap(generateId(), name.trim() || 'Neue Karte');
    this.indexOp({ type: 'createMap', map, folderId });
    return map.id;
  }

  renameMap(mapId: string, name: string): void {
    if (name.trim()) this.indexOp({ type: 'renameMap', mapId, name: name.trim() });
  }

  deleteMap(mapId: string): void {
    this.indexOp({ type: 'deleteMap', mapId });
  }

  moveMap(mapId: string, folderId: string | null, beforeId: string | null = null): void {
    this.indexOp({ type: 'moveMap', mapId, folderId, beforeId });
  }

  createFolder(name: string, parentId: string | null = null): string {
    const folderId = generateId();
    this.indexOp({ type: 'createFolder', folderId, name: name.trim() || 'Neuer Ordner', parentId });
    return folderId;
  }

  renameFolder(folderId: string, name: string): void {
    if (name.trim()) this.indexOp({ type: 'renameFolder', folderId, name: name.trim() });
  }

  moveFolder(folderId: string, parentId: string | null, beforeId: string | null = null): void {
    this.indexOp({ type: 'moveFolder', folderId, parentId, beforeId });
  }

  deleteFolder(folderId: string): void {
    this.indexOp({ type: 'deleteFolder', folderId });
  }

  /**
   * Send player characters to a map: tokens move to its spawn point server-side, and each player's
   * client follows. `makeDefault` also makes it the map for players without a location.
   */
  sendPlayers(mapId: string, characterIds: string[], makeDefault = false): void {
    if (!characterIds.length) return;
    this.indexOp({ type: 'sendPlayers', mapId, characterIds, makeDefault });
  }

  setBackground(texture: string, file: string, opacity: number): void {
    this.indexOp({ type: 'setBackground', texture, file, opacity });
  }

  /** GM opens a map: this view switches, and the server remembers it (the GM desk follows). */
  async openMapAsGm(mapId: string): Promise<void> {
    const lobby = this.lobby;
    if (lobby) {
      // Optimistic, so the lobby's map resolver doesn't snap back before the broadcast lands.
      lobby.gmMapId = mapId;
      this.lobbySubject.next({ ...lobby });
    }
    this.indexOp({ type: 'setGmMap', mapId });
    await this.switchMap(mapId);
  }

  /** Background colour of the open map. */
  updateMapBackground(color: string): void {
    this.applyPatch({ path: 'backgroundColor', value: color });
  }

  /** Spawn point of the open map. */
  setSpawn(position: HexCoord): void {
    this.applyPatch({ path: 'spawn', value: position });
  }

  private applyIndex(index: Partial<LobbyData>): void {
    const lobby = this.lobby;
    if (!lobby) return;
    const { maps: _ignored, ...rest } = index;
    void _ignored;
    Object.assign(lobby, rest);
    lobby.mapIndex ??= [];
    lobby.mapFolders ??= [];
    lobby.playerLocations ??= {};
    this.lobbySubject.next({ ...lobby });
  }

  /**
   * Alias for switchMap for consistency.
   */
  async setActiveMap(mapId: string): Promise<void> {
    await this.switchMap(mapId);
  }

  // ============================================
  // Token Operations
  // ============================================

  /**
   * Add a token to the current map.
   */
  /**
   * Legt ein Token an und nummeriert Gleichnamige durch.
   *
   * Fünf Kultisten hießen alle nur "Kultist" — auf der Karte, im Kampf-Tracker und in den
   * NSC-Reitern des GM-Schreibtischs. Welcher Eintrag zu welchem Token gehört, war nicht zu
   * erkennen. Das erste Token bleibt unnummeriert; sobald ein zweites dazukommt, bekommt das
   * erste rückwirkend die 1, sonst stünde "Kultist" neben "Kultist 2".
   */
  addToken(token: Omit<Token, 'id'>): void {
    this.addTokens([token]);
  }

  /**
   * Several tokens in one patch (paste). A token may bring its own `id` — the paster needs it to
   * select the copies and to re-link children to their copied parents.
   */
  addTokens(newTokens: (Omit<Token, 'id'> & { id?: string })[]): void {
    let tokens = [...this.tokens];
    for (const token of newTokens) {
      const sameName = tokens.filter(t => t.name === token.name);

      let tag = token.tag;
      if (!tag && sameName.length > 0) {
        if (sameName.length === 1 && !sameName[0].tag) {
          tokens = tokens.map(t => (t.id === sameName[0].id ? { ...t, tag: '1' } : t));
        }
        const used = new Set(
          tokens.filter(t => t.name === token.name)
                .map(t => Number(t.tag))
                .filter(n => Number.isFinite(n)),
        );
        let next = 1;
        while (used.has(next)) next++;
        tag = String(next);
      }

      tokens.push({ ...token, id: token.id ?? generateId(), tag });
    }
    this.commitTokens(tokens);
  }

  /**
   * Shift a group of tokens by one hex offset, in one patch. Linked children of a moved token come
   * along even when they weren't selected: a translation keeps every offset and distance intact,
   * so the link constraints hold without being re-solved.
   */
  moveTokensBy(tokenIds: string[], delta: HexCoord): void {
    if (!delta.q && !delta.r) return;
    const moving = new Set(tokenIds);
    let grew = true;
    while (grew) {
      grew = false;
      for (const t of this.tokens) {
        if (!moving.has(t.id) && t.parentTokenId && moving.has(t.parentTokenId) && t.linkedTokenType !== 'free') {
          moving.add(t.id);
          grew = true;
        }
      }
    }
    const tokens = this.tokens.map(t => moving.has(t.id)
      ? { ...t, position: { q: t.position.q + delta.q, r: t.position.r + delta.r } }
      : t);
    this.commitTokens(tokens);
  }

  /** Remove several tokens in one patch. */
  removeTokens(tokenIds: string[]): void {
    const gone = new Set(tokenIds);
    this.commitTokens(this.tokens.filter(t => !gone.has(t.id)));
  }

  /** Setzt oder löscht die Kennzeichnung eines Tokens (GM tippt sie von Hand). */
  setTokenTag(tokenId: string, tag: string): void {
    const tokens = this.tokens.map(t =>
      t.id === tokenId ? { ...t, tag: tag.trim() || undefined } : t);
    this.commitTokens(tokens);
  }

  /**
   * Move a token to a new hex position.
   */
  moveToken(tokenId: string, position: HexCoord): void {
    const tokens = [...this.tokens];
    const index = tokens.findIndex(t => t.id === tokenId);
    if (index === -1) return;

    const oldPositions = new Map<string, HexCoord>(
      tokens.map(t => [t.id, { q: t.position.q, r: t.position.r }])
    );

    tokens[index] = { ...tokens[index], position };

    // If a distance-linked token is moved directly, treat the new placement as the new constraint.
    const movedToken = tokens[index];
    if (movedToken.parentTokenId && movedToken.linkedTokenType === 'keepOffset') {
      const parent = tokens.find(t => t.id === movedToken.parentTokenId);
      if (parent) {
        tokens[index] = {
          ...movedToken,
          linkedOffset: {
            q: position.q - parent.position.q,
            r: position.r - parent.position.r,
          },
        };
      }
    }

    if (movedToken.parentTokenId && movedToken.linkedTokenType === 'keepDistance') {
      const parent = tokens.find(t => t.id === movedToken.parentTokenId);
      if (parent) {
        tokens[index] = {
          ...movedToken,
          linkedDistance: this.axialDistance(parent.position, position),
        };
      }
    }

    const moveLinkedDescendants = (parentId: string): void => {
      const parent = tokens.find(t => t.id === parentId);
      if (!parent) return;
      const oldParentPosition = oldPositions.get(parentId) ?? parent.position;

      for (let i = 0; i < tokens.length; i++) {
        const child = tokens[i];
        if (child.parentTokenId !== parentId || child.linkedTokenType === 'free') {
          continue;
        }

        const oldChildPosition = oldPositions.get(child.id) ?? child.position;

        if (child.linkedTokenType === 'keepOffset') {
          const offset = child.linkedOffset ?? {
            q: oldChildPosition.q - oldParentPosition.q,
            r: oldChildPosition.r - oldParentPosition.r,
          };
          tokens[i] = {
            ...child,
            linkedOffset: offset,
            position: { q: parent.position.q + offset.q, r: parent.position.r + offset.r },
          };
          moveLinkedDescendants(child.id);
          continue;
        }

        if (child.linkedTokenType === 'keepDistance') {
          const desiredDistance = child.linkedDistance ?? this.axialDistance(oldParentPosition, oldChildPosition);
          const currentDistance = this.axialDistance(parent.position, oldChildPosition);

          if (currentDistance === desiredDistance) {
            tokens[i] = {
              ...child,
              linkedDistance: desiredDistance,
              position: oldChildPosition,
            };
            moveLinkedDescendants(child.id);
            continue;
          }

          const constrained = this.closestHexAtDistance(
            parent.position,
            oldChildPosition,
            desiredDistance,
            oldParentPosition
          );
          tokens[i] = {
            ...child,
            linkedDistance: desiredDistance,
            position: constrained,
          };
          moveLinkedDescendants(child.id);
        }
      }
    };

    moveLinkedDescendants(tokenId);

    this.commitTokens(tokens);
  }

  /**
   * Rotate a token and propagate rotation to keepOffset children.
   */
  rotateToken(tokenId: string, deltaDegrees: number): void {
    const tokens = [...this.tokens];
    const index = tokens.findIndex(t => t.id === tokenId);
    if (index === -1) return;

    const oldRotation = tokens[index].rotation ?? 0;
    const newRotation = ((oldRotation + deltaDegrees) % 360 + 360) % 360;
    tokens[index] = { ...tokens[index], rotation: newRotation };

    const parent = tokens[index];
    for (let i = 0; i < tokens.length; i++) {
      const child = tokens[i];
      if (child.parentTokenId !== tokenId) continue;

      if (child.linkedTokenType === 'keepOffset' && child.linkedOffset) {
        const rotatedOffset = this.rotateHexOffset(child.linkedOffset, deltaDegrees);
        tokens[i] = {
          ...child,
          linkedOffset: rotatedOffset,
          rotation: ((child.rotation ?? 0) + deltaDegrees + 360) % 360,
          position: {
            q: parent.position.q + rotatedOffset.q,
            r: parent.position.r + rotatedOffset.r,
          },
        };
      }
    }

    this.commitTokens(tokens);
  }

  private rotateHexOffset(offset: { q: number; r: number }, degrees: number): { q: number; r: number } {
    let q = offset.q;
    let r = offset.r;

    const normalized = ((Math.round(degrees / 60) % 6) + 6) % 6;
    for (let step = 0; step < normalized; step++) {
      const nextQ = -r;
      const nextR = q + r;
      q = nextQ;
      r = nextR;
    }

    return { q, r };
  }

  private axialDistance(a: HexCoord, b: HexCoord): number {
    const dq = b.q - a.q;
    const dr = b.r - a.r;
    return (Math.abs(dq) + Math.abs(dr) + Math.abs(dq + dr)) / 2;
  }

  private closestHexAtDistance(
    center: HexCoord,
    from: HexCoord,
    distance: number,
    oldCenter?: HexCoord
  ): HexCoord {
    if (distance <= 0) return { ...center };

    let best = { q: center.q + distance, r: center.r };
    let bestFromDist = this.axialDistance(from, best);
    let bestOldCenterDist = oldCenter ? this.axialDistance(best, oldCenter) : Number.MAX_SAFE_INTEGER;

    for (let dq = -distance; dq <= distance; dq++) {
      for (let dr = -distance; dr <= distance; dr++) {
        const candidate = { q: center.q + dq, r: center.r + dr };
        if (this.axialDistance(center, candidate) !== distance) continue;
        const fromDist = this.axialDistance(from, candidate);
        const oldCenterDist = oldCenter ? this.axialDistance(candidate, oldCenter) : Number.MAX_SAFE_INTEGER;

        if (
          fromDist < bestFromDist ||
          (fromDist === bestFromDist && oldCenterDist < bestOldCenterDist)
        ) {
          best = candidate;
          bestFromDist = fromDist;
          bestOldCenterDist = oldCenterDist;
        }
      }
    }

    return best;
  }

  /**
   * Update a token's properties.
   */
  updateToken(tokenId: string, updates: Partial<Omit<Token, 'id'>>): void {
    const tokens = [...this.tokens];
    const index = tokens.findIndex(t => t.id === tokenId);
    if (index === -1) return;

    tokens[index] = { ...tokens[index], ...updates };
    this.commitTokens(tokens);
  }

  /**
   * Remove a token from the map.
   */
  removeToken(tokenId: string): void {
    const tokens = this.tokens.filter(t => t.id !== tokenId);
    this.commitTokens(tokens);
  }

  // ============================================
  // Stroke Operations (Drawing)
  // ============================================

  /**
   * Next chronological draw order for strokes/bitmaps on the current map.
   */
  getNextDrawOrder(): number {
    let max = 0;
    for (const s of this.strokes) {
      max = Math.max(max, s.drawOrder ?? 0);
    }
    for (const b of this.drawBitmaps) {
      max = Math.max(max, b.drawOrder ?? 0);
    }
    return max + 1;
  }

  /**
   * Add a drawing stroke.
   */
  addStroke(stroke: Omit<Stroke, 'id'>): void {
    this.captureDrawSnapshot();

    const layerId = stroke.layerId || this.getActiveDrawLayerId();
    const newStroke: Stroke = {
      ...stroke,
      layerId,
      // Signed here rather than by the caller, so every stroke carries an author and "clear my
      // own" can tell them apart.
      author: stroke.author ?? this.currentAuthor(),
      drawOrder: stroke.drawOrder ?? this.getNextDrawOrder(),
      id: generateId(),
    };

    /*
     * Sent as one "create" op, never as the whole array: two people drawing at once each sent
     * the entire list before, and the second silently dropped the other's line. The inverse
     * (remove exactly this stroke) goes into the undo step.
     */
    this.commitList('strokes', [...this.strokes, newStroke], 'draw');
  }

  addDrawBitmap(bitmap: Omit<DrawBitmap, 'id'>): void {
    this.captureDrawSnapshot();
    const newBitmap: DrawBitmap = {
      ...bitmap,
      drawOrder: bitmap.drawOrder ?? this.getNextDrawOrder(),
      id: generateId(),
    };
    this.commitList('drawBitmaps', [...this.drawBitmaps, newBitmap], 'draw');
  }

  /**
   * Swap one bitmap for pieces that render identically (see `splitBitmapIntoChunks`). Not a user
   * edit, so no undo entry — Ctrl+Z must not bring the oversized original back. Refuses to drop
   * a bitmap without replacement.
   */
  replaceDrawBitmap(id: string, pieces: DrawBitmap[]): boolean {
    const index = this.drawBitmaps.findIndex(b => b.id === id);
    if (index < 0 || pieces.length === 0) return false;
    const drawBitmaps = [...this.drawBitmaps];
    drawBitmaps.splice(index, 1, ...pieces);
    this.commitList('drawBitmaps', drawBitmaps);
    return true;
  }

  /**
   * Apply multiple draw changes in one undo step (single UI notification).
   * `recordUndo: false` folds the change into the previous step — used when a lasso move is
   * placed, so one Strg+Z undoes lift and placement together.
   */
  applyDrawChanges(strokes: Stroke[], drawBitmaps: DrawBitmap[], recordUndo = true): void {
    if (recordUndo) this.captureDrawSnapshot();
    if (!this.currentMap) return;

    /*
     * Bitmaps BEFORE strokes. A lasso cut replaces strokes with a bitmap; when only the strokes
     * change reached the server (the bitmap one was over the socket size limit and dropped), the
     * strokes were deleted and their replacement never stored — drawings lost on reload. In this
     * order a lost second message leaves a duplicate at worst.
     *
     * Both as ops against the current lists: the caller's arrays were built from this client's
     * view, and only what it actually changed is sent — a stroke someone else drew meanwhile is
     * neither in the "before" nor removed.
     */
    this.commitList('drawBitmaps', drawBitmaps, 'draw');
    this.commitList('strokes', strokes, 'draw');
  }

  /**
   * Add a texture stroke.
   */
  addTextureStroke(textureStroke: Omit<TextureStroke, 'id'>): void {
    const newTextureStroke: TextureStroke = {
      ...textureStroke,
      id: generateId(),
    };

    this.commitList('textureStrokes', [...this.textureStrokes, newTextureStroke]);
  }

  /**
   * Clear all texture strokes and tiles.
   */
  clearAllTextures(): void {
    this.commitList('textureStrokes', []);
    this.commitList('textureTiles', []);
  }

  /**
   * Update texture tiles (tile-based texture system). Recorded into the texture undo step
   * opened by `captureTextureTileSnapshot`.
   */
  updateMapTiles(tiles: TextureTile[]): void {
    this.commitList('textureTiles', tiles, 'texture');
  }

  /**
   * Remove a specific stroke by ID (for eraser).
   */
  removeStroke(strokeId: string): void {
    // Only this stroke is removed — the whole array from this view also deleted whatever
    // anyone else had drawn since it last updated.
    this.commitList('strokes', this.strokes.filter(s => s.id !== strokeId));
  }

  /**
   * Undo the last stroke — only this client's own changes in that step.
   */
  undoStroke(): boolean {
    if (this.drawUndoHistory.length === 0) return false;
    this.applyUndoStep(this.drawUndoHistory.pop()!);
    return true;
  }

  /**
   * Open a texture undo step. Call this BEFORE starting a texture stroke.
   */
  captureTextureTileSnapshot(): void {
    this.textureTileUndoHistory.push([]);
    if (this.textureTileUndoHistory.length > this.MAX_UNDO) {
      this.textureTileUndoHistory.shift();
    }
  }

  /**
   * Undo the last texture tile changes — only this client's own.
   */
  undoTextureTiles(): boolean {
    if (this.textureTileUndoHistory.length === 0) return false;
    this.applyUndoStep(this.textureTileUndoHistory.pop()!);
    return true;
  }

  /**
   * Delete an image from the current map.
   */
  deleteImage(imageId: string): void {
    const images = this.images.filter(img => img.id !== imageId);
    this.commitList('images', images);
  }

  /**
   * Clear strokes on a draw layer.
   *
   * `scope` decides whose: 'all' empties the layer, 'mine' removes only the strokes `author`
   * drew. Players only ever get 'mine' — the trash button used to wipe the active layer for
   * everyone, so a player tidying up their own scribble took the GM's markings with it.
   *
   * Raster regions (`drawBitmaps`) carry no per-stroke identity, so they are only touched by
   * an 'all' clear.
   */
  clearStrokes(layerId?: string, scope: 'all' | 'mine' = 'all', author?: string, isGM = false): void {
    const targetId = layerId || this.getActiveDrawLayerId();
    const onLayer = (s: Stroke) => (s.layerId || targetId) === targetId;

    const doomed = (s: Stroke) =>
      onLayer(s) && (scope === 'all' || isStrokeBy(s, author ?? '', isGM));
    const hasStrokes = this.strokes.some(doomed);
    const hasBitmaps = scope === 'all' && this.drawBitmaps.some(b => b.layerId === targetId);
    if (!hasStrokes && !hasBitmaps) return;

    this.captureDrawSnapshot();

    this.commitList('strokes', this.strokes.filter(s => !doomed(s)), 'draw');
    if (scope === 'all') {
      this.commitList('drawBitmaps', this.drawBitmaps.filter(b => b.layerId !== targetId), 'draw');
    }
  }

  /**
   * Add a fog of war stroke.
   */
  addFogStroke(stroke: Omit<Stroke, 'id'>): void {
    const newStroke: Stroke = { ...stroke, id: generateId() };
    this.commitList('fogStrokes', [...this.fogStrokes, newStroke]);
  }

  /**
   * Clear all fog of war strokes.
   */
  clearFog(): void {
    if (this.fogStrokes.length === 0) return;
    this.commitList('fogStrokes', []);
  }

  /** Whether the current map starts fully fogged (the default — see `LobbyMap.fogOff`). */
  get fogCovered(): boolean {
    return !this.currentMap?.fogOff;
  }

  setFogCovered(covered: boolean): void {
    if (this.fogCovered === covered) return;
    this.applyPatch({ path: 'fogOff', value: !covered });
  }

  /**
   * Uniform fog everywhere: `covered` fogs the whole map, otherwise reveals it. Strokes go too —
   * left over, painted fog would survive "alles aufdecken" and erased holes "alles verdecken".
   */
  setFogEverywhere(covered: boolean): void {
    this.setFogCovered(covered);
    this.clearFog();
  }

  // ============================================
  // Image Operations (Map Background)
  // ============================================

  /**
   * Add an image to the map.
   * @param imageId - The image ID from ImageService (not base64!)
   * @returns The generated MapImage ID
   */
  addImage(imageId: string, x: number, y: number, width: number, height: number): string {
    const map = this.currentMap;
    if (!map) throw new Error('No current map');

    // Use active layer, or find first image layer, or create one
    let targetLayerId = map.activeLayerId;
    
    if (!targetLayerId || !map.layers || map.layers.length === 0) {
      // Create default layers if none exist
      const imageLayerId = this.addLayer('image', 'Images');
      targetLayerId = imageLayerId;
    } else {
      // Verify active layer is an image layer
      const activeLayer = map.layers.find(l => l.id === targetLayerId);
      if (!activeLayer || activeLayer.type !== 'image') {
        // Find first image layer
        const imageLayer = map.layers.find(l => l.type === 'image');
        if (imageLayer) {
          targetLayerId = imageLayer.id;
        } else {
          // Create image layer
          targetLayerId = this.addLayer('image', 'Images');
        }
      }
    }

    const newImage: MapImage = {
      id: generateId(),
      imageId,
      x,
      y,
      width,
      height,
      rotation: 0,
      zIndex: Math.max(0, ...this.images.map(i => i.zIndex)) + 1,
      layer: 'foreground', // Legacy property (DEPRECATED)
      layerId: targetLayerId,
    };

    const images = [...this.images, newImage];
    this.commitList('images', images);
    return newImage.id;
  }

  /**
   * Update an image's transform properties with debouncing.
   * Prevents WebSocket disconnection during rapid updates (dragging/transforming).
   */
  updateImage(id: string, updates: Partial<Omit<MapImage, 'id' | 'imageId'>>): void {
    // Update local state immediately for responsive UI
    const images = [...this.images];
    const index = images.findIndex(i => i.id === id);
    if (index === -1) return;

    images[index] = { ...images[index], ...updates };
    this.updateLocalImages(images);

    // Queue the update for debounced sending
    const currentPending = this.pendingImageUpdates.get(id) || {};
    this.pendingImageUpdates.set(id, { ...currentPending, ...updates });
    this.scheduleImageUpdate();
  }

  /**
   * Schedule a debounced image update to prevent overwhelming WebSocket.
   */
  private scheduleImageUpdate(): void {
    if (this.imageUpdateTimeout) {
      clearTimeout(this.imageUpdateTimeout);
    }

    this.imageUpdateTimeout = setTimeout(() => {
      this.flushPendingImageUpdates();
      this.imageUpdateTimeout = null;
    }, this.IMAGE_UPDATE_DEBOUNCE_MS);
  }

  /**
   * Flush all pending image updates to WebSocket.
   */
  private flushPendingImageUpdates(): void {
    if (this.pendingImageUpdates.size === 0) return;

    const images = [...this.images];
    let hasChanges = false;

    for (const [id, updates] of this.pendingImageUpdates.entries()) {
      const index = images.findIndex(i => i.id === id);
      if (index !== -1) {
        images[index] = { ...images[index], ...updates };
        hasChanges = true;
      }
    }

    if (hasChanges) {
      this.commitList('images', images);
    }

    this.pendingImageUpdates.clear();
  }

  /**
   * Update local images state without sending to server.
   * Used for optimistic UI updates during debounce period.
   */
  private updateLocalImages(images: MapImage[]): void {
    const lobby = this.lobby;
    if (!lobby || !this.currentMapId) return;

    const map = lobby.maps[this.currentMapId];
    if (!map) return;

    const updatedMap: LobbyMap = { ...map, images };
    const updatedLobby: LobbyData = {
      ...lobby,
      maps: { ...lobby.maps, [this.currentMapId]: updatedMap },
    };

    this.lobbySubject.next(updatedLobby);
  }

  /**
   * Remove an image from the map.
   */
  removeImage(id: string): void {
    const images = this.images.filter(i => i.id !== id);
    this.commitList('images', images);
  }

  // Z-index management
  moveImageForward(id: string): void {
    const images = [...this.images];
    const current = images.find(i => i.id === id);
    if (!current) return;

    const higherImages = images.filter(i => i.zIndex > current.zIndex);
    if (higherImages.length === 0) return;

    const nextZ = Math.min(...higherImages.map(i => i.zIndex));
    current.zIndex = nextZ + 0.5;

    this.normalizeZIndices(images);
    this.commitList('images', images);
  }

  moveImageBackward(id: string): void {
    const images = [...this.images];
    const current = images.find(i => i.id === id);
    if (!current) return;

    const lowerImages = images.filter(i => i.zIndex < current.zIndex);
    if (lowerImages.length === 0) return;

    const prevZ = Math.max(...lowerImages.map(i => i.zIndex));
    current.zIndex = prevZ - 0.5;

    this.normalizeZIndices(images);
    this.commitList('images', images);
  }

  moveImageToFront(id: string): void {
    const images = [...this.images];
    const index = images.findIndex(i => i.id === id);
    if (index === -1) return;

    const targetImage = images[index];
    const targetLayer = targetImage.layer || 'background';

    // Find max zIndex within the same layer
    const maxZ = Math.max(0, ...images
      .filter(i => (i.layer || 'background') === targetLayer)
      .map(i => i.zIndex));
    
    images[index] = { ...images[index], zIndex: maxZ + 1 };
    this.commitList('images', images);
  }

  moveImageToBack(id: string): void {
    const images = [...this.images];
    const index = images.findIndex(i => i.id === id);
    if (index === -1) return;

    const targetImage = images[index];
    const targetLayer = targetImage.layer || 'background';

    // Find min zIndex within the same layer
    const minZ = Math.min(0, ...images
      .filter(i => (i.layer || 'background') === targetLayer)
      .map(i => i.zIndex));
    
    images[index] = { ...images[index], zIndex: minZ - 1 };
    this.commitList('images', images);
  }

  toggleImageLayer(id: string): void {
    const images = [...this.images];
    const index = images.findIndex(i => i.id === id);
    if (index === -1) return;

    const currentLayer = images[index].layer || 'background';
    const newLayer = currentLayer === 'foreground' ? 'background' : 'foreground';
    
    images[index] = { ...images[index], layer: newLayer };
    this.commitList('images', images);
  }

  private normalizeZIndices(images: MapImage[]): void {
    const sorted = [...images].sort((a, b) => a.zIndex - b.zIndex);
    sorted.forEach((img, idx) => {
      const original = images.find(i => i.id === img.id);
      if (original) original.zIndex = idx;
    });
  }

  // ============================================
  // Layer Management
  // ============================================

  /**
   * Get layers for current map.
   * Layers are created during migration in migrateLobby().
   */
  get layers(): Layer[] {
    const map = this.currentMap;
    if (!map) {
      console.log('[LobbyStore] layers getter: no current map');
      return [];
    }
    const layers = map.layers || [];
    console.log('[LobbyStore] layers getter: returning', layers.length, 'layers for map', map.id, ':', layers.map(l => l.name));
    return layers;
  }

  /**
   * Get active layer ID for current map.
   */
  get activeLayerId(): string | null {
    return this.currentMap?.activeLayerId || null;
  }

  /**
   * Add a new layer to the current map.
   */
  addLayer(type: LayerType, name?: string): string {
    const map = this.currentMap;
    if (!map) throw new Error('No current map');

    // Initialize layers if needed
    if (!map.layers) {
      map.layers = [];
      map.activeLayerId = undefined;
    }

    const maxZIndex = map.layers.length > 0 
      ? Math.max(...map.layers.map(l => l.zIndex)) 
      : -1;

    const newLayer: Layer = {
      id: generateId(),
      name: name || (type === 'image' ? 'Images' : type === 'texture' ? 'Textures' : 'Drawing') + ` ${map.layers.length + 1}`,
      type,
      visible: true,
      locked: false,
      zIndex: maxZIndex + 1,
      createdAt: Date.now(),
    };

    const layers = [...map.layers, newLayer];
    this.commitList('layers', layers);

    // Draw layers become active when created
    if (type === 'draw' || !map.activeLayerId) {
      this.applyPatch({ path: 'activeLayerId', value: newLayer.id });
    }

    return newLayer.id;
  }

  /**
   * Delete a layer and all its content.
   */
  deleteLayer(layerId: string): void {
    const map = this.currentMap;
    if (!map || !map.layers) return;

    const layers = map.layers.filter(l => l.id !== layerId);
    const deletedLayer = map.layers.find(l => l.id === layerId);
    if (!deletedLayer) return;

    // Draw layers: require at least one remaining
    if (deletedLayer.type === 'draw') {
      const remainingDraw = layers.filter(l => l.type === 'draw');
      if (remainingDraw.length === 0) {
        console.warn('[LobbyStore] Cannot delete the only draw layer');
        return;
      }
    } else if (layers.length === 0) {
      console.warn('[LobbyStore] Cannot delete the only layer');
      return;
    }

    this.commitList('layers', layers);

    // Remove all images and tiles on this layer
    const images = this.images.filter(img => img.layerId !== layerId);
    if (images.length !== this.images.length) {
      this.commitList('images', images);
    }

    const tiles = (map.textureTiles || []).filter(tile => tile.layerId !== layerId);
    if (tiles.length !== (map.textureTiles || []).length) {
      this.commitList('textureTiles', tiles);
    }

    // Remove draw content on this layer
    if (deletedLayer.type === 'draw') {
      this.commitList('drawBitmaps', this.drawBitmaps.filter(b => b.layerId !== layerId));
      this.commitList('strokes', this.strokes.filter(s => s.layerId !== layerId));
    }

    // Switch active layer if needed
    if (map.activeLayerId === layerId) {
      this.applyPatch({ path: 'activeLayerId', value: layers[0]?.id || null });
    }
  }

  /**
   * Rename a layer.
   */
  renameLayer(layerId: string, name: string): void {
    const map = this.currentMap;
    if (!map || !map.layers) return;

    const layers = [...map.layers];
    const index = layers.findIndex(l => l.id === layerId);
    if (index === -1) return;

    layers[index] = { ...layers[index], name };
    this.commitList('layers', layers);
  }

  /**
   * Toggle layer visibility.
   */
  toggleLayerVisibility(layerId: string): void {
    const map = this.currentMap;
    if (!map || !map.layers) return;

    const layers = [...map.layers];
    const index = layers.findIndex(l => l.id === layerId);
    if (index === -1) return;

    layers[index] = { ...layers[index], visible: !layers[index].visible };
    this.commitList('layers', layers);
  }

  /**
   * Toggle layer lock state.
   */
  toggleLayerLock(layerId: string): void {
    const map = this.currentMap;
    if (!map || !map.layers) return;

    const layers = [...map.layers];
    const index = layers.findIndex(l => l.id === layerId);
    if (index === -1) return;

    layers[index] = { ...layers[index], locked: !layers[index].locked };
    this.commitList('layers', layers);
  }

  /**
   * Set the active layer for new content.
   */
  setActiveLayer(layerId: string): void {
    this.applyPatch({ path: 'activeLayerId', value: layerId });
  }

  /**
   * Reorder layers (update all zIndex values).
   */
  reorderLayers(reorderedLayers: Layer[]): void {
    this.commitList('layers', reorderedLayers);
  }

  // ============================================
  // Image Library Operations
  // ============================================

  /**
   * Add an image to the GLOBAL reusable library (NEW: shared across all lobbies).
   * Uploads the image to the server first.
   */
  async addLibraryImage(source: string | File, name: string): Promise<LibraryImage> {
    const imageId = typeof source === 'string'
      ? await this.imageService.uploadImage(source)
      : await this.imageService.uploadImageFile(source, source.name);
    
    const newImage: LibraryImage = {
      id: generateId(),
      name,
      imageId,
      width: 200,
      height: 200,
      createdAt: Date.now(),
    };

    // Add to GLOBAL library (signal)
    const current = this.imageLibrarySignal();
    this.imageLibrarySignal.set([...current, newImage]);
    this.saveImageLibrary(); // Persist to localStorage

    console.log('[LobbyStore] Added image to GLOBAL library:', name);
    return newImage;
  }

  /**
   * Update a library image's name (NEW: updates GLOBAL library).
   */
  async updateLibraryImage(id: string, name: string): Promise<void> {
    const current = this.imageLibrarySignal();
    const index = current.findIndex(i => i.id === id);
    if (index === -1) return;

    const updated = [...current];
    updated[index] = { ...updated[index], name };
    this.imageLibrarySignal.set(updated);
    this.saveImageLibrary(); // Persist to localStorage
    console.log('[LobbyStore] Updated image in GLOBAL library:', name);
  }

  /**
   * Remove an image from the library (NEW: removes from GLOBAL library).
   */
  async removeLibraryImage(id: string): Promise<void> {
    const current = this.imageLibrarySignal();
    this.imageLibrarySignal.set(current.filter(i => i.id !== id));
    this.saveImageLibrary(); // Persist to localStorage
    console.log('[LobbyStore] Removed image from GLOBAL library');
  }

  /**
   * Add a texture to the global texture library.
   * Uploads the texture to the server first.
   */
  async addLibraryTexture(base64Data: string, name: string, tileSize: number = 100): Promise<LibraryTexture> {
    // Upload to global library (uploads file and adds metadata)
    const newTexture = await this.textureService.addToTextureLibrary(base64Data, name, tileSize);
    
    // Update local state
    const currentLibrary = this.textureLibrarySignal();
    this.textureLibrarySignal.set([...currentLibrary, newTexture]);

    return newTexture;
  }

  // ============================================
  // Wall Operations
  // ============================================

  /**
   * Add a wall at a hex position.
   */
  addWall(hex: HexCoord): void {
    const exists = this.walls.some(w => w.q === hex.q && w.r === hex.r);
    if (exists) return;

    const walls = [...this.walls, { q: hex.q, r: hex.r }];
    this.commitList('walls', walls);
  }

  /**
   * Remove a wall from a hex position.
   */
  removeWall(hex: HexCoord): void {
    const walls = this.walls.filter(w => !(w.q === hex.q && w.r === hex.r));
    this.commitList('walls', walls);
  }

  /**
   * Toggle a wall at a hex position.
   */
  toggleWall(hex: HexCoord): void {
    const exists = this.walls.some(w => w.q === hex.q && w.r === hex.r);
    if (exists) {
      this.removeWall(hex);
    } else {
      this.addWall(hex);
    }
  }

  /**
   * Clear all walls.
   */
  clearWalls(): void {
    this.commitList('walls', []);
  }

  /**
   * Apply a batch of wall changes at once (add/remove multiple walls in one save).
   * This prevents flickering and server overload from per-hex saves.
   */
  applyWallBatch(changes: { hex: HexCoord; action: 'add' | 'remove' }[]): void {
    let walls = [...this.walls];
    
    for (const change of changes) {
      if (change.action === 'add') {
        const exists = walls.some(w => w.q === change.hex.q && w.r === change.hex.r);
        if (!exists) {
          walls.push({ q: change.hex.q, r: change.hex.r });
        }
      } else {
        walls = walls.filter(w => !(w.q === change.hex.q && w.r === change.hex.r));
      }
    }
    
    this.commitList('walls', walls);
  }

  /**
   * Clean up orphaned images on the server and refresh the lobby.
   */
  async cleanupOrphanedImages(): Promise<void> {
    try {
      console.log('[LobbyStore] Starting image cleanup...');
      const response = await fetch('http://localhost:3000/api/images/cleanup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      
      if (response.ok) {
        const result = await response.json();
        console.log('[LobbyStore] Cleanup result:', result);
        
        // Refresh the lobby after cleanup
        if (this.worldName) {
          await this.loadLobby(this.worldName);
        }
      } else {
        console.error('[LobbyStore] Cleanup failed:', response.statusText);
      }
    } catch (error) {
      console.error('[LobbyStore] Error during cleanup:', error);
    }
  }

  // ============================================
  // Patch System
  // ============================================

  /**
   * Apply a patch locally and send to server.
   * Ensures socket is connected before broadcasting.
   */
  private applyPatch(patch: JsonPatch): void {
    const map = this.currentMap;
    if (!map) {
      console.warn('[LobbyStore] ⚠️ Cannot apply patch - no current map');
      return;
    }

    // Captured now: by the time the socket is ready the user may have switched maps, and the
    // patch would land on the wrong one.
    const mapId = this.currentMapId;
    const opId = this.trackOwn({ mapId, patch });

    // Apply locally
    this.applyJsonPatch(map, patch);
    this.publishLocalChange(map);

    /*
     * The patch itself is what persists: the gateway applies it to the map file server-side.
     * While offline the socket service queues it and sends it on reconnect.
     *
     * This used to ALSO POST the entire lobby on every patch, and the server writes every map in
     * that payload back to disk — so each client continuously overwrote the shared map with its
     * own view. A later "fallback" full save when the socket was down could never run
     * (`ensureConnected` does not reject) and would have done the same; it is gone.
     */
    // A replaced list/object carries the revision it was built on; the server refuses it if
    // someone else changed that key since (WriteGuardService).
    const baseRev = isStructuralPatch(patch) ? this.mapRev ?? undefined : undefined;
    this.socket.sendPatch(this.worldName, mapId, patch, opId, baseRev);
  }

  /** Token changes: per-token field ops, never the whole array (see `commitList`). */
  private commitTokens(next: Token[]): void {
    this.commitList('tokens', next);
  }

  /**
   * Write a map list as per-element ops, never as the whole array (see token-ops.util).
   * Callers build the next array exactly as before; only the difference is sent, so nothing
   * someone else added or changed meanwhile is overwritten.
   *
   * `undo`: record the inverse into the open draw/texture undo step.
   */
  private commitList<T>(path: MapListPath, next: T[], undo?: 'draw' | 'texture'): void {
    const map = this.currentMap;
    if (!map) return;
    const m = map as unknown as Record<string, T[]>;
    const key = listKeyFor(path);
    const prev = m[path] ?? [];
    const ops = diffList(prev, next, key);
    if (!ops.length) return;
    const after = applyListOps(prev, ops, key);
    if (undo) this.recordUndo(undo, path, diffList(after, prev, key));

    const mapId = this.currentMapId;
    const opId = this.trackOwn({ mapId, ops, listPath: path });
    m[path] = after;
    this.publishLocalChange(map);
    if (path === 'tokens') this.socket.sendTokenOps(this.worldName, mapId, ops as TokenOp[], opId);
    else this.socket.sendListOps(this.worldName, mapId, path, ops, opId);
  }

  private applyRemoteListOps(path: string, ops: ListOp[]): void {
    const map = this.currentMap;
    if (!map) return;
    const m = map as unknown as Record<string, unknown[]>;
    m[path] = applyListOps(m[path] ?? [], ops, listKeyFor(path));
    map.updatedAt = Date.now();
    const lobby = this.lobby;
    if (lobby) {
      lobby.maps[this.currentMapId] = { ...map };
      this.lobbySubject.next({ ...lobby });
    }
  }

  /** Push a locally changed map to subscribers. */
  private publishLocalChange(map: LobbyMap): void {
    map.updatedAt = Date.now();
    const lobby = this.lobby;
    if (lobby) {
      lobby.maps[this.currentMapId] = { ...map };
      lobby.updatedAt = Date.now();
      this.lobbySubject.next({ ...lobby });
    }
  }

  /**
   * Apply a patch received from another client.
   */
  private applyRemotePatch(patch: JsonPatch): void {
    const map = this.currentMap;
    if (!map) {
      console.warn('[LobbyStore] ⚠️ Cannot apply remote patch - no current map');
      return;
    }

    // Trust the remote patch as source of truth (last write wins)
    // Echo detection ensures we don't overwrite our own changes
    this.applyJsonPatch(map, patch);
    map.updatedAt = Date.now();

    const lobby = this.lobby;
    if (lobby) {
      lobby.maps[this.currentMapId] = { ...map };
      this.lobbySubject.next({ ...lobby });
    }
  }

  /**
   * Apply a JSON patch to a target object.
   */
  /**
   * Delegated to the shared implementation so this store cannot drift from the others — that
   * drift is what swallowed appended strokes.
   */
  private applyJsonPatch(target: any, patch: JsonPatch): void {
    applyJsonPatchTo(target, patch);
  }

  // ============================================
  // Filesystem copies
  // ============================================
  //
  // There is no client autosave any more. It POSTed the whole map (15 MB on the 2026-11-29
  // session map) from EVERY client five seconds after any change — ~1500 uploads of 1–17 s per
  // session, enough to saturate connections and time sockets out. The server now keeps rotating
  // snapshots of each map itself (DataService.snapshotMapIfDue).

  /**
   * Manually save the current map to filesystem (for user-triggered saves).
   */
  async manualSave(): Promise<boolean> {
    const map = this.currentMap;
    if (!map || !this.worldName) {
      return false;
    }
    return await this.mapStorage.saveMap(this.worldName, map.name, map);
  }

  /**
   * Create a backup of the current map.
   */
  async createBackup(): Promise<boolean> {
    const map = this.currentMap;
    if (!map || !this.worldName) {
      return false;
    }

    // Save current state first
    await this.manualSave();

    // Then create backup
    return await this.mapStorage.backupMap(this.worldName, map.name);
  }

  /**
   * Load a map from filesystem (fallback if WebSocket/API fails).
   */
  async loadFromFilesystem(worldName: string, mapName: string): Promise<LobbyMap | null> {
    return await this.mapStorage.loadMap(worldName, mapName);
  }
}
