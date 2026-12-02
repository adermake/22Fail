import { Injectable, inject } from '@angular/core';
import { CharacterSheet } from '../model/character-sheet-model';
import { StatBlock } from '../model/stat-block.model';
import { unarmedEffectiveness } from '../model/race.model';
import { LibraryStoreService } from './library-store.service';
import { StatusEffect, StatusModifierTarget } from '../model/status-effect.model';
import { FormulaType } from '../model/formula-type.enum';
import { createPlayerContext } from '../scripting/character-context';
import {
  ItemChoiceTarget, ItemModifierTarget, ModifierOp, runScript, ScriptDiceBonus,
  ScriptGrantedSkill, ScriptItemChoice, ScriptItemModifier,
} from '../scripting/interpreter';
import { hashSeed } from '../scripting/dice';
import { ItemBlock } from '../model/item-block.model';
import { SkillBlock } from '../model/skill-block.model';
import { SpellBlock } from '../model/spell-block-model';
import { isItemEquipped, isWieldedWeapon } from '../utils/equip-slot.utils';
import { stackAmount } from '../utils/item-stack.util';
import { roundTo } from '../utils/round.util';
import {
  ConstructWeapon, constructComplexity, constructWeapons, flattenConstruct, isConstruct,
  resolveActiveConstructs,
} from '../utils/construct.util';
import { carriedMedia, resolveSpellByKey } from '../utils/spell-medium.util';
import { skillsInEffect } from '../utils/skill-active.util';

/** A modifier derived from an active effect's `effectActive` block, tagged for the pipeline. */
export interface DerivedModifier {
  target: StatusModifierTarget;
  op: ModifierOp;
  amount: number;
  priority: number;
  source: string;
}
/** A skill derived (effect-bound) from an active effect's `effectActive` block. */
export interface DerivedGrantedSkill extends ScriptGrantedSkill { source: string; }
/** A dice bonus declared by an active effect/skill/item script, tagged with where it came from. */
export interface DerivedDiceBonus extends ScriptDiceBonus { source: string; }
/**
 * An `item.<prop>` modifier plus the Schmiedemerkmal that produced it.
 *
 * The source is what lets the item card say "Schärfe: Effektivität +5" instead of leaving the
 * player to guess which of four Merkmale moved the number.
 */
export interface DerivedItemModifier extends ScriptItemModifier { source: string; }
/** A categorical item change plus the Merkmal that set it. */
export interface DerivedItemChoice extends ScriptItemChoice { source: string; }

interface DerivedEntry {
  fp: string;
  mods: DerivedModifier[];
  skills: DerivedGrantedSkill[];
  diceBonuses: DerivedDiceBonus[];
  /** `item.<prop>` modifiers, keyed by the id of the item they belong to. */
  itemMods: Map<string, DerivedItemModifier[]>;
  /** Categorical `item.<prop> = "…"` changes, keyed the same way. */
  itemChoices: Map<string, DerivedItemChoice[]>;
}
const EMPTY_DERIVED: DerivedEntry = {
  fp: '', mods: [], skills: [], diceBonuses: [], itemMods: new Map(), itemChoices: new Map(),
};

/** Flat Leben every character gains per level, on top of Konstitution ×5. */
export const HEALTH_PER_LEVEL = 2;

/**
 * Identity for item-modifier bookkeeping. Falls back to the name for items without an id.
 *
 * The fallback is why `attachChild` in construct.util backfills an id on every part entering a
 * Konstrukt: two hand-made arms both called 'Arm' inside one machine would otherwise share a key
 * and merge each other's Merkmale.
 */
function itemKey(item: ItemBlock): string {
  return item.id || item.name;
}

/**
 * Every skill currently running, from BOTH activation channels.
 *
 * `activeSkillNames` is the cast window's toggle list; `activeSkillEntries` is what the lobby's
 * abilities dock writes (it supports several instances of one skill). Only the first was consulted
 * here, so a skill activated on a token — an NSC's above all, since that dock is the only way to
 * activate one — never had its `effectActive` block collected: no stat modifiers, no
 * `diceBonus(…)`, no granted skills.
 */
function activeSkillNames(sheet: CharacterSheet): Set<string> {
  const names = new Set(sheet.activeSkillNames ?? []);
  for (const entry of sheet.activeSkillEntries ?? []) {
    if (entry?.skillName) names.add(entry.skillName);
  }
  return names;
}

/** Combine a modifier with the running value in the ordered stat pipeline. */
function applyOp(acc: number, op: ModifierOp, amount: number): number {
  switch (op) {
    case 'add': return acc + amount;
    case 'sub': return acc - amount;
    case 'mul': return acc * amount;
    case 'div': return amount === 0 ? acc : acc / amount;
    case 'set': return amount;
  }
}

/**
 * All calculated stat values for a character.
 */
export interface CalculatedStats {
  strength: number;
  dexterity: number;
  speed: number;
  intelligence: number;
  constitution: number;
  wille: number;
}

/**
 * Detailed breakdown of a stat calculation.
 */
export interface CalculatedStatDetails {
  base: number;
  bonus: number;
  gain: number;
  level: number;
  levelBonus: number;
  effectBonus: number;
  total: number;
}

/**
 * Source of a stat modifier for display purposes.
 */
export interface StatModifierSource {
  name: string;
  amount: number;
  type: 'skill' | 'equipment' | 'status_effect';
}

export type StatKey = 'strength' | 'dexterity' | 'speed' | 'intelligence' | 'constitution' | 'chill';
type StatKeyDisplay = 'strength' | 'dexterity' | 'speed' | 'intelligence' | 'constitution' | 'wille';

/**
 * TrueStatsService - Centralized stat calculation service.
 * 
 * This service provides the canonical implementation for calculating character stats.
 * All stat calculations should go through this service to ensure consistency.
 * 
 * The formula is: (base + bonus + effectBonus + (gain * level)) | 0
 * 
 * Where:
 * - base: The character's base stat value
 * - bonus: Manual bonus added by user
 * - gain: Per-level stat increase (from race)
 * - level: Character's current level
 * - effectBonus: Sum of bonuses from skills (multiplied by skill level) and equipped items
 */
@Injectable({
  providedIn: 'root'
})
export class TrueStatsService {
  private libraryStore = inject(LibraryStoreService);

  // ── effectActive pipeline ──────────────────────────────────────────────────
  // Active effects can carry an `effectActive { … }` script whose stat assignments become
  // ordered modifiers (add/sub/mul/div/set) applied on top of the core value, and whose
  // grantSkill(s) become effect-bound derived skills. Nothing is ever mutated: stats are
  // recomputed from the core + the currently-active effects, so removing an effect makes its
  // contribution vanish automatically. Modifiers are applied in ascending effect `priority`.

  /** Guards against recursion: while collecting, calculators return their pre-pipeline value. */
  private collectingEffectActive = false;
  /**
   * Guards the Fokus budget against itself: while set, Konstrukte are invisible to every item walk.
   *
   * Working out whether a Konstrukt runs needs the Fokus maximum, which needs Intelligenz, which
   * needs equipped items — which is where the Konstrukt came in. Hiding Konstrukte for the duration
   * cuts that loop, and it cuts it in the direction the rules want: a Konstrukt can never raise the
   * budget it is charged against, so no machine bootstraps itself into being affordable. Ordinary
   * gear still raises Fokus normally.
   */
  private resolvingFokusBudget = false;
  /** Per-sheet memo of derived modifiers/skills, keyed by a cheap fingerprint of the effects. */
  private derivedCache = new WeakMap<CharacterSheet, DerivedEntry>();
  /** Bumped to force all derived caches to recompute (e.g. after a library effect is edited). */
  private cacheVersion = 0;

  /** Invalidate every sheet's effectActive cache — call after a library effect definition changes. */
  bumpDerivedCache(): void { this.cacheVersion++; }

  /** Ordered stat modifiers derived from all active `effectActive` blocks (cached). */
  getEffectActiveModifiers(sheet: CharacterSheet): DerivedModifier[] {
    return this.getDerived(sheet).mods;
  }

  /** Effect-bound skills granted by active `effectActive` blocks (cached). */
  getDerivedSkills(sheet: CharacterSheet): DerivedGrantedSkill[] {
    return this.getDerived(sheet).skills;
  }

