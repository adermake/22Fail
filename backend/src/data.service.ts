import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import {
  LOBBY_INDEX_KEYS, LobbyIndexOp, applyStructuralOp, generateLobbyId, sendCharacterToMap,
} from './lobby-index';
import { ChangeSummary, summarizeChange, summarizePatch } from './patch-summary';
import { MAP_LIST_PATHS, TokenOp, applyListOps, listKeyFor } from './token-ops';
type JsonObject = Record<string, any>;

/**
 * Out-parameter for the patch methods: they fill in what the write changed (before → after), so
 * the gateway can journal it next to the sender. Computed against the stored document, which is
 * the only place the "before" exists.
 */
export interface PatchAudit {
  summary?: ChangeSummary & { path?: string };
}

/** Rotating server-side copies of each lobby map, replacing the client's full-map autosave. */
const MAP_SNAPSHOT_INTERVAL_MS = 10 * 60 * 1000;
const MAP_SNAPSHOTS_KEPT = 12;

/** One soft-deleted character or world, as listed in data/trash/index.json. */
export interface TrashEntry {
  kind: 'character' | 'world';
  /** Character id, or world name. */
  id: string;
  /** Display name at the time of deletion. */
  name: string;
  deletedAt: number;
  deletedBy?: string;
}

/** What the homepage needs to render a character tile without loading the full sheet. */
export interface CharacterSummary {
  id: string;
  name?: string;
  portrait?: string;
  worldName?: string;
  controllerUserIds?: string[];
  level?: number;
  primaryClass?: string;
  secondaryClass?: string;
  race?: string;
  updatedAt?: number;
}

@Injectable()
export class DataService {
  private dataDir = path.join(__dirname, '../../../data');
  private charactersDir = path.join(this.dataDir, 'characters');
  private worldsDir = path.join(this.dataDir, 'worlds');
  private racesDir = path.join(this.dataDir, 'races');
  private globalTexturesFilePath = path.join(this.dataDir, 'textures.json');
  /** Soft-delete area: nothing is unlinked until it is purged from here explicitly. */
  private trashDir = path.join(this.dataDir, 'trash');
  private trashCharactersDir = path.join(this.trashDir, 'characters');
  private trashWorldsDir = path.join(this.trashDir, 'worlds');
  private trashIndexFile = path.join(this.trashDir, 'index.json');

  constructor() {
    // Ensure data directory and subdirectories exist
    this.ensureDirectory(this.dataDir);
    this.ensureDirectory(this.charactersDir);
    this.ensureDirectory(this.worldsDir);
    this.ensureDirectory(this.racesDir);
    this.ensureDirectory(this.trashCharactersDir);
    this.ensureDirectory(this.trashWorldsDir);
  }

  private ensureDirectory(dirPath: string): void {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
  }

  private sanitizeFileName(name: string): string {
    // Remove or replace characters that are invalid in file names
    return name
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_') // Replace invalid chars with underscore
      .replace(/\s+/g, '_') // Replace spaces with underscore
      .replace(/\.+/g, '_') // Replace dots with underscore (except the extension)
      .substring(0, 200); // Limit length
  }

  private getCharacterFileName(characterId: string): string {
    // Filename is just the character ID
    const safeId = this.sanitizeFileName(characterId);
    return `${safeId}.json`;
  }

  private getCharacterFilePath(characterId: string): string {
    const fileName = this.getCharacterFileName(characterId);
    return path.join(this.charactersDir, fileName);
  }

  private getWorldDir(worldName: string): string {
    const safeName = this.sanitizeFileName(worldName);
    return path.join(this.worldsDir, safeName);
  }

  private getWorldFilePath(worldName: string): string {
    return path.join(this.getWorldDir(worldName), 'world.json');
  }

  private getWorldItemsDir(worldName: string): string {
    return path.join(this.getWorldDir(worldName), 'items');
  }

  private getWorldSpellsDir(worldName: string): string {
    return path.join(this.getWorldDir(worldName), 'spells');
  }

  private getWorldRunesDir(worldName: string): string {
    return path.join(this.getWorldDir(worldName), 'runes');
  }

  private getWorldSkillsDir(worldName: string): string {
    return path.join(this.getWorldDir(worldName), 'skills');
  }

  private getWorldStatusEffectsDir(worldName: string): string {
    return path.join(this.getWorldDir(worldName), 'status-effects');
  }

  private getWorldLobbyFilePath(worldName: string): string {
    return path.join(this.getWorldDir(worldName), 'lobby.json');
  }

  private getWorldOvermapFilePath(worldName: string): string {
    return path.join(this.getWorldDir(worldName), 'world-map.json');
  }

  private getWorldMapsDir(worldName: string): string {
    return path.join(this.getWorldDir(worldName), 'maps');
  }

  private getWorldMapDir(worldName: string, mapId: string): string {
    const safeMapId = this.sanitizeFileName(mapId);
    return path.join(this.getWorldMapsDir(worldName), safeMapId);
  }

  private getWorldMapFilePath(worldName: string, mapId: string): string {
    return path.join(this.getWorldMapDir(worldName, mapId), 'map.json');
  }

  private getRaceFileName(raceId: string): string {
    const safeId = this.sanitizeFileName(raceId);
    return `${safeId}.json`;
  }

  private getRaceFilePath(raceId: string): string {
    const fileName = this.getRaceFileName(raceId);
    return path.join(this.racesDir, fileName);
  }

