import { ChangeDetectorRef, Component, EventEmitter, HostListener, Input, OnChanges, Output, SimpleChanges, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import {
  ItemBlock, ItemCounter, ItemDiceBonus, ItemRequirements, StatModifier,
} from '../../model/item-block.model';
import {
  ConstructMerkmal, ConstructWeapon, ItemStatResolver, constructArmorDebuff, constructComplexity,
  constructContents, constructMaterialEffects, constructMerkmale, constructRequirements,
  constructStability, constructWeapons, constructWeight, flattenConstruct, isConstruct,
} from '../../utils/construct.util';
import { SpellBlock } from '../../model/spell-block-model';
import { RuneBlock } from '../../model/rune-block.model';
import { spellHaltbarkeitsKosten } from '../../utils/spell-costs.util';
import { getEquipSlot } from '../../utils/equip-slot.utils';
import { JsonPatch } from '../../model/json-patch.model';
import { CharacterSheet } from '../../model/character-sheet-model';
import { KeywordEnhancer } from '../keyword-enhancer';
import { isConsumable } from '../../services/consumption.service';
import { hasRestBlock, listTriggers } from '../../scripting/interpreter';
import { ConfirmDialogComponent } from '../../shared/confirm-dialog/confirm-dialog.component';
import { DragSplitService } from '../../services/drag-split.service';
import { TrueStatsService } from '../../services/true-stats.service';
import { describeItemModifiers } from '../../utils/item-modifier-text.util';
import { formatRangeMeters } from '../../model/weapon-type-block.model';
import { roundTo } from '../../utils/round.util';

@Component({
  selector: 'app-item',
  standalone: true,
  imports: [CommonModule, FormsModule, ConfirmDialogComponent],
  templateUrl: './item.component.html',
  styleUrl: './item.component.css',
})
export class ItemComponent implements OnChanges {
  private dragSplit = inject(DragSplitService);
  private trueStats = inject(TrueStatsService);
  /** Tracks the last opened context menu instance so others can close themselves */
  private static activeContextMenu: ItemComponent | null = null;

  @Input({ required: true }) item!: ItemBlock;
  @Input({ required: true }) sheet!: CharacterSheet;
  @Input({ required: true }) index!: number;
  @Input() isEditing = false;
  /** When true, forces item to folded compact state (e.g. during drag) */
  @Input() compact: boolean = false;
  /** When true, item starts in unfolded state (used for expansion row in inventory grid) */
  @Input() set startUnfolded(v: boolean) {
    if (v) this.isFolded = false;
  }
  /** When true, hides the fold button and disables dblclick-to-fold (expansion row) */
  @Input() hideFoldControls = false;
  @Output() patch = new EventEmitter<JsonPatch>();
  @Output() delete = new EventEmitter<void>();
  @Output() editingChange = new EventEmitter<boolean>();
  @Output() openEditor = new EventEmitter<void>();
  /** Konstrukte only: open the Bauplan (assembly view). */
  @Output() openBauplan = new EventEmitter<void>();
  /** Copy this item; the host inserts the copy and opens its editor. */
  @Output() duplicate = new EventEmitter<void>();
  /** Verbrauchsgegenstand used up: runs its action and moves it into the Verbraucht queue. */
  @Output() consume = new EventEmitter<void>();
  @Output() breakTest = new EventEmitter<void>();
  /** Potion: request parent to apply effects and consume. */
  @Output() useOnSelf = new EventEmitter<void>();
  /** Fire one named `onTrigger` block of this item's script by hand. */
  @Output() runTrigger = new EventEmitter<string>();

  isFolded = true; // Start items as folded to save space
  readonly Math = Math;

  /** The full action window, opened by right-clicking the item. */
  showActionMenu = false;
  /** Using something up is irreversible — ask first, in our own dialog. */
  askingConsume = false;

  @Output() foldChange = new EventEmitter<boolean>();
  /** Emits the weapon's efficiency when the roll-damage button is clicked */
  @Output() rollDamage = new EventEmitter<number>();

  /** Maps armorType/itemType to short slot label */
  get slotLabel(): string | null {
    // A Konstrukt names what it was forged as, not the slot it happens to land in.
    if (this.item.itemType === 'construct') {
      const armor = this.item.constructMaterialKind === 'armor';
      return armor ? 'RÜSTUNG (KONSTRUKT)' : 'WAFFE (KONSTRUKT)';
    }
    const slot = getEquipSlot(this.item);
    const map: Record<string, string> = {
      helmet: 'HELM', chestplate: 'BRUST', armschienen: 'ARME',
      leggings: 'BEINE', boots: 'STIEFEL', weapon: 'WAFFE', extra: 'EXTRA',
    };
    return map[slot] ?? null;
  }

  private openActionMenu(): void {
    if (ItemComponent.activeContextMenu && ItemComponent.activeContextMenu !== this) {
      ItemComponent.activeContextMenu.showActionMenu = false;
    }
    ItemComponent.activeContextMenu = this;
    this.showActionMenu = true;
    this.cd.markForCheck();
  }

  closeActionMenu(): void {
    this.showActionMenu = false;
    this.cd.markForCheck();
  }

  @HostListener('document:keydown.escape')
  onEscape() {
    this.closeActionMenu();
    if (ItemComponent.activeContextMenu === this) ItemComponent.activeContextMenu = null;
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['compact'] && changes['compact'].currentValue === true) {
      this.isFolded = true;
    }
  }

  constructor(
    private cd: ChangeDetectorRef,
    private sanitizer: DomSanitizer
  ) {}

  get enhancedDescription(): SafeHtml {
    const original = this.item.description || 'No description';
    // Resolved values, not the raw fields: a Merkmal that changes effectivity or reach should
    // move the number in the description too.
    const enhanced = KeywordEnhancer.enhance(original, {
      effectivity: this.item.itemType === 'weapon' ? this.effectivity
        : this.constructBestWeapon?.effectivity,
      stability: this.item.itemType === 'armor' ? this.stability
        : this.isConstructItem ? this.constructStabilityTotal : undefined,
      range: this.trueStats.resolveItemStat(this.sheet, this.item, 'meleeRange')
        || this.trueStats.resolveItemStat(this.sheet, this.item, 'rangedRange') || undefined,
    });
    return this.sanitizer.bypassSecurityTrustHtml(enhanced);
  }

  // ── Eingeschriebene Zauber ──────────────────────────────────────────────────
  // Display only: this item is the Medium, but casting always goes through the Wirkfenster so there
  // is one place a spell can be cast from. Haltbarkeit is the ITEM's — every spell written here
  // draws down the same pool, which the durability bar above already shows.

  inscriptionBroken(spell: SpellBlock): boolean {
    return !!spell.binding?.broken;
  }

  /** What one cast of this spell costs the item, at cast level 0 and Skalierung 1. */
  inscriptionCost(spell: SpellBlock): number {
    return spellHaltbarkeitsKosten(spell, this.learnedRunes);
  }

  private get learnedRunes(): RuneBlock[] {
    return (this.sheet.runes ?? []).filter((r): r is RuneBlock => !!r);
  }

  /**
   * Scrape an inscription off the material, freeing its Einschreibe-Platz.
   *
   * A burnt-out one cannot be removed: the rules are explicit that the material there is spent and
   * takes no new spell, so freeing that Platz would launder a ruined one into a fresh one.
   */
  removeInscription(index: number): void {
    const inscriptions = this.item.embeddedSpells ?? [];
    const target = inscriptions[index];
    if (!target || this.inscriptionBroken(target)) return;
    const remaining = inscriptions.filter((_, i) => i !== index);
    this.item.embeddedSpells = remaining;
    // Item-relative path; the inventory/equipment parent prefixes it and syncs it.
    this.patch.emit({ path: 'embeddedSpells', value: remaining });
  }

  get canUseItem(): boolean {
    if (this.item.lost || this.item.broken) return false;
    const reqs = this.effectiveRequirements;
    if (!reqs) return true;
    const stats = this.sheet;

    if (reqs.strength && stats.strength.current < reqs.strength) return false;
    if (reqs.dexterity && stats.dexterity.current < reqs.dexterity) return false;
    if (reqs.speed && stats.speed.current < reqs.speed) return false;
    if (reqs.intelligence && stats.intelligence.current < reqs.intelligence) return false;
    if (reqs.constitution && stats.constitution.current < reqs.constitution) return false;
    if (reqs.chill && stats.chill.current < reqs.chill) return false;
    if (this.item.lost) return false;
    if (this.item.broken) return false;
    return true;
  }

  get durabilityPercent(): number {
    if (!this.item.hasDurability || !this.item.maxDurability) return 100;
    return Math.round((this.item.durability || 0) / this.item.maxDurability * 100);
  }

  get durabilityClass(): string {
    const pct = this.durabilityPercent;
    if (pct > 66) return 'durability-high';
    if (pct > 33) return 'durability-medium';
    return 'durability-low';
  }

  get itemTypeIcon(): string {
    switch (this.item.itemType) {
      case 'weapon': return 'i-effektivity';
      case 'armor': return 'i-stability';
      case 'potion': return 'i-brewing';
      case 'cooking-ingredient': return 'i-item';
      case 'consumable': return 'i-brewing';
      case 'raw-material': return 'i-item';
      case 'ingredient': return 'i-item';
      case 'extractor': return 'i-brewing';
      default: return 'i-item';
    }
  }

  get itemTypeLabel(): string {
    switch (this.item.itemType) {
      case 'weapon': return 'Waffe';
      case 'armor': return 'Rüstung';
      case 'potion': return 'Trank';
      case 'cooking-ingredient': return 'Kochzutat';
      case 'consumable': return 'Verbrauchsgegenstand';
      case 'raw-material': return 'Rohmaterial';
      case 'ingredient': return 'Wirkstoff';
      case 'extractor': return 'Extraktor';
      default: return 'Gegenstand';
    }
  }

  toggleEdit() {
    // Open full-screen editor instead of inline editing
    this.openEditor.emit();
  }

  /** Right-click opens the item's action window. */
  onRightClick(event: MouseEvent): void {
    // Mid-drag the right button means "split this pile", and the radial menu handles it.
    // Opening the action window on top of a drag would be nonsense.
    if (this.dragSplit.isDragging()) return;
    event.preventDefault();
    event.stopPropagation();
    this.openActionMenu();
  }

  openEditorFromMenu() {
    this.closeActionMenu();
    this.openEditor.emit();
  }

  /** Konstrukte only: open the assembly view instead of the plain item editor. */
  openBauplanFromMenu() {
    this.closeActionMenu();
    this.openBauplan.emit();
  }

  /** Anything with effects to spend: potion, Verbrauchsgegenstand or a scripted item. */
  get isConsumable(): boolean {
    return isConsumable(this.item);
  }

  duplicateFromMenu() {
    this.closeActionMenu();
    this.duplicate.emit();
  }

  consumeFromMenu() {
    this.closeActionMenu();
    this.askingConsume = true;
  }

  /** The confirm dialog said yes. */
  confirmConsume(): void {
    this.askingConsume = false;
    this.consume.emit();
  }

  cancelConsume(): void { this.askingConsume = false; }

  /** What happens to the item once it is used — shown as small print in the confirm dialog. */
  get consumeDetail(): string {
    const left = this.item.stackable ? (this.item.amount ?? 1) : 1;
    const stackNote = this.item.stackable && left > 1
      ? `Eine von ${left} Einheiten wird verbraucht.`
      : 'Der Gegenstand wird dabei aufgebraucht.';
    return this.hasRestEffect
      ? `${stackNote} Er wandert in die Verbraucht-Liste und wirkt bei der nächsten Rast nach.`
      : stackNote;
  }

  /** True when the item keeps working after it is used (it has an onRest block). */
  get hasRestEffect(): boolean {
    try { return hasRestBlock(this.item.script ?? ''); } catch { return false; }
  }

  /** Named onTrigger blocks in this item's script — offered in the right-click menu. */
  get itemTriggers(): string[] {
    const script = this.item.script;
    if (!script || !script.trim()) return [];
    try { return listTriggers(script).map(t => t.name); } catch { return []; }
  }

  triggerFromMenu(name: string): void {
    this.closeActionMenu();
    this.runTrigger.emit(name);
  }

  usePotionFromMenu() {
    this.closeActionMenu();
    this.useOnSelf.emit();
  }

  toggleLostFromMenu() {
    this.closeActionMenu();
    this.patch.emit({ path: 'lost', value: !this.item.lost });
  }

  deleteFromContextMenu() {
    this.closeActionMenu();
    this.delete.emit();
  }

  identifyFromMenu() {
    this.closeActionMenu();
    this.patch.emit({ path: 'identified', value: true });
  }

  updateField(field: string, value: any) {
    this.patch.emit({ path: field, value });
    this.cd.detectChanges();
  }

  updateCounter(counter: ItemCounter, value: number) {
    // Clamp value to min/max
    const newValue = Math.max(counter.min, Math.min(counter.max, value));
    const counterIndex = this.item.counters?.indexOf(counter) ?? -1;
    if (counterIndex >= 0) {
      this.patch.emit({ path: `counters.${counterIndex}.current`, value: newValue });
    }
  }

  getCounterPercent(counter: ItemCounter): number {
    const range = counter.max - counter.min;
    if (range === 0) return 100;
    const current = counter.current - counter.min;
    return Math.round((current / range) * 100);
  }

  updateDurability(value: number) {
    if (!this.item.hasDurability) return;
    const newDurability = Math.max(0, Math.min(this.item.maxDurability || 100, value));
    this.patch.emit({ path: 'durability', value: newDurability });
    
    // If durability reaches 0, trigger break test
    if (newDurability === 0 && !this.item.broken) {
      this.breakTest.emit();
    }
  }

  reduceDurability(amount: number) {
    if (!this.item.hasDurability) return;
    const newDurability = Math.max(0, (this.item.durability || 0) - amount);
    this.patch.emit({ path: 'durability', value: newDurability });
    
    // If durability reaches 0, trigger break test
    if (newDurability === 0 && !this.item.broken) {
      this.breakTest.emit();
    }
  }

  getStatLabel(stat: string): string {
    const labels: { [key: string]: string } = {
      'strength': 'STR',
      'dexterity': 'DEX',
      'speed': 'SPD',
      'intelligence': 'INT',
      'constitution': 'CON',
      'chill': 'WIL',
      'mana': 'Mana',
      'life': 'Leben',
      'energy': 'Energie'
    };
    return labels[stat] || stat;
  }

  requestBreakTest() {
    this.breakTest.emit();
  }

  toggleLost() {
    this.patch.emit({ path: 'lost', value: !this.item.lost });
  }

  toggleFold() {
    this.isFolded = !this.isFolded;
    this.foldChange.emit(this.isFolded);
  }

  onCardDblClick(e: Event) {
    if (!this.hideFoldControls) {
      this.toggleFold();
    }
    e.stopPropagation();
  }

  deleteItem() {
    this.delete.emit();
  }

  get displayName(): string {
    if (this.item.isIdentified === false) return 'Unidentifiziertes Item';
    const baseName = this.item.name;
    if (this.item.stackable && (this.item.amount ?? 1) > 1) {
      return `${baseName} ×${this.item.amount}`;
    }
    return baseName;
  }

  get totalWeight(): number {
    if (this.isConstructItem) return roundTo(constructWeight(this.item, this.partResolver));
    const unit = this.trueStats.resolveItemStat(this.sheet, this.item, 'weight');
    if (this.item.stackable && (this.item.amount ?? 1) > 1) {
      return roundTo(unit * (this.item.amount ?? 1));
    }
    return unit;
  }

  /**
   * Effectivity after the item's Schmiedemerkmale have run — never `item.efficiency` raw, or a
   * conditional Merkmal would show one number here and another in the lobby.
   */
  get effectivity(): number {
    return this.trueStats.resolveEfficiency(this.sheet, this.item);
  }

  get stability(): number {
    return this.trueStats.resolveItemStat(this.sheet, this.item, 'stability');
  }

  get armorDebuff(): number {
    if (this.isConstructItem) return constructArmorDebuff(this.item, this.partResolver);
    return this.trueStats.resolveItemStat(this.sheet, this.item, 'armorDebuff');
  }

  /**
   * Reach as it reads in play, derived from the resolved numbers rather than the `range` text
   * baked in at forge time — otherwise a Merkmal that extends reach would move the number and
   * leave the label saying the old one.
   *
   * A weapon that can do both shows both; a thrown-only weapon just its throw.
   */
  get rangeLabel(): string {
    return this.rangeLabelOf(this.item);
  }

  private rangeLabelOf(item: ItemBlock): string {
    const melee = this.trueStats.resolveItemStat(this.sheet, item, 'meleeRange');
    const ranged = this.trueStats.resolveItemStat(this.sheet, item, 'rangedRange');
    const parts: string[] = [];
    if (melee > 0) parts.push(formatRangeMeters(roundTo(melee, 1)));
    if (ranged > 0) parts.push(`${formatRangeMeters(roundTo(ranged, 1))} geworfen/geschossen`);
    return parts.join(' · ');
  }

  /**
   * What this item's Schmiedemerkmale are doing to it right now, as readable lines
   * (`Schärfe: Effektivität +5`). Empty when nothing is scripted or no condition holds.
   */
  get activeEffects(): string[] {
    // A Konstrukt's parts run their own Merkmale; list them under the part they act on.
    const nodes = this.isConstructItem
      ? flattenConstruct(this.item, { functional: true })
      : [{ item: this.item, depth: 0 }];
    return nodes.flatMap(node => describeItemModifiers(
      this.trueStats.getItemModifierBreakdown(this.sheet, node.item),
      this.trueStats.getItemChoiceBreakdown(this.sheet, node.item),
    ).map(line => (node.depth ? `${node.item.name}: ${line}` : line)));
  }

  // ── Konstrukt roll-up ─────────────────────────────────────────────────────────
  // An assembled Konstrukt is one item: the card shows what the whole machine does, not just the
  // frame. Every number goes through resolveItemStat, so a part's Merkmal moves it here too.

  get isConstructItem(): boolean {
    return isConstruct(this.item);
  }

  private readonly partResolver: ItemStatResolver =
    (part, prop) => this.trueStats.resolveItemStat(this.sheet, part, prop);

  /** Every cutting part, each its own weapon — an Armbrust on an Armschiene shows up here. */
  get constructWeaponParts(): ConstructWeapon[] {
    return this.isConstructItem ? constructWeapons(this.item, this.partResolver) : [];
  }

  /** Best Effektivität among the weapon parts — what the header tag and quick roll use. */
  get constructBestWeapon(): ConstructWeapon | null {
    return this.constructWeaponParts.reduce<ConstructWeapon | null>(
      (best, w) => (!best || w.effectivity > best.effectivity ? w : best), null);
  }

  get constructStabilityTotal(): number {
    return constructStability(this.item, this.partResolver);
  }

  get constructComplexityValue(): number {
    return constructComplexity(this.item);
  }

  /** Assembled parts, root excluded. */
  get constructPartCount(): number {
    return constructContents(this.item).length;
  }

  /**
   * Equipped but over the Fokus budget: carried, not run. Only meaningful in the equipment —
   * a machine in the backpack is not trying to run.
   */
  get constructInert(): boolean {
    if (!this.isConstructItem || !(this.sheet.equipment ?? []).includes(this.item)) return false;
    return !this.trueStats.isConstructActive(this.sheet, this.item);
  }

  get constructMerkmalList(): ConstructMerkmal[] {
    return this.isConstructItem ? constructMerkmale(this.item) : [];
  }

  get constructEffectList(): { effect: string; trail: string; inactive: boolean }[] {
    return this.isConstructItem ? constructMaterialEffects(this.item).filter(e => e.trail !== this.item.name) : [];
  }

  /** Stat modifiers of every working part, summed per stat. */
  get constructStatModifiers(): StatModifier[] {
    const sum = new Map<StatModifier['stat'], number>();
    for (const node of flattenConstruct(this.item, { functional: true })) {
      for (const m of node.item.statModifiers ?? []) sum.set(m.stat, (sum.get(m.stat) ?? 0) + m.amount);
    }
    return [...sum].filter(([, amount]) => amount !== 0).map(([stat, amount]) => ({ stat, amount }));
  }

  /** Dice bonuses of every working part, each labelled with the part when it is not the frame. */
  get constructDiceBonuses(): ItemDiceBonus[] {
    return flattenConstruct(this.item, { functional: true }).flatMap(node =>
      (node.item.diceBonuses ?? []).map(b => ({
        name: node.depth ? `${b.name} (${node.item.name})` : b.name, value: b.value,
      })));
  }

  /** Fähigkeiten and Zauber the parts below the frame bring along. */
  get constructPartAbilities(): { name: string; kind: 'Fähigkeit' | 'Zauber'; trail: string }[] {
    const out: { name: string; kind: 'Fähigkeit' | 'Zauber'; trail: string }[] = [];
    for (const node of flattenConstruct(this.item, { functional: true }).slice(1)) {
      const trail = node.trail.join(' / ');
      for (const s of node.item.embeddedSkills ?? []) out.push({ name: s.name, kind: 'Fähigkeit', trail });
      for (const s of node.item.embeddedSpells ?? []) out.push({ name: s.name, kind: 'Zauber', trail });
    }
    return out;
  }

  /** Stat modifiers to show: the whole machine's for a Konstrukt, the item's own otherwise. */
  get displayStatModifiers(): StatModifier[] {
    return this.isConstructItem ? this.constructStatModifiers : (this.item.statModifiers ?? []);
  }

  get displayDiceBonuses(): ItemDiceBonus[] {
    return this.isConstructItem ? this.constructDiceBonuses : (this.item.diceBonuses ?? []);
  }

  /** Anforderungen as label/value/unmet rows, zero entries left out. */
  get requirementRows(): { label: string; value: number; unmet: boolean }[] {
    const req = this.effectiveRequirements;
    if (!req) return [];
    const keys: [keyof ItemRequirements, string][] = [
      ['strength', 'STR'], ['dexterity', 'DEX'], ['speed', 'SPD'],
      ['intelligence', 'INT'], ['constitution', 'CON'], ['chill', 'WIL'],
    ];
    return keys
      .filter(([key]) => !!req[key])
      .map(([key, label]) => ({
        label, value: req[key]!, unmet: (this.sheet[key]?.current ?? 0) < req[key]!,
      }));
  }

  /** Reach of one weapon part, same format as a plain weapon's. */
  partRangeLabel(part: ItemBlock): string {
    return this.rangeLabelOf(part);
  }

  /** Anforderungen as the wearer has to meet them: depth-decayed for a Konstrukt, raw otherwise. */
  get effectiveRequirements(): ItemRequirements | undefined {
    return this.isConstructItem ? constructRequirements(this.item) : this.item.requirements;
  }

  get showDetails(): boolean {
    return this.item.isIdentified !== false;
  }

  requestIdentify() {
    // Show confirmation dialog
    if (confirm('Möchtest du dieses Item identifizieren?')) {
      this.patch.emit({ path: 'isIdentified', value: true });
    }
  }
}