  /** Dice bonuses declared by any active script (status effect, skill, spell or worn item). */
  getDerivedDiceBonuses(sheet: CharacterSheet): DerivedDiceBonus[] {
    return this.getDerived(sheet).diceBonuses;
  }

  /** Derived skills as usable SkillBlocks (read-only, effect-bound). Shared by all skill lists. */
  getDerivedSkillBlocks(sheet: CharacterSheet): SkillBlock[] {
    return this.getDerivedSkills(sheet).map(g => ({
      name: g.name,
      class: `Effekt: ${g.source}`,
      description: g.description || 'Effektgebundene Fähigkeit',
      type: 'active' as const,
      enlightened: false,
      script: g.script,
      derived: true,
      actionType: g.actionType,
      cost: g.manaCost ? { type: 'mana' as const, amount: g.manaCost }
        : g.energyCost ? { type: 'energy' as const, amount: g.energyCost }
        : g.lifeCost ? { type: 'life' as const, amount: g.lifeCost }
        : undefined,
    }));
  }

  // ── Item-granted abilities ──────────────────────────────────────────────────
  // Items can carry embedded skills/spells (item editor). They were stored but never surfaced
  // anywhere, so an enchanted sword's ability never reached the Fähigkeiten/Zauber tabs. Like
  // effect-granted skills these are DERIVED (never written into sheet.skills): unequip the item
  // and they vanish on their own.

  /** Equipped, non-lost items — the only ones whose abilities count. Konstrukt parts included. */
  private grantingItems(sheet: CharacterSheet) {
    return this.withConstructParts(sheet, (sheet.equipment ?? []).filter(i => i && !i.lost), true);
  }

  // ── Konstrukte ──────────────────────────────────────────────────────────────
  // An assembled Konstrukt behaves as ONE item whose parts are nested inside it. Nothing below
  // iterates `sheet.equipment` directly any more: every walk goes through withConstructParts, or a
  // machine's arms would be invisible to the sheet the moment they were bolted on.

  /**
   * Unfold Konstrukte in a list of equipment entries.
   *
   * `functional` is the structural/functional split from construct.util: false counts every
   * attached part (weight, Anforderungen — a dead limb still hangs off the frame), true counts only
   * the parts that actually work, and drops an inert machine entirely.
   */
  private withConstructParts(
    sheet: CharacterSheet,
    roots: readonly ItemBlock[],
    functional: boolean,
  ): ItemBlock[] {
    const out: ItemBlock[] = [];
    for (const root of roots) {
      if (!isConstruct(root)) { out.push(root); continue; }
      // See `resolvingFokusBudget`: a Konstrukt may not pay for its own Fokus.
      if (this.resolvingFokusBudget) continue;
      if (functional && !this.isConstructActive(sheet, root)) continue;
      for (const node of flattenConstruct(root, { functional })) out.push(node.item);
    }
    return out;
  }

  /** Equipped Konstrukt roots, in equipment order — the order that decides who gets Fokus first. */
  private equippedConstructs(sheet: CharacterSheet): ItemBlock[] {
    return (sheet.equipment ?? []).filter(i => isConstruct(i) && isItemEquipped(i));
  }

  /**
   * Fokus held by sustained spells — what is already spoken for before any Konstrukt.
   *
   * Resolved by `spellKey` across the Zauberbuch AND carried inscriptions, including broken ones.
   * A spell sustained off a stranger's scroll is not in `sheet.spells` at all, and one whose scroll
   * shattered mid-fight must keep costing Fokus — otherwise breaking your own medium would silently
   * free up the budget it was paying for.
   */
  sustainedFokus(sheet: CharacterSheet): number {
    return (sheet.castingSpells ?? []).reduce((sum, entry) => {
      const spell = resolveSpellByKey(sheet, entry.spellId);
      return sum + (spell ? (spell.perTurnFokus || spell.costFokus || 0) : 0);
    }, 0);
  }

  /**
   * Total Fokus held: sustained spells plus the Komplexität of every equipped Konstrukt.
   *
   * Counts INERT machines too, and must keep doing so. If an over-budget Konstrukt stopped costing
   * Fokus the moment it went inert, it would free up the very room that makes it affordable and
   * flicker between states on every recalculation.
   */
  calculateFokusUsed(sheet: CharacterSheet): number {
    return this.sustainedFokus(sheet) + this.constructFokus(sheet);
  }

  /**
   * Fokus bound by equipped Konstrukte alone (their Komplexität). Spell-casting budgets that track
   * their own running spells subtract this on top, so a worn machine leaves less room to cast.
   */
  constructFokus(sheet: CharacterSheet): number {
    return this.equippedConstructs(sheet).reduce((sum, c) => sum + constructComplexity(c), 0);
  }

  /**
   * Which equipped Konstrukte actually run, resolved in equipment order: first come, first served.
   *
   * Order matters and is the player's lever — equipment slots already reorder by drag, so a
   * character who cannot sustain everything decides what runs by putting it first.
   */
  private activeConstructs(sheet: CharacterSheet): Set<ItemBlock> {
    const free = this.calculateFokusMax(sheet) - this.sustainedFokus(sheet);
    return resolveActiveConstructs(this.equippedConstructs(sheet), free);
  }

  /**
   * Can this Konstrukt be used at all? A machine whose Komplexität outruns the wearer's Fokus is
   * carried, not run: it keeps its weight and its Anforderungen but grants nothing.
   */
  isConstructActive(sheet: CharacterSheet, root: ItemBlock | null | undefined): boolean {
    if (!isConstruct(root)) return true;
    return this.activeConstructs(sheet).has(root!);
  }

  /**
   * Every weapon the equipped Konstrukte present — a machine with three blades fights as three.
   * Resolved through `resolveItemStat`, so a Merkmal can arm an otherwise structural part.
   */
  getConstructWeapons(sheet: CharacterSheet): ConstructWeapon[] {
    const out: ConstructWeapon[] = [];
    for (const root of this.equippedConstructs(sheet)) {
      if (!this.isConstructActive(sheet, root)) continue;
      out.push(...constructWeapons(root, (item, prop) => this.resolveItemStat(sheet, item, prop)));
    }
    return out;
  }

  /**
   * Everything the character can attack with right now, in equipment order: each wielded weapon,
   * plus one entry per cutting part of every running Konstrukt — whichever slot that Konstrukt
   * sits in, so an Armbrust bolted onto an Armschiene is a weapon too.
   *
   * The one list behind the lobby weapon picker and the Schadensrechner's Waffenwahl, so the two
   * cannot disagree about what counts as a weapon.
   */
  getWieldedWeapons(sheet: CharacterSheet): ConstructWeapon[] {
    const out: ConstructWeapon[] = [];
    for (const item of sheet.equipment ?? []) {
      if (!item) continue;
      if (isConstruct(item)) {
        if (!isItemEquipped(item) || !this.isConstructActive(sheet, item)) continue;
        out.push(...constructWeapons(item, (part, prop) => this.resolveItemStat(sheet, part, prop)));
        continue;
      }
      if (isWieldedWeapon(item) && item.efficiency !== undefined) {
        out.push({ item, effectivity: this.resolveEfficiency(sheet, item), label: item.name, depth: 0 });
      }
    }
    return out;
  }

  /** Skills granted by equipped items, tagged read-only and labelled with the item name. */
  getItemSkillBlocks(sheet: CharacterSheet): SkillBlock[] {
    const out: SkillBlock[] = [];
    for (const item of this.grantingItems(sheet)) {
      for (const skill of item.embeddedSkills ?? []) {
        out.push({
          ...skill,
          class: skill.class || `Gegenstand: ${item.name}`,
          skillSource: skill.skillSource ?? 'custom',
          isItemBased: true,
          derived: true,
        } as SkillBlock);
      }
    }
    return out;
  }

  /**
   * Spells carried on a Medium, tagged read-only and labelled with the carrier.
   *
   * Unlike `getItemSkillBlocks` this goes through `carriedMedia`, which counts the INVENTORY as
   * well as equipment: a Schriftrolle works out of the pack and does not need a slot. Item skills
   * deliberately keep the stricter equipment-only rule — a stowed sword must not swing itself.
   * Burnt-out and spent inscriptions are already filtered here.
   */
  getItemSpellBlocks(sheet: CharacterSheet): SpellBlock[] {
    return carriedMedia(sheet)
      .filter(m => m.usable)
      .map(m => ({ ...m.inscription, itemOrigin: m.itemName, derived: true }) as SpellBlock);
  }

