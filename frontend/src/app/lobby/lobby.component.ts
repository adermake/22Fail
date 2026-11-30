/**
 * Lobby Component
 * 
 * Main coordinator for the virtual tabletop.
 * Links to /world/:worldName for character data.
 * 
 * URL: /lobby/:worldName
 */

import { Component, OnInit, OnDestroy, HostListener, ViewChild, inject, signal, computed, effect, untracked, ChangeDetectionStrategy, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { Subscription } from 'rxjs';

import { LobbyStoreService } from '../services/lobby-store.service';
import { WorldStoreService } from '../services/world-store.service';
import { WorldSocketService, DiceRollEvent } from '../services/world-socket.service';
import { CharacterSocketService, CharacterPatchEvent } from '../services/character-socket.service';
import { CharacterApiService } from '../services/character-api.service';
import { ImageService } from '../services/image.service';
import { TextureService } from '../services/texture.service';
import { TrueStatsService } from '../services/true-stats.service';
import { AssetBrowserApiService } from '../services/asset-browser-api.service';
import { LibraryStoreService } from '../services/library-store.service';
import {
  HIDDEN_TOKEN_NAME, hiddenTokenLabel, isTokenNameHidden, tokenLabel,
} from '../utils/entry-preview.util';
import { DEFAULT_WORLD_CLOCK, formatWorldClock, shiftFantasyClock } from '../utils/world-clock.util';
import { prepareImageForUpload, formatBytes } from '../shared/image-upload.utils';
import { AuthService } from '../services/auth.service';
import { CharacterSheet } from '../model/character-sheet-model';
import {
  NpcStatblock, NpcStatKey, distributeByRatio, hasNpcVariation, soulPointBudget,
} from '../model/npc-statblock.model';
import { rollCetris, rollNpcInstance } from '../utils/npc-roll.util';
import { QUICK_NPC_STATBLOCK_ID, buildQuickNpcTemplate } from '../utils/quick-npc.util';
import { NpcEdit, NpcGearValues, applyNpcEdit } from '../utils/npc-edit.util';
import { LobbyQuickNpcComponent, QuickNpcRequest } from './lobby-quick-npc/lobby-quick-npc.component';
import { Currency, isEmptyCurrency } from '../model/current-events.model';
import { NpcGeneratorService } from '../services/npc-generator.service';
import { ForgeLibraryService } from '../services/forge-library.service';
import { WeaponTypeService } from '../services/weapon-type.service';
import { soulFromNpc } from '../model/soul-block.model';
import { SUMMON_RUNE_ID } from '../shared/spell-node-editor/spell-node.model';
import { LobbyData, LobbyMap, Token, HexCoord, LibraryImage, LibraryTexture, LinkedTokenType } from '../model/lobby.model';

import { LobbyGridComponent } from './lobby-grid/lobby-grid.component';
import { NotificationService } from '../services/notification.service';
import { ImageUrlPipe } from '../shared/image-url.pipe';
import { LobbyToolbarComponent } from './lobby-toolbar/lobby-toolbar.component';
import { LobbySidebarComponent } from './lobby-sidebar/lobby-sidebar.component';
import { LobbyCharacterPanelComponent } from './lobby-character-panel/lobby-character-panel.component';
import { LobbyStatusStripComponent } from './lobby-status-strip/lobby-status-strip.component';
import { LobbyActiveColumnComponent } from './lobby-active-column/lobby-active-column.component';
import { LobbyAbilitiesDockComponent } from './lobby-abilities-dock/lobby-abilities-dock.component';
import { LobbyTokenActionsService } from './lobby-token-actions.service';
import { BattleTracker } from '../world/battle-tracker/battle-tracker.component';
import { BattleTrackerEngine } from '../world/battle-tracker/battle-tracker-engine';
import { applyTurnStartUpkeep, characterTurnUpkeep } from '../utils/spell-upkeep.util';
import { spellKey } from '../utils/spell-medium.util';

// Tool types
export type ToolType = 'cursor' | 'draw' | 'erase' | 'walls' | 'measure' | 'image' | 'texture' | 'fog' | 'lasso';
export type DragMode = 'free' | 'enforced';

/** Dice-history cap. Newest rolls are prepended, so this drops the OLDEST entries. */
const ROLL_HISTORY_LIMIT = 100;

@Component({
  selector: 'app-lobby',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    LobbyGridComponent,
    LobbyToolbarComponent,
    LobbySidebarComponent,
    LobbyCharacterPanelComponent,
    LobbyStatusStripComponent,
    LobbyActiveColumnComponent,
    LobbyAbilitiesDockComponent,
    LobbyQuickNpcComponent,
    BattleTracker,
    ImageUrlPipe,
  ],
  templateUrl: './lobby.component.html',
  styleUrls: ['./lobby.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // One instance per lobby, shared by the status strip, the active column and the abilities dock.
  providers: [LobbyTokenActionsService],
})
export class LobbyComponent implements OnInit, OnDestroy {
  private static readonly PANELS_VISIBLE_STORAGE_KEY = 'lobby:panels-visible';

  private route = inject(ActivatedRoute);
  store = inject(LobbyStoreService);
  private worldStore = inject(WorldStoreService);
  private worldSocket = inject(WorldSocketService);
  private characterSocket = inject(CharacterSocketService);
  private characterApi = inject(CharacterApiService);
  private imageService = inject(ImageService);
  private textureService = inject(TextureService);
  private trueStats = inject(TrueStatsService);
  private assetBrowserApi = inject(AssetBrowserApiService);
  private libraryStore = inject(LibraryStoreService);
  private npcGen = inject(NpcGeneratorService);
  private forgeLibrary = inject(ForgeLibraryService);
  private weaponTypes = inject(WeaponTypeService);
  private tokenActions = inject(LobbyTokenActionsService);
  private auth = inject(AuthService);
  private notifications = inject(NotificationService);
  private cdr = inject(ChangeDetectorRef);

  constructor() {
    // GM popup for new "Ich möchte was tun" requests.
    effect(() => {
      const tokens = this.wantsToActTokens();
      untracked(() => this.announceWantsToAct(tokens));
    });

    // Identity replaces the old ?gm / ?characterId URL params: GM = admin, and the characters
    // you may see/control are those whose controllerUserIds include you (recomputed as the
    // character list or your identity changes).
    effect(() => this.isGM.set(this.auth.isAdmin()));

    // Status-Leiste, Aktiv-Spalte und Dock lesen das ausgewählte Token über den Service;
    // was sie ändern, läuft über dieselben Wege wie die Änderungen aus dem rechten Panel.
    this.tokenActions.bind({
      token: this.selectedPanelToken,
      character: this.selectedPanelCharacter,
      npc: this.selectedPanelNpc,
      isGM: this.isGM,
    });
    this.subscriptions.push(
      this.tokenActions.tokenUpdate.subscribe(updates => this.onTokenResourceChange(updates)),
      this.tokenActions.sheetPatched.subscribe(event => this.onPanelSheetPatched(event)),
      // Running a character's status effects answers the reminder for it.
      this.tokenActions.effectsRun.subscribe(id => this.dismissEffectReminder(id)),
    );
    effect(() => {
      this.selectedTokenId();
      untracked(() => this.tokenActions.resetForToken());
    });

    // Which map this client shows: the GM keeps their own view; a player stands where their
    // character was sent (or on the default map). Runs on every lobby update — cheap, and it is
    // what moves a player's screen the moment the GM sends them.
    effect(() => {
      const lobby = this.lobby();
      const index = lobby?.mapIndex ?? [];
      if (!lobby || !index.length) return;
      const known = (id: string | undefined): id is string => !!id && index.some(e => e.id === id);
      const target = this.isGM()
        ? [lobby.gmMapId, this.store.currentMapId, lobby.activeMapId].find(known)
        : this.playerMapId(lobby, this.viewingCharacterIds());
      untracked(() => {
        if (target && target !== this.store.currentMapId) void this.store.switchMap(target);
      });
    });
    effect(() => {
      const uid = this.auth.userId();
      const set = new Set<string>();
      if (uid) {
        for (const c of this.worldCharacters()) {
          if ((c.sheet.controllerUserIds ?? []).includes(uid)) set.add(c.id);
        }
      }
      this.viewingCharacterIds.set(set);
    });

    // Keep the battle tracker's names/portraits/speeds in step with tokens and sheets (renames,
    // new images, NSC edits). The engine ignores pushes that change nothing, so token moves are
    // cheap. Deferred: the push re-renders the tracker, which must not happen mid-effect.
    effect(() => {
      this.enrichedTokens();
      this.worldCharacters();
      this.npcStatblocks();
      this.allSummons();
      // Hidden NSC names depend on who is looking.
      const gm = this.isGM();
      this.viewingCharacterIds();
      untracked(() => queueMicrotask(() => {
        // Participants with no token on the open map (NSC on another map) only have their saved
        // name — players get "Unbekannt" for those instead.
        this.battleEngine.setUnknownParticipantName(gm ? null : HIDDEN_TOKEN_NAME);
        this.pushSpeedsToBattleEngine();
      }));
    });
  }

  @ViewChild(LobbyGridComponent) gridComponent?: LobbyGridComponent;

  private subscriptions: Subscription[] = [];

  // Route state
  worldName = signal('');
  isGM = signal(false);

  // Lobby state
  lobby = signal<LobbyData | null>(null);
  currentMapId = signal('default');

  // World state
  worldCharacters = signal<{ id: string; sheet: CharacterSheet }[]>([]);
  npcStatblocks = signal<{ id: string; name: string; path?: string; statblock: NpcStatblock }[]>([]);

  // Soul extraction (GM): target NPC statblock + chosen player + the level it is captured at
  // (the level IS the quality — a good roll buys a higher one, and with it a bigger point budget)
  soulExtractStatblock = signal<NpcStatblock | null>(null);
  soulExtractTarget = signal<string>('');
  soulExtractLevel = signal<number>(1);

  // Dice roll history
  rollHistory = signal<DiceRollEvent[]>([]);

  // Tool state
  currentTool = signal<ToolType>('cursor');
  brushColor = signal('#000000');
  penBrushSize = signal(4);
  eraserBrushSize = signal(12);
  fogBrushSize = signal(30); // Fog of war brush size
  /** GM-only, local and deliberately not remembered: hide the fog while building the map. */
  fogHidden = signal(false);
  textureBrushSize = signal(30);
  textureBrushStrength = signal(1.0); // 0-1
  textureScale = signal(0.1); // Default 10x smaller tiles
  textureBrushType = signal<'hard' | 'soft'>('hard');
  textureColorBlend = signal(0); // 0-100%
  textureBlendColor = signal('#ffffff');
  textureHue = signal(0); // -180 to 180 degrees
  textureLayer = signal<'background' | 'foreground'>('background');
  isEraserMode = signal(false); // E key toggles this
  drawWithWalls = signal(false);
  dragMode = signal<DragMode>('free');

  // Layer visibility toggles (toolbar eye buttons)
  imageLayerVisible = signal(true);

  // Selection state
  selectedImageId = signal<string | null>(null);
  selectedTextureId = signal<string | null>(null);

  // UI state — left sidebar, right character panel, bottom panel (persisted)
  showLobbyPanels = signal(true);
  sidebarTab = signal<'characters' | 'images' | 'textures'>('characters');
  /** Lobby settings dialog (background texture, this map's colour and spawn point). */
  showLobbySettings = signal(false);
  /** Paper textures from the map-editor asset manifest; fetched when the settings open. */
  paperTextures = signal<{ id: string; name: string; file: string }[]>([]);

  // Computed: current map
  currentMap = computed(() => {
    const l = this.lobby();
    const mapId = this.currentMapId();
    return l?.maps[mapId] || null;
  });

  // Computed: tokens enriched with portraits from character sheets
  enrichedTokens = computed(() => {
    const map = this.currentMap();
    if (!map) return [];

    const chars = this.worldCharacters();
    const teams = this.battleTeams();
    const charMap = new Map<string, { id: string; sheet: CharacterSheet }>();
    const portraitMap = new Map<string, string>();
    chars.forEach(c => {
      charMap.set(c.id, c);
      if (c.sheet.portrait) {
        portraitMap.set(c.id, c.sheet.portrait);
      }
    });

    return map.tokens.map(token => {
      const char = token.isQuickToken ? null : charMap.get(token.characterId);
      const movementSpeed = char
        ? this.trueStats.calculateMovementSpeed(char.sheet)
        : (token.movementSpeed ?? 6);
      return {
        ...token,
        portrait: token.isQuickToken ? token.portrait : (portraitMap.get(token.characterId) || token.portrait),
        team: teams.get(token.characterId) || token.team || 'blue',
        movementSpeed,
      };
    });
  });

  // Computed: image library (NOW FROM GLOBAL STORE, NOT LOBBY DATA)
  imageLibrary = this.store.imageLibraryReadonly;
  textureLibrary = this.store.textureLibrary;

  /** Party characters for the map manager (who is where, "send player"). */
  mapPlayers = computed(() => this.worldCharacters().map(c => ({
    id: c.id,
    name: c.sheet.name || c.id,
    portrait: c.sheet.portrait || undefined,
  })));

  /** The lobby's paper texture for the grid; null = plain background colour. */
  backgroundTexture = computed(() => {
    const bg = this.lobby()?.background;
    return bg?.texture && bg.file ? { url: '/mapassets/' + bg.file, opacity: bg.opacity ?? 0.35 } : null;
  });

  // Battle Engine (same as world component)
  battleEngine = new BattleTrackerEngine();

  // Team assignments from battle tracker (reactive for token rendering)
  battleTeams = signal<Map<string, string>>(new Map());

  // Battle tracker visibility
  showBattleTracker = signal(true);
  showClockDialog = signal(false);
  // Kampfrunde mode - GM activates to show compact top-bar battle tracker
  kampfrundeMode = signal(false);

  /** Character IDs the viewer may see full stats for (?characterId=a,b,c). */
  viewingCharacterIds = signal<Set<string>>(new Set());

  /** GM reminders: characters on turn with active status effects. */
  effectReminderCharacterIds = signal<Set<string>>(new Set());
  /** Reminders dismissed THIS turn — reset whenever the turn changes. */
  dismissedEffectReminders = signal<Set<string>>(new Set());
  /** The selected token is on turn and still has status effects to run — the strip glows. */
  selectedTokenReminder = computed(() => {
    const token = this.selectedPanelToken();
    return !!token && this.effectReminderCharacterIds().has(token.characterId);
  });
  private lastTurnKey = '';
  selectedTokenId = signal<string | null>(null);
  pendingLinkedToken = signal<{ parentId: string; type: LinkedTokenType; name: string } | null>(null);
  /** Open Schnell-NSC panel: where the token goes, and where the panel sits on screen. */
  quickNpcDraft = signal<{ name: string; position: HexCoord; screen: { x: number; y: number } } | null>(null);
  /** The party's average level — the Schnell-NSC panel starts there, so a fair fight is one Enter away. */
  partyLevel = computed(() => {
    const levels = this.worldCharacters().map(c => c.sheet.level || 1);
    return levels.length ? Math.round(levels.reduce((a, b) => a + b, 0) / levels.length) : 1;
  });

  /** Every fieldable summon: each character's Begleiter (always available — no spell check) plus any
   *  legacy inline summons still sitting in active spells. Used to resolve a dropped token's
   *  statblock; the drag/display lives in the bottom panel's "Tokens" tab and uses the same ids
   *  (`companion-<characterId>-<companionId>` / legacy `summon-<ownerId>-<nodeId>`). */
  allSummons = computed(() => {
    const out: { id: string; statblock: NpcStatblock }[] = [];
    const collectLegacy = (ownerId: string, spells: any[], casting: any[]) => {
      const active = (casting ?? []).filter(cs => (cs.remainingCast ?? 1) <= 0);
      for (const cs of active) {
        const spell = (spells ?? []).find(s => s.id === cs.spellId || s.name === cs.spellName);
        for (const n of spell?.graph?.nodes ?? []) {
          if (n.runeId === SUMMON_RUNE_ID && n.summon?.statblock) {
            out.push({ id: 'summon-' + ownerId + '-' + n.id, statblock: n.summon.statblock });
          }
        }
      }
    };
    for (const c of this.worldCharacters()) {
      for (const comp of c.sheet.companions ?? []) {
        out.push({ id: 'companion-' + c.id + '-' + comp.id, statblock: comp.statblock });
      }
      collectLegacy(c.id, c.sheet.spells ?? [], c.sheet.castingSpells ?? []);
    }
    // NPC tokens can summon too (recursion) — they have no Begleiter list, only legacy spell summons.
    for (const t of this.currentMap()?.tokens ?? []) {
      if (!t.statblockId) continue;
      const npc = t.npcInstance ?? this.npcStatblocks().find(n => n.id === t.statblockId)?.statblock;
      if (npc) collectLegacy(t.id, npc.spells ?? [], (t as any).castingSpells ?? []);
    }
    return out;
  });

  /** Resolve a token's statblock from the library OR an active summon. */
  private resolveStatblock(id: string): NpcStatblock | null {
    return this.npcStatblocks().find(n => n.id === id)?.statblock
      ?? this.allSummons().find(s => s.id === id)?.statblock
      ?? null;
  }

  /** The NSC a token actually is: its own rolled snapshot if it has one, else the linked statblock. */
  private statblockForToken(token: Token): NpcStatblock | null {
    if (token.npcInstance) return token.npcInstance;
    return token.statblockId ? this.resolveStatblock(token.statblockId) : null;
  }

  // Computed: selected token quick view data
  selectedTokenInfo = computed(() => {
    const tokenId = this.selectedTokenId();
    if (!tokenId) return null;
    const token = this.enrichedTokens().find(t => t.id === tokenId);
    if (!token) return null;

    if (token.statblockId) {
      const npc = this.statblockForToken(token);
      return { token, type: 'npc' as const, npc, character: null };
    }

    const character = this.worldCharacters().find(c => c.id === token.characterId);
    return { token, type: 'character' as const, character: character?.sheet ?? null, npc: null };
  });

  // Computed: separate accessors for character panel inputs
  selectedPanelToken = computed(() => this.selectedTokenInfo()?.token ?? null);
  selectedPanelCharacter = computed(() => this.selectedTokenInfo()?.character ?? null);
  selectedPanelNpc = computed(() => this.selectedTokenInfo()?.npc ?? null);
  /** Darf der Betrachter die Werte des ausgewählten Tokens sehen? (ohne Auswahl: ja) */
  selectedPanelCanView = computed(() => {
    const token = this.selectedPanelToken();
    return !token || this.canViewTokenStats(token);
  });
  /** Level/Neu würfeln im Panel: nur für den GM und nur für NSCs aus der Bibliothek (keine Begleiter). */
  selectedNpcRollable = computed(() => {
    const token = this.selectedPanelToken();
    return this.isGM() && !!token?.statblockId
      && (!!token.npcTemplate || this.npcStatblocks().some(s => s.id === token.statblockId));
  });

  ngOnInit(): void {
    const storedPanels = localStorage.getItem(LobbyComponent.PANELS_VISIBLE_STORAGE_KEY);
    if (storedPanels !== null) {
      this.showLobbyPanels.set(storedPanels === 'true');
    }

    // Connect battle engine to world store for persistence (mirrors world view)
    this.battleEngine.setWorldStore(this.worldStore);
    this.battleEngine.setTurnStartCallback(ids => this.applyTurnStartUpkeep(ids));
    
    // Subscribe to world changes to keep battle tracker in sync
    this.subscriptions.push(
      this.worldStore.world$.subscribe((world) => {
        if (world) {
          this.syncClockInputsFromWorld();

          // Sync battle tracker when world changes (e.g., participants updated from other client)
          this.battleEngine.syncFromWorldStore();

          // Evaluate encounter reminder when synced clock hits a clean interval hour.
          this.maybeTriggerEncounterReminder(this.worldClock, false);

          // Update team assignments for token rendering
          const chars = this.battleEngine.getCharacters();
          const teamMap = new Map<string, string>();
          chars.forEach(c => {
            if (c.isInBattle) {
              teamMap.set(c.id, c.team);
            }
          });
          this.battleTeams.set(teamMap);

          if (world.kampfrundeActive) {
            this.kampfrundeMode.set(true);
          }

          this.syncEffectRemindersForCurrentTurn();

          this.cdr.markForCheck();
        }
      })
    );
    
    // Subscribe to route
    this.subscriptions.push(
      this.route.paramMap.subscribe(async (params) => {
        const worldName = params.get('worldName') || 'default';
        this.worldName.set(worldName);
        this.loadRollHistory(worldName);

        // GM/control now come from the signed-in identity (see the effects in the constructor),
        // not from ?gm / ?characterId URL params.

        // Load lobby
        await this.loadLobby(worldName);

        // Connect character socket for status-effect & resource patches
        this.characterSocket.connect();

        // Connect world socket for dice rolls and world events
        this.worldSocket.connect();
        await this.worldSocket.joinWorld(worldName);

        // Load world for characters
        await this.worldStore.load(worldName);
        if (this.worldStore.worldValue?.kampfrundeActive) {
          this.kampfrundeMode.set(true);
        }
        console.log('[Lobby] World loaded, characterIds:', this.worldStore.worldValue?.characterIds);
        await this.loadWorldCharacters();
        await this.loadNpcStatblocks();

        // Statblöcke werden zur Laufzeit bearbeitet; ohne dieses Abo zeigt die Lobby bis zum
        // nächsten Neuladen den alten Stand.
        this.subscriptions.push(
          this.libraryStore.libraryChanged$.subscribe(() => void this.loadNpcStatblocks()),
        );
        this.syncClockInputsFromWorld();
        
        // Initial load of battle tracker
        this.battleEngine.loadFromWorldStore();
        
        // Force change detection after all initial data is loaded
        // Using setTimeout to ensure data propagates through all child components
        setTimeout(() => {
          this.cdr.detectChanges();
        }, 0);
      })
    );

    // Subscribe to lobby changes
    this.subscriptions.push(
      this.store.lobby$.subscribe((lobby) => {
        this.lobby.set(lobby);
        // The store knows which map this client has open; `activeMapId` is only the players' default.
        this.currentMapId.set(this.store.currentMapId);
        this.cdr.markForCheck();
      })
    );

    // Subscribe to dice roll events
    this.subscriptions.push(
      this.worldSocket.diceRoll$.subscribe((incoming) => {
        console.log('[Lobby] Received dice roll:', incoming);
        // Players must not learn a hidden NSC's name from its rolls.
        const roll = {
          ...incoming,
          characterName: this.visibleNameForCharacterId(incoming.characterId, incoming.characterName),
        };

        // Add to history (newest first, keep last 100 — the cap drops the OLDEST entries).
        this.rollHistory.update(history => {
          const updated = [roll, ...history];
          return updated.slice(0, ROLL_HISTORY_LIMIT);
        });
        this.saveRollHistory();

        // Show popup over token if visible on current map
        if (this.gridComponent) {
          this.gridComponent.showDiceRollPopup(roll.characterId, {
            id: roll.id,
            characterName: roll.characterName,
            diceType: roll.diceType,
            diceCount: roll.diceCount,
            rolls: roll.rolls,
            total: roll.result,
            bonuses: roll.bonuses,
            rollMode: roll.rollMode,
          });
        }

        this.cdr.markForCheck();
      })
    );

    // Rolls this tab missed (it was reconnecting or not open yet) come from the server's history.
    // Merged by id, no popups; a local "Verlauf leeren" stays respected.
    this.subscriptions.push(
      this.worldSocket.diceHistory$.subscribe((rolls) => {
        const clearedAt = this.rollHistoryClearedAt();
        const known = new Set(this.rollHistory().map(r => r.id));
        const missed = rolls
          .filter(r => r && !known.has(r.id) && new Date(r.timestamp).getTime() > clearedAt)
          .map(r => ({ ...r, characterName: this.visibleNameForCharacterId(r.characterId, r.characterName) }));
        if (!missed.length) return;
        this.rollHistory.update(history =>
          [...missed, ...history]
            .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
            .slice(0, ROLL_HISTORY_LIMIT));
        this.saveRollHistory();
        this.cdr.markForCheck();
      })
    );

    // Re-read the roster only when it changes. This used to refetch every sheet over REST on ANY
    // world patch (each turn advance, clock tick, event…), racing the character socket: a REST read
    // that landed after a newer socket patch silently rolled the lobby's sheets back.
    this.subscriptions.push(
      this.worldSocket.patches$.subscribe(async (patch) => {
        const path = patch.path.replace(/^\//, '').split(/[./]/)[0];
        if (path === 'characterIds' || path === 'partyIds') await this.loadWorldCharacters();
      })
    );

    // Patches sent while this tab was disconnected are gone — reload the sheets after a reconnect.
    this.subscriptions.push(
      this.characterSocket.reconnected$.subscribe(() => void this.loadWorldCharacters())
    );

    // Subscribe to character patches for real-time resource bar updates
    this.characterSocket.connect();
    this.subscriptions.push(
      this.characterSocket.patches$.subscribe((data: CharacterPatchEvent) => {
        const characterIndex = this.worldCharacters().findIndex(c => c.id === data.characterId);
        if (characterIndex >= 0) {
          const characters = [...this.worldCharacters()];
          // Shallow-copy the sheet so Angular OnPush detects a new reference
          const sheet = { ...characters[characterIndex].sheet };
          this.applyJsonPatch(sheet, data.patch);
          characters[characterIndex] = { ...characters[characterIndex], sheet };
          this.worldCharacters.set(characters);
          // A patch can change effective speed (status effect, equipment) — re-push speeds so
          // the battle tracker actually re-orders instead of keeping the speed from load time.
          this.pushSpeedsToBattleEngine();
          this.cdr.markForCheck();
        }
      })
    );
  }

  private async loadLobby(worldName: string): Promise<void> {
    console.log('[Lobby] Loading lobby for:', worldName);
    try {
      await this.store.loadLobby(worldName);
      console.log('[Lobby] Lobby loaded successfully');
    } catch (error) {
      console.error('[Lobby] Failed to load lobby:', error);
      // Continue anyway with empty lobby
    }
  }

  private async loadWorldCharacters(): Promise<void> {
    // Load only characters assigned to this world
    const worldCharacterIds = this.worldStore.worldValue?.characterIds ?? [];
    console.log('[Lobby] Loading world characters:', worldCharacterIds.length, worldCharacterIds);
    
    const characters: { id: string; sheet: CharacterSheet }[] = [];

    try {
      const allCharacterIds = worldCharacterIds.length > 0
        ? worldCharacterIds
        : await this.characterApi.getAllCharacterIds();
      console.log('[Lobby] Loading characters:', allCharacterIds.length);
      
      for (const charId of allCharacterIds) {
        try {
          console.log('[Lobby] Loading character:', charId);
          const sheet = await this.characterApi.loadCharacter(charId);
          if (sheet) {
            sheet.id = charId; // Ensure sheet has ID property
            console.log('[Lobby] Character loaded:', charId, sheet.name);
            characters.push({ id: charId, sheet });
            // Join character room for real-time updates
            this.characterSocket.joinCharacter(charId);
          } else {
            console.warn('[Lobby] Character sheet is null for:', charId);
          }
        } catch (e) {
          console.error('[Lobby] Failed to load character:', charId, e);
        }
      }
    } catch (e) {
      console.error('[Lobby] Failed to get character IDs:', e);
    }

    console.log('[Lobby] Loaded characters:', characters.length, characters.map(c => c.sheet.name));
    this.worldCharacters.set(characters);
    
    // Update battle engine with character data including proper speeds
    this.pushSpeedsToBattleEngine();

    // Keep lobby tracker grouping/turns faithful to persisted world state after character refresh.
    this.battleEngine.syncFromWorldStore();
    
    // Skip FLIP animations in battle tracker when loading characters
    this.cdr.detectChanges();
    
    // Force change detection after character library loads
    setTimeout(() => {
      this.cdr.detectChanges();
    }, 0);
  }

  // ============================================
  // World Clock + Battle Controls (Top Bar)
  // ============================================

  private encounterReminderText = signal<string | null>(null);

  clockYearInput = signal(321);
  clockDayInput = signal(1);
  clockHourInput = signal(8);
  clockMinuteInput = signal(0);
  encounterIntervalInput = signal(4);

  get encounterReminder(): string | null {
    return this.encounterReminderText();
  }

  get worldClock() {
    return this.worldStore.worldValue?.worldClock ?? DEFAULT_WORLD_CLOCK;
  }

  get worldClockLabel(): string {
    return formatWorldClock(this.worldClock);
  }

  get encounterTimerSettings() {
    const clock = this.worldClock;
    const fallbackHour = this.toAbsoluteHour(clock);
    return this.worldStore.worldValue?.encounterTimer ?? {
      enabled: false,
      intervalHours: 4,
      nextTriggerAtHour: fallbackHour + 4,
    };
  }

  syncClockInputsFromWorld(): void {
    const clock = this.worldClock;
    this.clockYearInput.set(clock.year);
    this.clockDayInput.set(clock.day);
    this.clockHourInput.set(clock.hour);
    this.clockMinuteInput.set(clock.minute);
    this.encounterIntervalInput.set(this.encounterTimerSettings.intervalHours);
  }

  applyFantasyClockFromInputs(): void {
    if (!this.isGM()) return;

    const year = Math.max(1, Math.floor(this.clockYearInput()));
    const day = Math.min(360, Math.max(1, Math.floor(this.clockDayInput())));
    const hour = Math.min(23, Math.max(0, Math.floor(this.clockHourInput())));
    const minute = Math.min(59, Math.max(0, Math.floor(this.clockMinuteInput())));

    this.worldStore.applyPatch({ path: 'worldClock', value: { year, day, hour, minute } });
    this.maybeTriggerEncounterReminder({ year, day, hour, minute }, true);
  }

  shiftWorldClock(minutesDelta: number): void {
    if (!this.isGM()) return;
    const next = shiftFantasyClock(this.worldClock, minutesDelta);
    this.worldStore.applyPatch({ path: 'worldClock', value: next });
    this.syncClockInputsFromWorld();
    this.maybeTriggerEncounterReminder(next, true);
  }

  setEncounterTimerEnabled(enabled: boolean): void {
    if (!this.isGM()) return;
    const interval = Math.max(1, Math.floor(this.encounterIntervalInput()));
    const absoluteHour = this.toAbsoluteHour(this.worldClock);
    const timer = {
      enabled,
      intervalHours: interval,
      nextTriggerAtHour: this.nextAlignedHour(absoluteHour, interval),
    };
    this.worldStore.applyPatch({ path: 'encounterTimer', value: timer });
    this.encounterReminderText.set(null);
  }

  applyEncounterInterval(): void {
    if (!this.isGM()) return;
    const interval = Math.max(1, Math.floor(this.encounterIntervalInput()));
    const timer = this.encounterTimerSettings;
    const absoluteHour = this.toAbsoluteHour(this.worldClock);
    this.worldStore.applyPatch({
      path: 'encounterTimer',
      value: {
        ...timer,
        intervalHours: interval,
        nextTriggerAtHour: this.nextAlignedHour(absoluteHour, interval),
      },
    });
    this.encounterReminderText.set(null);
  }

  acknowledgeEncounterReminder(): void {
    this.encounterReminderText.set(null);
  }

  private toAbsoluteHour(clock: { year: number; day: number; hour: number; minute: number }): number {
    return ((clock.year * 360 + (clock.day - 1)) * 24) + clock.hour;
  }

  private nextAlignedHour(currentHour: number, interval: number): number {
    const safeInterval = Math.max(1, interval);
    return (Math.floor(currentHour / safeInterval) + 1) * safeInterval;
  }

  private maybeTriggerEncounterReminder(clock: { year: number; day: number; hour: number; minute: number }, updateTimer: boolean): void {
    const timer = this.encounterTimerSettings;
    if (!timer.enabled) return;

    const absoluteHour = this.toAbsoluteHour(clock);
    if (absoluteHour < timer.nextTriggerAtHour) return;

    this.encounterReminderText.set('Begegnungswurf fällig: Bitte Begegnungstabelle würfeln.');

    if (!updateTimer || !this.isGM()) return;

    const interval = Math.max(1, timer.intervalHours);
    let nextHour = timer.nextTriggerAtHour;
    while (nextHour <= absoluteHour) {
      nextHour += interval;
    }

    this.worldStore.applyPatch({
      path: 'encounterTimer',
      value: {
        ...timer,
        nextTriggerAtHour: nextHour,
      },
    });
  }

  onLobbyNextTurn(): void {
    if (!this.isGM()) return;
    this.battleEngine.nextTurn();

    const turnIds = this.battleEngine.getCurrentTurnCharacterIds();
    if (turnIds.length > 0) {
      const token = this.enrichedTokens().find(t => turnIds.includes(t.characterId));
      if (token) {
        this.selectedTokenId.set(token.id);
      }
    }

    this.syncEffectRemindersForCurrentTurn();
    this.cdr.markForCheck();
  }

  /**
   * A turn just began for `characterIds`: running spells age a round and pay their per-round Mana.
   * Runs only on the GM client that advanced the turn, then syncs as ordinary patches. Upkeep that
   * can't be paid is skipped and announced in the roll log — the spell keeps running (GM's call).
   */
  private applyTurnStartUpkeep(characterIds: string[]): void {
    for (const id of characterIds) {
      const char = this.worldCharacters().find(c => c.id === id);
      if (char) {
        const { patches, unpaid } = characterTurnUpkeep(char.sheet);
        for (const patch of patches) {
          this.onPanelSheetPatched({ characterId: id, patch });
          this.characterSocket.sendPatch(id, patch);
        }
        if (unpaid.length) this.announceUnpaidUpkeep(id, char.sheet.name, unpaid);
        continue;
      }

      const token = this.enrichedTokens().find(t => t.characterId === id);
      if (!token?.castingSpells?.length) continue;
      const npc = this.statblockForToken(token);
      const mana = token.currentMana ?? npc?.maxMana ?? 0;
      const res = applyTurnStartUpkeep(
        token.castingSpells,
        key => (npc?.spells ?? []).find(s => spellKey(s) === key),
        mana,
      );
      if (!res.changed) continue;
      this.store.updateToken(token.id, {
        castingSpells: res.castingSpells,
        ...(res.manaSpent > 0 ? { currentMana: mana - res.manaSpent } : {}),
      });
      if (res.unpaid.length) this.announceUnpaidUpkeep(token.characterId, tokenLabel(token), res.unpaid);
    }
  }

  private announceUnpaidUpkeep(characterId: string, name: string, spells: string[]): void {
    this.worldSocket.sendDiceRoll({
      id: `upkeep-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      worldName: this.worldName(),
      characterName: name,
      characterId,
      diceType: 0,
      diceCount: 0,
      bonuses: [],
      result: 0,
      rolls: [],
      timestamp: new Date(),
      isSecret: false,
      actionName: `Nicht genug Mana für den Unterhalt: ${spells.join(', ')}`,
      actionColor: '#ef4444',
    });
  }

  onKampfrundeToggle(): void {
    const next = !this.kampfrundeMode();
    this.kampfrundeMode.set(next);
    if (next) {
      this.lastTurnKey = '';
      this.syncEffectRemindersForCurrentTurn();
    }
    if (this.isGM()) {
      this.worldStore.applyPatch({ path: 'kampfrundeActive', value: next });
    }
  }

  onClockBackdropMouseDown(event: MouseEvent): void {
    if (event.target === event.currentTarget) {
      this.showClockDialog.set(false);
    }
  }

  dismissEffectReminder(characterId: string): void {
    this.dismissedEffectReminders.update(s => new Set([...s, characterId]));
    this.effectReminderCharacterIds.update(s => {
      const next = new Set(s);
      next.delete(characterId);
      return next;
    });
    this.cdr.markForCheck();
  }

  /** "Ich möchte was tun" is for the GM's eyes and the player's own — the same rule as the stats. */
  readonly canSeeWantsToAct = (token: Token): boolean => this.canViewTokenStats(token);

  /** Tokens on the open map whose player pressed "Ich möchte was tun" (and this client may see). */
  wantsToActTokens = computed(() =>
    this.enrichedTokens().filter(t => t.wantsToAct && this.canSeeWantsToAct(t)));
  wantsToActIds = computed(() => new Set(this.wantsToActTokens().map(t => t.characterId)));

  /** Jump to a token that wants to act: select it and center the camera on it. */
  focusWantsToAct(token: Token): void {
    this.selectedTokenId.set(token.id);
    this.gridComponent?.centerOnHex(token.position);
    this.cdr.markForCheck();
  }

  /** Clear the request (GM: handled; player: taken back). */
  clearWantsToAct(token: Token): void {
    this.store.updateToken(token.id, { wantsToAct: undefined });
  }

  /** Token ids already announced — so only NEW requests pop a toast. Null until the first pass. */
  private announcedWantsToAct: Set<string> | null = null;
  private announcedWantsToActMap: string | null = null;

  /** GM popup when a player newly presses "Ich möchte was tun" — the token glow alone was easy to miss. */
  private announceWantsToAct(tokens: Token[]): void {
    const ids = new Set(tokens.map(t => t.id));
    const mapId = this.currentMapId();
    // First pass and map switches only set the baseline: requests already standing there are
    // shown by the chips, not re-announced.
    if (this.announcedWantsToAct === null || mapId !== this.announcedWantsToActMap) {
      this.announcedWantsToAct = ids;
      this.announcedWantsToActMap = mapId;
      return;
    }
    if (this.isGM()) {
      for (const t of tokens) {
        if (!this.announcedWantsToAct.has(t.id)) {
          this.notifications.show(`${this.visibleTokenName(t)} möchte etwas tun`, 'warning', 6000);
        }
      }
    }
    this.announcedWantsToAct = ids;
  }

  canViewTokenStats(token: Pick<Token, 'characterId' | 'statblockId'>): boolean {
    if (this.isGM()) return true;
    const ids = this.viewingCharacterIds();
    if (ids.has(token.characterId)) return true;
    // A Begleiter token belongs to whoever controls its owner. Its owner lives only in the
    // statblock id (`companion-<ownerId>-<companionId>`, legacy `summon-<ownerId>-<nodeId>`);
    // ids can contain dashes, so match each controlled id as a prefix rather than splitting.
    const sb = token.statblockId;
    if (!sb) return false;
    for (const id of ids) {
      if (sb.startsWith('companion-' + id + '-') || sb.startsWith('summon-' + id + '-')) return true;
    }
    return false;
  }

  /** The token's name as THIS client may see it: hidden NSC names read "Unbekannt" for players. */
  visibleTokenName(token: Token): string {
    return isTokenNameHidden(token) && !this.canViewTokenStats(token)
      ? hiddenTokenLabel(token)
      : tokenLabel(token);
  }

  /**
   * Name for something that only carries a characterId (dice rolls). An NSC on another map can't be
   * checked, so for players it stays hidden — revealing is per token on the open map.
   */
  private visibleNameForCharacterId(characterId: string, name: string): string {
    if (this.isGM() || this.worldCharacters().some(c => c.id === characterId)) return name;
    const token = this.enrichedTokens().find(t => t.characterId === characterId);
    if (token) return this.visibleTokenName(token);
    return characterId.startsWith('npc-') || characterId.startsWith('quick-') ? HIDDEN_TOKEN_NAME : name;
  }

  private characterHasActiveEffects(characterId: string): boolean {
    const char = this.worldCharacters().find(c => c.id === characterId);
    if (char?.sheet.activeStatusEffects?.length) return true;
    const token = this.enrichedTokens().find(t => t.characterId === characterId);
    if (token?.activeStatusEffects?.length) return true;
    return false;
  }

  private async loadNpcStatblocks(): Promise<void> {
    const linkedLibraries = this.worldStore.worldValue?.linkedLibraries ?? [];
    if (linkedLibraries.length === 0) return;

    const statblocks: { id: string; name: string; path?: string; statblock: NpcStatblock }[] = [];
    for (const libraryId of linkedLibraries) {
      try {
        const files = await this.assetBrowserApi.searchFiles(libraryId, '', ['statblock']).toPromise();
        if (files) {
          for (const file of files) {
            statblocks.push({ id: file.id, name: file.name, path: file.path, statblock: file.data as NpcStatblock });
          }
        }
      } catch (e) {
        console.warn('[Lobby] Failed to load statblocks from library:', libraryId, e);
      }
    }
    this.npcStatblocks.set(statblocks);
    this.cdr.markForCheck();
  }

  ngOnDestroy(): void {
    this.subscriptions.forEach(s => s.unsubscribe());
  }

  /**
   * Push each character's current effective speed into the battle engine. Called on load AND
   * whenever a character patch arrives, so speed changes (status effects, equipment) actually
   * re-order the turn timeline instead of being frozen at load-time values.
   */
  private pushSpeedsToBattleEngine(): void {
    const tokens = this.enrichedTokens();
    // The tracker shows what the map shows: a drawn/uploaded token image (customPortraitData)
    // overrides the portrait, for NSCs and player tokens alike.
    const drawn = new Map<string, string>();
    for (const t of tokens) if (t.customPortraitData) drawn.set(t.characterId, t.customPortraitData);

    const players = this.worldCharacters().map(c => ({
      id: c.id,
      name: c.sheet.name,
      portrait: drawn.get(c.id) || c.sheet.portrait,
      // Effective speed includes armor/encumbrance penalties and effectActive modifiers.
      speed: this.trueStats.calculateEffectiveSpeed(c.sheet),
    }));
    // NSC tokens of the open map, too. Before, they only reached the engine via
    // registerCharacter() when joining combat — and the next push (page load, any character
    // patch) wiped them, so the tracker fell back to the saved name without a portrait, and
    // renames/new images never showed up.
    const playerIds = new Set(players.map(p => p.id));
    const npcs = tokens
      .filter(t => t.isQuickToken && t.statblockId && !playerIds.has(t.characterId))
      .map(t => ({
        id: t.characterId,
        // Mit Kennzeichnung, damit fünf Kultisten im Tracker unterscheidbar bleiben — und für
        // Spieler „Unbekannt“, solange der SL den Namen nicht aufgedeckt hat.
        name: this.visibleTokenName(t),
        portrait: t.customPortraitData || t.portrait,
        speed: this.statblockForToken(t)?.speed ?? 10,
      }));
    this.battleEngine.setAvailableCharacters([...players, ...npcs]);
  }

  // ============================================
  // Roll history persistence (per world)
  // ============================================

  private rollHistoryKey(world: string): string {
    return `lobby-roll-history:${world}`;
  }

  /** Restore this world's dice history so a page reload doesn't start empty. */
  private loadRollHistory(world: string): void {
    try {
      const raw = localStorage.getItem(this.rollHistoryKey(world));
      const parsed = raw ? JSON.parse(raw) : null;
      this.rollHistory.set(Array.isArray(parsed) ? parsed.slice(0, ROLL_HISTORY_LIMIT) : []);
    } catch {
      this.rollHistory.set([]); // corrupt entry: start clean rather than break the lobby
    }
    this.cdr.markForCheck();
  }

  private saveRollHistory(): void {
    const world = this.worldName();
    if (!world) return;
    try {
      localStorage.setItem(this.rollHistoryKey(world), JSON.stringify(this.rollHistory()));
    } catch {
      // Quota exceeded or storage unavailable — history stays in memory for this session.
    }
  }

  /** Clear the stored dice history for this world. */
  clearRollHistory(): void {
    this.rollHistory.set([]);
    try {
      localStorage.removeItem(this.rollHistoryKey(this.worldName()));
      // The server keeps its own history; without this mark the next sync would refill the list.
      localStorage.setItem(`${this.rollHistoryKey(this.worldName())}:clearedAt`, String(Date.now()));
    } catch { /* ignore */ }
    this.cdr.markForCheck();
  }

  private rollHistoryClearedAt(): number {
    try {
      return Number(localStorage.getItem(`${this.rollHistoryKey(this.worldName())}:clearedAt`)) || 0;
    } catch {
      return 0;
    }
  }

  // ============================================
  // Keyboard Shortcuts
  // ============================================

  @HostListener('window:keydown', ['$event'])
  handleKeyDown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement;
    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
      return;
    }

    const key = event.key.toLowerCase();

    // The GM-only tools bail out here as well as in the toolbar: the shortcuts used to select
    // them regardless of role, so a stray V cleared the fog for the whole table.
    switch (key) {
      case 'e':
        this.isEraserMode.set(!this.isEraserMode());
        event.preventDefault();
        break;
      case 'b':
        this.currentTool.set('draw');
        this.isEraserMode.set(false);
        event.preventDefault();
        break;
      case 't':
        if (!this.isGM()) break;
        this.currentTool.set('texture');
        this.isEraserMode.set(false);
        this.sidebarTab.set('textures' as any);
        event.preventDefault();
        break;
      // No fog shortcut: V clashed with Strg+V (paste) — the fog tool is toolbar-only now.
      case 's':
        this.currentTool.set('cursor');
        this.isEraserMode.set(false);
        event.preventDefault();
        break;
      case 'f':
        this.currentTool.set('lasso');
        this.isEraserMode.set(false);
        event.preventDefault();
        break;
      case 'delete':
        // The grid handles Entf first (lasso selection, token group) and marks it handled.
        if (event.defaultPrevented) break;
        // Players move tokens freely, but removing one is the GM's call.
        if (!this.isGM()) break;
        if (this.selectedTokenId()) {
          this.store.removeToken(this.selectedTokenId()!);
          this.selectedTokenId.set(null);
        }
        event.preventDefault();
        break;
      case 'm':
        this.currentTool.set('measure');
        this.isEraserMode.set(false);
        event.preventDefault();
        break;
      case 'r': {
        // Rotate selected token by 60° (Shift = -60°)
        const selectedId = this.selectedTokenId();
        if (selectedId) {
          const delta = event.shiftKey ? -60 : 60;
          this.store.rotateToken(selectedId, delta);
        }
        event.preventDefault();
        break;
      }
      case 'w':
        if (!this.isGM()) break;
        this.currentTool.set('walls');
        this.isEraserMode.set(false);
        event.preventDefault();
        break;
      case 'i':
        if (!this.isGM()) break;
        this.currentTool.set('image');
        this.isEraserMode.set(false);
        this.sidebarTab.set('textures' as any);
        event.preventDefault();
        break;
      case 'z':
        // Undo is handled by lobby-grid component (tool-specific)
        break;
    }
  }

  // ============================================
  // Tool Handlers
  // ============================================

  onToolChange(tool: ToolType): void {
    this.currentTool.set(tool);
    this.isEraserMode.set(false);

    // When switching to draw/lasso, ensure a draw layer is active
    if (tool === 'draw' || tool === 'lasso') {
      try {
        this.store.getActiveDrawLayerId();
      } catch { /* no map */ }
    }
    
    // Auto-switch to texture tab when texture or image tool selected
    if (tool === 'texture' || tool === 'image') {
      this.sidebarTab.set('textures' as any);
    }
  }

  onBrushColorChange(color: string): void {
    this.brushColor.set(color);
  }

  onPenBrushSizeChange(size: number): void {
    this.penBrushSize.set(size);
  }

  onEraserBrushSizeChange(size: number): void {
    this.eraserBrushSize.set(size);
  }

  onFogEverywhere(covered: boolean): void {
    if (!this.isGM()) return;
    this.store.setFogEverywhere(covered);
  }

  onClearWalls(): void {
    if (!this.isGM()) return;
    this.store.clearWalls();
  }

  /** GM only: empties the active draw layer, players' strokes included. */
  onClearAllDrawings(): void {
    if (!this.isGM()) return;
    this.store.clearStrokes(undefined, 'all');
  }

  /** Rubs out only what this viewer drew — the one clear a player is allowed. */
  onClearOwnDrawings(): void {
    this.store.clearStrokes(undefined, 'mine', this.store.currentAuthor(), this.isGM());
  }

  onTextureBrushSizeChange(size: number): void {
    this.textureBrushSize.set(size);
  }

  onTextureBrushStrengthChange(strength: number): void {
    this.textureBrushStrength.set(strength);
  }

  onTextureScaleChange(scale: number): void {
    this.textureScale.set(scale);
  }

  onTextureBrushTypeChange(type: 'hard' | 'soft'): void {
    this.textureBrushType.set(type);
  }

  onTextureColorBlendChange(blend: number): void {
    this.textureColorBlend.set(blend);
  }

  onTextureBlendColorChange(color: string): void {
    this.textureBlendColor.set(color);
  }

  onTextureHueChange(hue: number): void {
    this.textureHue.set(hue);
  }

  onClearAllTextures(): void {
    if (!this.isGM()) return;
    if (confirm('Alle Texturen entfernen? Das lässt sich nicht rückgängig machen.')) {
      this.store.clearAllTextures();
    }
  }

  onDragModeChange(mode: DragMode): void {
    this.dragMode.set(mode);
  }

  onDrawWithWallsChange(enabled: boolean): void {
    // Drawing walls along a line shapes the map, so it stays with the GM.
    if (!this.isGM()) return;
    this.drawWithWalls.set(enabled);
  }

  // ============================================
  // Token Handlers
  // ============================================

  onTokenDrop(data: { characterId: string; position: HexCoord }): void {
    console.log('[Lobby] Token drop:', data);
    const character = this.worldCharacters().find(c => c.id === data.characterId);
    if (!character) return;

    // Use TrueStatsService for correct speed calculation including all bonuses
    const movementSpeed = this.trueStats.calculateMovementSpeed(character.sheet);

    this.store.addToken({
      characterId: data.characterId,
      name: character.sheet.name || data.characterId,
      // Portrait is NOT stored on token - retrieved from character sheet at render time
      position: data.position,
      team: 'blue',
      isQuickToken: false,
      movementSpeed,
    });
    
    // Switch to cursor tool after dropping token
    this.currentTool.set('cursor');
  }

  onQuickTokenDrop(data: { name: string; portrait: string; position: HexCoord }): void {
    console.log('[Lobby] Quick token drop:', data);
    this.store.addToken({
      characterId: 'quick-' + Date.now(),
      name: data.name,
      portrait: data.portrait, // This is an imageId, not base64
      position: data.position,
      team: 'red',
      isQuickToken: true,
    });
    
    // Switch to cursor tool after dropping token
    this.currentTool.set('cursor');
  }

  onTokenMove(data: { tokenId: string; position: HexCoord }): void {
    this.store.moveToken(data.tokenId, data.position);
  }

  onTokenRemove(tokenId: string): void {
    this.store.removeToken(tokenId);
  }

  onTokensMove(data: { tokenIds: string[]; delta: HexCoord }): void {
    this.store.moveTokensBy(data.tokenIds, data.delta);
  }

  onTokensRemove(tokenIds: string[]): void {
    if (!this.isGM()) return;
    this.store.removeTokens(tokenIds);
    if (tokenIds.includes(this.selectedTokenId() ?? '')) this.selectedTokenId.set(null);
  }

  /**
   * Strg+V: the grid hands over copies with new ids and positions. Each copy is a new creature —
   * own battle-tracker id, full resources, no running effects — and an NSC is rolled again from its
   * template, so five pasted goblins are five different goblins.
   */
  async onTokensPaste(tokens: Token[]): Promise<void> {
    if (!this.isGM()) return;
    const stamp = Date.now().toString(36);
    const fresh = await Promise.all(tokens.map(async (t, i): Promise<Token> => {
      const copy: Token = {
        ...t,
        currentHealth: undefined,
        currentMana: undefined,
        currentEnergy: undefined,
        activeStatusEffects: undefined,
        activeSkillNames: undefined,
        activeSkillEntries: undefined,
        castingSpells: undefined,
      };
      const suffix = stamp + '-' + i;
      if (t.statblockId) {
        copy.characterId = 'npc-' + t.statblockId + '-' + suffix;
        const template = t.npcTemplate ?? this.resolveStatblock(t.statblockId);
        if (template) Object.assign(copy, await this.npcSpawnFields(template, t.npcLevel));
      } else {
        copy.characterId = (t.characterId.startsWith('npc-linked-') ? 'npc-linked-' : 'quick-') + suffix;
      }
      return copy;
    }));
    this.store.addTokens(fresh);
    this.cdr.markForCheck();
  }

  /** Schnell-NSC panel confirmed: build the template, roll it like a library NSC, place it. */
  async onQuickNpcCreate(position: HexCoord, request: QuickNpcRequest): Promise<void> {
    this.quickNpcDraft.set(null);
    if (!this.isGM()) return;
    const [weaponTypes, forge] = request.gear
      ? await Promise.all([this.weaponTypes.load(), this.forgeLibrary.load()])
      : [[], { materials: [] }];
    const template = buildQuickNpcTemplate({
      ...request,
      weaponTypes: weaponTypes.map(w => ({ name: w.name, category: w.category })),
      materials: forge.materials,
    });
    this.store.addToken({
      characterId: 'npc-' + QUICK_NPC_STATBLOCK_ID + '-' + Date.now().toString(36),
      name: template.name,
      position,
      team: 'red',
      isQuickToken: true,
      statblockId: QUICK_NPC_STATBLOCK_ID,
      npcTemplate: template,
      ...(await this.npcSpawnFields(template, undefined)),
    });
    this.currentTool.set('cursor');
    this.cdr.markForCheck();
  }

  onTokenCombatAdd(data: { tokenId: string; team?: string }): void {
    const token = this.enrichedTokens().find(t => t.id === data.tokenId);
    if (!token) return;
    const targetTeam = data.team || token.team || 'blue';

    // For NPC quick-tokens, register them in the battle engine first
    // (they aren't added via setAvailableCharacters which only covers player characters)
    if (token.isQuickToken && token.statblockId) {
      // resolveStatblock also covers Begleiter tokens, whose ids aren't in the NPC library.
      const speed = this.statblockForToken(token)?.speed ?? 10;
      this.battleEngine.registerCharacter(token.characterId, {
        // Mit Kennzeichnung, damit fünf Kultisten im Tracker unterscheidbar bleiben.
        name: this.visibleTokenName(token),
        portrait: token.customPortraitData || token.portrait,
        speed,
      });
    }

    this.battleEngine.addCharacter(token.characterId);
    this.battleEngine.setTeam(token.characterId, targetTeam);
  }

  onTokenCombatRemove(tokenId: string): void {
    const token = this.enrichedTokens().find(t => t.id === tokenId);
    if (!token) return;
    this.battleEngine.removeCharacter(token.characterId);
  }

  onTokenClick(tokenId: string): void {
    // Only select — re-clicking already-selected token does nothing.
    // Deselection happens via background click (onHexClick with no pending).
    this.selectedTokenId.set(tokenId);
  }

  /** First click on a tracker tile selects the token; clicking it again centers the camera on it. */
  onBattleTrackerTileSelect(characterId: string): void {
    const token = this.enrichedTokens().find(t => t.characterId === characterId);
    if (!token) return;
    if (this.selectedTokenId() === token.id) {
      this.gridComponent?.centerOnHex(token.position);
    } else {
      this.selectedTokenId.set(token.id);
    }
    this.cdr.markForCheck();
  }

  /** Tracker tile context menu → "Aus Kampf entfernen" (GM only, gated in the tracker). */
  onBattleTrackerTileRemove(characterId: string): void {
    if (!this.isGM()) return;
    this.battleEngine.removeCharacter(characterId);
  }

  private syncEffectRemindersForCurrentTurn(): void {
    if (!this.kampfrundeMode()) return;

    const turnIds = this.battleEngine.getCurrentTurnCharacterIds();
    const turnKey = turnIds.join('|');
    if (turnKey === this.lastTurnKey) return;
    this.lastTurnKey = turnKey;
    // A new turn: last turn's dismissals no longer apply. (They used to pile up forever, so a
    // character dismissed once was never reminded again.)
    this.dismissedEffectReminders.set(new Set());

    const eligible = turnIds.filter(id => this.characterHasActiveEffects(id));

    const visible = this.isGM()
      ? eligible
      : eligible.filter(id => this.viewingCharacterIds().has(id));

    this.effectReminderCharacterIds.set(new Set(visible));
  }

  onTokenResourceChange(updates: Partial<Omit<Token, 'id'>>): void {
    const tokenId = this.selectedTokenId();
    if (!tokenId) return;
    this.store.updateToken(tokenId, updates);
    this.cdr.markForCheck();
  }

  /** Called when the lobby character panel patches the character sheet directly (e.g. status effects). */
  onPanelSheetPatched(event: { characterId: string; patch: any }): void {
    const characterIndex = this.worldCharacters().findIndex(c => c.id === event.characterId);
    if (characterIndex < 0) return;
    const characters = [...this.worldCharacters()];
    const sheet = { ...characters[characterIndex].sheet };
    this.applyJsonPatch(sheet, event.patch);
    characters[characterIndex] = { ...characters[characterIndex], sheet };
    this.worldCharacters.set(characters);
    this.cdr.markForCheck();
  }

  onRequestTokenDraw(tokenId: string): void {
    // Handled by the grid component when the user draws at max zoom over the token.
    // Just ensure the pencil tool is active.
    this.currentTool.set('draw');
  }

  onRequestLinkedTokenPlacement(data: { parentId: string; type: LinkedTokenType; name: string }): void {
    this.pendingLinkedToken.set(data);
  }

  onHexClick(hex: HexCoord): void {
    if (this.store.placingSpawn()) {
      this.store.setSpawn(hex);
      this.store.placingSpawn.set(false);
      return;
    }
    const pending = this.pendingLinkedToken();
    if (pending) {
      const parent = this.currentMap()?.tokens.find(t => t.id === pending.parentId);
      const linkedOffset = parent
        ? { q: hex.q - parent.position.q, r: hex.r - parent.position.r }
        : undefined;
      const linkedDistance = parent
        ? (Math.abs(linkedOffset!.q) + Math.abs(linkedOffset!.r) + Math.abs(linkedOffset!.q + linkedOffset!.r)) / 2
        : undefined;

      // Place a linked token at the clicked hex
      const characterId = 'npc-linked-' + Date.now();
      this.store.addToken({
        characterId,
        name: pending.name,
        position: hex,
        team: 'default',
        isQuickToken: true,
        parentTokenId: pending.parentId,
        linkedTokenType: pending.type,
        linkedOffset: pending.type === 'keepOffset' ? linkedOffset : undefined,
        linkedDistance: pending.type === 'keepDistance' ? linkedDistance : undefined,
      });
      this.pendingLinkedToken.set(null);
      return;
    }
    // No pending action — click on empty hex deselects token
    this.selectedTokenId.set(null);
  }

  onTokenChildDetach(data: { childId: string }): void {
    this.store.updateToken(data.childId, {
      parentTokenId: undefined,
      linkedTokenType: undefined,
      linkedOffset: undefined,
      linkedDistance: undefined,
    });
    this.cdr.markForCheck();
  }

  async onNpcStatblockDrop(data: { statblockId: string; name: string; portrait: string; position: HexCoord; level?: number }): Promise<void> {
    const characterId = 'npc-' + data.statblockId + '-' + Date.now();
    this.currentTool.set('cursor');
    // Die Startbeute wird KOPIERT, nicht verlinkt: der Statblock ist ein geteiltes Asset, und
    // drei Goblins vom selben Statblock sollen nicht denselben Beutel haben.
    const statblock = this.npcStatblocks().find(s => s.id === data.statblockId)?.statblock;
    const npcLevel = data.level && data.level > 0 ? Math.floor(data.level) : undefined;

    this.store.addToken({
      characterId,
      name: data.name,
      portrait: data.portrait || undefined,
      position: data.position,
      team: 'red',
      isQuickToken: true,
      statblockId: data.statblockId,
      ...(statblock
        ? await this.npcSpawnFields(statblock, npcLevel)
        : { npcLevel, inventory: [] }),
    });
  }

  /**
   * What a freshly spawned NSC token carries — shared by the drop, the Schnell-NSC and paste.
   *
   * Mit Variation — oder mit Level-Override — würfelt jedes Ablegen ein eigenes NSC; das Token
   * trägt diesen Schnappschuss. Die Startbeute wird kopiert, nicht verlinkt.
   */
  private async npcSpawnFields(
    statblock: NpcStatblock, npcLevel: number | undefined,
  ): Promise<Pick<Token, 'npcLevel' | 'inventory' | 'currency' | 'npcInstance'>> {
    const npcInstance = hasNpcVariation(statblock) || npcLevel !== undefined
      ? await this.rollNpc(statblock, npcLevel)
      : undefined;
    return {
      // Bleibt am Token, damit „Neu würfeln" das gewählte Level behält.
      npcLevel,
      inventory: structuredClone((npcInstance ?? statblock).inventory ?? []),
      currency: this.purseOrNone(npcInstance
        ? npcInstance.purse
        : rollCetris(statblock.cetris, false, 0, 0, Math.random)),
      // Explicit even when absent: a pasted copy of an old snapshot must not keep it.
      npcInstance,
    };
  }

  /** An empty purse is stored as nothing, so tokens without Cetris don't carry a row of zeros. */
  private purseOrNone(purse: Currency | undefined): Currency | undefined {
    return isEmptyCurrency(purse) ? undefined : purse;
  }

  /** One NSC rolled from a library statblock — shared by the drop and the panel's level/reroll. */
  private async rollNpc(statblock: NpcStatblock, level?: number): Promise<NpcStatblock> {
    const needsForge = statblock.variation?.lists?.equipment?.mode === 'random'
      && !!statblock.variation.gear?.slots?.length;
    const [forge, weaponTypes] = needsForge
      ? await Promise.all([this.forgeLibrary.load(), this.weaponTypes.load()])
      : [{ materials: [], traits: [] }, undefined];
    const seed = Math.floor(Math.random() * 2 ** 31);
    return rollNpcInstance(statblock, { ...forge, weaponTypes }, seed, this.npcGen, { level });
  }

  /**
   * Level geändert oder „Neu würfeln" im Panel: das Token bekommt ein frisch gewürfeltes NSC aus
   * seinem Statblock — neue Werte, Ausrüstung und Beute, volle Ressourcen. Ein von Hand gesetztes
   * Level bleibt beim Neu-Würfeln erhalten.
   */
  async onNpcRoll(event: { level?: number }): Promise<void> {
    const token = this.selectedPanelToken();
    if (!this.isGM() || !token?.statblockId) return;
    const statblock = token.npcTemplate
      ?? this.npcStatblocks().find(s => s.id === token.statblockId)?.statblock;
    if (!statblock) return;

    const npcLevel = event.level !== undefined ? Math.max(1, Math.floor(event.level) || 1) : token.npcLevel;
    const npcInstance = await this.rollNpc(statblock, npcLevel);
    this.store.updateToken(token.id, {
      npcInstance,
      npcLevel,
      inventory: structuredClone(npcInstance.inventory ?? []),
      currency: this.purseOrNone(npcInstance.purse),
      currentHealth: undefined,
      currentMana: undefined,
      currentEnergy: undefined,
    });
    this.cdr.markForCheck();
  }

  /**
   * Edit mode in the panel: one value into the token's own snapshot. A token still live-linked
   * to a library statblock gets its snapshot here — the edit is for this goblin, not every goblin.
   * „Neu würfeln" replaces the snapshot, edits included: a reroll is a new creature.
   */
  onNpcEdit(event: { edit: NpcEdit; gear: NpcGearValues }): void {
    const token = this.selectedPanelToken();
    if (!this.isGM() || !token) return;
    const current = this.statblockForToken(token);
    if (!current) return;
    const npcInstance = applyNpcEdit(structuredClone(current), event.edit, this.npcGen, event.gear);
    this.store.updateToken(token.id, {
      npcInstance,
      ...(event.edit.name?.trim() ? { name: event.edit.name.trim() } : {}),
    });
    this.cdr.markForCheck();
  }

  // ─── Soul extraction (GM captures an NPC's soul for a player) ───────────────
  onExtractSoul(tokenId: string): void {
    if (!this.isGM()) return;
    const token = this.currentMap()?.tokens.find(t => t.id === tokenId);
    const sb = token?.statblockId
      ? token.npcInstance ?? this.npcStatblocks().find(n => n.id === token.statblockId)?.statblock
      : null;
    if (!sb) return;
    this.soulExtractStatblock.set(sb);
    this.soulExtractLevel.set(Math.max(1, sb.soul?.level ?? sb.level ?? 1));
    this.soulExtractTarget.set(this.worldCharacters()[0]?.id ?? '');
  }

  confirmSoulExtract(): void {
    const sb = this.soulExtractStatblock();
    const targetId = this.soulExtractTarget();
    if (!sb || !targetId) return;
    const target = this.worldCharacters().find(c => c.id === targetId);
    if (!target) return;
    const soul = soulFromNpc(sb, this.soulExtractLevel() || 1, 'npc');
    const souls = [...(target.sheet.souls ?? []), soul];
    target.sheet.souls = souls;
    // Reflect locally + persist to that player's character.
    this.worldCharacters.set([...this.worldCharacters()]);
    this.characterSocket.sendPatch(targetId, { path: 'souls', value: souls });
    this.cancelSoulExtract();
  }

  cancelSoulExtract(): void {
    this.soulExtractStatblock.set(null);
    this.soulExtractTarget.set('');
    this.soulExtractLevel.set(1);
  }

  /**
   * Preview of the soul at the chosen extraction level, in 3×2 order, with roll modifier and the
   * share each stat holds of the budget.
   *
   * Runs through `distributeByRatio` — the very function `soulFromNpc` uses — so the dialog
   * cannot promise numbers the extraction then fails to deliver.
   */
  get soulExtractStats(): { label: string; value: number; mod: number; share: number }[] {
    const sb = this.soulExtractStatblock();
    if (!sb) return [];
    const L = Math.max(1, this.soulExtractLevel() || 1);
    const ratio: Record<NpcStatKey, number> = {
      strength: sb.strength, dexterity: sb.dexterity, speed: sb.speed,
      intelligence: sb.intelligence, constitution: sb.constitution, wille: sb.wille,
    };
    const bonus = sb.soul?.bonusPoints || 0;
    const budget = soulPointBudget(L, bonus, sb.soul?.scaling) || 1;
    const stats = distributeByRatio(budget, ratio);
    const mk = (label: string, key: NpcStatKey) => {
      const value = stats[key];
      // Dice convention: negative modifier helps the roll, positive hurts it.
      return { label, value, mod: Math.trunc((10 - value) / 4), share: Math.round((value / budget) * 100) };
    };
    return [
      mk('STR', 'strength'), mk('KON', 'constitution'), mk('SPD', 'speed'),
      mk('GES', 'dexterity'), mk('INT', 'intelligence'), mk('WIL', 'wille'),
    ];
  }

  onLinkedTokenDrop(data: { parentId: string; linkedType: LinkedTokenType; name: string; position: HexCoord }): void {
    const parent = this.currentMap()?.tokens.find(t => t.id === data.parentId);
    const linkedOffset = parent
      ? { q: data.position.q - parent.position.q, r: data.position.r - parent.position.r }
      : undefined;
    const linkedDistance = parent
      ? (Math.abs(linkedOffset!.q) + Math.abs(linkedOffset!.r) + Math.abs(linkedOffset!.q + linkedOffset!.r)) / 2
      : undefined;

    const characterId = 'linked-' + Date.now();
    this.store.addToken({
      characterId,
      name: data.name,
      position: data.position,
      team: 'default',
      isQuickToken: true,
      parentTokenId: data.parentId,
      linkedTokenType: data.linkedType,
      linkedOffset: data.linkedType === 'keepOffset' ? linkedOffset : undefined,
      linkedDistance: data.linkedType === 'keepDistance' ? linkedDistance : undefined,
    });
  }

  // ============================================
  // Image Handlers
  // ============================================

  async onLoadImages(files: FileList): Promise<void> {
    if (!this.isGM()) return;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!file.type.startsWith('image/')) continue;

      try {
        const prepared = await prepareImageForUpload(file);
        if (prepared.size < file.size) {
          console.log(
            `[Lobby] Compressed ${file.name}: ${formatBytes(file.size)} → ${formatBytes(prepared.size)}`,
          );
        }
        const name = file.name.replace(/\.[^/.]+$/, '');
        await this.store.addLibraryImage(prepared, name);
        this.cdr.markForCheck();
      } catch (error) {
        console.error('[Lobby] Failed to upload image:', error);
      }
    }
  }

  onRenameLibraryImage(data: { id: string; name: string }): void {
    this.store.updateLibraryImage(data.id, data.name);
  }

  onDeleteLibraryImage(id: string): void {
    this.store.removeLibraryImage(id);
  }

 onPlaceImage(data: { imageId: string; x: number; y: number; width: number; height: number }): void {
    if (!this.isGM()) return;
    const newImageId = this.store.addImage(data.imageId, data.x, data.y, data.width, data.height);
    // Auto-select the newly placed image so user can immediately transform it
    this.selectedImageId.set(newImageId);
    // Switch to image tool after placing
    this.currentTool.set('image');
  }

  onSelectImage(id: string | null): void {
    this.selectedImageId.set(id);
  }

  onTransformImage(data: { id: string; transform: Partial<{ x: number; y: number; width: number; height: number; rotation: number }> }): void {
    if (!this.isGM()) return;
    this.store.updateImage(data.id, data.transform);
  }

  onDeleteImage(id: string): void {
    if (!this.isGM()) return;
    this.store.removeImage(id);
    if (this.selectedImageId() === id) {
      this.selectedImageId.set(null);
    }
  }

  // ============================================
  // Texture Handlers
  // ============================================

  async onLoadTextures(files: FileList): Promise<void> {
    if (!this.isGM()) return;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!file.type.startsWith('image/')) continue;

      const reader = new FileReader();
      reader.onload = async (e) => {
        const dataUrl = e.target?.result as string;
        if (dataUrl) {
          try {
            const name = file.name.replace(/\.[^/.]+$/, '');
            await this.store.addLibraryTexture(dataUrl, name);
            this.cdr.markForCheck();
          } catch (error) {
            console.error('[Lobby] Failed to upload texture:', error);
          }
        }
      };
      reader.readAsDataURL(file);
    }
  }

  onSelectTexture(textureId: string | null): void {
    this.selectedTextureId.set(textureId);
    // Auto-switch to texture tool when selecting a texture
    if (textureId) {
      this.currentTool.set('texture');
    }
  }

  onImageDragStart(image: LibraryImage): void {
    // Auto-switch to image tool when dragging from library
    this.currentTool.set('image');
  }

  // ============================================
  // Layer Visibility
  // ============================================

  onDrawLayerVisibleChange(visible: boolean): void {
    const map = this.currentMap();
    if (!map?.layers) return;
    for (const layer of map.layers.filter(l => l.type === 'draw')) {
      if (layer.visible !== visible) {
        this.store.toggleLayerVisibility(layer.id);
      }
    }
    this.cdr.markForCheck();
  }

  allDrawLayersVisible = computed(() => {
    const drawLayers = (this.currentMap()?.layers || []).filter(l => l.type === 'draw');
    if (drawLayers.length === 0) return true;
    return drawLayers.every(l => l.visible);
  });

  onImageLayerVisibleChange(visible: boolean): void {
    this.imageLayerVisible.set(visible);
  }

  // ============================================
  // UI
  // ============================================

  toggleLobbyPanels(): void {
    const next = !this.showLobbyPanels();
    this.showLobbyPanels.set(next);
    localStorage.setItem(LobbyComponent.PANELS_VISIBLE_STORAGE_KEY, String(next));
    this.cdr.markForCheck();
  }

  showMapSettings(): void {
    this.showLobbySettings.set(true);
    void this.loadPaperTextures();
  }

  /** The map a player sees: where one of their characters stands, else the default map. */
  private playerMapId(lobby: LobbyData, characterIds: Set<string>): string {
    const index = lobby.mapIndex ?? [];
    for (const id of characterIds) {
      const location = lobby.playerLocations?.[id];
      if (location && index.some(e => e.id === location)) return location;
    }
    return lobby.activeMapId;
  }

  /** Paper textures come from the map editor's asset manifest (only needed for the settings). */
  private async loadPaperTextures(): Promise<void> {
    if (this.paperTextures().length) return;
    try {
      const response = await fetch('/mapassets/manifest.json');
      if (!response.ok) return;
      const manifest = await response.json();
      this.paperTextures.set(manifest?.paperTextures ?? []);
    } catch {
      /* no atlas built — plain background colours only */
    }
  }

  async cleanupImages(): Promise<void> {
    console.log('[Lobby] Starting image cleanup...');
    await this.store.cleanupOrphanedImages();
  }

  onToolAutoSelect(tool: string): void {
    // Switch to any tool - used to auto-switch back to cursor after placing image
    this.currentTool.set(tool as ToolType);
  }

  // ============================================
  // Lobby settings (maps themselves: lobby-map-manager in the right panel)
  // ============================================

  onBackgroundTextureChange(textureId: string): void {
    const paper = this.paperTextures().find(p => p.id === textureId);
    const opacity = this.lobby()?.background?.opacity ?? 0.35;
    this.store.setBackground(paper?.id ?? '', paper?.file ?? '', opacity);
  }

  onBackgroundOpacityChange(value: number | string): void {
    const background = this.lobby()?.background;
    if (!background?.texture) return;
    const opacity = Math.max(0, Math.min(1, Number(value) / 100));
    this.store.setBackground(background.texture, background.file, opacity);
  }

  onMapBackgroundChange(event: Event): void {
    this.store.updateMapBackground((event.target as HTMLInputElement).value);
  }

  startSpawnPlacement(): void {
    this.showLobbySettings.set(false);
    this.store.placingSpawn.set(true);
  }

  get currentMapBackground(): string {
    return this.currentMap()?.backgroundColor || '#e5e7eb';
  }

  // ============================================
  // Layer Management
  // ============================================

  layers = computed(() => {
    const map = this.currentMap();
    if (!map) {
      console.log('[Lobby] Computed layers: no map');
      return [];
    }
    const layers = map.layers || [];
    console.log('[Lobby] Computed layers:', layers.length, 'layers:', layers.map(l => l.name));
    return layers;
  });
  
  activeLayerId = computed(() => {
    const map = this.currentMap();
    return map?.activeLayerId || null;
  });

  onLayerSelect(layerId: string): void {
    this.store.setActiveLayer(layerId);
    this.cdr.markForCheck();
  }

  onLayerToggleVisible(layerId: string): void {
    this.store.toggleLayerVisibility(layerId);
    this.cdr.markForCheck();
  }

  onLayerToggleLock(layerId: string): void {
    this.store.toggleLayerLock(layerId);
    this.cdr.markForCheck();
  }

  onLayerDelete(layerId: string): void {
    this.store.deleteLayer(layerId);
    this.cdr.markForCheck();
  }

  onLayerRename(event: { id: string; name: string }): void {
    this.store.renameLayer(event.id, event.name);
    this.cdr.markForCheck();
  }

  onLayerReorder(layers: any[]): void {
    this.store.reorderLayers(layers);
    this.cdr.markForCheck();
  }

  onLayerAdd(type: 'image' | 'texture' | 'draw'): void {
    this.store.addLayer(type);
    this.cdr.markForCheck();
  }

  // JSON Patch helper
  private applyJsonPatch(target: any, patch: any) {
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

      if (!isNaN(index) && Array.isArray(current)) {
        current = current[index];
      } else {
        current = current[key] ??= {};
      }
    }

    const finalKey = keys[keys.length - 1];
    
    // Handle array append operation: '-' means append to array
    if (finalKey === '-' && Array.isArray(current)) {
      current.push(patch.value);
      return;
    }
    
    const finalIndex = parseInt(finalKey, 10);

    if (!isNaN(finalIndex) && Array.isArray(current)) {
      current[finalIndex] = patch.value;
    } else {
      current[finalKey] = patch.value;
    }
  }
}

