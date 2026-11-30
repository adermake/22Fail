import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { DataService, JsonPatch, PatchAudit } from './data.service';
import { LobbyIndexOp } from './lobby-index';
import { SOCKET_MAX_BUFFER_BYTES } from './socket-options';
import { JournalService } from './journal.service';
import { MAP_LIST_PATHS, TokenOp } from './token-ops';
import { approxSize } from './patch-summary';
import { RevStamp, WriteGuardService } from './write-guard.service';

@WebSocketGateway({
  cors: { origin: '*' }, // for dev, restrict later
  maxHttpBufferSize: SOCKET_MAX_BUFFER_BYTES,
})
export class BattleMapGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer() server: Server;

  // Transient per-map measurements: mapId → (socketId → MeasurementLine)
  private activeMeasurements = new Map<
    string,
    Map<
      string,
      {
        id: string;
        start: { x: number; y: number };
        end: { x: number; y: number };
        createdBy: string;
      }
    >
  >();
  private activeWorldMapMeasurements = new Map<
    string,
    Map<
      string,
      {
        id: string;
        start: { x: number; y: number };
        end: { x: number; y: number };
        createdBy: string;
      }
    >
  >();

  constructor(
    private readonly dataService: DataService,
    private readonly journal: JournalService,
    private readonly guard: WriteGuardService,
  ) {}

  // Connects/disconnects are journaled once, with reason, by DiagnosticsGateway.
  handleConnection() {}

  handleDisconnect(client: Socket) {
    // Clean up any active measurements for this client and notify map rooms
    for (const [mapId, measurements] of this.activeMeasurements.entries()) {
      if (measurements.has(client.id)) {
        measurements.delete(client.id);
        const remaining = Array.from(measurements.values());
        this.server.to(`map-${mapId}`).emit('measurementUpdate', remaining);
      }
    }
    for (const [
      worldName,
      measurements,
    ] of this.activeWorldMapMeasurements.entries()) {
      if (measurements.has(client.id)) {
        measurements.delete(client.id);
        const remaining = Array.from(measurements.values());
        this.server
          .to(`worldmap-${worldName}`)
          .emit('worldMapMeasurementUpdate', remaining);
      }
    }
  }

  // Join a lobby room (for world-level coordination)
  @SubscribeMessage('joinLobby')
  joinLobby(
    @MessageBody() data: { worldName: string },
    @ConnectedSocket() client: Socket,
  ) {
    const room = `lobby-${data.worldName}`;
    client.join(room);
    this.journal.log('join', { ...this.journal.who(client), room });
  }

  // Join a specific map room within a lobby
  @SubscribeMessage('joinMap')
  joinMap(
    @MessageBody() data: { worldName: string; mapId: string },
    @ConnectedSocket() client: Socket,
  ) {
    const room = `map-${data.mapId}`;
    // One map at a time. A client used to stay in every map room it ever visited and applied
    // their patches to whatever map it had open — edits leaked across maps.
    for (const joined of [...client.rooms]) {
      if (joined.startsWith('map-') && joined !== room) client.leave(joined);
    }
    client.join(room);
    this.journal.log('join', { ...this.journal.who(client), room, world: data.worldName });
  }

  /** Map management (folders, order, rename, delete, send players, background) — server-owned. */
  @SubscribeMessage('lobbyIndexOp')
  handleLobbyIndexOp(
    @MessageBody() data: { worldName: string; op: LobbyIndexOp },
    @ConnectedSocket() client: Socket,
  ) {
    if (!data?.worldName || !data.op) return;
    const result = this.dataService.applyLobbyIndexOp(data.worldName, data.op);
    const op = data.op as unknown as Record<string, unknown>;
    this.journal.log('lobbyIndexOp', {
      ...this.journal.who(client),
      world: data.worldName,
      op: op['type'],
      mapId: op['mapId'],
      characterIds: op['characterIds'],
      applied: !!result,
    });
    if (!result) return;
    this.server.to(`lobby-${data.worldName}`).emit('lobbyIndexChanged', result.index);
    for (const { mapId, patch } of result.mapPatches) {
      const rev = this.guard.record(
        WriteGuardService.mapKey(data.worldName, mapId), WriteGuardService.topOf(patch.path), 'server',
      );
      this.server.to(`map-${mapId}`).emit('battleMapPatched', { ...patch, mapId, rev });
    }
  }

  // Join a battle map "room" (legacy support)
  @SubscribeMessage('joinBattleMap')
  joinBattleMap(
    @MessageBody() data: { worldName: string; battleMapId: string },
    @ConnectedSocket() client: Socket,
  ) {
    const room = `battlemap-${data.battleMapId}`;
    client.join(room);
    console.log(
      `Client ${client.id} joined battle map ${data.battleMapId} in world ${data.worldName}`,
    );
  }

  // Receive a patch from a client
  @SubscribeMessage('patchBattleMap')
  handlePatch(
    @MessageBody()
    data: {
      worldName: string; battleMapId: string; patch: JsonPatch; opId?: string; baseRev?: RevStamp;
    },
    @ConnectedSocket() client: Socket,
  ) {
    /*
     * Never console-log `data`: a lobby patch can carry every stroke and base64 PNG on the map.
     * The journal gets a before → after summary with the sender instead.
     */
    const { worldName, battleMapId, patch, opId, baseRev } = data;
    if (!worldName || !battleMapId || !patch) return;
    const started = Date.now();
    const docKey = WriteGuardService.mapKey(worldName, battleMapId);
    const top = WriteGuardService.topOf(patch.path);
    const who = {
      ...this.journal.who(client),
      world: worldName,
      mapId: battleMapId,
      opId,
      inRoom: client.rooms.has(`map-${battleMapId}`),
    };

    // A replaced list/object built on an outdated copy would undo someone else's change.
    const structural = WriteGuardService.isStructural(patch);
    const verdict = structural ? this.guard.check(docKey, top, baseRev, client.id) : 'ok';
    if (verdict === 'stale') {
      const stamp = this.guard.stamp(docKey);
      this.journal.warn('writeRejected', { ...who, doc: 'map', path: top, baseRev, rev: stamp },
        `${String(who.user ?? who.sid)}: stale ${top} write on map ${battleMapId} refused`);
      client.emit('writeRejected', {
        doc: 'map', mapId: battleMapId, path: top, opId,
        value: this.dataService.mapValue(worldName, battleMapId, top), rev: stamp,
      });
      return;
    }

    const audit: PatchAudit = {};
    this.dataService.applyPatchToMap(worldName, battleMapId, patch, audit);
    const rev = this.guard.record(docKey, top, client.id);

    this.journal.logWrite('mapPatch', who, audit.summary, {
      bytes: approxSize(patch?.value),
      ms: Date.now() - started,
      rev: rev.rev,
      ...(structural && verdict === 'unguarded' ? { unguarded: true } : {}),
    });

    // Broadcast patch to all clients in the same map room. The map id travels with it so a client
    // mid-switch can tell a patch for the old map from one for the new; the op id lets the sender
    // recognise its own echo (an id-set hash could not tell two token moves apart).
    const mapRoom = `map-${battleMapId}`;
    this.server.to(mapRoom).emit('battleMapPatched', { ...patch, mapId: battleMapId, opId, rev });

    // Also broadcast to legacy battlemap room for backward compatibility
    const battleMapRoom = `battlemap-${battleMapId}`;
    this.server.to(battleMapRoom).emit('battleMapPatched', patch);
  }

  /** Field-level token changes (see token-ops.ts) — what token moves and edits now send. */
  @SubscribeMessage('tokenOps')
  handleTokenOps(
    @MessageBody()
    data: { worldName: string; mapId: string; ops: TokenOp[]; opId?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const { worldName, mapId, ops, opId } = data ?? ({} as typeof data);
    this.applyListOps(client, worldName, mapId, 'tokens', ops, opId);
  }

  /** Per-element changes to any other map list: strokes, bitmaps, fog, images, layers, tiles, walls. */
  @SubscribeMessage('listOps')
  handleListOps(
    @MessageBody()
    data: { worldName: string; mapId: string; path: string; ops: TokenOp[]; opId?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const { worldName, mapId, path, ops, opId } = data ?? ({} as typeof data);
    this.applyListOps(client, worldName, mapId, path, ops, opId);
  }

  /**
   * Ops say exactly which elements change, so they are never refused as stale — they cannot undo
   * anything they do not name. They still bump the revision, so a stale whole-list write that
   * arrives afterwards is caught.
   */
  private applyListOps(
    client: Socket, worldName: string, mapId: string, path: string, ops: TokenOp[], opId?: string,
  ): void {
    if (!worldName || !mapId || !MAP_LIST_PATHS.has(path) || !Array.isArray(ops)) return;
    const started = Date.now();
    const audit: PatchAudit = {};
    const ok = this.dataService.applyListOpsToMap(worldName, mapId, path, ops, audit);
    const rev = ok
      ? this.guard.record(WriteGuardService.mapKey(worldName, mapId), path, client.id)
      : undefined;
    this.journal.logWrite(path === 'tokens' ? 'tokenOps' : 'listOps', {
      ...this.journal.who(client),
      world: worldName,
      mapId,
      opId,
      inRoom: client.rooms.has(`map-${mapId}`),
    }, audit.summary, { ops: ops.length, ok, ms: Date.now() - started, rev: rev?.rev });
    if (!ok) return;
    if (path === 'tokens') {
      this.server.to(`map-${mapId}`).emit('mapTokenOps', { mapId, ops, opId, rev });
    } else {
      this.server.to(`map-${mapId}`).emit('mapListOps', { mapId, path, ops, opId, rev });
    }
  }

  // Broadcast a patch to all clients in a battle map room
  broadcastPatch(battleMapId: string, patch: JsonPatch) {
    if (this.server) {
      const room = `battlemap-${battleMapId}`;
      this.server.to(room).emit('battleMapPatched', patch);
    }
  }

  // Switch all viewers to a specific map (DM broadcast)
  @SubscribeMessage('switchMainView')
  handleSwitchMainView(
    @MessageBody() data: { worldName: string; mapId: string },
    @ConnectedSocket() client: Socket,
  ) {
    const { worldName, mapId } = data;
    console.log(
      `[BATTLEMAP GATEWAY] DM switching main view for ${worldName} to map ${mapId}`,
    );

    // Broadcast to all clients in the lobby room
    const room = `lobby-${worldName}`;
    this.server.to(room).emit('mainViewChanged', { mapId });

    console.log(`[BATTLEMAP GATEWAY] Broadcasted mainViewChanged to ${room}`);
  }

  @SubscribeMessage('joinWorldMap')
  joinWorldMap(
    @MessageBody() data: { worldName: string },
    @ConnectedSocket() client: Socket,
  ) {
    const room = `worldmap-${data.worldName}`;
    client.join(room);
    console.log(`Client ${client.id} joined world map for ${data.worldName}`);
  }

  @SubscribeMessage('patchWorldMap')
  handleWorldMapPatch(
    @MessageBody() data: { worldName: string; patch: JsonPatch },
    @ConnectedSocket() client: Socket,
  ) {
    const { worldName, patch } = data;
    this.dataService.applyPatchToWorldOvermap(worldName, patch);
    const room = `worldmap-${worldName}`;
    this.server.to(room).emit('worldMapPatched', patch);
  }

  @SubscribeMessage('updateWorldMapMeasurement')
  handleWorldMapMeasurement(
    @MessageBody()
    data: {
      worldName: string;
      measurement: {
        id: string;
        start: { x: number; y: number };
        end: { x: number; y: number };
        createdBy: string;
      } | null;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const { worldName, measurement } = data;
    if (!this.activeWorldMapMeasurements.has(worldName)) {
      this.activeWorldMapMeasurements.set(worldName, new Map());
    }
    const mapMeasurements = this.activeWorldMapMeasurements.get(worldName)!;
    if (measurement === null) {
      mapMeasurements.delete(client.id);
    } else {
      mapMeasurements.set(client.id, {
        ...measurement,
        id: client.id,
        createdBy: client.id,
      });
    }
    const allMeasurements = Array.from(mapMeasurements.values());
    this.server
      .to(`worldmap-${worldName}`)
      .emit('worldMapMeasurementUpdate', allMeasurements);
  }

  // Ephemeral radial pings — broadcast-only, never persisted.
  @SubscribeMessage('worldMapPing')
  handleWorldMapPing(
    @MessageBody()
    data: {
      worldName: string;
      ping: {
        id: string;
        type: string;
        worldX: number;
        worldY: number;
        createdBy: string;
      };
    },
  ) {
    const { worldName, ping } = data;
    if (!worldName || !ping) return;
    this.server.to(`worldmap-${worldName}`).emit('worldMapPing', ping);
  }

  @SubscribeMessage('lobbyPing')
  handleLobbyPing(
    @MessageBody()
    data: {
      mapId: string;
      ping: {
        id: string;
        type: string;
        worldX: number;
        worldY: number;
        createdBy: string;
      };
    },
  ) {
    const { mapId, ping } = data;
    if (!mapId || !ping) return;
    this.server.to(`map-${mapId}`).emit('lobbyPing', ping);
    // Legacy battlemap room for backward compatibility with older clients.
    this.server.to(`battlemap-${mapId}`).emit('lobbyPing', ping);
  }

  // Handle real-time measurement sync
  @SubscribeMessage('updateMeasurement')
  handleUpdateMeasurement(
    @MessageBody()
    data: {
      worldName: string;
      battleMapId: string;
      measurement: {
        id: string;
        start: { x: number; y: number };
        end: { x: number; y: number };
        createdBy: string;
      } | null;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const { battleMapId, measurement } = data;

    if (!this.activeMeasurements.has(battleMapId)) {
      this.activeMeasurements.set(battleMapId, new Map());
    }

    const mapMeasurements = this.activeMeasurements.get(battleMapId)!;

    if (measurement === null) {
      mapMeasurements.delete(client.id);
    } else {
      // Stamp the socket id as the measurement id so each client can identify its own
      mapMeasurements.set(client.id, {
        ...measurement,
        id: client.id,
        createdBy: client.id,
      });
    }

    const allMeasurements = Array.from(mapMeasurements.values());
    this.server
      .to(`map-${battleMapId}`)
      .emit('measurementUpdate', allMeasurements);
  }
}