  private getDerived(sheet: CharacterSheet): DerivedEntry {
    if (this.collectingEffectActive) return EMPTY_DERIVED;
    const fp = this.effectFingerprint(sheet);
    const cached = this.derivedCache.get(sheet);
    if (cached && cached.fp === fp) return cached;
    const { mods, skills, diceBonuses, itemMods, itemChoices } = this.collectEffectActive(sheet);
    const entry: DerivedEntry = { fp, mods, skills, diceBonuses, itemMods, itemChoices };
    this.derivedCache.set(sheet, entry);
    return entry;
  }

  /** Invalidation key: which effects are active, their stacks/duration/level, and the RESOLVED
   * script + priority of each (so library effects, per-instance overrides, and effects whose
   * definition resolves only after the library finishes loading all re-derive correctly). */
  private effectFingerprint(sheet: CharacterSheet): string {
    let s = `V${this.cacheVersion}L${sheet.level ?? 1}`;
    for (const e of sheet.activeStatusEffects ?? []) {
      const eff = this.resolveStatusEffect(e.statusEffectId, e.customEffect);
      s += `|${e.statusEffectId}@${e.appliedAt ?? 0}:${e.stacks ?? 1}:${e.duration ?? ''}#${eff?.priority ?? 0}#${eff?.script ?? ''}`;
    }
    // Skills/spells that feed effectActive also change the derived result — toggling one must recompute.
    const activeNames = activeSkillNames(sheet);
    for (const skill of skillsInEffect(sheet)) {
      if (skill.script && (skill.type === 'passive' || activeNames.has(skill.name))) {
        s += `|SK:${skill.name}#${skill.script}`;
      }
    }
    const activeSpells = (sheet.castingSpells ?? []).filter(c => (c.remainingCast ?? 1) <= 0).map(c => c.spellName);
    for (const spell of sheet.spells ?? []) {
      if (spell.script && activeSpells.includes(spell.name)) s += `|SP:${spell.name}#${spell.script}`;
    }
    // Equipped items carry scripts too — swapping or losing gear must recompute. So do the
    // Schmiedemerkmale forged into them, each with its own level.
    // Konstrukt parts carry scripts and Merkmale of their own, so the walk has to go all the way
    // down: without it, bolting on a new arm or breaking an old one would leave the cache holding
    // stats from the machine's previous shape until some unrelated edit happened to shift the key.
    const wornRoots = (sheet.equipment ?? []).filter(i => isItemEquipped(i));
    for (const item of this.withConstructParts(sheet, wornRoots, false)) {
      if (item?.script) s += `|IT:${item.id || item.name}#${item.durability ?? ''}#${item.script}`;
      for (const t of item?.forgingData?.appliedTraits ?? []) {
        s += `|MK:${item.id || item.name}/${t.name}@${t.level}#${t.script ?? ''}`;
      }
      s += `|CX:${item.id || item.name}#${item.broken ? 1 : 0}${item.lost ? 'L' : ''}`;
    }

    /*
     * The state a condition might read.
     *
     * `if (health < healthMax / 2) { item.effectivity += 5 }` has to re-derive when health moves,
     * or the sword keeps its bonus after healing. Current resources and the six base attributes
     * cover what conditions realistically test; derived stats need no entry because the collect
     * pass reads them pre-effect anyway (the snapshot rule), so they cannot vary independently.
     */
    for (const st of sheet.statuses ?? []) s += `|R:${st.formulaType}=${st.statusCurrent ?? ''}`;
    s += `|A:${sheet.strength?.current ?? ''}/${sheet.dexterity?.current ?? ''}`
      + `/${sheet.speed?.current ?? ''}/${sheet.intelligence?.current ?? ''}`
      + `/${sheet.constitution?.current ?? ''}/${sheet.chill?.current ?? ''}`;
    return s;
  }

  private collectEffectActive(sheet: CharacterSheet): {
    mods: DerivedModifier[]; skills: DerivedGrantedSkill[]; diceBonuses: DerivedDiceBonus[];
    itemMods: Map<string, DerivedItemModifier[]>;
    itemChoices: Map<string, DerivedItemChoice[]>;
  } {
    const mods: DerivedModifier[] = [];
    const skills: DerivedGrantedSkill[] = [];
    const diceBonuses: DerivedDiceBonus[] = [];
    const itemMods = new Map<string, DerivedItemModifier[]>();
    const itemChoices = new Map<string, DerivedItemChoice[]>();
    this.collectingEffectActive = true;
    try {
      for (const active of sheet.activeStatusEffects ?? []) {
        const effect = this.resolveStatusEffect(active.statusEffectId, active.customEffect);
        const src = effect?.script;
        if (!src || (!src.includes('effectActive') && !src.includes('untilNextTurn'))) continue;
        const ctx = createPlayerContext(sheet, this, {
          inCombat: true,
          stacks: active.stacks || 1,
          turn: 0,
          duration: active.duration ?? 0,
          effectStrength: effect?.strength ?? 0,
          rng: Math.random,
          // One seed per instance: dice inside effectActive roll once, when the effect landed.
          seed: hashSeed(`${active.statusEffectId}@${active.appliedAt ?? 0}`),
        });
        const res = runScript(src, ctx, { collect: true });
        const priority = effect?.priority ?? 0;
        const source = active.customName ?? effect?.name ?? active.statusEffectId;
        for (const m of res.modifiers) mods.push({ ...m, priority, source });
        for (const g of res.grantedSkills) skills.push({ ...g, source });
        for (const d of res.diceBonuses) diceBonuses.push({ ...d, source });
      }

      // Skills/spells with an effectActive block contribute like a status effect (same collect run):
      //  • passive skills are always on
      //  • active skills only while toggled into the active-skills tab (activeSkillNames)
      //  • spells only while the spell is active (fully cast: remainingCast ≤ 0)
      const runCollect = (src: string, source: string) => {
        if (!src.includes('effectActive') && !src.includes('untilNextTurn')) return;
        const ctx = createPlayerContext(sheet, this, {
          inCombat: true, stacks: 1, turn: 0, duration: 0, effectStrength: 0, rng: Math.random,
          // Skills and spells have no "applied at" — seed by name, so their roll is at least
          // stable and differs per source.
          seed: hashSeed(source),
        });
        const res = runScript(src, ctx, { collect: true });
        for (const m of res.modifiers) mods.push({ ...m, priority: 0, source });
        for (const g of res.grantedSkills) skills.push({ ...g, source });
        for (const d of res.diceBonuses) diceBonuses.push({ ...d, source });
      };

      const activeNames = activeSkillNames(sheet);
      for (const skill of skillsInEffect(sheet)) {
        if (!skill.script) continue;
        if (skill.type === 'passive' || activeNames.has(skill.name)) runCollect(skill.script, skill.name);
      }

      const activeSpells = new Set(
        (sheet.castingSpells ?? []).filter(c => (c.remainingCast ?? 1) <= 0).map(c => c.spellName),
      );
      for (const spell of sheet.spells ?? []) {
        if (spell.script && activeSpells.has(spell.name)) runCollect(spell.script, spell.name);
      }

      // Items apply while actually worn: weapon in the weapon slot, armour in an armour slot,
      // anything else in Extra. The item itself is in scope, so its script can read
      // `durability` and `counter("…")`.
      // Konstrukt parts run their own scripts and Merkmale, each in its own `item` scope — that is
      // what lets a Merkmal on one arm write `item.effectivity` without touching the other arm.
      // An inert machine runs nothing at all.
      const worn = (sheet.equipment ?? []).filter(i => isItemEquipped(i));
      for (const item of this.withConstructParts(sheet, worn, true)) {

        /*
         * An item contributes through two channels: its own script, and the script of each
         * Schmiedemerkmal forged into it. Merkmale are run SEPARATELY, one call each, because
         * every one needs its own `merkmalLevel` — Parry 2 next to Attackbuff 1 must not collapse
         * into both seeing the same level. Concatenating them into one script would also share a
         * variable scope, so a `var x` in one Merkmal would clobber the next one's.
         */
        // `source` labels wearer-facing effects (where the item name is the useful part);
        // `label` labels item-facing ones on the item's own card (where its name is redundant
        // and the Merkmal's name is what you want to see).
        const runs: {
          src: string; source: string; label: string; level?: number; seedKey: string;
        }[] = [];
        if (item.script) {
          runs.push({
            src: item.script, source: item.name, label: item.name,
            seedKey: item.id || item.name,
          });
        }
        for (const t of item.forgingData?.appliedTraits ?? []) {
          if (!t.script) continue;
          runs.push({
            src: t.script,
            source: `${item.name} — ${t.name}`,
            label: t.name,
            level: t.level,
            seedKey: `${item.id || item.name}#${t.name}`,
          });
        }

        for (const run of runs) {
          if (!run.src.includes('effectActive') && !run.src.includes('untilNextTurn')) continue;
          const ctx = createPlayerContext(sheet, this, {
            inCombat: true, stacks: run.level ?? 1, turn: 0, duration: 0, effectStrength: 0, item,
            merkmalLevel: run.level,
            seed: hashSeed(run.seedKey),
          });
          const res = runScript(run.src, ctx, { collect: true });
          for (const m of res.modifiers) mods.push({ ...m, priority: 0, source: run.source });
          for (const g of res.grantedSkills) skills.push({ ...g, source: run.source });
          for (const d of res.diceBonuses) diceBonuses.push({ ...d, source: run.source });
          if (res.itemModifiers.length) {
            const key = itemKey(item);
            const list = itemMods.get(key) ?? [];
            // `run.label` is the Merkmal's own name where there is one, so the item card can
            // attribute the change; the item's own script is attributed to the item.
            for (const m of res.itemModifiers) list.push({ ...m, source: run.label });
            itemMods.set(key, list);
          }
          if (res.itemChoices.length) {
            const key = itemKey(item);
            const list = itemChoices.get(key) ?? [];
            for (const c of res.itemChoices) list.push({ ...c, source: run.label });
            itemChoices.set(key, list);
          }
        }
      }
    } finally {
      this.collectingEffectActive = false;
    }
    return { mods, skills, diceBonuses, itemMods, itemChoices };
  }

