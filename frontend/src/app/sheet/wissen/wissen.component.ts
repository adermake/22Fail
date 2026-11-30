import {
  Component, Input, Output, EventEmitter, OnInit,
  ChangeDetectionStrategy, ChangeDetectorRef, inject, signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { firstValueFrom } from 'rxjs';

import { CharacterSheet } from '../../model/character-sheet-model';
import { JsonPatch } from '../../model/json-patch.model';
import { RunesComponent } from '../../shared/runes/runes.component';
import { AssetBrowserApiService } from '../../services/asset-browser-api.service';
import { AssetFile } from '../../model/asset-browser.model';
import { MaterialBlock, ForgeTrait, createEmptyForgeTrait } from '../../model/forging.model';
import { ForgeTraitEditorComponent } from '../../shared/forge-trait-editor/forge-trait-editor.component';
import { AuthService } from '../../services/auth.service';
import { IngredientBlock, ExtractorBlock, BREW_SLOT_LABELS } from '../../model/brewing.model';
import { SoulBlock, effectiveSoulStats } from '../../model/soul-block.model';
import { NPC_STAT_KEYS, NpcStatKey } from '../../model/npc-statblock.model';
import {
  KNOWLEDGE_TIERS, KnowledgeTier, knowledgeTierOf, isKnowledgeVisible,
} from '../../utils/knowledge-tier.util';

@Component({
  selector: 'app-wissen',
  standalone: true,
  imports: [CommonModule, RunesComponent, ForgeTraitEditorComponent],
  templateUrl: './wissen.component.html',
  styleUrl: './wissen.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WissenComponent implements OnInit {
  // ── Wissensstufe helpers for the badges ──────────────────────────────────────
  tierOf(entry: { knowledgeTier?: KnowledgeTier; isPublic?: boolean }): KnowledgeTier {
    return knowledgeTierOf(entry);
  }
  tierLabel(entry: { knowledgeTier?: KnowledgeTier; isPublic?: boolean }): string {
    return KNOWLEDGE_TIERS.find(t => t.value === this.tierOf(entry))?.label ?? 'Geheim';
  }

  @Input({ required: true }) sheet!: CharacterSheet;
  @Output() patch = new EventEmitter<JsonPatch>();

  private api = inject(AssetBrowserApiService);
  private cdr = inject(ChangeDetectorRef);

  activeTab: 'runes' | 'souls' | 'materials' | 'traits' | 'ingredients' | 'extractors' = 'runes';
  isLoading = signal(false);
  knownMaterials: MaterialBlock[] = [];
  knownTraits: ForgeTrait[] = [];
  knownIngredients: IngredientBlock[] = [];
  knownExtractors: ExtractorBlock[] = [];
  slotLabels = BREW_SLOT_LABELS;

  readonly statKeys = NPC_STAT_KEYS;
  readonly statLabels: Record<NpcStatKey, string> = {
    strength: 'STR', dexterity: 'GES', speed: 'SPD',
    intelligence: 'INT', constitution: 'KON', wille: 'WIL',
  };
  /** Sheet's 3×2 order: STR/KON/SPD then GES/INT/WIL. */
  readonly statGrid: NpcStatKey[] = ['strength', 'constitution', 'speed', 'dexterity', 'intelligence', 'wille'];
  /** Würfelmodifikator, same convention as the player stat card: negative helps, positive hurts. */
  soulMod(soul: SoulBlock, k: NpcStatKey): number {
    return Math.trunc((10 - this.soulStat(soul, k)) / 4);
  }

  async ngOnInit(): Promise<void> {
    await Promise.all([
      this.loadMaterials(),
      this.loadTraits(),
      this.loadIngredients(),
      this.loadExtractors(),
    ]);
  }

  // ─── Souls ──────────────────────────────────────────────────────────────────
  get souls(): SoulBlock[] { return this.sheet.souls ?? []; }
  soulStat(soul: SoulBlock, k: NpcStatKey): number { return effectiveSoulStats(soul)[k]; }

  removeSoul(id: string): void {
    if (!confirm('Diese Seele wirklich verwerfen?')) return;
    const next = this.souls.filter(s => s.id !== id);
    this.sheet.souls = next;
    this.patch.emit({ path: 'souls', value: next });
    this.cdr.markForCheck();
  }

  private async loadMaterials(): Promise<void> {
    this.isLoading.set(true);
    try {
      const libraries = await firstValueFrom(this.api.getAllLibraries());
      const materialFiles: AssetFile[] = [];
      for (const lib of libraries) {
        const mats = await firstValueFrom(this.api.searchFiles(lib.id, '', ['material']));
        materialFiles.push(...mats);
      }
      const knownIds = new Set(this.sheet.knownMaterialIds ?? []);
      this.knownMaterials = materialFiles
        .map(f => ({ ...(f.data as MaterialBlock), id: (f.data as MaterialBlock).id || f.id }))
        .filter(m => isKnowledgeVisible(m, { known: knownIds.has(m.id) }));
    } catch (e) {
      console.error('Wissen: Fehler beim Laden der Materialien', e);
    } finally {
      this.isLoading.set(false);
      this.cdr.markForCheck();
    }
  }

  private async loadTraits(): Promise<void> {
    try {
      const libraries = await firstValueFrom(this.api.getAllLibraries());
      const traitFiles: AssetFile[] = [];
      for (const lib of libraries) {
        const traits = await firstValueFrom(this.api.searchFiles(lib.id, '', ['forge-trait']));
        traitFiles.push(...traits);
      }
      const knownIds = new Set(this.sheet.knownForgeTraitIds ?? []);
      this.knownTraits = traitFiles
        .map(f => ({ ...(f.data as ForgeTrait), id: (f.data as ForgeTrait).id || f.id }))
        .filter(t => isKnowledgeVisible(t, { known: knownIds.has(t.id) }));
    } catch (e) {
      console.error('Wissen: Fehler beim Laden der Schmiedemerkmale', e);
    } finally {
      this.cdr.markForCheck();
    }
  }

  private async loadIngredients(): Promise<void> {
    try {
      const libraries = await firstValueFrom(this.api.getAllLibraries());
      const files: AssetFile[] = [];
      for (const lib of libraries) {
        files.push(...await firstValueFrom(this.api.searchFiles(lib.id, '', ['ingredient'])));
      }
      const knownIds = new Set(this.sheet.knownIngredientIds ?? []);
      this.knownIngredients = files
        .map(f => ({ ...(f.data as IngredientBlock), id: (f.data as IngredientBlock).id || f.id }))
        .filter(i => isKnowledgeVisible(i, { known: knownIds.has(i.id) }));
    } catch (e) {
      console.error('Wissen: Fehler beim Laden der Wirkstoffe', e);
    } finally {
      this.cdr.markForCheck();
    }
  }

  private async loadExtractors(): Promise<void> {
    try {
      const libraries = await firstValueFrom(this.api.getAllLibraries());
      const files: AssetFile[] = [];
      for (const lib of libraries) {
        files.push(...await firstValueFrom(this.api.searchFiles(lib.id, '', ['extractor'])));
      }
      const knownIds = new Set(this.sheet.knownExtractorIds ?? []);
      this.knownExtractors = files
        .map(f => ({ ...(f.data as ExtractorBlock), id: (f.data as ExtractorBlock).id || f.id }))
        .filter(e => isKnowledgeVisible(e, { known: knownIds.has(e.id) }));
    } catch (e) {
      console.error('Wissen: Fehler beim Laden der Extraktoren', e);
    } finally {
      this.cdr.markForCheck();
    }
  }

  setTab(tab: 'runes' | 'souls' | 'materials' | 'traits' | 'ingredients' | 'extractors'): void {
    this.activeTab = tab;
  }

  // ─── Eigene Schmiedemerkmale ─────────────────────────────────────────────────
  // Stored on the sheet (`customForgeTraits`) and offered by the Schmiede next to the library ones.

  private auth = inject(AuthService);
  /** Only the GM may give a personal Merkmal a script (real stat changes while worn). */
  readonly canScript = this.auth.isAdmin;

  /** The Merkmal open in the editor; `isNew` decides append vs. replace. */
  editingTrait: ForgeTrait | null = null;
  private editingIsNew = false;

  get customTraits(): ForgeTrait[] { return this.sheet.customForgeTraits ?? []; }
  get editingTitle(): string { return this.editingIsNew ? 'Neues eigenes Merkmal' : 'Merkmal bearbeiten'; }

  newCustomTrait(): void {
    this.editingTrait = { ...createEmptyForgeTrait(), id: `ctrait_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` };
    this.editingIsNew = true;
  }

  editCustomTrait(trait: ForgeTrait): void {
    this.editingTrait = trait;
    this.editingIsNew = false;
  }

  closeTraitEditor(): void {
    this.editingTrait = null;
  }

  saveCustomTrait(trait: ForgeTrait): void {
    // A player-made Merkmal is known to its character only; keep it out of every tier logic.
    // A script the GM added survives a player's later text edit: the editor hides the field for
    // players but carries the value through untouched.
    const clean: ForgeTrait = { ...trait, isPublic: false, knowledgeTier: undefined };
    if (this.editingIsNew) {
      // An append: cannot overwrite a Merkmal added elsewhere at the same moment. Not added to
      // the local list here — the store applies the patch to this same sheet, which would
      // show it twice.
      this.patch.emit({ path: '/customForgeTraits/-', value: clean });
    } else {
      const next = this.customTraits.map(t => (t.id === clean.id ? clean : t));
      this.sheet.customForgeTraits = next;
      this.patch.emit({ path: 'customForgeTraits', value: next });
    }
    this.editingTrait = null;
    this.cdr.markForCheck();
  }

  deleteCustomTrait(trait: ForgeTrait): void {
    if (!confirm(`Merkmal „${trait.name}" löschen? Bereits geschmiedete Gegenstände behalten es.`)) return;
    const next = this.customTraits.filter(t => t.id !== trait.id);
    this.sheet.customForgeTraits = next;
    this.patch.emit({ path: 'customForgeTraits', value: next });
    this.cdr.markForCheck();
  }

  get runeCount(): number { return (this.sheet.runes || []).length; }
}
