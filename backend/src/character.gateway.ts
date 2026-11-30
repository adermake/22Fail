// character.gateway.ts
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
import { SOCKET_MAX_BUFFER_BYTES } from './socket-options';
import { JournalService } from './journal.service';
import { approxSize } from './patch-summary';
import { RevStamp, WriteGuardService } from './write-guard.service';

@WebSocketGateway({
  cors: { origin: '*' }, // for dev, restrict later
  maxHttpBufferSize: SOCKET_MAX_BUFFER_BYTES,
})
export class CharacterGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer() server: Server;

  constructor(
    private readonly dataService: DataService,
    private readonly journal: JournalService,
    private readonly guard: WriteGuardService,
  ) {}

  // Connects/disconnects are journaled once, with reason, by DiagnosticsGateway.
  handleConnection() {}
  handleDisconnect() {}

  // Join a character “room”
  @SubscribeMessage('joinCharacter')
  joinCharacter(
    @MessageBody() characterId: string,
    @ConnectedSocket() client: Socket,
  ) {
    client.join(characterId);
    this.journal.log('join', { ...this.journal.who(client), room: `character:${characterId}` });
  }

  // Receive a patch from a client
  @SubscribeMessage('patchCharacter')
  handlePatch(
    @MessageBody() data: { characterId: string; patch: JsonPatch; baseRev?: RevStamp },
    @ConnectedSocket() client: Socket,
  ) {
    const { characterId, patch, baseRev } = data ?? ({} as typeof data);
    if (!characterId || !patch) return { ok: false };
    const started = Date.now();
    const docKey = WriteGuardService.characterKey(characterId);
    const top = WriteGuardService.topOf(patch.path);
    const who = {
      ...this.journal.who(client),
      characterId,
      inRoom: client.rooms.has(characterId),
    };

    // A replaced list/object (inventory, status effects, …) built on an outdated copy is refused.
    const structural = WriteGuardService.isStructural(patch);
    const verdict = structural ? this.guard.check(docKey, top, baseRev, client.id) : 'ok';
    if (verdict === 'stale') {
      const stamp = this.guard.stamp(docKey);
      this.journal.warn('writeRejected', { ...who, doc: 'character', path: top, baseRev, rev: stamp },
        `${String(who.user ?? who.sid)}: stale ${top} write on character ${characterId} refused`);
      const json = this.dataService.getCharacter(characterId);
      client.emit('writeRejected', {
        doc: 'character', characterId, path: top, rev: stamp,
        value: json ? JSON.parse(json)[top] : undefined,
      });
      return { ok: false, rev: stamp };
    }

    const audit: PatchAudit = {};
    // 1️⃣ Apply patch in backend
    const ok = this.dataService.applyPatchToCharacter(characterId, patch, audit);
    const rev = ok ? this.guard.record(docKey, top, client.id) : this.guard.stamp(docKey);
    this.journal.logWrite('characterPatch', who, audit.summary, {
      bytes: approxSize(patch?.value),
      ms: Date.now() - started,
      rev: rev.rev,
      ...(ok ? {} : { missing: true }),
      ...(structural && verdict === 'unguarded' ? { unguarded: true } : {}),
    });
    // 2️⃣ Broadcast patch to all other clients in the same room with characterId
    client.to(characterId).emit('characterPatched', { characterId, patch, rev });
    // Ack: the sender gets no echo, so this is how it learns the revision of its own write.
    return { ok, rev };
  }

  /** A server-side write (REST, portrait upload): bumps the revision and tells the room. */
  broadcastPatch(characterId: string, patch: JsonPatch) {
    const rev = this.guard.record(
      WriteGuardService.characterKey(characterId), WriteGuardService.topOf(patch.path), 'server',
    );
    if (this.server) {
      this.server
        .to(characterId)
        .emit('characterPatched', { characterId, patch, rev });
    }
  }
}