  /** Apply the derived modifiers for `target` (sorted by priority) on top of `base`. */
  private applyEffectPipeline(sheet: CharacterSheet, target: StatusModifierTarget, base: number): number {
    if (this.collectingEffectActive) return base;
    const mods = this.getEffectActiveModifiers(sheet);
    if (mods.length === 0) return base;
    const relevant = mods
      .map((m, i) => ({ m, i }))
      .filter(x => x.m.target === target)
      .sort((a, b) => (a.m.priority - b.m.priority) || (a.i - b.i));
    let acc = base;
    for (const { m } of relevant) acc = applyOp(acc, m.op, m.amount);
    return acc;
  }

  /**
   * Additive modifiers for a DERIVED target (bewegung/grundbonus/reaktion/armor*) from skills
   * (× skill level) and equipped items. Base attributes are handled by calculateEffectBonus;
   * without this, a skill or item could only ever buff a base stat, never movement et al.
   *
   * Skill/item modifiers spell some targets differently than StatusModifierTarget
   * ('movement' → 'bewegung', 'focus' → 'fokus'), so they are normalised here.
   */
  private getSkillItemModifierTotal(sheet: CharacterSheet, target: StatusModifierTarget): number {
    const normalise = (stat: string): string =>
      stat === 'movement' ? 'bewegung' : stat === 'focus' ? 'fokus' : stat;

    let total = 0;
    for (const skill of skillsInEffect(sheet)) {
      for (const mod of skill.statModifiers ?? []) {
        if (normalise(mod.stat) === target) total += mod.amount * (skill.level || 1);
      }
    }
    for (const item of this.withConstructParts(sheet, sheet.equipment ?? [], true)) {
      for (const mod of item.statModifiers ?? []) {
        if (normalise(mod.stat) === target) total += mod.amount;
      }
    }
    return total;
  }

  /** Static modifiers for a derived target (status + skills + items), then the effectActive pipeline. */
  /** Additive modifiers for a derived target (status effects + skills + items). NO pipeline. */
  private statusTargetTotal(sheet: CharacterSheet, target: StatusModifierTarget): number {
    return this.getStatusModifierTotal(sheet, target)
      + this.getSkillItemModifierTotal(sheet, target);
  }

  /**
   * Final value of a derived stat: the caller's own base, plus the additive modifiers, and THEN the
   * ordered effectActive pipeline (`=`, `*=`, `/=` …) on the complete number.
   *
   * The pipeline used to run on the modifier subtotal alone, which was then added to the base —
   * so `effectActive { movespeed = 30 }` set the *modifier* to 30 and yielded base + 30 instead of
   * 30, and `*= 2` doubled a subtotal that is usually 0, doing nothing at all.
   */
  private derivedTotal(sheet: CharacterSheet, target: StatusModifierTarget, base: number): number {
    return this.applyEffectPipeline(sheet, target, base + this.statusTargetTotal(sheet, target));
  }

  /**
   * Defensive stability (used to mitigate incoming damage on the DEFENDER). Base is the sum of
   * equipped items' stability ÷ 5; status effects, skills and effectActive scripts can modify
   * the 'stability' target on top, so macros affect it. Never negative.
   */
  calculateTotalStability(sheet: CharacterSheet): number {
    const equip = this.withConstructParts(sheet, (sheet.equipment ?? []).filter(i => !i.lost), true)
      .reduce((sum, i) => sum + this.resolveItemStat(sheet, i, 'stability'), 0);
    const core = Math.floor(equip / 5)
      + this.getStatusModifierTotal(sheet, 'stability')
      + this.getSkillItemModifierTotal(sheet, 'stability')
      // Quick manual boost from the sheet ("+Bonus" next to Stabilität) — no skill needed.
      + (sheet.stabilitaetBonus || 0);
    return Math.max(0, Math.round(this.applyEffectPipeline(sheet, 'stability', core)));
  }

  /**
   * Waffenlose Effektivität: the race's BASE strength − 5 (see `unarmedEffectiveness`), plus the
   * sheet's quick manual bonus.
   */
  calculateUnarmedEffectiveness(sheet: CharacterSheet): number {
    return unarmedEffectiveness(sheet.strength?.base ?? 0) + (sheet.waffenlosBonus || 0);
  }

  /** Public: apply the effectActive pipeline for `target` on top of a caller-computed core. */
  applyEffectActivePipeline(sheet: CharacterSheet, target: StatusModifierTarget, core: number): number {
    return this.applyEffectPipeline(sheet, target, core);
  }

  /** Public: derived modifiers for one target, in applied order (for a core → … → total view). */
  getEffectPipelineFor(sheet: CharacterSheet, target: StatusModifierTarget): DerivedModifier[] {
    return this.getEffectActiveModifiers(sheet)
      .map((m, i) => ({ m, i }))
      .filter(x => x.m.target === target)
      .sort((a, b) => (a.m.priority - b.m.priority) || (a.i - b.i))
      .map(x => x.m);
  }


  /**
   * Calculate the effect bonus for a specific stat from skills and equipment.
   * This matches the logic in stat.component.ts effectBonus getter.
   * 
   * @param sheet The character sheet
   * @param statKey The stat to calculate ('strength', 'dexterity', etc.)
   * @returns The total effect bonus from all sources
   */
  calculateEffectBonus(sheet: CharacterSheet, statKey: StatKey): number {
    let total = 0;

    // Add bonuses from skills (multiplied by skill level)
    {
      for (const skill of skillsInEffect(sheet)) {
        if (skill.statModifiers) {
          for (const modifier of skill.statModifiers) {
            if (modifier.stat === statKey) {
              const multiplier = skill.level || 1;
              total += modifier.amount * multiplier;
            }
          }
        }
      }
    }

    // Add bonuses from equipped items, Konstrukt parts included
    for (const item of this.withConstructParts(sheet, sheet.equipment ?? [], true)) {
      if (item.statModifiers) {
        for (const modifier of item.statModifiers) {
          if (modifier.stat === statKey) {
            total += modifier.amount;
          }
        }
      }
    }

    // Add bonuses from active status effects
    if (sheet.activeStatusEffects) {
      for (const active of sheet.activeStatusEffects) {
        const effect = this.resolveStatusEffect(active.statusEffectId, active.customEffect);
        if (effect?.statModifiers) {
          for (const modifier of effect.statModifiers) {
            if (modifier.stat === statKey) {
              const stacks = active.stacks || 1;
              total += modifier.amount * stacks;
            }
          }
        }
      }
    }

    return total;
  }