  // Helper methods for reading/writing entity collections in world directories
  private readEntityCollection(dirPath: string): any[] {
    try {
      if (!fs.existsSync(dirPath)) {
        return [];
      }
      const files = fs.readdirSync(dirPath);
      const entities: any[] = [];
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const filePath = path.join(dirPath, file);
        try {
          const json = fs.readFileSync(filePath, 'utf-8');
          entities.push(JSON.parse(json));
        } catch (err) {
          console.error(`Error reading entity file ${file}:`, err);
        }
      }
      return entities;
    } catch (error) {
      console.error(`Error reading entity collection from ${dirPath}:`, error);
      return [];
    }
  }

  private writeEntity(dirPath: string, entityId: string, entity: any): void {
    this.ensureDirectory(dirPath);
    const safeId = this.sanitizeFileName(entityId);
    const filePath = path.join(dirPath, `${safeId}.json`);
    fs.writeFileSync(filePath, JSON.stringify(entity, null, 2), 'utf-8');
  }

  private deleteEntity(dirPath: string, entityId: string): boolean {
    const safeId = this.sanitizeFileName(entityId);
    const filePath = path.join(dirPath, `${safeId}.json`);
    if (!fs.existsSync(filePath)) {
      return false;
    }
    try {
      fs.unlinkSync(filePath);
      return true;
    } catch (error) {
      console.error(
        `Error deleting entity ${entityId} from ${dirPath}:`,
        error,
      );
      return false;
    }
  }

  private readEntity(dirPath: string, entityId: string): any | null {
    const safeId = this.sanitizeFileName(entityId);
    const filePath = path.join(dirPath, `${safeId}.json`);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    try {
      const json = fs.readFileSync(filePath, 'utf-8');
      return JSON.parse(json);
    } catch (error) {
      console.error(`Error reading entity ${entityId} from ${dirPath}:`, error);
      return null;
    }
  }

  // Ensure all world subdirectories exist
  private ensureWorldDirectories(worldName: string): void {
    const worldDir = this.getWorldDir(worldName);
    this.ensureDirectory(worldDir);
    this.ensureDirectory(this.getWorldItemsDir(worldName));
    this.ensureDirectory(this.getWorldSpellsDir(worldName));
    this.ensureDirectory(this.getWorldRunesDir(worldName));
    this.ensureDirectory(this.getWorldSkillsDir(worldName));
    this.ensureDirectory(this.getWorldStatusEffectsDir(worldName));
    this.ensureDirectory(this.getWorldMapsDir(worldName));
  }

  private createEmptyWorld(name: string): any {
    return {
      name,
      characterIds: [],
      partyIds: [],
      currentEvents: [],
      gmDesk: [],
      battleParticipants: [],
      currentTurnIndex: 0,
      trash: [],
      battleMaps: [], // Legacy, keeping for compatibility
    };
  }

  /** Whether a path segment addresses an array position ('-' appends, a number indexes). */
  private isArrayKeySegment(key: string | undefined): boolean {
    return key === '-' || (key !== undefined && !isNaN(parseInt(key, 10)));
  }

  private applyJsonPatch(target: unknown, patch: JsonPatch): void {
    // Normalize path: remove leading slash, replace slashes with dots
    let normalizedPath = patch.path.trim();
    if (normalizedPath.startsWith('/')) {
      normalizedPath = normalizedPath.substring(1);
    }
    normalizedPath = normalizedPath.replace(/\//g, '.');

    const keys = normalizedPath.split('.');

    // Special case: if path has only one key and value is an array, replace entire array
    if (keys.length === 1 && Array.isArray(patch.value)) {
      (target as JsonObject)[keys[0]] = patch.value;
      return;
    }

    let current = target as JsonObject;

    for (let i = 0; i < keys.length - 1; i++) {
      const key = keys[i];
      const index = parseInt(key, 10);

      if (!isNaN(index) && Array.isArray(current)) {
        // Ensure array has enough elements
        while (current.length <= index) {
          current.push({});
        }
        current = current[index] as JsonObject;
      } else {
        if (typeof current[key] !== 'object' || current[key] === null) {
          // Create the shape the NEXT segment addresses: '-' or a number needs an array.
          // Creating {} there stored an appended value under a literal '-' key and lost it.
          current[key] = this.isArrayKeySegment(keys[i + 1]) ? [] : {};
        }
        current = current[key] as JsonObject;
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
      // Ensure array has enough elements
      while (current.length <= finalIndex) {
        current.push({});
      }
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      current[finalIndex] = patch.value;
    } else {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      current[finalKey] = patch.value;
    }
  }

  // ==================== CHARACTER METHODS ====================

  getCharacter(id: string): string | null {
    const filePath = this.getCharacterFilePath(id);
    if (!fs.existsSync(filePath)) {
      return null;
    }

    try {
      const json = fs.readFileSync(filePath, 'utf-8');
      return json;
    } catch (error) {
      console.error(`Error reading character file for ${id}:`, error);
      return null;
    }
  }

  getAllCharacterIds(): string[] {
    try {
      const files = fs.readdirSync(this.charactersDir);
      const characterIds: string[] = [];

      for (const file of files) {
        if (!file.endsWith('.json')) continue;

        // Extract character ID from filename (just remove .json)
        const id = file.replace('.json', '');
        characterIds.push(id);
      }

      return characterIds;
    } catch (error) {
      console.error('Error reading characters directory:', error);
      return [];
    }
  }

  /** Lightweight character listing for the homepage (id, name, portrait, world, controllers). */
  getAllCharacterSummaries(): CharacterSummary[] {
    const out: CharacterSummary[] = [];
    try {
      for (const file of fs.readdirSync(this.charactersDir)) {
        if (!file.endsWith('.json')) continue;
        const id = file.replace('.json', '');
        const filePath = path.join(this.charactersDir, file);
        try {
          const c = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
          out.push({
            id,
            name: c?.name,
            portrait: c?.portrait,
            worldName: c?.worldName,
            controllerUserIds: c?.controllerUserIds,
            // Shown on the homepage tile, so a character is identifiable without opening it.
            level: typeof c?.level === 'number' ? c.level : undefined,
            primaryClass: c?.primary_class || undefined,
            secondaryClass: c?.secondary_class || undefined,
            race: c?.race || undefined,
            updatedAt: this.fileMtime(filePath),
          });
        } catch {
          out.push({ id });
        }
      }
    } catch (e) {
      console.error('Error reading characters directory:', e);
    }
    return out;
  }

  private fileMtime(filePath: string): number | undefined {
    try {
      return fs.statSync(filePath).mtimeMs;
    } catch {
      return undefined;
    }
  }

  // ── Trash: soft delete / restore / purge ──
  // Characters and worlds move into data/trash/ instead of being unlinked, so a mis-click during
  // a session is always recoverable. Only an explicit purge actually removes bytes.

  private readTrashIndex(): TrashEntry[] {
    try {
      if (!fs.existsSync(this.trashIndexFile)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.trashIndexFile, 'utf-8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private writeTrashIndex(entries: TrashEntry[]): void {
    this.ensureDirectory(this.trashDir);
    fs.writeFileSync(
      this.trashIndexFile,
      JSON.stringify(entries, null, 2),
      'utf-8',
    );
  }

  /** Newest deletions first. */
  listTrash(): TrashEntry[] {
    return this.readTrashIndex().sort((a, b) => b.deletedAt - a.deletedAt);
  }

  private putTrashEntry(entry: TrashEntry): void {
    const rest = this.readTrashIndex().filter(
      (e) => !(e.kind === entry.kind && e.id === entry.id),
    );
    this.writeTrashIndex([entry, ...rest]);
  }

  private dropTrashEntry(kind: TrashEntry['kind'], id: string): void {
    this.writeTrashIndex(
      this.readTrashIndex().filter((e) => !(e.kind === kind && e.id === id)),
    );
  }

  private trashCharacterPath(id: string): string {
    return path.join(this.trashCharactersDir, this.getCharacterFileName(id));
  }

  private trashWorldPath(name: string): string {
    return path.join(this.trashWorldsDir, this.sanitizeFileName(name));
  }

  /** Move a character into the trash. Returns the entry, or null if it does not exist. */
  trashCharacter(id: string, deletedBy?: string): TrashEntry | null {
    const src = this.getCharacterFilePath(id);
    if (!fs.existsSync(src)) return null;
    let name = id;
    try {
      name = JSON.parse(fs.readFileSync(src, 'utf-8'))?.name || id;
    } catch {
      /* keep the id */
    }
    const dest = this.trashCharacterPath(id);
    // A previous deletion of the same id would collide — the newer copy wins.
    if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });
    fs.renameSync(src, dest);
    const entry: TrashEntry = {
      kind: 'character',
      id,
      name,
      deletedAt: Date.now(),
      deletedBy,
    };
    this.putTrashEntry(entry);
    return entry;
  }

  /** Move a whole world directory (lobby, maps, library, …) into the trash. */
  trashWorld(worldName: string, deletedBy?: string): TrashEntry | null {
    const src = this.getWorldDir(worldName);
    if (!fs.existsSync(src)) return null;
    const dest = this.trashWorldPath(worldName);
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(src, dest);
    const entry: TrashEntry = {
      kind: 'world',
      id: worldName,
      name: worldName,
      deletedAt: Date.now(),
      deletedBy,
    };
    this.putTrashEntry(entry);
    return entry;
  }

  /**
   * Move an item back out of the trash. Fails (rather than overwriting) when something new was
   * created under the same id/name in the meantime.
   */
  restoreFromTrash(
    kind: TrashEntry['kind'],
    id: string,
  ): { ok: boolean; error?: string } {
    const entry = this.readTrashIndex().find(
      (e) => e.kind === kind && e.id === id,
    );
    if (!entry) return { ok: false, error: 'Nicht im Papierkorb gefunden.' };

    const src =
      kind === 'character'
        ? this.trashCharacterPath(id)
        : this.trashWorldPath(id);
    const dest =
      kind === 'character'
        ? this.getCharacterFilePath(id)
        : this.getWorldDir(id);
    if (!fs.existsSync(src)) {
      this.dropTrashEntry(kind, id);
      return { ok: false, error: 'Die Daten fehlen — Eintrag wurde entfernt.' };
    }
    if (fs.existsSync(dest)) {
      return {
        ok: false,
        error: 'Es existiert bereits wieder etwas unter diesem Namen.',
      };
    }
    fs.renameSync(src, dest);
    this.dropTrashEntry(kind, id);
    return { ok: true };
  }

  /** Permanently remove one trashed item. The only path that actually deletes bytes. */
  purgeFromTrash(kind: TrashEntry['kind'], id: string): boolean {
    const target =
      kind === 'character'
        ? this.trashCharacterPath(id)
        : this.trashWorldPath(id);
    if (fs.existsSync(target))
      fs.rmSync(target, { recursive: true, force: true });
    const before = this.readTrashIndex().length;
    this.dropTrashEntry(kind, id);
    return this.readTrashIndex().length < before;
  }

  saveCharacter(id: string, sheetJson: string): void {
    try {
      const filePath = this.getCharacterFilePath(id);
      fs.writeFileSync(filePath, sheetJson, 'utf-8');
      console.log('SAVE CHARACTER CALLED for:', id);
    } catch (error) {
      console.error(`Error saving character ${id}:`, error);
      throw error;
    }
  }

  applyPatchToCharacter(
    id: string,
    patch: JsonPatch,
    audit?: PatchAudit,
  ): string | null {
    // No console dump of the patch: it printed whole inventories as multi-line objects on every
    // change and buried the log. The journal records a before → after summary instead.
    const filePath = this.getCharacterFilePath(id);
    if (!fs.existsSync(filePath)) {
      return null; // character does not exist
    }

    let sheet: any;
    try {
      const json = fs.readFileSync(filePath, 'utf-8');
      sheet = JSON.parse(json);
    } catch (e) {
      throw new Error(`Invalid JSON for character ${id}`);
    }

    if (audit) audit.summary = summarizePatch(sheet, patch);
    this.applyJsonPatch(sheet, patch);

    const updatedJson = JSON.stringify(sheet, null, 2);
    fs.writeFileSync(filePath, updatedJson, 'utf-8');

    return updatedJson;
  }

  // ==================== WORLD METHODS ====================

  getWorld(name: string): string | null {
    const filePath = this.getWorldFilePath(name);
    if (!fs.existsSync(filePath)) {
      return null;
    }

    try {
      // Read the core world.json
      const worldJson = fs.readFileSync(filePath, 'utf-8');
      const world = JSON.parse(worldJson);

      // Load entity collections from their respective directories
      world.itemLibrary = this.readEntityCollection(
        this.getWorldItemsDir(name),
      );
      world.spellLibrary = this.readEntityCollection(
        this.getWorldSpellsDir(name),
      );
      world.runeLibrary = this.readEntityCollection(
        this.getWorldRunesDir(name),
      );
      world.skillLibrary = this.readEntityCollection(
        this.getWorldSkillsDir(name),
      );
      world.statusEffectLibrary = this.readEntityCollection(
        this.getWorldStatusEffectsDir(name),
      );

      // Load lobby if exists
      const lobbyPath = this.getWorldLobbyFilePath(name);
      if (fs.existsSync(lobbyPath)) {
        const lobbyJson = fs.readFileSync(lobbyPath, 'utf-8');
        world.lobby = JSON.parse(lobbyJson);
      }

      return JSON.stringify(world, null, 2);
    } catch (error) {
      console.error(`Error reading world ${name}:`, error);
      return null;
    }
  }

  saveWorld(name: string, worldJson: string): void {
    try {
      const world = JSON.parse(worldJson);
      this.ensureWorldDirectories(name);

      // Extract and save entity collections to their respective directories
      const itemLibrary = world.itemLibrary || [];
      const spellLibrary = world.spellLibrary || [];
      const runeLibrary = world.runeLibrary || [];
      const skillLibrary = world.skillLibrary || [];
      const statusEffectLibrary = world.statusEffectLibrary || [];

      // Clear existing entity files
      const itemsDir = this.getWorldItemsDir(name);
      const spellsDir = this.getWorldSpellsDir(name);
      const runesDir = this.getWorldRunesDir(name);
      const skillsDir = this.getWorldSkillsDir(name);
      const statusEffectsDir = this.getWorldStatusEffectsDir(name);

      // Write each entity to its own file
      for (const item of itemLibrary) {
        this.writeEntity(itemsDir, item.id, item);
      }
      for (const spell of spellLibrary) {
        this.writeEntity(spellsDir, spell.id, spell);
      }
      for (const rune of runeLibrary) {
        this.writeEntity(runesDir, rune.id, rune);
      }
      for (const skill of skillLibrary) {
        this.writeEntity(skillsDir, skill.id, skill);
      }
      for (const effect of statusEffectLibrary) {
        this.writeEntity(statusEffectsDir, effect.id, effect);
      }

      // Save lobby separately if present
      if (world.lobby) {
        const lobbyPath = this.getWorldLobbyFilePath(name);
        fs.writeFileSync(
          lobbyPath,
          JSON.stringify(world.lobby, null, 2),
          'utf-8',
        );
      }

      // Save core world data (without the entity collections and lobby, which live in their own
      // files and are re-attached by getWorld).
      //
      // This used to be a WHITELIST of known fields, which silently deleted everything not on it
      // on every single save — that is how `partyStash` vanished the moment it was written, and
      // why `ownerUserId`, the world clock and the encounter timer never survived a save either.
      // A blocklist is the only shape that is correct here: strip what is stored elsewhere, keep
      // the rest, and adding a world field never needs a change in this function again.
      const SEPARATELY_STORED = [
        'itemLibrary',
        'spellLibrary',
        'runeLibrary',
        'skillLibrary',
        'statusEffectLibrary',
        'lobby',
      ];
      const coreWorld = { ...world };
      for (const key of SEPARATELY_STORED) delete coreWorld[key];
      coreWorld.name = world.name;
      coreWorld.characterIds = world.characterIds || [];
      coreWorld.partyIds = world.partyIds || [];

      const worldFilePath = this.getWorldFilePath(name);
      fs.writeFileSync(
        worldFilePath,
        JSON.stringify(coreWorld, null, 2),
        'utf-8',
      );

      console.log('SAVE WORLD CALLED for:', name);
    } catch (error) {
      console.error(`Error saving world ${name}:`, error);
      throw error;
    }
  }

  getAllWorldNames(): string[] {
    try {
      const dirs = fs.readdirSync(this.worldsDir);
      const worldNames: string[] = [];

      for (const dir of dirs) {
        const dirPath = path.join(this.worldsDir, dir);
        if (!fs.statSync(dirPath).isDirectory()) continue;

        const worldFilePath = path.join(dirPath, 'world.json');
        if (!fs.existsSync(worldFilePath)) continue;

        try {
          const json = fs.readFileSync(worldFilePath, 'utf-8');
          const world = JSON.parse(json);
          if (world.name) {
            worldNames.push(world.name);
          }
        } catch (err) {
          console.error(`Error reading world file in ${dir}:`, err);
        }
      }

      return worldNames;
    } catch (error) {
      console.error('Error reading worlds directory:', error);
      return [];
    }
  }

  /** Lightweight world listing for the homepage: name, owner, and character ids only. */
  getAllWorldSummaries(): {
    name: string;
    ownerUserId?: string;
    characterIds: string[];
  }[] {
    const out: {
      name: string;
      ownerUserId?: string;
      characterIds: string[];
    }[] = [];
    try {
      for (const dir of fs.readdirSync(this.worldsDir)) {
        const worldFilePath = path.join(this.worldsDir, dir, 'world.json');
        if (!fs.existsSync(worldFilePath)) continue;
        try {
          const world = JSON.parse(fs.readFileSync(worldFilePath, 'utf-8'));
          if (world?.name) {
            out.push({
              name: world.name,
              ownerUserId: world.ownerUserId,
              characterIds: Array.isArray(world.characterIds)
                ? world.characterIds
                : [],
            });
          }
        } catch {
          /* skip unreadable world */
        }
      }
    } catch (e) {
      console.error('Error reading worlds directory:', e);
    }
    return out;
  }

  // Global texture library methods
  private readGlobalTextures(): any[] {
    try {
      if (!fs.existsSync(this.globalTexturesFilePath)) {
        return [];
      }
      const json = fs.readFileSync(this.globalTexturesFilePath, 'utf-8');
      return JSON.parse(json) as any[];
    } catch (error) {
      console.error('Error reading global textures file:', error);
      return [];
    }
  }

  private writeGlobalTextures(textures: any[]): void {
    fs.writeFileSync(
      this.globalTexturesFilePath,
      JSON.stringify(textures, null, 2),
      'utf-8',
    );
  }

  getGlobalTextures(): any[] {
    const textures = this.readGlobalTextures();
    const texturesDir = path.join(__dirname, '../../../data/textures');

    // Filter out textures where the actual file doesn't exist
    const validTextures = textures.filter((texture) => {
      const filePath = path.join(texturesDir, texture.textureId);
      const exists = fs.existsSync(filePath);
      if (!exists) {
        console.log(
          `[DATA SERVICE] Filtering out missing texture: ${texture.textureId}`,
        );
      }
      return exists;
    });

    // If we filtered any out, update the file to remove stale references
    if (validTextures.length !== textures.length) {
      console.log(
        `[DATA SERVICE] Removed ${textures.length - validTextures.length} stale texture references`,
      );
      this.writeGlobalTextures(validTextures);
    }

    return validTextures;
  }

  addGlobalTexture(texture: {
    id: string;
    name: string;
    textureId: string;
    tileSize: number;
  }): void {
    const textures = this.readGlobalTextures();
    textures.push({ ...texture, createdAt: Date.now() });
    this.writeGlobalTextures(textures);
    console.log('[DATA SERVICE] Added global texture:', texture.id);
  }

  deleteGlobalTexture(id: string): boolean {
    const textures = this.readGlobalTextures();
    const filtered = textures.filter((t) => t.id !== id);
    if (filtered.length === textures.length) {
      return false; // Not found
    }
    this.writeGlobalTextures(filtered);
    console.log('[DATA SERVICE] Deleted global texture:', id);
    return true;
  }

  applyPatchToWorld(
    name: string,
    patch: JsonPatch,
    audit?: PatchAudit,
  ): string | null {
    let worldJson = this.getWorld(name);

    if (!worldJson) {
      console.warn(
        `World "${name}" does not exist in backend! Creating it now...`,
      );
      // Create a minimal world structure
      const world = this.createEmptyWorld(name);
      this.saveWorld(name, JSON.stringify(world, null, 2));
      worldJson = this.getWorld(name);
    }

    const world = JSON.parse(worldJson!);
    if (audit) audit.summary = summarizePatch(world, patch);
    this.applyJsonPatch(world, patch);

    const updatedJson = JSON.stringify(world, null, 2);
    this.saveWorld(name, updatedJson);

    return updatedJson;
  }

  getBattleMap(worldName: string, battleMapId: string): any | null {
    const worldJson = this.getWorld(worldName);
    if (!worldJson) {
      return null;
    }
    const world = JSON.parse(worldJson);
    if (!world.battleMaps) {
      return null;
    }
    const battleMap = world.battleMaps.find((bm: any) => bm.id === battleMapId);
    return battleMap || null;
  }

  addBattleMap(worldName: string, battleMap: any): any {
    let worldJson = this.getWorld(worldName);
    if (!worldJson) {
      // if world does not exist, create it.
      const newWorld = this.createEmptyWorld(worldName);
      this.saveWorld(worldName, JSON.stringify(newWorld, null, 2));
      worldJson = this.getWorld(worldName);
    }
    const world = worldJson
      ? JSON.parse(worldJson)
      : this.createEmptyWorld(worldName);

    if (!world.battleMaps) {
      world.battleMaps = [];
    }
    world.battleMaps.push(battleMap);

    const updatedWorldJson = JSON.stringify(world, null, 2);
    this.saveWorld(worldName, updatedWorldJson);
    return battleMap;
  }

  applyPatchToBattleMap(
    worldName: string,
    battleMapId: string,
    patch: JsonPatch,
  ): string | null {
    const worldJson = this.getWorld(worldName);
    if (!worldJson) {
      console.error(`World ${worldName} not found`);
      return null;
    }

    const world = JSON.parse(worldJson);
    const battleMapIndex = world.battleMaps.findIndex(
      (bm: any) => bm.id === battleMapId,
    );

    if (battleMapIndex === -1) {
      console.error(
        `Battle map ${battleMapId} not found in world ${worldName}`,
      );
      return null;
    }

    const worldPatch: JsonPatch = {
      path: `battleMaps.${battleMapIndex}.${patch.path}`,
      value: patch.value,
    };

    this.applyJsonPatch(world, worldPatch);

    const updatedWorldJson = JSON.stringify(world, null, 2);
    this.saveWorld(worldName, updatedWorldJson);

    return updatedWorldJson;
  }

  // ─── Lobby: index in lobby.json, one file per map ─────────────────────────
  // The client loads the INDEX (map names, folders, player locations, background) and then only
  // the map on screen. Loading every map in one response — as this used to — does not survive a
  // few hundred maps.

  getLobby(worldName: string): any | null {
    const lobby = this.readLobbyFile(worldName);
    if (!lobby) return null;
    delete lobby.maps;
    if (this.ensureLobbyIndex(worldName, lobby)) this.writeLobbyFile(worldName, lobby);
    return lobby;
  }

  private readLobbyFile(worldName: string): any | null {
    const lobbyPath = this.getWorldLobbyFilePath(worldName);
    if (!fs.existsSync(lobbyPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(lobbyPath, 'utf-8'));
    } catch (error) {
      console.error(`Error reading lobby for ${worldName}:`, error);
      return null;
    }
  }

  private writeLobbyFile(worldName: string, lobby: any): void {
    this.ensureWorldDirectories(worldName);
    const index = { ...lobby };
    delete index.maps;
    fs.writeFileSync(this.getWorldLobbyFilePath(worldName), JSON.stringify(index, null, 2), 'utf-8');
  }

  /**
   * Bring lobby.json onto the index model. A lobby from before the index gets one built from the
   * map folders (once — reading every map file is exactly what the index exists to avoid).
   */
  private ensureLobbyIndex(worldName: string, lobby: any): boolean {
    let changed = false;
    if (!Array.isArray(lobby.mapIndex)) {
      lobby.mapIndex = this.scanMapDirectory(worldName);
      changed = true;
    }
    if (!Array.isArray(lobby.mapFolders)) {
      lobby.mapFolders = [];
      changed = true;
    }
    if (!lobby.playerLocations || typeof lobby.playerLocations !== 'object') {
      lobby.playerLocations = {};
      changed = true;
    }
    if (lobby.mapIndex.length === 0) {
      const now = Date.now();
      const map = {
        id: 'default', name: 'Hauptkarte', tokens: [], strokes: [], textureStrokes: [],
        walls: [], measurementLines: [], images: [], createdAt: now, updatedAt: now,
      };
      if (!this.getMap(worldName, map.id)) this.saveMap(worldName, map.id, map);
      lobby.mapIndex.push({ id: map.id, name: map.name, folderId: null, order: 0 });
      changed = true;
    }
    const known = (id: unknown) => lobby.mapIndex.some((e: any) => e.id === id);
    if (!known(lobby.activeMapId)) {
      lobby.activeMapId = lobby.mapIndex[0].id;
      changed = true;
    }
    if (lobby.gmMapId && !known(lobby.gmMapId)) {
      delete lobby.gmMapId;
      changed = true;
    }
    return changed;
  }

  private scanMapDirectory(worldName: string): any[] {
    const mapsDir = this.getWorldMapsDir(worldName);
    if (!fs.existsSync(mapsDir)) return [];
    const entries: any[] = [];
    for (const dirName of fs.readdirSync(mapsDir)) {
      if (dirName.startsWith('.')) continue; // retired (deleted) maps
      const mapFile = path.join(mapsDir, dirName, 'map.json');
      if (!fs.existsSync(mapFile)) continue;
      try {
        const data = JSON.parse(fs.readFileSync(mapFile, 'utf-8'));
        entries.push({ id: data.id ?? dirName, name: data.name ?? dirName, folderId: null, order: 0 });
      } catch (err) {
        console.error(`Error reading map ${dirName}:`, err);
      }
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name), 'de'));
    entries.forEach((e, i) => (e.order = i));
    return entries;
  }

  /**
   * Apply one map-management op (folders, order, rename, delete, send players, background).
   * Returns the new index plus token patches for every map whose tokens moved, or null if nothing
   * changed.
   */
  applyLobbyIndexOp(
    worldName: string, op: LobbyIndexOp,
  ): { index: any; mapPatches: { mapId: string; patch: JsonPatch }[] } | null {
    const lobby = this.readLobbyFile(worldName)
      ?? { id: worldName, worldName, imageLibrary: [], textureLibrary: [], createdAt: Date.now() };
    this.ensureLobbyIndex(worldName, lobby);
    const mapPatches: { mapId: string; patch: JsonPatch }[] = [];
    let changed = false;

    switch (op?.type) {
      case 'createMap': {
        if (!op.map?.id || lobby.mapIndex.some((e: any) => e.id === op.map.id)) return null;
        this.saveMap(worldName, op.map.id, op.map);
        changed = applyStructuralOp(lobby, op);
        break;
      }
      case 'renameMap': {
        changed = applyStructuralOp(lobby, op);
        const map = changed ? this.getMap(worldName, op.mapId) : null;
        if (map) {
          map.name = lobby.mapIndex.find((e: any) => e.id === op.mapId).name;
          map.updatedAt = Date.now();
          this.saveMap(worldName, op.mapId, map);
          mapPatches.push({ mapId: op.mapId, patch: { path: 'name', value: map.name } });
        }
        break;
      }
      case 'deleteMap': {
        changed = applyStructuralOp(lobby, op);
        if (changed) this.retireMapDirectory(worldName, op.mapId);
        break;
      }
      case 'sendPlayers': {
        if (!lobby.mapIndex.some((e: any) => e.id === op.mapId)) return null;
        const maps: Record<string, any> = {};
        const load = (id: string) => (maps[id] ??= this.getMap(worldName, id));
        if (!load(op.mapId)) return null;
        const dirty = new Set<string>();
        for (const characterId of op.characterIds ?? []) {
          const from = lobby.playerLocations[characterId] ?? lobby.activeMapId;
          if (from) load(from);
          const moved = sendCharacterToMap(
            maps, from, op.mapId, characterId, this.characterName(characterId), generateLobbyId,
          );
          moved.forEach(id => dirty.add(id));
          lobby.playerLocations[characterId] = op.mapId;
        }
        if (op.makeDefault) lobby.activeMapId = op.mapId;
        for (const id of dirty) {
          maps[id].updatedAt = Date.now();
          this.saveMap(worldName, id, maps[id]);
          mapPatches.push({ mapId: id, patch: { path: 'tokens', value: maps[id].tokens } });
        }
        changed = true;
        break;
      }
      default:
        changed = !!op && applyStructuralOp(lobby, op);
    }

    if (!changed) return null;
    lobby.updatedAt = Date.now();
    this.writeLobbyFile(worldName, lobby);
    const index = { ...lobby };
    delete index.maps;
    return { index, mapPatches };
  }

  private characterName(characterId: string): string {
    const json = this.getCharacter(characterId);
    if (!json) return characterId;
    try {
      return JSON.parse(json).name || characterId;
    } catch {
      return characterId;
    }
  }

  /** A deleted map's folder is renamed out of the index's reach, not destroyed. */
  private retireMapDirectory(worldName: string, mapId: string): void {
    const dir = this.getWorldMapDir(worldName, mapId);
    if (!fs.existsSync(dir)) return;
    const retired = path.join(
      this.getWorldMapsDir(worldName), `.deleted-${this.sanitizeFileName(mapId)}-${Date.now()}`,
    );
    try {
      fs.renameSync(dir, retired);
    } catch (error) {
      console.error(`Could not retire map ${mapId} in ${worldName}:`, error);
    }
  }

  saveLobby(worldName: string, lobby: any): any {
    try {
      this.ensureWorldDirectories(worldName);

      const maps = lobby.maps || {};
      const lobbyWithoutMaps = { ...lobby };
      delete lobbyWithoutMaps.maps;

      // Maps first, so an index built from the folder below already sees new ones.
      for (const mapId in maps) {
        this.saveMap(worldName, mapId, maps[mapId]);
      }

      // The index, folders and player locations belong to the server (applyLobbyIndexOp). A
      // client's full save — the socket-down fallback — carries a stale copy and must not roll
      // them back.
      const existing = this.readLobbyFile(worldName);
      if (existing) {
        this.ensureLobbyIndex(worldName, existing);
        for (const key of LOBBY_INDEX_KEYS) {
          if (existing[key] !== undefined) lobbyWithoutMaps[key] = existing[key];
          else delete lobbyWithoutMaps[key];
        }
      }
      this.ensureLobbyIndex(worldName, lobbyWithoutMaps);
      for (const mapId in maps) {
        if (!lobbyWithoutMaps.mapIndex.some((e: any) => e.id === mapId)) {
          lobbyWithoutMaps.mapIndex.push({
            id: mapId, name: maps[mapId]?.name || mapId, folderId: null,
            order: lobbyWithoutMaps.mapIndex.length,
          });
        }
      }
      this.writeLobbyFile(worldName, lobbyWithoutMaps);

      console.log('SAVED LOBBY for world:', worldName);
      return lobby;
    } catch (error) {
      console.error(`Error saving lobby for ${worldName}:`, error);
      throw error;
    }
  }

  getWorldOvermap(worldName: string): any | null {
    const filePath = this.getWorldOvermapFilePath(worldName);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    try {
      const json = fs.readFileSync(filePath, 'utf-8');
      return JSON.parse(json);
    } catch (error) {
      console.error(`Error reading world map for ${worldName}:`, error);
      return null;
    }
  }

  saveWorldOvermap(worldName: string, data: any): any {
    try {
      this.ensureWorldDirectories(worldName);
      const filePath = this.getWorldOvermapFilePath(worldName);
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
      console.log('SAVED world map for world:', worldName);
      return data;
    } catch (error) {
      console.error(`Error saving world map for ${worldName}:`, error);
      throw error;
    }
  }

  applyPatchToWorldOvermap(worldName: string, patch: JsonPatch): any | null {
    let data = this.getWorldOvermap(worldName);
    if (!data) {
      data = {
        worldName,
        macroTiles: [],
        revealedSubHexes: [],
        strokes: [],
        tokens: [],
        updatedAt: Date.now(),
      };
    }
    this.applyJsonPatch(data, patch);
    data.updatedAt = Date.now();
    return this.saveWorldOvermap(worldName, data);
  }

  getMap(worldName: string, mapId: string): any | null {
    const mapFilePath = this.getWorldMapFilePath(worldName, mapId);
    if (!fs.existsSync(mapFilePath)) {
      return null;
    }

    try {
      const json = fs.readFileSync(mapFilePath, 'utf-8');
      return JSON.parse(json);
    } catch (error) {
      console.error(
        `Error reading map ${mapId} for world ${worldName}:`,
        error,
      );
      return null;
    }
  }

  saveMap(worldName: string, mapId: string, mapData: any): any {
    try {
      this.ensureWorldDirectories(worldName);
      const mapDir = this.getWorldMapDir(worldName, mapId);
      this.ensureDirectory(mapDir);

      const mapFilePath = this.getWorldMapFilePath(worldName, mapId);
      this.snapshotMapIfDue(worldName, mapId, mapFilePath);
      fs.writeFileSync(mapFilePath, JSON.stringify(mapData, null, 2), 'utf-8');
      // No "SAVED MAP" line: it fired on every token move (17k lines per session). The journal
      // records each patch with its sender instead.
      return mapData;
    } catch (error) {
      console.error(`Error saving map ${mapId} for world ${worldName}:`, error);
      throw error;
    }
  }

  /**
   * Last snapshot time per map. A copy of the file as it was is kept every
   * MAP_SNAPSHOT_INTERVAL_MS, the newest MAP_SNAPSHOTS_KEPT of them in `maps/<id>/snapshots/`.
   *
   * This replaces the client autosave (`POST /api/maps/save`), which made EVERY connected client
   * upload the whole map — 15 MB on the 2026-11-29 session map — five seconds after any change.
   * Those uploads (1–17 s each, ~1500 per session) saturated players' connections and the
   * server's, which is what made sockets time out and fall behind.
   */
  private lastMapSnapshot = new Map<string, number>();

  private snapshotMapIfDue(worldName: string, mapId: string, mapFilePath: string): void {
    const key = `${worldName}/${mapId}`;
    const now = Date.now();
    if (now - (this.lastMapSnapshot.get(key) ?? 0) < MAP_SNAPSHOT_INTERVAL_MS) return;
    if (!fs.existsSync(mapFilePath)) return;
    this.lastMapSnapshot.set(key, now);
    try {
      const dir = path.join(this.getWorldMapDir(worldName, mapId), 'snapshots');
      this.ensureDirectory(dir);
      const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
      fs.copyFileSync(mapFilePath, path.join(dir, `${stamp}.json`));
      const old = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
      for (const f of old.slice(0, Math.max(0, old.length - MAP_SNAPSHOTS_KEPT))) {
        fs.rmSync(path.join(dir, f), { force: true });
      }
    } catch (error) {
      console.error(`Map snapshot failed for ${key}:`, error);
    }
  }

  applyPatchToMap(
    worldName: string,
    mapId: string,
    patch: JsonPatch,
    audit?: PatchAudit,
  ): boolean {
    const mapData = this.getMap(worldName, mapId);
    if (!mapData) {
      console.error(`Map ${mapId} not found for world ${worldName}`);
      // Try legacy battlemap approach as fallback
      return !!this.applyPatchToBattleMap(worldName, mapId, patch);
    }

    if (audit) audit.summary = summarizePatch(mapData, patch);
    this.applyJsonPatch(mapData, patch);
    this.saveMap(worldName, mapId, mapData);
    // This used to `return this.getWorld(worldName)` "for compatibility" — nobody read it, and it
    // re-read world.json plus every library collection from disk on each token move.
    return true;
  }

  /** Per-element changes to one list of a map (see token-ops.ts). */
  applyListOpsToMap(
    worldName: string,
    mapId: string,
    listPath: string,
    ops: TokenOp[],
    audit?: PatchAudit,
  ): boolean {
    if (!MAP_LIST_PATHS.has(listPath)) return false;
    const mapData = this.getMap(worldName, mapId);
    if (!mapData) {
      console.error(`Map ${mapId} not found for world ${worldName} (${listPath} ops)`);
      return false;
    }
    const before = Array.isArray(mapData[listPath]) ? mapData[listPath] : [];
    const after = applyListOps(before, ops, listKeyFor(listPath));
    if (audit) audit.summary = { ...summarizeChange(before, after, listPath, 2), path: listPath };
    mapData[listPath] = after;
    mapData.updatedAt = Date.now();
    this.saveMap(worldName, mapId, mapData);
    return true;
  }

  /** Current value of one top-level key of a stored map — sent back with a rejected write. */
  mapValue(worldName: string, mapId: string, key: string): unknown {
    return this.getMap(worldName, mapId)?.[key];
  }

  /** Path of a per-world side file (dice history and the like). */
  worldSideFile(worldName: string, fileName: string): string {
    return path.join(this.getWorldDir(worldName), fileName);
  }

  // ==================== RACE METHODS ====================

  getAllRaces(): any[] {
    try {
      const files = fs.readdirSync(this.racesDir);
      const races: any[] = [];

      for (const file of files) {
        if (!file.endsWith('.json')) continue;

        const filePath = path.join(this.racesDir, file);
        try {
          const json = fs.readFileSync(filePath, 'utf-8');
          const race = JSON.parse(json);
          races.push(race);
        } catch (err) {
          console.error(`Error reading race file ${file}:`, err);
        }
      }

      return races;
    } catch (error) {
      console.error('Error reading races directory:', error);
      return [];
    }
  }

  getRace(id: string): any | null {
    const filePath = this.getRaceFilePath(id);
    if (!fs.existsSync(filePath)) {
      return null;
    }

    try {
      const json = fs.readFileSync(filePath, 'utf-8');
      return JSON.parse(json);
    } catch (error) {
      console.error(`Error reading race file for ${id}:`, error);
      return null;
    }
  }

  saveRace(race: any): any {
    try {
      const raceId = race.id;
      const filePath = this.getRaceFilePath(raceId);
      fs.writeFileSync(filePath, JSON.stringify(race, null, 2), 'utf-8');
      console.log('SAVED RACE:', raceId);
      return race;
    } catch (error) {
      console.error(`Error saving race ${race.id}:`, error);
      throw error;
    }
  }

  deleteRace(id: string): boolean {
    const filePath = this.getRaceFilePath(id);
    if (!fs.existsSync(filePath)) {
      return false;
    }

    try {
      fs.unlinkSync(filePath);
      console.log('DELETED RACE:', id);
      return true;
    } catch (error) {
      console.error(`Error deleting race ${id}:`, error);
      return false;
    }
  }
}

export interface JsonPatch {
  path: string;
  value: any;
}
