import {
  WebSocketGateway,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
} from '@nestjs/websockets';
import { Socket } from 'socket.io';
import { JournalService } from './journal.service';
import { SOCKET_MAX_BUFFER_BYTES } from './socket-options';

/**
 * Connection bookkeeping for the event journal.
 *
 * Every gateway shares one Socket.IO server, so each socket is seen by all of them; this one
 * alone records it — who opened it, from which page and client service — and why it closed
 * ("ping timeout", "transport close", …). The disconnect reason is what separates a flaky
 * network from a server that stopped answering.
 *
 * `clientLog` lets the browser report what only it can see: reconnects, resyncs after a
 * reconnect, patches queued while offline.
 */
@WebSocketGateway({
  cors: { origin: '*' },
  maxHttpBufferSize: SOCKET_MAX_BUFFER_BYTES,
})
export class DiagnosticsGateway implements OnGatewayConnection {
  constructor(private readonly journal: JournalService) {}

  handleConnection(client: Socket) {
    const info = this.journal.registerSocket(client);
    this.journal.log('connect', {
      sid: info.sid,
      user: info.user,
      client: info.client,
      page: info.page,
      ip: info.ip,
      transport: client.conn?.transport?.name,
    });
    client.on('disconnect', (reason: string) => {
      const gone = this.journal.forgetSocket(client.id);
      this.journal.log('disconnect', {
        sid: client.id,
        user: gone?.user,
        client: gone?.client,
        reason,
        aliveSec: gone ? Math.round((Date.now() - gone.connectedAt) / 1000) : undefined,
      });
    });
  }

  @SubscribeMessage('clientLog')
  handleClientLog(
    @MessageBody() data: { event?: string; [key: string]: unknown },
    @ConnectedSocket() client: Socket,
  ) {
    if (!data || typeof data !== 'object') return;
    let detail: unknown = data;
    try {
      const s = JSON.stringify(data);
      if (s.length > 4000) detail = { event: data.event, oversized: s.length };
    } catch {
      detail = { event: data.event, unserialisable: true };
    }
    this.journal.log('client', { ...this.journal.who(client), detail });
  }
}