  /**
   * Sum every active status effect's modifier for a given target (× stacks). This is the
   * single entry point derived-stat calculations use so status effects are always folded
   * in — Fokus, Rüstungsmalus/-negation, Grundbonus, Reaktion, Bewegung, resources, etc.
   */
  getStatusModifierTotal(sheet: CharacterSheet, target: StatusModifierTarget): number {
    let total = 0;
    for (const active of sheet.activeStatusEffects || []) {
      const effect = this.resolveStatusEffect(active.statusEffectId, active.customEffect);
      if (!effect?.statModifiers) continue;
      for (const mod of effect.statModifiers) {
        if (mod.stat === target) total += mod.amount * (active.stacks || 1);
      }
    }
    return total;
  }

  /** Total modifier a status effect adds to a specific Talent's Würfelbonus (× stacks). */
  getStatusTalentBonus(sheet: CharacterSheet, talentId: string): number {
    let total = 0;
    for (const active of sheet.activeStatusEffects || []) {
      const effect = this.resolveStatusEffect(active.statusEffectId, active.customEffect);
      if (!effect?.talentModifiers) continue;
      for (const mod of effect.talentModifiers) {
        if (mod.talentId === talentId) total += mod.amount * (active.stacks || 1);
      }
    }
    return total;
  }

  /** Per-source breakdown of the status effects modifying a talent (for tooltips). */
  getStatusTalentBonusSources(sheet: CharacterSheet, talentId: string): { name: string; amount: number }[] {
    const sources: { name: string; amount: number }[] = [];
    for (const active of sheet.activeStatusEffects || []) {
      const effect = this.resolveStatusEffect(active.statusEffectId, active.customEffect);
      if (!effect?.talentModifiers) continue;
      for (const mod of effect.talentModifiers) {
        if (mod.talentId !== talentId) continue;
        sources.push({
          name: active.customName ?? effect.name ?? active.statusEffectId,
          amount: mod.amount * (active.stacks || 1),
        });
      }
    }
    return sources;
  }

  private resolveStatusEffect(statusEffectId: string, customEffect?: StatusEffect): StatusEffect | undefined {
    if (customEffect) return customEffect;
    for (const lib of this.libraryStore.allLibraries) {
      const found = lib.statusEffects?.find((se: StatusEffect) => se.id === statusEffectId);
      if (found) return found;
    }
    return undefined;
  }

  /**
   * Get all sources contributing to a stat's effect bonus.
   * Useful for displaying tooltips showing where bonuses come from.
   * 
   * @param sheet The character sheet
   * @param statKey The stat to get sources for
   * @returns Array of modifier sources with their names and amounts
   */
  getEffectBonusSources(sheet: CharacterSheet, statKey: StatKey): StatModifierSource[] {
    const sources: StatModifierSource[] = [];

    // Collect sources from skills
    {
      for (const skill of skillsInEffect(sheet)) {
        if (skill.statModifiers) {
          for (const modifier of skill.statModifiers) {
            if (modifier.stat === statKey) {
              const multiplier = skill.level || 1;
              const amount = modifier.amount * multiplier;
              sources.push({
                name: skill.name,
                amount,
                type: 'skill'
              });
            }
          }
        }
      }
    }

    // Collect sources from equipment
    if (sheet.equipment) {
      for (const item of sheet.equipment) {
        if (item.statModifiers) {
          for (const modifier of item.statModifiers) {
            if (modifier.stat === statKey) {
              sources.push({
                name: item.name,
                amount: modifier.amount,
                type: 'equipment'
              });
            }
          }
        }
      }
    }

    // Collect sources from active status effects
    if (sheet.activeStatusEffects) {
      for (const active of sheet.activeStatusEffects) {
        const effect = this.resolveStatusEffect(active.statusEffectId, active.customEffect);
        if (effect?.statModifiers) {
          for (const modifier of effect.statModifiers) {
            if (modifier.stat === statKey) {
              const stacks = active.stacks || 1;
              sources.push({
                name: active.customName ?? effect.name ?? active.statusEffectId,
                amount: modifier.amount * stacks,
                type: 'status_effect'
              });
            }
          }
        }
      }
    }

    return sources;
  }

  /**
   * Calculate a single stat's true value.
   * Formula: (base + bonus + free + effectBonus + (gain * level)) | 0
   * 
   * @param sheet The character sheet
   * @param stat The stat block to calculate
   * @param statKey The stat key for effect bonus lookup
   * @returns The calculated stat value
   */
  calculateStat(sheet: CharacterSheet, stat: StatBlock | undefined, statKey: StatKey): number {
    if (!stat) return 10; // Default fallback
    
    const base = stat.base || 0;
    const bonus = stat.bonus || 0;
    const free = stat.free || 0;
    const gain = stat.gain || 0;
    const level = sheet.level || 1;
    const effectBonus = this.calculateEffectBonus(sheet, statKey);

    // Core (base + additive bonuses), then the ordered effectActive pipeline (*, /, set …).
    const core = base + bonus + free + effectBonus + (gain * level);
    return this.applyEffectPipeline(sheet, statKey as StatusModifierTarget, core) | 0;
  }

  /**
   * Calculate a stat with full breakdown details.
   * Useful for debugging or displaying detailed stat information.
   * 
   * @param sheet The character sheet
   * @param stat The stat block to calculate
   * @param statKey The stat key for effect bonus lookup
   * @returns Detailed breakdown of the calculation
   */
  calculateStatDetails(sheet: CharacterSheet, stat: StatBlock | undefined, statKey: StatKey): CalculatedStatDetails {
    const base = stat?.base || 0;
    const bonus = stat?.bonus || 0;
    const free = stat?.free || 0;
    const gain = stat?.gain || 0;
    const level = sheet.level || 1;
    const levelBonus = gain * level;
    const effectBonus = this.calculateEffectBonus(sheet, statKey);
    const total = (base + bonus + free + effectBonus + levelBonus) | 0;
    
    return { base, bonus, gain, level, levelBonus, effectBonus, total };
  }

  /**
   * Get all calculated stats for a character.
   * 
   * @param sheet The character sheet
   * @returns All six stats calculated
   */
  getAllStats(sheet: CharacterSheet): CalculatedStats {
    return {
      strength: this.calculateStat(sheet, sheet.strength, 'strength'),
      dexterity: this.calculateStat(sheet, sheet.dexterity, 'dexterity'),
      speed: this.calculateStat(sheet, sheet.speed, 'speed'),
      intelligence: this.calculateStat(sheet, sheet.intelligence, 'intelligence'),
      constitution: this.calculateStat(sheet, sheet.constitution, 'constitution'),
      wille: this.calculateStat(sheet, sheet.chill, 'chill'),
    };
  }

  /**
   * Calculate speed for battle/movement purposes.
   * This is the most commonly needed stat calculation.
   * IMPORTANT: This returns base speed WITHOUT penalties.
   * For actual movement speed, use calculateEffectiveSpeed()
   * 
   * @param sheet The character sheet
   * @returns The calculated base speed value
   */
  calculateSpeed(sheet: CharacterSheet): number {
    return this.calculateStat(sheet, sheet.speed, 'speed');
  }

  /**
   * Calculate strength.
   */
  calculateStrength(sheet: CharacterSheet): number {
    return this.calculateStat(sheet, sheet.strength, 'strength');
  }

  /**
   * Calculate dexterity.
   */
  calculateDexterity(sheet: CharacterSheet): number {
    return this.calculateStat(sheet, sheet.dexterity, 'dexterity');
  }

  /**
   * Calculate intelligence.
   */
  calculateIntelligence(sheet: CharacterSheet): number {
    return this.calculateStat(sheet, sheet.intelligence, 'intelligence');
  }

  /**
   * Calculate constitution.
   */
  calculateConstitution(sheet: CharacterSheet): number {
    return this.calculateStat(sheet, sheet.constitution, 'constitution');
  }

  /**
   * Calculate wille (formerly chill).
   */
  calculateWille(sheet: CharacterSheet): number {
    return this.calculateStat(sheet, sheet.chill, 'chill');
  }

