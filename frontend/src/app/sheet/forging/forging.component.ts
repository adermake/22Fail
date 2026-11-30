import {
  Component, OnInit, Output, Input, EventEmitter, ChangeDetectionStrategy,
  ChangeDetectorRef, inject, signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

import { AssetBrowserApiService } from '../../services/asset-browser-api.service';
import { AssetFile } from '../../model/asset-browser.model';
import {
  MaterialBlock, ForgeTrait,
  MaterialSlotState, SlotMaterialEntry,
  AppliedTraitState, ForgedStatPreview,
  ForgingData, ForgedMaterialRecord, ForgedTraitRecord,
  computeForgedStats, formatTraitEffect,
  nextForgeCost, totalForgeSPSpent,
  WeaponStatKey, WEAPON_STAT_KEYS, WEAPON_STAT_TO_REQUIREMENT,
  WeaponType, WEAPON_TYPES, WeaponCategory, WEAPON_CATEGORY_LABELS, DamageType,
  ForgingArmorType, ARMOR_TYPES, ArmorWeight, ARMOR_WEIGHT_MULT,
} from '../../model/forging.model';
import { CraftAccessMode } from '../../model/brewing.model';
import {
  DAMAGE_TYPES, RELOAD_ACTIONS, RELOAD_ACTION_LABELS, ReloadAction, WEAPON_HANDED_LABELS,
  WEAPON_WEIGHTS, WEAPON_WEIGHT_LABELS, WeaponTypeBlock, createEmptyWeaponType,
  describeDamageTypes, describeWeaponReach, forgeSizeFor, formatRangeMeters, primaryDamageType,
  toggleDamageType,
} from '../../model/weapon-type-block.model';
import { WeaponTypeService } from '../../services/weapon-type.service';
import { ItemBlock, ItemRequirements } from '../../model/item-block.model';
import { JsonPatch } from '../../model/json-patch.model';
import { CharacterSheet } from '../../model/character-sheet-model';
import {
  KNOWLEDGE_TIERS, KnowledgeTier, knowledgeTierOf, isKnowledgeVisible,
} from '../../utils/knowledge-tier.util';
import { AMMO_BATCH, ammoStats } from '../../utils/forge-calc.util';

export type SlotType = 'primary' | 'secondary' | 'bonus';

interface SlotConfig {
  key: SlotType;
  label: string;
  subtitle: string;
}

@Component({
  selector: 'app-forging',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './forging.component.html',
  styleUrl: './forging.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ForgingComponent implements OnInit {
  // ── Wissensstufe helpers for the badges ──────────────────────────────────────
  tierOf(entry: { knowledgeTier?: KnowledgeTier; isPublic?: boolean }): KnowledgeTier {
    return knowledgeTierOf(entry);
  }
  tierLabel(entry: { knowledgeTier?: KnowledgeTier; isPublic?: boolean }): string {
    return KNOWLEDGE_TIERS.find(t => t.value === this.tierOf(entry))?.label ?? 'Geheim';
  }

  @Input() sheet: CharacterSheet | null = null;
  /** GM/NPC forging: every material available and no resource consumption (all unlocked). */
  @Input() unlockAll = false;
  @Output() patch = new EventEmitter<JsonPatch>();
  @Output() closeOverlay = new EventEmitter<void>();

  private api = inject(AssetBrowserApiService);
  private cdr = inject(ChangeDetectorRef);
  private weaponTypeService = inject(WeaponTypeService);

  // ── Loading state ────────────────────────────────────────────────────────────
  isLoading = signal(true);

  // ── Library data ─────────────────────────────────────────────────────────────
  allMaterials: MaterialBlock[] = [];
  allForgeTraits: ForgeTrait[] = [];

  // ── Session configuration ────────────────────────────────────────────────────
  /**
   * Which MaterialStats this session reads — NOT necessarily what comes out of it.
   * With `producesConstruct` on, weapon materials give a Konstrukt part Effektivität and armor
   * materials give it Stabilität, but the finished item is a Konstrukt either way.
   */
  itemType: 'weapon' | 'armor' | 'ammo' = 'weapon';

  /** Munition reads weapon materials but skips everything else the weapon form offers. */
  get isAmmo(): boolean { return this.itemType === 'ammo'; }
  /** Weapon OR Munition: both read `weaponStats` and give Effektivität. */
  get usesWeaponStats(): boolean { return this.itemType !== 'armor'; }
  readonly ammoBatch = AMMO_BATCH;
  /** Forge a Konstrukt instead of a plain weapon/Rüstung — an item with Anschlüssen. */
  producesConstruct = false;
  /** How many Anschlüsse the Konstrukt gets. Free to set: Komplexität is the real limit, not SP. */
  socketCount = 2;
  itemName = '';
  schmiedepunkte = 100;
  /** Chosen stat requirement for the item (weapon only — label for min stat). */
  statRequirement: WeaponStatKey = 'STR';
  readonly statKeys = WEAPON_STAT_KEYS;
  /** Weapon size class — multiplies all stats by 0.8 / 1.0 / 1.2. */
  weaponSize: 'LIGHT' | 'MEDIUM' | 'HEAVY' = 'MEDIUM';
  readonly WEIGHT_MULT = { LIGHT: 0.8, MEDIUM: 1.0, HEAVY: 1.2 } as const;
  /** Session-level SP discount for traits (0–100 %). Applied during forging only. */
  traitDiscount = 0;
  /** Enforced = only owned resources; Free = all known materials. */
  accessMode: CraftAccessMode = 'enforced';
  /**
   * The chosen Waffentyp, held as the full library block rather than the legacy `WeaponType`
   * shape. Going through `toBuiltinShape` here used to flatten the type down to one range and one
   * damage type, which silently dropped everything the Bibliothek defines — both reaches,
   * handedness, the reload cost and the extra effect.
   */
  selectedWeaponType: WeaponTypeBlock | null = null;

  /**
   * Waffentypen come from the libraries (GM-defined) merged over the built-ins, so a type added in
   * the Bibliothek shows up here without a code change. Starts as the built-ins and is replaced
   * once the fetch lands.
   */
  weaponTypes: WeaponTypeBlock[] = [];

  /** Free-form mode: the player designs a type instead of picking one. */
  customTypeMode = false;
  customType: WeaponTypeBlock = createEmptyWeaponType('Eigener Typ');
  readonly weaponWeights = WEAPON_WEIGHTS;
  readonly weaponWeightLabels = WEAPON_WEIGHT_LABELS;
  readonly weaponHandedLabels = WEAPON_HANDED_LABELS;
  readonly reloadActions = RELOAD_ACTIONS;
  readonly reloadLabels = RELOAD_ACTION_LABELS;
  readonly damageTypeOptions = DAMAGE_TYPES;
  readonly weaponCategories: WeaponCategory[] = ['LEICHT', 'FERNKAMPF', 'SCHWER'];
  readonly weaponCategoryLabels = WEAPON_CATEGORY_LABELS;
  /** Selected armor type — cosmetic, determines armor weight multiplier. */
  selectedArmorType: ForgingArmorType | null = null;
  readonly armorTypes = ARMOR_TYPES;

  // ── Slots ────────────────────────────────────────────────────────────────────
  primarySlot: MaterialSlotState = { entries: [] };
  secondarySlot: MaterialSlotState = { entries: [] };
  bonusSlot: MaterialSlotState = { entries: [] };

  private readonly allSlots: SlotConfig[] = [
    { key: 'primary',   label: 'Primär',   subtitle: 'Alle Werte + Extraeffekt' },
    { key: 'secondary', label: 'Sekundär', subtitle: 'Halbe Werte + Extraeffekt' },
    { key: 'bonus',     label: 'Zusatz',   subtitle: 'Nur Extraeffekt' },
  ];
  private readonly ammoSlots: SlotConfig[] = [
    { key: 'primary', label: 'Primär', subtitle: 'Halbe Effektivität + Extraeffekt' },
  ];

  /** Munition is a deliberately simple type: Primär only. */
  get slots(): SlotConfig[] { return this.isAmmo ? this.ammoSlots : this.allSlots; }

  // ── Traits ───────────────────────────────────────────────────────────────────
  appliedTraits: AppliedTraitState[] = [];

  // ── UI state: material picker ────────────────────────────────────────────────
  pickingSlot: SlotType | null = null;
  materialFilter = '';

  // ── UI state: trait picker ───────────────────────────────────────────────────
  showTraitPicker = false;
  traitFilter = '';

  // ── Available materials filtered by knowledge (+ resources in enforced mode) ─
  get availableMaterials(): MaterialBlock[] {
    const knownIds = new Set(this.sheet?.knownMaterialIds ?? []);
    const isWeapon = this.usesWeaponStats;
    let list = this.allMaterials.filter(m => {
      const compatible = isWeapon ? m.canBeWeaponMaterial : m.canBeArmorMaterial;
      if (!compatible) return false;
      return isKnowledgeVisible(m, {
        known: knownIds.has(m.id), freeMode: this.accessMode === 'free', unlockAll: this.unlockAll,
      });
    });
    if (this.accessMode === 'enforced' && !this.unlockAll) {
      const owned = new Set(
        (this.sheet?.resources ?? [])
          .filter(r => r?.itemType === 'raw-material' && r.libraryAssetId && (r.amount ?? 1) > 0)
          .map(r => r!.libraryAssetId!),
      );
      list = list.filter(m => owned.has(m.id));
    }
    return list;
  }

  get filteredMaterials(): MaterialBlock[] {
    const q = this.materialFilter.toLowerCase();
    const filtered = this.availableMaterials.filter(m => {
      if (q && !m.name.toLowerCase().includes(q)) return false;
      return true;
    });
    // Sort alphabetically by name
    return filtered.sort((a, b) => a.name.localeCompare(b.name));
  }

  get pickingSlotLabel(): string {
    const labels: Record<SlotType, string> = { primary: 'Primärslot', secondary: 'Sekundärslot', bonus: 'Zusatzslot' };
    return this.pickingSlot ? labels[this.pickingSlot] : '';
  }

  openTraitPicker(): void { this.showTraitPicker = true; this.traitFilter = ''; this.cdr.markForCheck(); }
  closeTraitPicker(): void { this.showTraitPicker = false; this.cdr.markForCheck(); }

  /** The character's own Merkmale (Wissen → Merkmale), offered next to the library ones. */
  get customForgeTraits(): ForgeTrait[] { return this.sheet?.customForgeTraits ?? []; }

  isCustomTrait(trait: ForgeTrait): boolean {
    return this.customForgeTraits.some(t => t.id === trait.id);
  }

  get filteredForgeTraits(): ForgeTrait[] {
    const q = this.traitFilter.toLowerCase();
    const filtered = [...this.allForgeTraits, ...this.customForgeTraits].filter(t => {
      if (q && !t.name.toLowerCase().includes(q)) return false;
      return this.traitFitsType(t);
    });
    // Sort alphabetically by name
    return filtered.sort((a, b) => a.name.localeCompare(b.name));
  }

  // ── SP calculations ──────────────────────────────────────────────────────────
  get spentSP(): number {
    let sp = 0;
    for (const slot of [this.primarySlot, this.secondarySlot, this.bonusSlot]) {
      for (const entry of slot.entries) {
        sp += totalForgeSPSpent(entry.forgeCount);
      }
    }
    sp += this.appliedTraits.reduce((acc, t) => acc + this.effectiveTraitCost(t.trait) * t.level, 0);
    return sp;
  }

  get remainingSP(): number {
    return this.schmiedepunkte - this.spentSP;
  }

  get spProgress(): number {
    if (this.schmiedepunkte <= 0) return 0;
    return Math.min(100, Math.round((this.spentSP / this.schmiedepunkte) * 100));
  }

  // ── Slot stat aggregation ────────────────────────────────────────────────────
  /** Effective SP cost of a trait after applying the session traitDiscount. */
  effectiveTraitCost(trait: ForgeTrait): number {
    return Math.max(1, Math.round(trait.schmiedepunktKosten * (1 - this.traitDiscount / 100)));
  }

  /** Weapon/armor size multiplier based on selected type. */
  get weightMultiplier(): number {
    if (this.isAmmo) return 1.0; // always Mittel
    if (this.itemType === 'weapon') {
      return this.WEIGHT_MULT[this.weaponSize];
    } else {
      // Armor: use selected armor type's weight multiplier
      if (this.selectedArmorType) {
        return ARMOR_WEIGHT_MULT[this.selectedArmorType.weight];
      }
      return 1.0; // Default if no armor type selected
    }
  }

  /** Aggregate ForgedStatPreview for all entries in a slot. */
  aggregateSlot(slot: MaterialSlotState): ForgedStatPreview | null {
    if (slot.entries.length === 0) return null;
    // Count stack levels per material
    const stackCounts = new Map<string, number>();
    for (const entry of slot.entries) {
      stackCounts.set(entry.material.id, (stackCounts.get(entry.material.id) ?? 0) + 1);
    }
    let h = 0, e = 0, w = 0, mal = 0, req = 0;
    const effectParts: string[] = [];
    const seenMats = new Set<string>();
    for (const entry of slot.entries) {
      const preview = computeForgedStats(entry.material, entry.forgeCount, this.usesWeaponStats);
      if (!preview) continue;
      h += preview.haltbarkeit;
      e += preview.effektivitaet;
      w += preview.weight;
      mal += preview.ruestungsmalus ?? 0;
      req += preview.statRequirement;
      // Effect text: for stackable materials use per-level description
      if (!seenMats.has(entry.material.id)) {
        seenMats.add(entry.material.id);
        const mat = entry.material;
        const count = stackCounts.get(mat.id) ?? 1;
        if (mat.stackable && mat.stackLevels && mat.stackLevels.length > 0) {
          const levelIdx = Math.min(count - 1, mat.stackLevels.length - 1);
          if (mat.stackLevels[levelIdx]) effectParts.push(mat.stackLevels[levelIdx]);
        } else if (preview.extraEffect) {
          effectParts.push(preview.extraEffect);
        }
      }
    }
    return { haltbarkeit: h, effektivitaet: e, weight: w, ruestungsmalus: mal || undefined, extraEffect: effectParts.join(', '), statRequirement: req };
  }

  get primaryPreview(): ForgedStatPreview | null { return this.aggregateSlot(this.primarySlot); }

  get secondaryPreview(): ForgedStatPreview | null {
    const raw = this.aggregateSlot(this.secondarySlot);
    if (!raw) return null;
    return {
      ...raw,
      haltbarkeit:   Math.floor(raw.haltbarkeit / 2),
      effektivitaet: Math.floor(raw.effektivitaet / 2),
      weight:        raw.weight / 2,
      ruestungsmalus: raw.ruestungsmalus != null ? Math.floor(raw.ruestungsmalus / 2) : undefined,
      statRequirement: Math.floor(raw.statRequirement / 2), // Halve stat requirement too
    };
  }

  get bonusPreview(): ForgedStatPreview | null { return this.aggregateSlot(this.bonusSlot); }

  get finalHaltbarkeit(): number {
    return Math.round(((this.primaryPreview?.haltbarkeit ?? 0) + (this.secondaryPreview?.haltbarkeit ?? 0)) * this.weightMultiplier);
  }

  get finalEffektivitaet(): number {
    if (this.isAmmo) return ammoStats(this.primaryPreview?.effektivitaet ?? 0, 0).efficiency;
    return Math.round(((this.primaryPreview?.effektivitaet ?? 0) + (this.secondaryPreview?.effektivitaet ?? 0)) * this.weightMultiplier);
  }

  /** Weight from Primär + Sekundär only — Zusatz contributes no weight. */
  get finalWeight(): number {
    if (this.isAmmo) return ammoStats(0, this.primaryPreview?.weight ?? 0).weightPerPiece;
    return Math.round(((this.primaryPreview?.weight ?? 0) + (this.secondaryPreview?.weight ?? 0)) * this.weightMultiplier * 10) / 10;
  }

  /** Malus from Primär + Sekundär, scaled by armor type; fractional part truncated. */
  get finalRuestungsmalus(): number {
    const raw = (this.primaryPreview?.ruestungsmalus ?? 0) + (this.secondaryPreview?.ruestungsmalus ?? 0);
    return Math.trunc(raw * this.weightMultiplier);
  }

  /** Summed stat requirement from primary + secondary slots, multiplied by weight multiplier. */
  get finalStatRequirement(): number {
    if (this.isAmmo) return 0; // the launching weapon carries the requirement
    const priReq = this.primaryPreview?.statRequirement ?? 0;
    const secReq = this.secondaryPreview?.statRequirement ?? 0; // Already halved in secondaryPreview
    return Math.round((priReq + secReq) * this.weightMultiplier);
  }

  get allExtraEffects(): string[] {
    const seen = new Set<string>();
    for (const preview of [this.primaryPreview, this.secondaryPreview, this.bonusPreview]) {
      if (!preview?.extraEffect) continue;
      for (const part of preview.extraEffect.split(',').map(s => s.trim()).filter(Boolean)) {
        seen.add(part);
      }
    }
    return Array.from(seen);
  }

  getWeaponTypesForCategory(cat: WeaponCategory): WeaponTypeBlock[] {
    return this.weaponTypes.filter(w => w.category === cat);
  }

  compareByName(a: WeaponTypeBlock | null, b: WeaponTypeBlock | null): boolean {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.name === b.name;
  }

  onWeaponTypeChange(): void {
    if (this.selectedWeaponType) {
      this.weaponSize = forgeSizeFor(this.selectedWeaponType);
    }
    this.cdr.markForCheck();
  }

  /** One-line summary of the picked type, for the dropdown options and the preview line. */
  describeType(w: WeaponTypeBlock): string {
    return `${describeDamageTypes(w)}, ${describeWeaponReach(w)}`;
  }

  /**
   * Switch between picking a defined type and authoring one. Turning custom mode ON seeds the
   * form from whatever was selected, so an existing type doubles as a template to edit.
   */
  toggleCustomType(on: boolean): void {
    this.customTypeMode = on;
    if (on) {
      const base = this.selectedWeaponType;
      this.customType = base
        ? { ...createEmptyWeaponType(base.name), ...base, id: createEmptyWeaponType().id, builtin: undefined }
        : createEmptyWeaponType('Eigener Typ');
      this.applyCustomType();
    } else {
      this.onWeaponTypeChange();
    }
    this.cdr.markForCheck();
  }

  /** The hand-authored type IS the selection while custom mode is on. */
  applyCustomType(): void {
    this.selectedWeaponType = this.customType;
    this.weaponSize = forgeSizeFor(this.customType);
    this.cdr.markForCheck();
  }

  setCustomReload(r: ReloadAction): void {
    this.customType.reloadAction = r;
    this.applyCustomType();
  }

  get customReachSummary(): string {
    return describeWeaponReach(this.customType);
  }

  /** All damage types of the selected/authored type, e.g. "Schnitt / Stich". */
  get selectedDamageSummary(): string {
    return this.selectedWeaponType ? describeDamageTypes(this.selectedWeaponType) : '';
  }

  /** Reach summary of the selected type, e.g. "Nahkampf 2m · Fernkampf 30m". */
  get selectedReachSummary(): string {
    return this.selectedWeaponType ? describeWeaponReach(this.selectedWeaponType) : '';
  }

  hasCustomDamage(t: DamageType): boolean {
    return this.customType.damageTypes?.includes(t) ?? false;
  }

  toggleCustomDamage(t: DamageType): void {
    toggleDamageType(this.customType, t);
    this.applyCustomType();
  }

  isOnlyCustomDamage(t: DamageType): boolean {
    const list = this.customType.damageTypes ?? [];
    return list.length <= 1 && list.includes(t);
  }

  onArmorTypeChange(): void {
    this.cdr.markForCheck();
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────
  async ngOnInit(): Promise<void> {
    // Unlocked (GM/NPC) forging is free-mode by definition: reflect it in the toggle.
    if (this.unlockAll) this.accessMode = 'free';
    // Library-defined Waffentypen; the built-ins remain available if this fails.
    this.weaponTypes = this.weaponTypeService.types();
    this.weaponTypeService.load().then((types) => {
      this.weaponTypes = types;
      // Re-point the selection at the freshly loaded block of the same name, so an edit made in
      // the Bibliothek is picked up rather than the stale copy being kept.
      if (this.selectedWeaponType && !this.customTypeMode) {
        this.selectedWeaponType =
          this.weaponTypeService.byName(this.selectedWeaponType.name) ?? this.selectedWeaponType;
      }
      this.onWeaponTypeChange();
      this.cdr.markForCheck();
    });
    await this.loadLibraryData();
  }

  private async loadLibraryData(): Promise<void> {
    this.isLoading.set(true);
    try {
      const libraries = await firstValueFrom(this.api.getAllLibraries());
      const materialFiles: AssetFile[] = [];
      const traitFiles: AssetFile[] = [];

      for (const lib of libraries) {
        const [mats, traits] = await Promise.all([
          firstValueFrom(this.api.searchFiles(lib.id, '', ['material'])),
          firstValueFrom(this.api.searchFiles(lib.id, '', ['forge-trait'])),
        ]);
        materialFiles.push(...mats);
        traitFiles.push(...traits);
      }

      this.allMaterials = materialFiles.map(f => f.data as MaterialBlock);
      this.allForgeTraits = traitFiles.map(f => f.data as ForgeTrait);
    } catch (e) {
      console.error('Schmiede: Fehler beim Laden der Bibliothek', e);
    } finally {
      this.isLoading.set(false);
      this.cdr.markForCheck();
    }
  }

  // ── Slot helpers ─────────────────────────────────────────────────────────────
  getSlotState(key: SlotType): MaterialSlotState {
    if (key === 'primary') return this.primarySlot;
    if (key === 'secondary') return this.secondarySlot;
    return this.bonusSlot;
  }

  getSlotPreview(key: SlotType): ForgedStatPreview | null {
    if (key === 'primary') return this.primaryPreview;
    if (key === 'secondary') return this.secondaryPreview;
    return this.bonusPreview;
  }

  isBonusSlot(key: SlotType): boolean { return key === 'bonus'; }

  // ── Material picker ───────────────────────────────────────────────────────────
  openPicker(slot: SlotType): void {
    this.pickingSlot = slot;
    this.materialFilter = '';
    this.cdr.markForCheck();
  }

  closePicker(): void { this.pickingSlot = null; }

  selectMaterial(mat: MaterialBlock): void {
    if (!this.pickingSlot) return;
    const slot = this.getSlotState(this.pickingSlot);
    // Non-stackable materials may only appear once per slot
    if (!mat.stackable && slot.entries.some(e => e.material.id === mat.id)) {
      this.pickingSlot = null;
      this.cdr.markForCheck();
      return;
    }
    let resourceItemId: string | undefined;
    if (this.accessMode === 'enforced') {
      const res = (this.sheet?.resources ?? []).find(
        r => r?.itemType === 'raw-material' && r.libraryAssetId === mat.id && (r.amount ?? 1) > 0,
      );
      if (!res) {
        this.pickingSlot = null;
        this.cdr.markForCheck();
        return;
      }
      resourceItemId = res.id;
    }
    slot.entries.push({ material: mat, forgeCount: 0, resourceItemId });
    this.pickingSlot = null;
    this.cdr.markForCheck();
  }

  setAccessMode(mode: CraftAccessMode): void {
    this.accessMode = mode;
    this.cdr.markForCheck();
  }

  /** How many times a given material ID appears in a slot's entries. */
  getStackCount(matId: string, slot: MaterialSlotState): number {
    return slot.entries.filter(e => e.material.id === matId).length;
  }

  /** Returns the stack-level description for an entry's material in a slot, or null if not applicable. */
  getStackLevelDesc(entry: SlotMaterialEntry, slot: MaterialSlotState): string | null {
    const mat = entry.material;
    if (!mat.stackable || !mat.stackLevels || mat.stackLevels.length === 0) return null;
    const count = this.getStackCount(mat.id, slot);
    if (count <= 0) return null;
    const levelIdx = Math.min(count - 1, mat.stackLevels.length - 1);
    return mat.stackLevels[levelIdx] || null;
  }

  removeMaterialEntry(slot: MaterialSlotState, idx: number): void {
    slot.entries.splice(idx, 1);
    this.cdr.markForCheck();
  }

  // ── Forging ───────────────────────────────────────────────────────────────────
  nextForgeCostFor(entry: SlotMaterialEntry): number {
    return nextForgeCost(entry.forgeCount);
  }

  canForge(entry: SlotMaterialEntry): boolean {
    return this.remainingSP >= nextForgeCost(entry.forgeCount);
  }

  /**
   * Per-forge stat gain for a single entry, as it will actually land on the item.
   *
   * The slot matters: Sekundär contributes half (see `secondaryPreview` and `halveSlot` in
   * forge-calc.util). Without it the badge next to "Schmieden" promised the full scaling while
   * the forged item gained half.
   */
  entryScaling(entry: SlotMaterialEntry, slotKey: SlotType): { halt: number; eff: number } {
    const stats = this.usesWeaponStats
      ? entry.material.weaponStats
      : entry.material.armorStats;
    const scaled = this.scaleForSlot(
      stats?.haltbarkeitSkalierung ?? 0,
      stats?.effektivitaetSkalierung ?? 0,
      slotKey,
    );
    return this.isAmmo ? { halt: 0, eff: scaled.eff / 2 } : scaled;
  }

  /**
   * Halves a scaling pair for the Sekundär slot.
   *
   * Deliberately NOT floored, unlike `halveSlot` in forge-calc.util: that one halves the summed
   * slot total once, at the end. Here the value is a single forge's contribution, which is added
   * up first — flooring each one would report a 1.5 scaling as 0 and then a second forge as 0
   * again, while the item really gains 1 from the two. The template rounds it for display.
   */
  scaleForSlot(halt: number, eff: number, slotKey: SlotType): { halt: number; eff: number } {
    return slotKey === 'secondary' ? { halt: halt / 2, eff: eff / 2 } : { halt, eff };
  }

  forge(entry: SlotMaterialEntry): void {
    if (!this.canForge(entry)) return;
    entry.forgeCount++;
    this.cdr.markForCheck();
  }

  unforge(entry: SlotMaterialEntry): void {
    if (entry.forgeCount <= 0) return;
    entry.forgeCount--;
    this.cdr.markForCheck();
  }

  // ── Trait management ─────────────────────────────────────────────────────────
  getAppliedLevel(trait: ForgeTrait): number {
    return this.appliedTraits.find(t => t.trait.id === trait.id)?.level ?? 0;
  }

  canAddTrait(trait: ForgeTrait): boolean {
    const current = this.getAppliedLevel(trait);
    if (current >= trait.maxLevel) return false;
    return this.remainingSP >= this.effectiveTraitCost(trait);
  }

  addTrait(trait: ForgeTrait): void {
    if (!this.canAddTrait(trait)) return;
    const existing = this.appliedTraits.find(t => t.trait.id === trait.id);
    if (existing) existing.level++;
    else this.appliedTraits.push({ trait, level: 1 });
    this.cdr.markForCheck();
  }

  removeTrait(trait: ForgeTrait): void {
    const idx = this.appliedTraits.findIndex(t => t.trait.id === trait.id);
    if (idx === -1) return;
    if (this.appliedTraits[idx].level <= 1) this.appliedTraits.splice(idx, 1);
    else this.appliedTraits[idx].level--;
    this.cdr.markForCheck();
  }

  formatEffect(applied: AppliedTraitState): string {
    return formatTraitEffect(applied.trait, applied.level);
  }

  // ── Item type change ─────────────────────────────────────────────────────────
  setItemType(type: 'weapon' | 'armor' | 'ammo'): void {
    this.itemType = type;
    this.onItemTypeChange();
  }

  onItemTypeChange(): void {
    for (const slot of [this.primarySlot, this.secondarySlot, this.bonusSlot]) {
      slot.entries = slot.entries.filter(e => {
        return this.usesWeaponStats ? e.material.canBeWeaponMaterial : e.material.canBeArmorMaterial;
      });
    }
    if (this.isAmmo) {
      // Primär only, no Konstrukt, no traits that do not fit Munition.
      this.secondarySlot.entries = [];
      this.bonusSlot.entries = [];
      this.producesConstruct = false;
    }
    this.appliedTraits = this.appliedTraits.filter(a => this.traitFitsType(a.trait));
    this.cdr.markForCheck();
  }

  /**
   * `appliesTo` check. 'all' means weapon + Rüstung: Munition only takes its own Merkmale, weapon
   * ones make no sense on an arrow.
   */
  private traitFitsType(t: ForgeTrait): boolean {
    const applies = t.appliesTo || 'all';
    if (this.isAmmo) return applies === 'ammo';
    if (applies === 'all') return true;
    return applies === this.itemType;
  }

  // ── Finish forging ────────────────────────────────────────────────────────────
  canFinish(): boolean {
    return !!this.itemName.trim() && this.primarySlot.entries.length > 0;
  }

  finishForging(): void {
    if (!this.canFinish()) return;
    const isWeapon = this.itemType === 'weapon';

    const item = new ItemBlock();
    item.id = `forged_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    item.name = this.itemName.trim();
    // The material kind and the produced type are two different things: a Konstrukt is forged from
    // weapon OR armor materials and stays a Konstrukt either way.
    item.itemType = this.producesConstruct ? 'construct' : this.itemType;
    item.description = this.buildDescription();
    item.primaryEffect = this.allExtraEffects.join(' | ') || undefined;
    item.lost = false;
    item.broken = false;
    item.isIdentified = true;
    item.requirements = {};
    item.weight = Math.round(this.finalWeight * 10) / 10;
    item.hasDurability = true;
    item.durability = this.finalHaltbarkeit;
    item.maxDurability = this.finalHaltbarkeit;

    if (this.isAmmo) {
      // A stack of identical pieces; weight is per piece and far below the 0.1 rounding above.
      item.efficiency = this.finalEffektivitaet;
      item.weight = this.finalWeight;
      item.hasDurability = false;
      item.durability = undefined;
      item.maxDurability = undefined;
      item.stackable = true;
      item.amount = AMMO_BATCH;
    } else if (isWeapon) {
      item.armorType = 'weapon';
      item.efficiency = this.finalEffektivitaet;
      if (this.finalStatRequirement > 0) {
        const reqKey = WEAPON_STAT_TO_REQUIREMENT[this.statRequirement];
        item.requirements = { [reqKey]: this.finalStatRequirement } as ItemRequirements;
      }
      // Everything the Waffentyp defines lands on the forged weapon, not just a name and one
      // range — the type is real data now, so the item carries all of it.
      const wt = this.selectedWeaponType;
      if (wt) {
        item.weaponTypeName = wt.name;
        item.weaponCategory = wt.category;
        item.damageType     = primaryDamageType(wt);
        item.damageTypes    = [...(wt.damageTypes ?? [primaryDamageType(wt)])];
        item.meleeRange     = wt.meleeRange || undefined;
        item.rangedRange    = wt.rangedRange || undefined;
        // Kept as text for everything that already displays a single range.
        item.range          = formatRangeMeters(
          wt.rangedRange > 0 && !wt.meleeRange ? wt.rangedRange : wt.meleeRange,
        );
        item.handed         = wt.handed;
        item.reloadAction   = wt.reloadAction;
        // The type's own effect text belongs on the finished weapon, next to the material effects.
        const typeEffect = wt.extraEffect?.trim();
        if (typeEffect && !(item.description ?? '').includes(typeEffect)) {
          item.description = [item.description?.trim(), typeEffect].filter(Boolean).join('\n');
        }
      }
    } else {
      item.stability = this.finalEffektivitaet;
      item.armorDebuff = this.finalRuestungsmalus || undefined;
      if (this.selectedArmorType) {
        item.armorType = this.selectedArmorType.itemBlockType;
      }
    }

    if (this.producesConstruct) {
      // Keep whichever stat the materials produced — the roll-up reads both — and record which
      // material set it came from, so the item editor can show the right one.
      item.constructMaterialKind = isWeapon ? 'weapon' : 'armor';
      // An armour Konstrukt is worn where its Rüstungstyp says; without one it falls back to Extra.
      item.armorType = isWeapon ? 'weapon' : (this.selectedArmorType?.itemBlockType ?? 'extra');
      item.sockets = Array.from({ length: Math.max(0, this.socketCount) }, (_, i) => ({
        id: `sock_${i + 1}_${Math.random().toString(36).substring(2, 7)}`,
        label: `Anschluss ${i + 1}`,
      }));
    }

    if (this.appliedTraits.length > 0) {
      item.secondaryEffect = this.appliedTraits.map(t => this.formatEffect(t)).join('\n');
    }

    const toRecords = (slot: MaterialSlotState): ForgedMaterialRecord[] =>
      slot.entries.map(e => ({ name: e.material.name, forgeCount: e.forgeCount }));

    const forgingData: ForgingData = {
      createdAt: Date.now(),
      itemType: this.itemType,
      primaryMaterials: toRecords(this.primarySlot),
      secondaryMaterials: toRecords(this.secondarySlot),
      bonusMaterials: toRecords(this.bonusSlot),
      // The script travels with the item, so a Merkmal keeps working on looted gear without the
      // library it came from. Forgetting it here is why forged items had trait names but no
      // effect — this path builds its own item rather than going through `buildForgedItem`.
      appliedTraits: this.appliedTraits.map(t => ({
        name: t.trait.name,
        level: t.level,
        ...(t.trait.script?.trim() ? { script: t.trait.script } : {}),
      })),
      totalSP: this.schmiedepunkte,
      spentSP: this.spentSP,
    };
    item.forgingData = forgingData;

    this.patch.emit({ path: '/inventory/-', value: item });
    if (this.accessMode === 'enforced' && !this.unlockAll) {
      this.consumeRawMaterials();
    }
    this.resetSession();
    this.closeOverlay.emit();
  }

  private consumeRawMaterials(): void {
    const resources = [...(this.sheet?.resources ?? [])];
    const consumeOne = (entry: SlotMaterialEntry) => {
      let idx = entry.resourceItemId
        ? resources.findIndex(r => r?.id === entry.resourceItemId)
        : -1;
      if (idx < 0) {
        idx = resources.findIndex(
          r => r?.itemType === 'raw-material' && r.libraryAssetId === entry.material.id && (r.amount ?? 1) > 0,
        );
      }
      if (idx < 0) return;
      const r = resources[idx]!;
      const amt = r.amount ?? 1;
      if (amt <= 1) resources.splice(idx, 1);
      else resources[idx] = { ...r, amount: amt - 1 };
    };
    for (const slot of [this.primarySlot, this.secondarySlot, this.bonusSlot]) {
      for (const entry of slot.entries) consumeOne(entry);
    }
    this.patch.emit({ path: '/resources', value: resources });
  }

  private buildDescription(): string {
    const lines: string[] = [];
    if (this.itemType === 'weapon') {
      const sizeLabel = { LIGHT: 'Leicht', MEDIUM: 'Mittel', HEAVY: 'Schwer' }[this.weaponSize];
      if (this.selectedWeaponType) {
        const t = this.selectedWeaponType;
        const parts = [t.name, describeDamageTypes(t), describeWeaponReach(t)];
        if (t.handed === 'TWO') parts.push(this.weaponHandedLabels['TWO']);
        if (t.reloadAction !== 'FREE') {
          parts.push(`Nachladen: ${this.reloadLabels[t.reloadAction]}`);
        }
        lines.push(`Typ: ${parts.join('  ·  ')}`);
      }
      lines.push(`Größe: ${sizeLabel} (×${this.WEIGHT_MULT[this.weaponSize]})`);
    } else if (this.isAmmo) {
      lines.push(`Munition  ·  ${AMMO_BATCH} Stück  ·  Schaden kommt von der verschießenden Waffe`);
    } else {
      if (this.selectedArmorType) {
        const weightLabel = { LEICHT: 'Leicht', MITTEL: 'Mittel', SCHWER: 'Schwer' }[this.selectedArmorType.weight];
        lines.push(`Typ: ${this.selectedArmorType.name}  ·  ${weightLabel} (×${ARMOR_WEIGHT_MULT[this.selectedArmorType.weight]})`);
      }
    }
    const addSlot = (label: string, slot: MaterialSlotState) => {
      if (slot.entries.length === 0) return;
      const parts = slot.entries.map(e => `${e.material.name}${e.forgeCount > 0 ? ` (+${e.forgeCount}×)` : ''}`);
      lines.push(`${label}: ${parts.join(', ')}`);
    };
    addSlot('Primär', this.primarySlot);
    addSlot('Sekundär', this.secondarySlot);
    addSlot('Zusatz', this.bonusSlot);
    if (this.appliedTraits.length > 0) {
      lines.push('');
      lines.push('Schmiedemerkmale:');
      this.appliedTraits.forEach(t => {
        lines.push(`  • ${t.trait.name}${t.level > 1 ? ` (Stufe ${t.level})` : ''}`);
      });
    }
    return lines.join('\n');
  }

  private resetSession(): void {
    this.itemName = '';
    this.producesConstruct = false;
    this.socketCount = 2;
    this.primarySlot = { entries: [] };
    this.secondarySlot = { entries: [] };
    this.bonusSlot = { entries: [] };
    this.appliedTraits = [];
    this.pickingSlot = null;
    this.showTraitPicker = false;
    this.selectedWeaponType = null;
    this.selectedArmorType = null;
    this.cdr.markForCheck();
  }
}
