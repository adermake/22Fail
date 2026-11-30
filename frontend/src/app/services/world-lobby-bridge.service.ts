import { Injectable, inject, signal, computed } from '@angular/core';
import { Subscription } from 'rxjs';
import { LobbyApiService } from './lobby-api.service';
import { LobbySocketService } from './lobby-socket.service';
import { LobbyData, LobbyMap, Token, generateId } from '../model/lobby.model';
import { applyTokenOps, diffTokens } from '../utils/token-ops.util';
import { ItemBlock } from '../model/item-block.model';
import { Currency } from '../model/current-events.model';

/**
 * Ein Fenster von der GM-Ansicht in die Lobby.
 *
 * Die World-View kannte die Lobby bisher überhaupt nicht — sie sah NSCs nur, wenn jemand sie in
 * den Kampf-Tracker aufgenommen hatte, und NSCs, die bloß auf der Karte standen, waren unsichtbar.
 * Der GM-Schreibtisch braucht aber genau die: einen Reiter pro NSC der Karte, die der Spielleiter
 * gerade offen hat.
 *
 * Bewusst schlank gehalten und getrennt vom `LobbyStoreService`: Diese Ansicht liest Token und
 * schreibt deren Inventar, mehr nicht. Sie lädt nur den Karten-Index und die eine Karte.
 */
@Injectable({ providedIn: 'root' })
export class WorldLobbyBridgeService {
  private api = inject(LobbyApiService);
  private socket = inject(LobbySocketService);

  private mapId = signal('');
  private map = signal<LobbyMap | null>(null);
  private worldName = '';
  private subs: Subscription[] = [];
  private attached = false;

  /** Die Karte, die der Spielleiter in der Lobby offen hat. */
  readonly activeMap = this.map.asReadonly();

  /** Alle Token der aktiven Karte. */
  readonly tokens = computed<Token[]>(() => this.activeMap()?.tokens ?? []);

  /**
   * Die Token, die ein eigenes Inventar führen können: entweder ein echter Charakter oder ein
   * NSC aus einem Statblock. Rein improvisierte Schnell-Token haben keine Datenbasis und
   * bekommen deshalb auch keinen Reiter.
   */
  readonly inventoryTokens = computed<Token[]>(() =>
    this.tokens().filter(t => !!t.statblockId || (!!t.characterId && !t.isQuickToken)),
  );

  /** Nur die NSCs — Spielercharaktere haben ihren eigenen Bogen. */
  readonly npcTokens = computed<Token[]>(() => this.tokens().filter(t => !!t.statblockId));

  async attach(worldName: string): Promise<void> {
    if (this.attached && this.worldName === worldName) return;
    this.detach();
    this.worldName = worldName;
    this.attached = true;

    const index = await this.api.loadLobby(worldName);
    if (!index) return;

    this.socket.connect();
    await this.socket.joinLobby(worldName);

    this.subs.push(this.socket.patches$.subscribe(patch => {
      if (!patch.mapId || patch.mapId === this.mapId()) this.applyPatch(patch.path, patch.value);
    }));
    this.subs.push(this.socket.tokenOps$.subscribe(event => {
      if (event.mapId !== this.mapId()) return;
      if (event.opId && this.ownOps.delete(event.opId)) return;
      this.writeTokens(applyTokenOps(this.tokens(), event.ops));
    }));
    // Missed broadcasts while offline: re-read the map, or the GM tabs edit an outdated copy.
    this.subs.push(this.socket.reconnected$.subscribe(() => void this.reload()));
    // Der Spielleiter öffnet in der Lobby eine andere Karte — die Reiter wandern mit.
    this.subs.push(this.socket.indexChanged$.subscribe(changed => void this.follow(changed)));
    await this.follow(index);
  }

  detach(): void {
    for (const sub of this.subs) sub.unsubscribe();
    this.subs = [];
    this.map.set(null);
    this.mapId.set('');
    this.attached = false;
    this.worldName = '';
  }