  /**
   * Calculate the D&D-style modifier for a stat.
   * Formula: (total − 10) / 4 | 0  (neutral at 10)
   *
   * This gives:
   * - Stat 10 = +0 modifier
   * - Stat 14 = +1 modifier
   * - Stat 6  = −1 modifier
   *
   * @param sheet The character sheet
   * @param statKey The stat to calculate modifier for
   * @returns The dice roll modifier
   */
  calculateStatModifier(sheet: CharacterSheet, statKey: StatKey): number {
    const statBlock = sheet[statKey] as StatBlock;
    const total = this.calculateStat(sheet, statBlock, statKey);
    return ((total - 10) / 4) | 0;
  }

  /** Dice roll modifier (inverted — lower is better). Matches stat card display. */
  calculateStatDiceModifier(sheet: CharacterSheet, statKey: StatKey): number {
    const statBlock = sheet[statKey] as StatBlock;
    const total = this.calculateStat(sheet, statBlock, statKey);
    return ((10 - total) / 4) | 0;
  }

  /** ⌊Level / 8⌋ — base portion that shifts from Reaktion to Grundbonus. */
  calculateGrundbonusBaseFromLevel(sheet: CharacterSheet): number {
    return Math.floor((sheet.level || 1) / 8);
  }

  /** ⌊Wille / 8⌋ — Wille bonus added to Grundbonus. */
  calculateWilleBonus(sheet: CharacterSheet): number {
    return Math.floor(this.calculateWille(sheet) / 8);
  }

  /** Grundbonus = ⌊Level/8⌋ + ⌊Wille/8⌋ + Bonus (+ status effects). */
  calculateGrundbonus(sheet: CharacterSheet): number {
    const base = this.calculateGrundbonusBaseFromLevel(sheet)
      + this.calculateWilleBonus(sheet)
      + (sheet.grundbonusBonus || 0);
    return this.derivedTotal(sheet, 'grundbonus', base);
  }

  /** Reaktion = 5 − ⌊Wille/8⌋ − ⌊Level/8⌋ + Bonus (+ status effects). */
  calculateReaktionswert(sheet: CharacterSheet): number {
    const base = 5
      - this.calculateWilleBonus(sheet)
      - this.calculateGrundbonusBaseFromLevel(sheet)
      + (sheet.reaktionswertBonus || 0);
    return this.derivedTotal(sheet, 'reaktion', base);
  }

  /** Speed-penalty negation from the sheet plus any status effects (Rüstungsnegation). */
  calculateSpeedPenaltyNegation(sheet: CharacterSheet): number {
    return this.derivedTotal(sheet, 'armorNegation', sheet.speedPenaltyNegation || 0);
  }

  /** Total speed malus before negation (armor + encumbrance + status Rüstungsmalus). */
  calculateTotalSpeedMalus(sheet: CharacterSheet): number {
    const baseSpeed = this.calculateSpeed(sheet);
    const base = this.calculateTotalArmorDebuff(sheet)
      + this.calculateEncumbrancePenalty(sheet, baseSpeed);
    return this.derivedTotal(sheet, 'armorMalus', base);
  }

  getGrundbonusFormulaTooltip(sheet: CharacterSheet): string {
    const levelBase = this.calculateGrundbonusBaseFromLevel(sheet);
    const willeBonus = this.calculateWilleBonus(sheet);
    const extra = sheet.grundbonusBonus || 0;
    let line = `= ${levelBase} + ${willeBonus}`;
    if (extra) line += ` + ${extra}`;
    line += ` = ${this.calculateGrundbonus(sheet)}`;
    return `⌊Level / 8⌋ + ⌊Wille / 8⌋ + Bonus\n${line}`;
  }

  getReaktionswertFormulaTooltip(sheet: CharacterSheet): string {
    const levelBase = this.calculateGrundbonusBaseFromLevel(sheet);
    const willeBonus = this.calculateWilleBonus(sheet);
    const extra = sheet.reaktionswertBonus || 0;
    let line = `= 5 − ${willeBonus} − ${levelBase}`;
    if (extra) line += ` + ${extra}`;
    line += ` = ${this.calculateReaktionswert(sheet)}`;
    return `5 − ⌊Wille / 8⌋ − ⌊Level / 8⌋ + Bonus\n${line}`;
  }

  getMovementFormulaTooltip(sheet: CharacterSheet): string {
    const eff = this.calculateEffectiveSpeed(sheet);
    const mov = this.calculateMovementSpeed(sheet);
    const bewegung = this.getStatusModifierTotal(sheet, 'bewegung');
    const bonus = sheet.bewegungBonus || 0;
    const term = (v: number, label: string) => (v ? ` ${v > 0 ? '+' : '−'} ${Math.abs(v)} (${label})` : '');
    const base = `⌊8 + Effektive Geschw. / 4⌋\nEffektive Geschw.: ${eff}\n= ⌊8 + ${eff} / 4⌋`;
    return `${base}${term(bewegung, 'Bewegung')}${term(bonus, 'Bonus')} = ${mov}`;
  }

  getFokusFormulaTooltip(sheet: CharacterSheet): string {
    const int = this.calculateIntelligence(sheet);
    const intHalf = Math.floor(int / 2);
    const fb = (sheet.fokusBonus || 0)
      + this.getStatusModifierTotal(sheet, 'fokus')
      + this.getSkillItemModifierTotal(sheet, 'fokus');
    const fm = sheet.fokusMultiplier || 1;
    const inner = fb ? `${intHalf} + 5 + ${fb}` : `${intHalf} + 5`;
    const used = this.calculateFokusUsed(sheet);
    const line = `(⌊INT / 2⌋ + 5 + Bonus) × Multiplikator`
      + `\n= (${inner}) × ${fm} = ${this.calculateFokusMax(sheet)}`;
    return used ? `${line}\nGebunden: ${used} (Zauber + Konstrukte)` : line;
  }

  getArmorNegationFormulaTooltip(sheet: CharacterSheet): string {
    const malus = this.calculateTotalSpeedMalus(sheet);
    const neg = this.calculateSpeedPenaltyNegation(sheet);
    const after = Math.max(0, malus - neg);
    return `1 Punkt negiert 1 Malus-Punkt (Rüstung + Belastung)\nMalus gesamt: ${malus}, Negation: ${neg}\nVerbleibender Malus: ${after}`;
  }

  /**
   * An item's stat after its own script and its Schmiedemerkmale have had their say.
   *
   * Always go through this rather than reading `item.efficiency` directly, or the sheet and the
   * lobby will disagree the moment a Merkmal is conditional.
   *
   * While the collect pass is running this returns the raw forged value — that is the snapshot
   * rule: a Merkmal that reads `armorMalus` sees the total from *before* item effects applied,
   * which keeps the whole thing acyclic and independent of the order items are processed in. The
   * cost is that such a condition can be one step behind what the sheet finally shows.
   */
  resolveItemStat(
    sheet: CharacterSheet,
    item: ItemBlock | null | undefined,
    prop: ItemModifierTarget,
  ): number {
    const base = this.rawItemStat(item, prop);
    if (!item || this.collectingEffectActive) return base;
    const mods = this.getDerived(sheet).itemMods.get(itemKey(item));
    if (!mods?.length) return base;
    let acc = base;
    for (const m of mods) if (m.target === prop) acc = applyOp(acc, m.op, m.amount);
    return acc;
  }

  /** The forged value on the item, before any script touches it. */
  private rawItemStat(item: ItemBlock | null | undefined, prop: ItemModifierTarget): number {
    if (!item) return 0;
    switch (prop) {
      case 'effectivity':   return item.efficiency ?? 0;
      case 'stability':     return item.stability ?? 0;
      case 'armorDebuff':   return item.armorDebuff ?? 0;
      case 'weight':        return item.weight ?? 0;
      case 'meleeRange':    return item.meleeRange ?? 0;
      case 'rangedRange':   return item.rangedRange ?? 0;
      case 'maxDurability': return item.maxDurability ?? 0;
    }
  }

  /** Convenience for the most-read one: a weapon's effectivity after scripts. */
  resolveEfficiency(sheet: CharacterSheet, item: ItemBlock | null | undefined): number {
    return this.resolveItemStat(sheet, item, 'effectivity');
  }

  /**
   * A categorical item property after its scripts have had their say — reload action, handedness,
   * Waffenart, primary damage type.
   *
   * Last writer wins: two Merkmale setting the same property is a crafting conflict, not
   * something the engine tries to reconcile.
   */
  resolveItemChoice<T extends string>(
    sheet: CharacterSheet,
    item: ItemBlock | null | undefined,
    prop: ItemChoiceTarget,
    fallback: T,
  ): T {
    if (!item || this.collectingEffectActive) return fallback;
    const choices = this.getDerived(sheet).itemChoices.get(itemKey(item));
    if (!choices?.length) return fallback;
    let value: string | undefined;
    for (const c of choices) if (c.target === prop) value = c.value;
    return (value as T) ?? fallback;
  }

