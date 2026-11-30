import { Injectable, OnModuleDestroy } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import type { Socket } from 'socket.io';
import { UsersService } from './users.service';
import type { ChangeSummary } from './patch-summary';

/**
 * Event journal: one JSON line per thing that happened, with time, sender and what changed.
 *
 *   data/_journal/YYYY-MM-DD.jsonl      (next to characters/, worlds/ — outside the repo)
 *
 * Built after the 2026-11-29 session, where tokens jumped back, NPC health reset and some dice
 * rolls never reached the GM — and the pm2 log could not say when, by whom, or what. Every
 * socket connect/disconnect (with the reason), room join, patch (with a before → after summary),
 * dice roll, full-document save and client-side sync event goes here.
 *
 * Read it with `node scripts/journal.mjs` (see the script for filters) or plain grep/jq.
 *
 * Writes are buffered and appended asynchronously so the journal never holds the event loop.
 */
export interface SocketIdentity {
  sid: string;
  user?: string;
  userId?: string;
  /** Which client service opened the socket: lobby | world | character | map-editor. */
  client?: string;
  /** Page path the socket was opened from. */
  page?: string;
  ip?: string;
  connectedAt: number;
}

const RETENTION_DAYS = Number(process.env.JOURNAL_RETENTION_DAYS ?? 60);
const FLUSH_MS = 250;

@Injectable()
export class JournalService implements OnModuleDestroy {
  /** Same resolution as DataService: dist/ → ../../../data. */
  private readonly dir = path.join(__dirname, '../../../data/_journal');
  private buffer: string[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly sockets = new Map<string, SocketIdentity>();
  private readonly enabled = process.env.JOURNAL !== 'off';

  constructor(private readonly users: UsersService) {
    if (!this.enabled) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      this.prune();
    } catch (e) {
      console.error('[JOURNAL] cannot create journal directory', e);
    }
  }

  // ── Identity ──────────────────────────────────────────────────────────

  /** Remember who a socket belongs to (resolved once, at connect). */
  registerSocket(client: Socket): SocketIdentity {
    const auth = (client.handshake?.auth ?? {}) as Record<string, unknown>;
    const userId = typeof auth['userId'] === 'string' ? auth['userId'] : undefined;
    const code = typeof auth['code'] === 'string' ? auth['code'] : undefined;
    let user: string | undefined;
    try {
      user = this.users.resolve(userId, code)?.name;
    } catch {
      /* unreadable users.json — log the socket anyway */
    }
    const info: SocketIdentity = {
      sid: client.id,
      user,
      userId,
      client: typeof auth['client'] === 'string' ? auth['client'] : undefined,
      page: typeof auth['page'] === 'string' ? auth['page'].slice(0, 120) : undefined,
      ip:
        (client.handshake?.headers?.['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ??
        client.handshake?.address,
      connectedAt: Date.now(),
    };
    this.sockets.set(client.id, info);
    return info;
  }

  forgetSocket(sid: string): SocketIdentity | undefined {
    const info = this.sockets.get(sid);
    this.sockets.delete(sid);
    return info;
  }

  /** Compact sender fields for a journal line. */
  who(client: Socket | undefined): { sid?: string; user?: string; client?: string } {
    if (!client) return {};
    const info = this.sockets.get(client.id);
    return { sid: client.id, user: info?.user, client: info?.client };
  }

  /** Sender fields for a REST call, from the identity headers the interceptor attaches. */
  whoRest(userId?: string, code?: string): { user?: string; via: 'rest' } {
    let user: string | undefined;
    try {
      user = this.users.resolve(userId, code)?.name;
    } catch {
      /* ignore */
    }
    return { user: user ?? (userId ? `?${userId}` : undefined), via: 'rest' };
  }

  // ── Writing ───────────────────────────────────────────────────────────

  log(ev: string, data: Record<string, unknown> = {}): void {
    if (!this.enabled) return;
    let line: string;
    try {
      line = JSON.stringify({ t: new Date().toISOString(), ev, ...data });
    } catch {
      line = JSON.stringify({ t: new Date().toISOString(), ev, error: 'unserialisable entry' });
    }
    this.buffer.push(line);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), FLUSH_MS);
  }

  /** Same as `log`, plus one console line — for things worth seeing in `pm2 logs` too. */
  warn(ev: string, data: Record<string, unknown> = {}, message?: string): void {
    this.log(ev, { ...data, warn: true });
    console.warn(`[JOURNAL ${ev}] ${message ?? JSON.stringify(data).slice(0, 400)}`);
  }

  /**
   * One write (patch, token ops, full save) with its before → after summary.
   *
   * `suspect` marks a write that changed several elements of one array at once — what a client
   * that fell behind looks like when it sends its stale copy of `tokens` or `battleParticipants`.
   * A legitimate move with linked tokens can touch several too, so it is a hint, not a verdict;
   * three or more also go to the console.
   */
  logWrite(
    ev: string,
    base: Record<string, unknown>,
    summary: (ChangeSummary & { path?: string }) | undefined,
    extra: Record<string, unknown> = {},
  ): void {
    const changed = summary?.changedElements ?? 0;
    const entry: Record<string, unknown> = {
      ...base,
      path: summary?.path ?? base['path'],
      ...extra,
      changes: summary?.lines,
    };
    if (summary?.truncated) entry['truncated'] = true;
    if (summary && (summary.added || summary.removed)) {
      entry['added'] = summary.added;
      entry['removed'] = summary.removed;
    }
    if (changed >= 2) {
      entry['suspect'] = true;
      entry['changedElements'] = changed;
    }
    if (changed >= 3) {
      this.warn(ev, entry, `${String(base['user'] ?? base['sid'] ?? '?')} changed ${changed} elements of ${String(entry['path'])} in one write`);
    } else {
      this.log(ev, entry);
    }
  }

  private fileFor(date = new Date()): string {
    return path.join(this.dir, `${date.toISOString().slice(0, 10)}.jsonl`);
  }

  private flush(): void {
    this.flushTimer = null;
    if (!this.buffer.length) return;
    const chunk = this.buffer.join('\n') + '\n';
    this.buffer = [];
    fs.appendFile(this.fileFor(), chunk, 'utf-8', (err) => {
      if (err) console.error('[JOURNAL] append failed', err);
    });
  }

  onModuleDestroy(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (!this.buffer.length) return;
    try {
      fs.appendFileSync(this.fileFor(), this.buffer.join('\n') + '\n', 'utf-8');
    } catch (e) {
      console.error('[JOURNAL] final flush failed', e);
    }
    this.buffer = [];
  }

  /** Drop day files older than the retention window. */
  private prune(): void {
    const cutoff = Date.now() - RETENTION_DAYS * 86_400_000;
    for (const f of fs.readdirSync(this.dir)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (m && Date.parse(m[1]) < cutoff) fs.rmSync(path.join(this.dir, f), { force: true });
    }
  }
}