  /** Das Inventar eines Tokens ersetzen (nur dieses Feld geht raus, siehe `updateToken`). */
  setTokenInventory(tokenId: string, inventory: ItemBlock[]): void {
    this.updateToken(tokenId, t => ({ ...t, inventory }));
  }

  /** Die Cetris eines NSC-Tokens ersetzen; `undefined` leert den Beutel. */
  setTokenCurrency(tokenId: string, currency: Currency | undefined): void {
    this.updateToken(tokenId, t => ({ ...t, currency }));
  }

  /** Die Kennzeichnung eines Tokens setzen ("Kultist 2" → "Anführer"). */
  setTokenTag(tokenId: string, tag: string): void {
    this.updateToken(tokenId, t => ({ ...t, tag: tag.trim() || undefined }));
  }

  /** Einen Gegenstand an das Inventar eines Tokens anhängen. */
  addToTokenInventory(tokenId: string, item: ItemBlock): void {
    const token = this.tokens().find(t => t.id === tokenId);
    if (!token) return;
    this.setTokenInventory(tokenId, [...(token.inventory ?? []), item]);
  }

  removeFromTokenInventory(tokenId: string, index: number): void {
    const token = this.tokens().find(t => t.id === tokenId);
    if (!token) return;
    const rest = [...(token.inventory ?? [])];
    rest.splice(index, 1);
    this.setTokenInventory(tokenId, rest);
  }

  /** Op ids of our own token changes, to skip their echo. */
  private ownOps = new Set<string>();

  /**
   * Nur die geänderten Felder dieses einen Tokens gehen raus (token-ops.util).
   *
   * Früher ging das ganze `tokens`-Array aus der Kopie dieses Tabs raus — und die bekam nur
   * `tokens`-Patches mit und lud nach einem Verbindungsabbruch nie neu. Eine Inventaränderung im
   * GM-Schreibtisch setzte so jede Token-Position und jedes NSC-Leben auf den alten Stand zurück.
   */
  private updateToken(tokenId: string, change: (token: Token) => Token): void {
    const map = this.map();
    if (!map) return;
    const tokens = map.tokens.map(t => (t.id === tokenId ? change(t) : t));
    const ops = diffTokens(map.tokens, tokens);
    if (!ops.length) return;
    const opId = generateId();
    this.ownOps.add(opId);
    // Optimistisch anwenden, damit der Reiter sofort stimmt; der Echo bestätigt es nur noch.
    this.writeTokens(tokens);
    this.socket.sendTokenOps(this.worldName, this.mapId(), ops, opId);
  }

  private async reload(): Promise<void> {
    const target = this.mapId();
    if (!target || !this.worldName) return;
    const map = await this.api.loadMap(this.worldName, target);
    if (map && this.mapId() === target) this.map.set(map);
  }

  /** Der Karte folgen, die der Spielleiter offen hat (sonst der Standardkarte). */
  private async follow(index: Partial<LobbyData>): Promise<void> {
    const target = index.gmMapId || index.activeMapId;
    if (!target || target === this.mapId()) return;
    this.mapId.set(target);
    await this.socket.joinMap(this.worldName, target);
    const map = await this.api.loadMap(this.worldName, target);
    if (this.mapId() === target) this.map.set(map);
  }

  /**
   * Nur der Pfad, der diese Ansicht angeht. Token-Änderungen kommen als `tokenOps`; ganze
   * `tokens`-Arrays schickt nur noch der Server selbst (Spieler auf eine Karte schicken).
   */
  private applyPatch(rawPath: string, value: unknown): void {
    const path = rawPath.replace(/^\//, '').replace(/\//g, '.');
    if (path === 'tokens' && Array.isArray(value)) {
      this.writeTokens(value as Token[]);
    }
  }

  private writeTokens(tokens: Token[]): void {
    this.map.update(map => (map ? { ...map, tokens } : map));
  }
}