  /** The categorical changes in force on this item, with the Merkmal that set each. */
  getItemChoiceBreakdown(
    sheet: CharacterSheet,
    item: ItemBlock | null | undefined,
  ): DerivedItemChoice[] {
    if (!item || this.collectingEffectActive) return [];
    return this.getDerived(sheet).itemChoices.get(itemKey(item)) ?? [];
  }

  /**
   * What this item's scripts are currently doing to it, with the Merkmal that did each.
   *
   * Only the modifiers actually in effect right now: a Merkmal whose condition is false emits
   * nothing and appears nowhere. That is deliberate — the list answers "why is this number what
   * it is", which a static description of every branch could not.
   */
  getItemModifierBreakdown(
    sheet: CharacterSheet,
    item: ItemBlock | null | undefined,
  ): DerivedItemModifier[] {
    if (!item || this.collectingEffectActive) return [];
    return this.getDerived(sheet).itemMods.get(itemKey(item)) ?? [];
  }

  /** Stack-aware item weight (weight × amount when stackable). */
  getItemStackWeight(item: { weight?: number; stackable?: boolean; amount?: number } | null | undefined): number {
    if (!item) return 0;
    const w = item.weight || 0;
    const qty = item.stackable && (item.amount ?? 1) > 1 ? (item.amount ?? 1) : 1;
    return roundTo(w * qty);
  }

  /**
   * Max Fokus pool from calculated Intelligenz + sheet bonuses + status effects + gear.
   *
   * Gear counts, Konstrukte do not: the whole call runs behind `resolvingFokusBudget`, which hides
   * them from every item walk underneath. A Fokus-granting amulet therefore works and a
   * Fokus-granting machine does not — a machine may not buy the budget it is spending.
   *
   * The derived cache is warmed BEFORE the guard goes up, so the entry it stores is the normal,
   * Konstrukt-aware one rather than the narrowed view this call needs.
   */
  calculateFokusMax(sheet: CharacterSheet): number {
    if (this.resolvingFokusBudget) return this.rawFokusMax(sheet);
    this.getDerived(sheet);
    this.resolvingFokusBudget = true;
    try {
      return this.rawFokusMax(sheet);
    } finally {
      this.resolvingFokusBudget = false;
    }
  }

  private rawFokusMax(sheet: CharacterSheet): number {
    const intelligence = this.calculateIntelligence(sheet);
    const base = Math.floor(intelligence / 2) + 5;
    // `getSkillItemModifierTotal` was missing here, so a skill or item with a `focus` modifier
    // silently did nothing — the one piece of counterplay to Nutzungskomplexität did not exist.
    const bonus = (sheet.fokusBonus || 0)
      + this.getStatusModifierTotal(sheet, 'fokus')
      + this.getSkillItemModifierTotal(sheet, 'fokus');
    // The pipeline makes `effectActive { fokusMax += 2 }` work like the other maxima.
    return Math.floor(this.applyEffectPipeline(sheet, 'fokus', (base + bonus) * (sheet.fokusMultiplier || 1)));
  }

  /** Clamp resource current; life may go negative, others floor at 0. */
  clampResourceCurrent(formulaType: FormulaType, current: number, max: number): number {
    if (formulaType === FormulaType.LIFE) {
      return Math.min(max, current);
    }
    return Math.max(0, Math.min(max, current));
  }

  /**
   * Calculate effective speed after all penalties.
   * Takes into account:
   * - Armor debuff from equipped items
   * - Encumbrance penalty from inventory weight
   * - Speed penalty negation (reduces both penalties)
   * 
   * Rules:
   * - Armor: Each equipped item may have armorDebuff field
   * - Encumbrance: 80-99% = half speed, 100%+ = speed becomes 0
   * - Negation: speedPenaltyNegation reduces total penalty (but can't make speed higher than base)
   * 
   * @param sheet The character sheet
   * @returns Speed after all penalties
   */
  calculateEffectiveSpeed(sheet: CharacterSheet): number {
    const baseSpeed = this.calculateSpeed(sheet);

    // Armor penalty (items) + encumbrance + status Rüstungsmalus
    const armorDebuff = this.calculateTotalArmorDebuff(sheet);
    const encumbrancePenalty = this.calculateEncumbrancePenalty(sheet, baseSpeed);

    // Total penalty before negation (pipeline applies to the whole malus, not just its modifiers)
    const totalPenalty = this.derivedTotal(sheet, 'armorMalus', armorDebuff + encumbrancePenalty);

    // Apply speed penalty negation (can reduce penalty but not create bonus speed)
    const negation = this.calculateSpeedPenaltyNegation(sheet);
    const finalPenalty = Math.max(0, totalPenalty - negation);

    // Apply penalty to base speed; effects may still move the result itself (`effectiveSpeed`).
    return Math.max(0, this.derivedTotal(sheet, 'effectiveSpeed', baseSpeed - finalPenalty));
  }

  /**
   * Movement speed in hex steps: ⌊5 + effective speed / 4⌋, then the status "Bewegung"
   * modifier is added flatly on top (it bypasses the speed→movement conversion; speed
   * itself is unaffected).
   */
  calculateMovementSpeed(sheet: CharacterSheet): number {
    const spd = this.calculateEffectiveSpeed(sheet);
    return Math.max(0, this.derivedTotal(sheet, 'bewegung', Math.floor(8 + spd / 4) + (sheet.bewegungBonus || 0)));
  }

  /**
   * Calculate encumbrance penalty from inventory weight.
   * 
   * Rules:
   * - < 80% capacity: No penalty
   * - 80-99% capacity: Half of current speed
   * - >= 100% capacity: All speed (becomes 0)
   * 
   * @param sheet The character sheet
   * @param currentSpeed The current base speed (before encumbrance)
   * @returns Speed penalty from being over-encumbered
   */
  private calculateEncumbrancePenalty(sheet: CharacterSheet, currentSpeed: number): number {
    const percentage = this.getEncumbrancePercentage(sheet);
    
    if (percentage < 80) {
      return 0; // No penalty
    } else if (percentage < 100) {
      return Math.floor(currentSpeed / 2); // Half speed penalty
    } else {
      return currentSpeed; // All speed (becomes 0)
    }
  }

  /**
   * Calculate encumbrance percentage.
   * 
   * @param sheet The character sheet
   * @returns Percentage of max capacity being used (0-100+)
   */
  getEncumbrancePercentage(sheet: CharacterSheet): number {
    const totalWeight = this.getTotalWeight(sheet);
    const maxCapacity = this.getMaxCapacity(sheet);
    
    // Avoid division by zero; effects may still move the percentage itself (`encumbrance`).
    const percentage = maxCapacity <= 0 ? 100 : (totalWeight / maxCapacity) * 100;
    return Math.max(0, this.derivedTotal(sheet, 'encumbrance', percentage));
  }

  /**
   * Calculate total inventory weight including currency.
   * 
   * @param sheet The character sheet
   * @returns Total weight in pounds/kg
   */
  getTotalWeight(sheet: CharacterSheet): number {
    // Only equipped items run scripts, so only their weight can be script-modified; anything in
    // the backpack weighs what it says it weighs.
    const itemWeight = sheet.inventory?.reduce((sum, item) => sum + this.getItemStackWeight(item), 0) || 0;
    // Structural walk: an inert or broken Konstrukt still hangs off the frame at full weight.
    const equipmentWeight = this.withConstructParts(sheet, sheet.equipment ?? [], false).reduce(
      (sum, item) => sum + roundTo(this.resolveItemStat(sheet, item, 'weight') * stackAmount(item)), 0);
    
    // Currency weight (using COIN_WEIGHT constant)
    const COIN_WEIGHT = 0.02; // 50 coins per pound
    const currencyWeight = sheet.currency ? (
      (sheet.currency.copper || 0) +
      (sheet.currency.silver || 0) +
      (sheet.currency.gold || 0) +
      (sheet.currency.platinum || 0)
    ) * COIN_WEIGHT : 0;

    // Rounded, not floored: flooring hid the float artefacts but also reported a 0.9 kg load
    // as 0. Encumbrance now moves with the fractional weights the items actually carry.
    // Effects may lighten or weigh down the whole load (`carryWeight`), never below zero.
    const weight = itemWeight + equipmentWeight + currencyWeight;
    return roundTo(Math.max(0, this.derivedTotal(sheet, 'carryWeight', weight)));
  }

  /**
   * Calculate maximum carry capacity.
   * Formula: (strength * 8) * multiplier + bonus, then status/skill/item modifiers and the
   * effectActive pipeline (`carryCapacity`) on the whole value.
   *
   * @param sheet The character sheet
   * @returns Maximum carry capacity
   */
  getMaxCapacity(sheet: CharacterSheet): number {
    const strength = this.calculateStrength(sheet);
    const baseCapacity = strength * 8;
    const multiplier = sheet.carryCapacityMultiplier || 1;
    const bonus = sheet.carryCapacityBonus || 0;

    return Math.max(0, Math.floor(this.derivedTotal(sheet, 'carryCapacity', baseCapacity * multiplier + bonus)));
  }

  /**
   * Raw armor speed malus points (before Rüstungsnegation).
   * Each 5 armor debuff = 1 malus; broken armor adds +5 malus.
   */
  calculateTotalArmorDebuff(sheet: CharacterSheet): number {
    if (!sheet.equipment) return 0;

    // Structural: a seized-up Konstrukt limb hinders exactly as much as a broken breastplate, so
    // the broken penalty has to reach the parts too. The debuff itself is read per part.
    let sumOfArmorDebuffs = 0;
    let brokenPenalty = 0;
    for (const item of this.withConstructParts(sheet, sheet.equipment, false)) {
      sumOfArmorDebuffs += this.resolveItemStat(sheet, item, 'armorDebuff');
      if (item.broken && (item.itemType === 'armor' || item.itemType === 'construct')) {
        brokenPenalty += 5;
      }
    }
    return this.derivedTotal(sheet, 'armorDebuff', Math.round(sumOfArmorDebuffs / 5) + brokenPenalty);
  }

  /**
   * Check if a character meets the stat requirements for an item.
   * 
   * @param sheet The character sheet
   * @param requirements Object with stat requirements
   * @returns True if all requirements are met
   */
  meetsRequirements(
    sheet: CharacterSheet, 
    requirements: Partial<Record<StatKey, number>>
  ): boolean {
    for (const [statKey, required] of Object.entries(requirements)) {
      if (required) {
        const statBlock = sheet[statKey as StatKey] as StatBlock;
        const current = this.calculateStat(sheet, statBlock, statKey as StatKey);
        if (current < required) {
          return false;
        }
      }
    }
    return true;
  }

  /**
   * Update the .current property on all stat blocks.
   * Call this after making changes to ensure cached values are fresh.
   * 
   * @param sheet The character sheet to update
   */
  updateCurrentValues(sheet: CharacterSheet): void {
    const stats = this.getAllStats(sheet);
    
    if (sheet.strength) sheet.strength.current = stats.strength;
    if (sheet.dexterity) sheet.dexterity.current = stats.dexterity;
    if (sheet.speed) sheet.speed.current = stats.speed;
    if (sheet.intelligence) sheet.intelligence.current = stats.intelligence;
    if (sheet.constitution) sheet.constitution.current = stats.constitution;
    if (sheet.chill) sheet.chill.current = stats.wille;
  }

  /**
   * Check if the character has the Naturtalent skill (Human racial skill).
   * Naturtalent grants a free stat point every 2 levels instead of every 3.
   * 
   * @param sheet The character sheet
   * @returns True if the character has Naturtalent
   */
  hasNaturtalent(sheet: CharacterSheet): boolean {
    // Check if the character has learned the Naturtalent skill (skill-based only, not hardcoded by race)
    return sheet.learnedSkillIds?.includes('race_menschen_naturtalent') || 
           sheet.skills?.some(skill => skill.name === 'Naturtalent') || false;
  }

  /**
   * Calculate total free stat points earned at a given level.
   * Formula: 1 point every 3 levels (or every 2 levels with Naturtalent)
   * 
   * @param sheet The character sheet
   * @returns Total free stat points earned
   */
  calculateTotalFreeStatPoints(sheet: CharacterSheet): number {
    const level = sheet.level || 1;
    const hasNaturtalent = this.hasNaturtalent(sheet);
    const interval = hasNaturtalent ? 2 : 3;
    
    return Math.floor(level / interval);
  }

  /**
   * Calculate total free stat points spent.
   * 
   * @param sheet The character sheet
   * @returns Total free stat points allocated to stats
   */
  calculateSpentFreeStatPoints(sheet: CharacterSheet): number {
    const stats: StatBlock[] = [
      sheet.strength,
      sheet.dexterity,
      sheet.speed,
      sheet.intelligence,
      sheet.constitution,
      sheet.chill  // wille
    ];
    
    return stats.reduce((sum, stat) => sum + (stat?.free || 0), 0);
  }

  /**
   * Calculate available free stat points.
   * 
   * @param sheet The character sheet
   * @returns Available free stat points to spend
   */
  calculateAvailableFreeStatPoints(sheet: CharacterSheet): number {
    const total = this.calculateTotalFreeStatPoints(sheet);
    const spent = this.calculateSpentFreeStatPoints(sheet);
    const stored = sheet.freeStatPoints || 0;
    const bonus = sheet.freeStatPointsBonus || 0;
    
    // Available = (Total - Spent) + Stored + GM Bonus
    return (total - spent) + stored + bonus;
  }

  /**
   * Calculate the maximum value of a resource (life/energy/mana).
   * Mirrors the formula in currentstat.component.ts:
   *   max = statusBase + statusBonus + effectBonus + stat * 5 (+ 2 × Level for Leben)
   */
  calculateResourceMax(sheet: CharacterSheet, formulaType: FormulaType): number {
    const status = sheet.statuses?.find(s => s.formulaType === formulaType);
    if (!status) return 0;

    const base = status.statusBase || 0;
    const bonus = status.statusBonus || 0;
    const effectBonus = this.calculateResourceEffectBonus(sheet, formulaType);

    let statBonus = 0;
    switch (formulaType) {
      case FormulaType.LIFE:
        // Konstitution ×5, plus a flat +2 Leben per character level that everyone gets.
        statBonus = this.calculateConstitution(sheet) * 5 + (sheet.level || 1) * HEALTH_PER_LEVEL;
        break;
      case FormulaType.ENERGY:
        statBonus = this.calculateDexterity(sheet) * 5;
        break;
      case FormulaType.MANA:
        statBonus = this.calculateIntelligence(sheet) * 5;
        break;
    }

    /*
     * The effectActive pipeline runs on the finished maximum, so `effectActive { healthMax += 20 }`
     * works like any other derived stat — and `healthMax *= 2` doubles the whole pool rather than
     * some subtotal.
     *
     * `applyEffectPipeline` rather than `derivedTotal`: the static skill/item/status modifiers for
     * this target are already in `effectBonus` above, and derivedTotal would add them a second time.
     */
    const target: StatusModifierTarget =
      formulaType === FormulaType.LIFE ? 'life'
        : formulaType === FormulaType.ENERGY ? 'energy'
          : 'mana';
    return this.applyEffectPipeline(sheet, target, base + bonus + effectBonus + statBonus);
  }

  private calculateResourceEffectBonus(sheet: CharacterSheet, formulaType: FormulaType): number {
    const statKey = formulaType === FormulaType.LIFE ? 'life'
      : formulaType === FormulaType.ENERGY ? 'energy'
      : 'mana';
    let total = 0;

    for (const skill of skillsInEffect(sheet)) {
      if (skill.statModifiers) {
        for (const mod of skill.statModifiers) {
          if (mod.stat === statKey) total += mod.amount * (skill.level || 1);
        }
      }
    }

    for (const item of (sheet.equipment || [])) {
      if (item?.statModifiers) {
        for (const mod of item.statModifiers) {
          if (mod.stat === statKey) total += mod.amount;
        }
      }
    }

    for (const active of (sheet.activeStatusEffects || [])) {
      const effect = this.resolveStatusEffect(active.statusEffectId, active.customEffect);
      if (effect?.statModifiers) {
        for (const mod of effect.statModifiers) {
          if (mod.stat === statKey) total += mod.amount * (active.stacks || 1);
        }
      }
    }

    return total;
  }
}
