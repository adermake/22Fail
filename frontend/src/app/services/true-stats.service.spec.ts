import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';

import { TrueStatsService } from './true-stats.service';
import { CharacterSheet, createEmptySheet } from '../model/character-sheet-model';
import { SkillBlock } from '../model/skill-block.model';
import { ItemBlock } from '../model/item-block.model';
import { StatusEffect } from '../model/status-effect.model';
import { FormulaType } from '../model/formula-type.enum';

/**
 * Wide-coverage tests for the stat calculator — the layer every number on the sheet, in the lobby
 * and in the damage calculator comes from. It exists because `effectActive { movespeed = 30 }`
 * silently ADDED 30 to the base instead of setting it: the pipeline ran on the modifier subtotal
 * rather than on the finished value.
 */

/** A sheet with predictable numbers: every base stat 10, no gain, level 1. */
function makeSheet(overrides: Partial<CharacterSheet> = {}): CharacterSheet {
  const sheet = createEmptySheet();
  for (const key of ['strength', 'dexterity', 'speed', 'intelligence', 'constitution', 'chill'] as const) {
    sheet[key].base = 10;
    sheet[key].gain = 0;
    sheet[key].bonus = 0;
    sheet[key].free = 0;
  }
  sheet.level = 1;
  return { ...sheet, ...overrides };
}

/** Attach a status effect whose script drives the effectActive pipeline. */
function withEffect(sheet: CharacterSheet, script: string, extra: Partial<StatusEffect> = {}): CharacterSheet {
  const effect: StatusEffect = {
    id: 'fx_' + Math.random().toString(36).slice(2),
    name: 'Testeffekt',
    description: '',
    script,
    ...extra,
  } as StatusEffect;
  sheet.activeStatusEffects = [
    ...(sheet.activeStatusEffects ?? []),
    { statusEffectId: effect.id, stacks: 1, customEffect: effect } as any,
  ];
  return sheet;
}

function skill(partial: Partial<SkillBlock>): SkillBlock {
  return {
    name: 'Test', class: 'Test', description: '', type: 'passive', enlightened: false, ...partial,
  } as SkillBlock;
}

function item(partial: Partial<ItemBlock>): ItemBlock {
  return { name: 'Testgegenstand', itemType: 'armor', ...partial } as ItemBlock;
}

describe('TrueStatsService', () => {
  let svc: TrueStatsService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    svc = TestBed.inject(TrueStatsService);
  });

  // ── Base stats ────────────────────────────────────────────────────────────

  describe('base stat formula', () => {
    it('is base + bonus + free + gain × level', () => {
      const sheet = makeSheet();
      sheet.strength.base = 12;
      sheet.strength.bonus = 2;
      sheet.strength.free = 1;
      sheet.strength.gain = 0.5;
      sheet.level = 4;
      expect(svc.calculateStrength(sheet)).toBe(17); // 12 + 2 + 1 + 0.5*4
    });

    it('adds skill stat modifiers, scaled by skill level', () => {
      const sheet = makeSheet();
      sheet.skills = [skill({ name: 'Kraft', statModifiers: [{ stat: 'strength', amount: 2 }], level: 3 })];
      expect(svc.calculateStrength(sheet)).toBe(16); // 10 + 2*3
    });

    it('adds equipped item stat modifiers', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({ statModifiers: [{ stat: 'strength', amount: 4 }] })];
      expect(svc.calculateStrength(sheet)).toBe(14);
    });

    it('dice modifier is the inverse of the stat modifier (lower is better)', () => {
      const sheet = makeSheet();
      sheet.strength.base = 22;
      expect(svc.calculateStatModifier(sheet, 'strength')).toBe(3);
      expect(svc.calculateStatDiceModifier(sheet, 'strength')).toBe(-3);
    });
  });

  // ── effectActive pipeline on BASE stats ───────────────────────────────────

  describe('effectActive pipeline — base stats', () => {
    it('"=" SETS the stat instead of adding to it', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { speed = 30 }');
      expect(svc.calculateSpeed(sheet)).toBe(30);
    });

    it('"+=" adds on top of the base', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { speed += 5 }');
      expect(svc.calculateSpeed(sheet)).toBe(15);
    });

    it('"-=" subtracts', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { speed -= 4 }');
      expect(svc.calculateSpeed(sheet)).toBe(6);
    });

    it('"*=" multiplies the whole value', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { speed *= 2 }');
      expect(svc.calculateSpeed(sheet)).toBe(20);
    });

    it('"/=" divides the whole value', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { speed /= 2 }');
      expect(svc.calculateSpeed(sheet)).toBe(5);
    });

    it('applies several effects in priority order, so a later "=" wins', () => {
      let sheet = makeSheet();
      sheet = withEffect(sheet, 'effectActive { speed += 5 }', { priority: 0 } as any);
      sheet = withEffect(sheet, 'effectActive { speed = 3 }', { priority: 10 } as any);
      expect(svc.calculateSpeed(sheet)).toBe(3);
    });

    it('a lower-priority "=" is still modified by a later "+="', () => {
      let sheet = makeSheet();
      sheet = withEffect(sheet, 'effectActive { speed = 20 }', { priority: 0 } as any);
      sheet = withEffect(sheet, 'effectActive { speed += 5 }', { priority: 10 } as any);
      expect(svc.calculateSpeed(sheet)).toBe(25);
    });

    it('removing the effect restores the original value (nothing is persisted)', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { speed = 30 }');
      expect(svc.calculateSpeed(sheet)).toBe(30);
      sheet.activeStatusEffects = [];
      expect(svc.calculateSpeed(sheet)).toBe(10);
    });
  });

  // ── effectActive pipeline on DERIVED stats (the reported bug) ─────────────

  describe('effectActive pipeline — derived stats', () => {
    it('movespeed "=" sets the final movement, it does not add to it', () => {
      const plain = makeSheet();
      const base = svc.calculateMovementSpeed(plain);
      expect(base).toBe(10); // floor(8 + 10/4)

      const sheet = withEffect(makeSheet(), 'effectActive { movespeed = 30 }');
      expect(svc.calculateMovementSpeed(sheet)).toBe(30);
    });

    it('movespeed "+=" adds to the final movement', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { movespeed += 4 }');
      expect(svc.calculateMovementSpeed(sheet)).toBe(14);
    });

    it('movespeed "*=" doubles the finished value, not an empty modifier subtotal', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { movespeed *= 2 }');
      expect(svc.calculateMovementSpeed(sheet)).toBe(20);
    });

    it('grundbonus "=" sets the final value', () => {
      const sheet = withEffect(makeSheet({ level: 16 }), 'effectActive { grundbonus = 7 }');
      expect(svc.calculateGrundbonus(sheet)).toBe(7);
    });

    it('reaktion "=" sets the final value', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { reaktion = 2 }');
      expect(svc.calculateReaktionswert(sheet)).toBe(2);
    });

    it('movement stays non-negative even when set below zero', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { movespeed = -5 }');
      expect(svc.calculateMovementSpeed(sheet)).toBe(0);
    });
  });

  // ── Load & speed chain (Tragkraft → Beladung → Malus → effektive Geschwindigkeit) ──

  describe('effectActive pipeline — load and speed chain', () => {
    /** Stärke 10 → Tragkraft 80; 70 kg in the pack is 87.5 % — the half-speed band. */
    const loaded = (): CharacterSheet =>
      makeSheet({ inventory: [{ name: 'Stein', weight: 70 } as ItemBlock] });

    it('starts from Stärke × 8', () => {
      expect(svc.getMaxCapacity(makeSheet())).toBe(80);
    });

    it('lets an effect raise and multiply Tragkraft', () => {
      expect(svc.getMaxCapacity(withEffect(makeSheet(), 'effectActive { maxCapacity += 20 }'))).toBe(100);
      expect(svc.getMaxCapacity(withEffect(makeSheet(), 'effectActive { maxCapacity *= 2 }'))).toBe(160);
    });

    it('takes a flat status-effect modifier on Tragkraft', () => {
      const sheet = withEffect(makeSheet(), '', {
        statModifiers: [{ stat: 'carryCapacity', amount: 10 }],
      });
      expect(svc.getMaxCapacity(sheet)).toBe(90);
    });

    it('carries a higher Tragkraft through to Beladung and speed', () => {
      expect(svc.calculateEffectiveSpeed(loaded())).toBe(5); // 87.5 % → half speed
      const sheet = withEffect(loaded(), 'effectActive { maxCapacity += 20 }');
      expect(svc.getEncumbrancePercentage(sheet)).toBe(70);
      expect(svc.calculateEffectiveSpeed(sheet)).toBe(10);
    });

    it('lets an effect lighten the carried weight', () => {
      const sheet = withEffect(loaded(), 'effectActive { totalWeight -= 30 }');
      expect(svc.getTotalWeight(sheet)).toBe(40);
      expect(svc.calculateEffectiveSpeed(sheet)).toBe(10);
    });

    it('lets an effect set the Beladung directly', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { encumbrancePercent = 100 }');
      expect(svc.calculateEffectiveSpeed(sheet)).toBe(0);
    });

    it('lets an effect set the effective speed', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { effectiveSpeed = 3 }');
      expect(svc.calculateEffectiveSpeed(sheet)).toBe(3);
    });

    it('lets an effect raise the maximum Fokus', () => {
      const base = svc.calculateFokusMax(makeSheet());
      expect(svc.calculateFokusMax(withEffect(makeSheet(), 'effectActive { fokusMax += 2 }'))).toBe(base + 2);
    });

    it('stacks two effects that both add — neither is lost', () => {
      let sheet = withEffect(makeSheet(), 'effectActive { speed += 2 }');
      sheet = withEffect(sheet, 'effectActive { speed += 2 }');
      expect(svc.calculateSpeed(sheet)).toBe(14);
      let cap = withEffect(makeSheet(), 'effectActive { maxCapacity += 10 }');
      cap = withEffect(cap, 'effectActive { maxCapacity += 10 }');
      expect(svc.getMaxCapacity(cap)).toBe(100);
    });

    it('reads pre-effect values inside the script, so a self-referencing buff cannot loop', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { maxCapacity = maxCapacity + encumbrancePercent + 5 }');
      expect(svc.getMaxCapacity(sheet)).toBe(85); // 80 + 0 % + 5, evaluated once
    });
  });

  // ── Derived stats without effects ─────────────────────────────────────────

  describe('derived stats', () => {
    it('grundbonus = floor(level/8) + floor(wille/8) + bonus', () => {
      const sheet = makeSheet({ level: 16 });
      sheet.chill.base = 16;
      sheet.grundbonusBonus = 1;
      expect(svc.calculateGrundbonus(sheet)).toBe(2 + 2 + 1);
    });

    it('reaktion = 5 − floor(wille/8) − floor(level/8) + bonus', () => {
      const sheet = makeSheet({ level: 8 });
      sheet.chill.base = 8;
      expect(svc.calculateReaktionswert(sheet)).toBe(5 - 1 - 1);
    });

    it('movement = floor(8 + effective speed / 4)', () => {
      const sheet = makeSheet();
      sheet.speed.base = 20;
      expect(svc.calculateMovementSpeed(sheet)).toBe(13);
    });

    it('status "bewegung" modifiers add flatly on top of movement', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { movespeed += 2 }');
      expect(svc.calculateMovementSpeed(sheet)).toBe(12);
    });
  });

  // ── Armour: stacking, stability, malus ────────────────────────────────────

  describe('armour', () => {
    it('sums the stability of ALL equipped pieces and divides by 5', () => {
      const sheet = makeSheet();
      sheet.equipment = [
        item({ name: 'Helm', stability: 10 }),
        item({ name: 'Brustplatte', stability: 12 }),
        item({ name: 'Stiefel', stability: 3 }),
      ];
      expect(svc.calculateTotalStability(sheet)).toBe(5); // floor(25/5)
    });

    it('stacks several pieces in the same slot', () => {
      const sheet = makeSheet();
      sheet.equipment = [
        item({ name: 'Kette', armorType: 'chestplate', stability: 10 }),
        item({ name: 'Platte', armorType: 'chestplate', stability: 15 }),
      ];
      expect(svc.calculateTotalStability(sheet)).toBe(5);
    });

    it('ignores lost items', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({ stability: 50, lost: true })];
      expect(svc.calculateTotalStability(sheet)).toBe(0);
    });

    it('never goes negative', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { stability = -3 }');
      expect(svc.calculateTotalStability(sheet)).toBe(0);
    });

    it('armour debuff is the summed debuff ÷ 5, +5 per broken piece', () => {
      const sheet = makeSheet();
      sheet.equipment = [
        item({ armorDebuff: 10 }),
        item({ armorDebuff: 5, broken: true, itemType: 'armor' }),
      ];
      expect(svc.calculateTotalArmorDebuff(sheet)).toBe(3 + 5);
    });

    it('negation reduces the malus but never adds speed', () => {
      const sheet = makeSheet();
      sheet.speed.base = 20;
      sheet.equipment = [item({ armorDebuff: 20 })]; // → 4 malus
      sheet.speedPenaltyNegation = 100;
      expect(svc.calculateEffectiveSpeed(sheet)).toBe(20);
    });
  });

  // ── Item- and effect-granted abilities ────────────────────────────────────

  describe('granted abilities', () => {
    it('surfaces skills embedded in EQUIPPED items', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({
        name: 'Flammenschwert',
        itemType: 'weapon',
        embeddedSkills: [skill({ name: 'Flammenstoß', type: 'active' })],
      })];
      const granted = svc.getItemSkillBlocks(sheet);
      expect(granted.length).toBe(1);
      expect(granted[0].name).toBe('Flammenstoß');
      expect(granted[0].isItemBased).toBe(true);
      expect(granted[0].derived).toBe(true);
    });

    it('surfaces spells embedded in equipped items and tags their origin', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({
        name: 'Zauberstab',
        embeddedSpells: [{ name: 'Funke', description: '', tags: [], binding: { type: 'item' } } as any],
      })];
      const spells = svc.getItemSpellBlocks(sheet);
      expect(spells.length).toBe(1);
      expect(spells[0].itemOrigin).toBe('Zauberstab');
    });

    it('drops item abilities again when the item is lost/unequipped', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({ embeddedSkills: [skill({ name: 'X' })], lost: true })];
      expect(svc.getItemSkillBlocks(sheet).length).toBe(0);
      sheet.equipment = [];
      expect(svc.getItemSkillBlocks(sheet).length).toBe(0);
    });

    it('grantSkill inside effectActive yields a derived skill', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { grantSkill("Feuerhauch", "Speit Feuer") { } }');
      const derived = svc.getDerivedSkillBlocks(sheet);
      expect(derived.length).toBe(1);
      expect(derived[0].name).toBe('Feuerhauch');
      expect(derived[0].derived).toBe(true);
    });
  });

  // ── Equipped item scripts ─────────────────────────────────────────────────

  describe('item scripts (effectActive while worn)', () => {
    const buffSword = (extra: Partial<ItemBlock> = {}) => item({
      name: 'Klinge der Stärke', itemType: 'weapon', armorType: 'weapon',
      script: 'effectActive { strength += 4 }', ...extra,
    });

    it('applies while the weapon sits in the weapon slot', () => {
      const sheet = makeSheet();
      sheet.equipment = [buffSword()];
      expect(svc.calculateStrength(sheet)).toBe(14);
    });

    it('does NOT apply while the weapon is stowed in Extra', () => {
      const sheet = makeSheet();
      sheet.equipment = [buffSword({ armorType: 'extra' })];
      expect(svc.calculateStrength(sheet)).toBe(10);
    });

    it('does NOT apply when the item is lost', () => {
      const sheet = makeSheet();
      sheet.equipment = [buffSword({ lost: true })];
      expect(svc.calculateStrength(sheet)).toBe(10);
    });

    it('applies for armour worn in an armour slot', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({
        name: 'Panzer', itemType: 'armor', armorType: 'chestplate',
        script: 'effectActive { constitution += 3 }',
      })];
      expect(svc.calculateConstitution(sheet)).toBe(13);
    });

    it('applies for a "Sonstiges" item in the Extra slot', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({
        name: 'Talisman', itemType: 'other', armorType: 'extra',
        script: 'effectActive { speed += 2 }',
      })];
      expect(svc.calculateSpeed(sheet)).toBe(12);
    });

    it('stops applying the moment the item is unequipped', () => {
      const sheet = makeSheet();
      sheet.equipment = [buffSword()];
      expect(svc.calculateStrength(sheet)).toBe(14);
      sheet.equipment = [];
      expect(svc.calculateStrength(sheet)).toBe(10);
    });

    it('can set a derived stat from an item, like any other effect', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({
        name: 'Stiefel der Eile', itemType: 'armor', armorType: 'boots',
        script: 'effectActive { movespeed = 30 }',
      })];
      expect(svc.calculateMovementSpeed(sheet)).toBe(30);
    });

    it('reads the running item durability and counter bars', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({
        name: 'Ladungsstab', itemType: 'other', armorType: 'extra',
        durability: 7, maxDurability: 10,
        counters: [{ id: 'c1', name: 'Ladungen', min: 0, max: 5, current: 3, color: '#fff' }],
        script: 'effectActive { intelligence += counter("Ladungen") strength += durability }',
      })];
      expect(svc.calculateIntelligence(sheet)).toBe(13);
      expect(svc.calculateStrength(sheet)).toBe(17);
    });

    it('grants a skill from an equipped item', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({
        name: 'Flammenklinge', itemType: 'weapon', armorType: 'weapon',
        script: 'effectActive { grantSkill("Flammenstoß", "Speit Feuer") { } }',
      })];
      const derived = svc.getDerivedSkillBlocks(sheet);
      expect(derived.map(d => d.name)).toEqual(['Flammenstoß']);
    });
  });

  // ── Script-declared dice bonuses ──────────────────────────────────────────

  describe('diceBonus() in effectActive', () => {
    it('is collected from a worn item and tagged with the item name', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({
        name: 'Kletterhaken', itemType: 'other', armorType: 'extra',
        script: 'effectActive { diceBonus("Klettern", -3) }',
      })];
      const bonuses = svc.getDerivedDiceBonuses(sheet);
      expect(bonuses.length).toBe(1);
      expect(bonuses[0]).toEqual({ name: 'Klettern', value: -3, source: 'Kletterhaken' });
    });

    it('is collected from an active status effect', () => {
      const sheet = withEffect(makeSheet(), 'effectActive { diceBonus("Athletik", 2) }');
      expect(svc.getDerivedDiceBonuses(sheet).map(b => b.value)).toEqual([2]);
    });

    it('is collected from a passive skill', () => {
      const sheet = makeSheet();
      sheet.skills = [skill({ name: 'Trittsicher', type: 'passive', script: 'effectActive { diceBonus("Balance", -1) }' })];
      expect(svc.getDerivedDiceBonuses(sheet)[0].source).toBe('Trittsicher');
    });

    it('disappears with its source', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({
        name: 'Haken', itemType: 'other', armorType: 'extra',
        script: 'effectActive { diceBonus("Klettern", -3) }',
      })];
      expect(svc.getDerivedDiceBonuses(sheet).length).toBe(1);
      sheet.equipment = [];
      expect(svc.getDerivedDiceBonuses(sheet).length).toBe(0);
    });

    it('collects several bonuses from one script', () => {
      const sheet = withEffect(makeSheet(),
        'effectActive { diceBonus("Athletik", -2) diceBonus("Heimlichkeit", 3) }');
      expect(svc.getDerivedDiceBonuses(sheet).map(b => b.name)).toEqual(['Athletik', 'Heimlichkeit']);
    });
  });

  // ── Talents ───────────────────────────────────────────────────────────────

  describe('talents', () => {
    it('sums status effect talent modifiers with stacks', () => {
      const sheet = makeSheet();
      const effect = {
        id: 'fx_talent', name: 'Fokussiert', description: '',
        talentModifiers: [{ talentId: 'athletik', amount: 2 }],
      } as unknown as StatusEffect;
      sheet.activeStatusEffects = [
        { statusEffectId: effect.id, stacks: 3, customEffect: effect } as any,
      ];
      expect(svc.getStatusTalentBonus(sheet, 'athletik')).toBe(6);
    });

    it('reports the contributing sources for the tooltip', () => {
      const sheet = makeSheet();
      const effect = {
        id: 'fx_t', name: 'Gesegnet', description: '',
        talentModifiers: [{ talentId: 'athletik', amount: 1 }],
      } as unknown as StatusEffect;
      sheet.activeStatusEffects = [{ statusEffectId: effect.id, stacks: 2, customEffect: effect } as any];
      const sources = svc.getStatusTalentBonusSources(sheet, 'athletik');
      expect(sources).toEqual([{ name: 'Gesegnet', amount: 2 }]);
    });
  });

  // ── Resources ─────────────────────────────────────────────────────────────

  describe('resource maxima', () => {
    it('life = base + Konstitution×5 + 2 per level', () => {
      const sheet = makeSheet({ level: 5 });
      sheet.constitution.base = 10;
      sheet.statuses[0].statusBase = 80;
      sheet.statuses[0].statusBonus = 0;
      // 80 + 10*5 + 5*2
      expect(svc.calculateResourceMax(sheet, FormulaType.LIFE)).toBe(140);
    });

    it('the flat +2 per level scales with the level', () => {
      const low = makeSheet({ level: 1 });
      const high = makeSheet({ level: 11 });
      const diff = svc.calculateResourceMax(high, FormulaType.LIFE)
        - svc.calculateResourceMax(low, FormulaType.LIFE);
      expect(diff).toBe(20);
    });

    it('energy and mana do NOT get the flat health bonus', () => {
      const sheet = makeSheet({ level: 10 });
      sheet.dexterity.base = 10;
      sheet.statuses[1].statusBase = 50;
      expect(svc.calculateResourceMax(sheet, FormulaType.ENERGY)).toBe(50 + 50);
    });
  });

  // ── Free stat points ──────────────────────────────────────────────────────

  describe('free stat points', () => {
    it('grants one every three levels', () => {
      expect(svc.calculateTotalFreeStatPoints(makeSheet({ level: 9 }))).toBe(3);
    });

    it('grants one every two levels with Naturtalent', () => {
      const sheet = makeSheet({ level: 10 });
      sheet.skills = [skill({ name: 'Naturtalent' })];
      expect(svc.calculateTotalFreeStatPoints(sheet)).toBe(5);
    });

    it('counts spent points across all six stats', () => {
      const sheet = makeSheet();
      sheet.strength.free = 2;
      sheet.chill.free = 1;
      expect(svc.calculateSpentFreeStatPoints(sheet)).toBe(3);
    });
  });

  // ── Schmiedemerkmale as scripts ───────────────────────────────────────────

  /** An equipped weapon carrying forged traits. */
  function forged(partial: Partial<ItemBlock>, traits: { name: string; level: number; script?: string }[]): ItemBlock {
    return item({
      id: 'it_' + Math.random().toString(36).slice(2),
      itemType: 'weapon',
      armorType: 'weapon',
      efficiency: 10,
      ...partial,
      forgingData: {
        createdAt: 0, itemType: 'weapon', appliedTraits: traits, totalSP: 0, spentSP: 0,
      },
    });
  }

  describe('forged trait scripts', () => {
    it('leaves an item without trait scripts at its forged value', () => {
      const sheet = makeSheet();
      const weapon = forged({}, [{ name: 'Parry', level: 2 }]);
      sheet.equipment = [weapon];
      expect(svc.resolveEfficiency(sheet, weapon)).toBe(10);
    });

    it('applies a trait script to the item it is forged into', () => {
      const sheet = makeSheet();
      const weapon = forged({}, [
        { name: 'Schärfe', level: 1, script: 'effectActive { item.effectivity += 5 }' },
      ]);
      sheet.equipment = [weapon];
      expect(svc.resolveEfficiency(sheet, weapon)).toBe(15);
    });

    it('scales with the trait level via merkmalLevel', () => {
      const sheet = makeSheet();
      const weapon = forged({}, [
        { name: 'Schärfe', level: 3, script: 'effectActive { item.effectivity += 2 * merkmalLevel }' },
      ]);
      sheet.equipment = [weapon];
      expect(svc.resolveEfficiency(sheet, weapon)).toBe(16); // 10 + 2*3
    });

    it('keeps two traits on one item at their own levels', () => {
      // The isolation requirement: Parry 2 next to Schärfe 1 must not see the same level.
      const sheet = makeSheet();
      const weapon = forged({}, [
        { name: 'Parry',   level: 2, script: 'effectActive { item.effectivity += merkmalLevel }' },
        { name: 'Schärfe', level: 1, script: 'effectActive { item.effectivity += merkmalLevel }' },
      ]);
      sheet.equipment = [weapon];
      expect(svc.resolveEfficiency(sheet, weapon)).toBe(13); // 10 + 2 + 1
    });

    it('does not leak one item\'s trait onto another item', () => {
      const sheet = makeSheet();
      const buffed = forged({ name: 'Zornklinge' }, [
        { name: 'Schärfe', level: 1, script: 'effectActive { item.effectivity += 5 }' },
      ]);
      const plain = forged({ name: 'Stockdegen' }, []);
      sheet.equipment = [buffed, plain];
      expect(svc.resolveEfficiency(sheet, buffed)).toBe(15);
      expect(svc.resolveEfficiency(sheet, plain)).toBe(10);
    });

    it('re-derives when a condition\'s input changes', () => {
      // The cache-key test: without health in the fingerprint the bonus would survive healing.
      const sheet = makeSheet();
      const weapon = forged({}, [{
        name: 'Blutdurst', level: 1,
        script: 'effectActive { if (health < healthMax / 2) { item.effectivity += 5 } }',
      }]);
      sheet.equipment = [weapon];

      const life = sheet.statuses?.find(s => s.formulaType === FormulaType.LIFE);
      const max = svc.calculateResourceMax(sheet, FormulaType.LIFE);

      life!.statusCurrent = 1;
      expect(svc.resolveEfficiency(sheet, weapon)).toBe(15);

      life!.statusCurrent = max;
      expect(svc.resolveEfficiency(sheet, weapon)).toBe(10);
    });

    it('extends a weapon\'s reach', () => {
      const sheet = makeSheet();
      const weapon = forged({ meleeRange: 1, rangedRange: 0 }, [{
        name: 'Langschaft', level: 2,
        script: 'effectActive { item.meleeRange += 0.5 * merkmalLevel }',
      }]);
      sheet.equipment = [weapon];
      expect(svc.resolveItemStat(sheet, weapon, 'meleeRange')).toBe(2); // 1 + 0.5*2
    });

    it('lets a script raise a resource maximum', () => {
      // healthMax is a boundary, not a pool: loseResource() moves the current value, this moves
      // the cap. Before, no script could reach it at all.
      const plain = svc.calculateResourceMax(makeSheet(), FormulaType.LIFE);
      const buffed = withEffect(makeSheet(), 'effectActive { healthMax += 20 }');
      expect(svc.calculateResourceMax(buffed, FormulaType.LIFE)).toBe(plain + 20);
    });

    it('runs the pipeline on the finished maximum, not a subtotal', () => {
      const plain = svc.calculateResourceMax(makeSheet(), FormulaType.MANA);
      const doubled = withEffect(makeSheet(), 'effectActive { manaMax *= 2 }');
      expect(svc.calculateResourceMax(doubled, FormulaType.MANA)).toBe(plain * 2);
    });

    it('changes a categorical property', () => {
      const sheet = makeSheet();
      const weapon = forged({ reloadAction: 'ACTION' }, [{
        name: 'Schnellspanner', level: 1,
        script: 'effectActive { item.reloadAction = "FREE" }',
      }]);
      sheet.equipment = [weapon];
      expect(svc.resolveItemChoice(sheet, weapon, 'reloadAction', 'ACTION')).toBe('FREE');
    });

    it('lets the last Merkmal win a conflicting choice', () => {
      const sheet = makeSheet();
      const weapon = forged({ handed: 'ONE' }, [
        { name: 'Wuchtgriff', level: 1, script: 'effectActive { item.handed = "TWO" }' },
        { name: 'Balance',    level: 1, script: 'effectActive { item.handed = "ONE" }' },
      ]);
      sheet.equipment = [weapon];
      expect(svc.resolveItemChoice(sheet, weapon, 'handed', 'ONE')).toBe('ONE');
    });

    it('falls back to the forged value when nothing sets it', () => {
      const sheet = makeSheet();
      const weapon = forged({ reloadAction: 'BONUS' }, [
        { name: 'Schärfe', level: 1, script: 'effectActive { item.effectivity += 1 }' },
      ]);
      sheet.equipment = [weapon];
      expect(svc.resolveItemChoice(sheet, weapon, 'reloadAction', 'BONUS')).toBe('BONUS');
    });

    it('attributes each modifier to the Merkmal that produced it', () => {
      const sheet = makeSheet();
      const weapon = forged({}, [
        { name: 'Schärfe', level: 1, script: 'effectActive { item.effectivity += 5 }' },
        { name: 'Bleifuß', level: 1, script: 'effectActive { item.weight += 2 }' },
      ]);
      sheet.equipment = [weapon];
      expect(svc.getItemModifierBreakdown(sheet, weapon)).toEqual([
        { target: 'effectivity', op: 'add', amount: 5, source: 'Schärfe' },
        { target: 'weight', op: 'add', amount: 2, source: 'Bleifuß' },
      ]);
    });

    it('reports nothing while a condition is false', () => {
      const sheet = makeSheet();
      const weapon = forged({}, [{
        name: 'Blutdurst', level: 1,
        script: 'effectActive { if (health < 1) { item.effectivity += 5 } }',
      }]);
      sheet.equipment = [weapon];
      expect(svc.getItemModifierBreakdown(sheet, weapon)).toEqual([]);
    });

    it('feeds a changed item stability into the character total', () => {
      const sheet = makeSheet();
      const armour = item({
        id: 'arm_1', itemType: 'armor', armorType: 'chestplate', stability: 10,
        forgingData: {
          createdAt: 0, itemType: 'armor', totalSP: 0, spentSP: 0,
          appliedTraits: [
            { name: 'Härtung', level: 1, script: 'effectActive { item.stability += 10 }' },
          ],
        },
      });
      sheet.equipment = [armour];
      // Defence is the summed stability ÷ 5, so 20 rather than 10 lands as 4.
      expect(svc.calculateTotalStability(sheet)).toBe(4);
    });
  });

  // ── Konstrukte ────────────────────────────────────────────────────────────
  // A Konstrukt is an item with parts bolted inside it. The parts have to reach every calculation
  // the sheet runs, and the whole machine has to switch off when its Komplexität outruns Fokus.

  /** A Konstrukt part. `sockets` is what makes it a machine rather than a component. */
  function konstrukt(name: string, partial: Partial<ItemBlock> = {}): ItemBlock {
    return item({
      id: `k_${name}`, name, itemType: 'construct', armorType: 'extra',
      lost: false, broken: false, weight: 0, ...partial,
    });
  }

  /** Kernkörper ─┬─ Arm ── Säge / └─ Schild. Komplexität 4, as in the design sketch. */
  function machine(over: {
    core?: Partial<ItemBlock>; arm?: Partial<ItemBlock>;
    saw?: Partial<ItemBlock>; shield?: Partial<ItemBlock>;
  } = {}): ItemBlock {
    return konstrukt('Kernkörper', {
      ...over.core,
      sockets: [
        { id: 'c1', child: konstrukt('Arm', {
          ...over.arm,
          sockets: [{ id: 'a1', child: konstrukt('Säge', over.saw) }],
        }) },
        { id: 'c2', child: konstrukt('Schild', over.shield) },
      ],
    });
  }

  describe('Konstrukte: Fokus-Budget', () => {
    it('charges Komplexität against Fokus and reports what is bound', () => {
      const sheet = makeSheet();
      sheet.equipment = [machine()];
      expect(svc.calculateFokusMax(sheet)).toBe(10); // ⌊10/2⌋ + 5
      expect(svc.calculateFokusUsed(sheet)).toBe(4);
    });

    it('counts sustained spells alongside Konstrukte', () => {
      const sheet = makeSheet();
      sheet.spells = [{ id: 'sp1', name: 'Schild', perTurnFokus: 3 } as any];
      sheet.castingSpells = [{ spellId: 'sp1', spellName: 'Schild' } as any];
      sheet.equipment = [machine()];
      expect(svc.calculateFokusUsed(sheet)).toBe(7);
    });

    it('charges Fokus for a spell sustained off a Medium, not just a Zauberbuch entry', () => {
      // The spell is on a carried scroll and NOT in sheet.spells — resolving only against the
      // Zauberbuch used to bind 0 Fokus, silently freeing the budget a running spell was paying for.
      const sheet = makeSheet();
      sheet.inventory = [{
        name: 'Schriftrolle', lost: false, broken: false, durability: 20, maxDurability: 20,
        embeddedSpells: [{ id: 'sp9', name: 'Fremdschild', perTurnFokus: 3, binding: { type: 'item' } }],
      } as any];
      sheet.castingSpells = [{ spellId: 'sp9', spellName: 'Fremdschild' } as any];
      expect(svc.sustainedFokus(sheet)).toBe(3);
    });

    it('keeps charging Fokus after the Medium shatters mid-fight', () => {
      const sheet = makeSheet();
      sheet.inventory = [{
        name: 'Schriftrolle', lost: false, broken: false, durability: 0, maxDurability: 20,
        embeddedSpells: [{ id: 'sp9', name: 'Fremdschild', perTurnFokus: 3, binding: { type: 'item', broken: true } }],
      } as any];
      sheet.castingSpells = [{ spellId: 'sp9', spellName: 'Fremdschild' } as any];
      expect(svc.sustainedFokus(sheet)).toBe(3);
    });

    it('runs a machine that fits the budget', () => {
      const sheet = makeSheet();
      const m = machine({ core: { stability: 50 } });
      sheet.equipment = [m];
      expect(svc.isConstructActive(sheet, m)).toBe(true);
      expect(svc.calculateTotalStability(sheet)).toBe(10);
    });

    it('makes a machine inert when Komplexität outruns Fokus — carried, but granting nothing', () => {
      const sheet = makeSheet();
      sheet.intelligence.base = 0; // Fokus max 5
      const m = machine({ core: { stability: 50, weight: 12 } });
      // Six sockets deep enough to cost 6 > 5.
      m.sockets!.push({ id: 'c3', child: konstrukt('Bein') }, { id: 'c4', child: konstrukt('Bein2') });
      sheet.equipment = [m];

      expect(svc.calculateFokusUsed(sheet)).toBe(6);
      expect(svc.isConstructActive(sheet, m)).toBe(false);
      expect(svc.calculateTotalStability(sheet)).toBe(0);
      // …but it is still strapped to the character and still weighs what it weighs.
      expect(svc.getTotalWeight(sheet)).toBe(12);
    });

    it('keeps an inert machine inert — its cost does not vanish and free it up again', () => {
      const sheet = makeSheet();
      sheet.intelligence.base = 0;
      const m = machine();
      m.sockets!.push({ id: 'c3', child: konstrukt('Bein') }, { id: 'c4', child: konstrukt('Bein2') });
      sheet.equipment = [m];
      // Read it repeatedly: an inert machine that stopped costing Fokus would flicker back on.
      expect([1, 2, 3].map(() => svc.isConstructActive(sheet, m))).toEqual([false, false, false]);
      expect(svc.calculateFokusUsed(sheet)).toBe(6);
    });

    it('serves Konstrukte in equipment order — first come, first served', () => {
      const sheet = makeSheet();
      sheet.intelligence.base = 0; // Fokus max 5
      const first = machine({ core: { stability: 50 } });        // costs 4
      const second = konstrukt('Zweitwaffe', {
        stability: 30, sockets: [{ id: 'z1', child: konstrukt('Klinge') }, { id: 'z2', child: konstrukt('Klinge2') }],
      });                                                        // costs 2, does not fit alongside
      sheet.equipment = [first, second];

      expect(svc.isConstructActive(sheet, first)).toBe(true);
      expect(svc.isConstructActive(sheet, second)).toBe(false);
      expect(svc.calculateTotalStability(sheet)).toBe(10); // only the first machine's 50 ÷ 5
    });

    it('always runs an unassembled Konstrukt — carrying one costs nothing', () => {
      const sheet = makeSheet();
      sheet.intelligence.base = 0;
      const bare = konstrukt('Kernkörper', { stability: 25, sockets: [{ id: 'c1' }] });
      sheet.equipment = [bare];
      expect(svc.calculateFokusUsed(sheet)).toBe(0);
      expect(svc.isConstructActive(sheet, bare)).toBe(true);
      expect(svc.calculateTotalStability(sheet)).toBe(5);
    });

    it('lets ordinary gear raise Fokus — the modifier used to be ignored entirely', () => {
      const sheet = makeSheet();
      sheet.equipment = [item({ armorType: 'extra', statModifiers: [{ stat: 'focus', amount: 4 }] })];
      expect(svc.calculateFokusMax(sheet)).toBe(14);
    });

    it('refuses to let a Konstrukt raise the budget it is charged against', () => {
      const sheet = makeSheet();
      const m = machine({ core: { statModifiers: [{ stat: 'focus', amount: 4 }] } });
      sheet.equipment = [m];
      // The amulet above works; a machine granting the same Fokus must not, or it would buy the
      // room it is spending and bootstrap itself into being affordable.
      expect(svc.calculateFokusMax(sheet)).toBe(10);
    });

    it('resolves the budget without recursing, even when a part buffs Intelligenz', () => {
      const sheet = makeSheet();
      const m = machine({ arm: { statModifiers: [{ stat: 'intelligence', amount: 6 }] } });
      sheet.equipment = [m];
      expect(() => svc.calculateFokusMax(sheet)).not.toThrow();
      expect(svc.calculateFokusMax(sheet)).toBe(10);  // Konstrukt INT is invisible to the budget…
      expect(svc.calculateIntelligence(sheet)).toBe(16); // …but not to the character.
    });
  });

  describe('Konstrukte: was die Teile beitragen', () => {
    it('sums the stability of every working part', () => {
      const sheet = makeSheet();
      sheet.equipment = [machine({
        core: { stability: 50 }, arm: { stability: 20 }, saw: { stability: 5 }, shield: { stability: 25 },
      })];
      expect(svc.calculateTotalStability(sheet)).toBe(20); // 100 ÷ 5
    });

    it('drops a broken part and everything under it, keeping the rest working', () => {
      const sheet = makeSheet();
      sheet.equipment = [machine({
        core: { stability: 50 }, arm: { stability: 20, broken: true },
        saw: { stability: 5 }, shield: { stability: 25 },
      })];
      expect(svc.calculateTotalStability(sheet)).toBe(15); // 75 ÷ 5
    });

    it('surfaces a part\'s Fähigkeiten and Zauber on the sheet', () => {
      const sheet = makeSheet();
      sheet.equipment = [machine({
        saw: { embeddedSkills: [skill({ name: 'Sägen', type: 'active' })] },
        shield: { embeddedSpells: [{ name: 'Barriere', description: '', tags: [] } as any] },
      })];
      expect(svc.getItemSkillBlocks(sheet).map(s => s.name)).toEqual(['Sägen']);
      expect(svc.getItemSpellBlocks(sheet).map(s => s.name)).toEqual(['Barriere']);
    });

    it('takes a part\'s stat modifiers into the character stats', () => {
      const sheet = makeSheet();
      sheet.equipment = [machine({ arm: { statModifiers: [{ stat: 'strength', amount: 5 }] } })];
      expect(svc.calculateStrength(sheet)).toBe(15);
    });

    it('presents every cutting part as its own weapon', () => {
      const sheet = makeSheet();
      sheet.equipment = [machine({ saw: { efficiency: 12 }, shield: { efficiency: 4 } })];
      expect(svc.getConstructWeapons(sheet).map(w => [w.label, w.effectivity])).toEqual([
        ['Kernkörper / Arm / Säge', 12],
        ['Kernkörper / Schild', 4],
      ]);
    });

    it('lists a plain weapon and a Konstrukt worn on the arms as attack options', () => {
      const sheet = makeSheet();
      const bow = konstrukt('Armbrust', { efficiency: 9 });
      const guard = konstrukt('Armschiene', {
        armorType: 'armschienen', constructMaterialKind: 'armor', stability: 15,
        sockets: [{ id: 'g1', child: bow }],
      });
      const sword = item({ name: 'Schwert', itemType: 'weapon', armorType: 'weapon', efficiency: 6 });
      sheet.equipment = [sword, guard];
      expect(svc.getWieldedWeapons(sheet).map(w => [w.label, w.effectivity])).toEqual([
        ['Schwert', 6],
        ['Armschiene / Armbrust', 9],
      ]);
      expect(svc.calculateTotalStability(sheet)).toBe(3); // the guard still protects
    });

    it('sums weight over every part, broken ones included', () => {
      const sheet = makeSheet();
      sheet.equipment = [machine({
        core: { weight: 10 }, arm: { weight: 4 }, saw: { weight: 2, broken: true }, shield: { weight: 3 },
      })];
      expect(svc.getTotalWeight(sheet)).toBe(19);
    });

    it('charges the broken-armour malus for a seized-up part', () => {
      const sheet = makeSheet();
      sheet.equipment = [machine({ arm: { broken: true } })];
      expect(svc.calculateTotalArmorDebuff(sheet)).toBe(5);
    });
  });

  describe('Konstrukte: Skripte und Merkmale der Teile', () => {
    /** A part carrying one Schmiedemerkmal script. */
    function merkmalPart(name: string, traitName: string, script: string, extra: Partial<ItemBlock> = {}) {
      return konstrukt(name, {
        ...extra,
        forgingData: {
          createdAt: 0, itemType: 'weapon', totalSP: 0, spentSP: 0,
          appliedTraits: [{ name: traitName, level: 2, script }],
        },
      });
    }

    it('runs a nested part\'s Merkmal and lands it on THAT part', () => {
      const sheet = makeSheet();
      const saw = merkmalPart('Säge', 'Schärfe', 'effectActive { item.effectivity += 3 * merkmalLevel }',
        { efficiency: 4 });
      const m = konstrukt('Kernkörper', {
        sockets: [{ id: 'c1', child: konstrukt('Arm', { sockets: [{ id: 'a1', child: saw }] }) }],
      });
      sheet.equipment = [m];
      // 4 forged + 3 × level 2 — and only on the Säge, not on the Arm it hangs from.
      expect(svc.resolveEfficiency(sheet, saw)).toBe(10);
      expect(svc.getConstructWeapons(sheet).map(w => [w.label, w.effectivity]))
        .toEqual([['Kernkörper / Arm / Säge', 10]]);
    });

    it('lets a Merkmal arm an armor-kind part — one kind per node is a forging rule, not a cap', () => {
      const sheet = makeSheet();
      const arm = merkmalPart('Arm', 'Klingenhand', 'effectActive { item.effectivity += 8 }',
        { constructMaterialKind: 'armor', stability: 10 });
      sheet.equipment = [konstrukt('Kernkörper', { sockets: [{ id: 'c1', child: arm }] })];
      expect(svc.getConstructWeapons(sheet).map(w => [w.label, w.effectivity]))
        .toEqual([['Kernkörper / Arm', 8]]);
    });

    it('lets a part\'s script buff the wearer', () => {
      const sheet = makeSheet();
      sheet.equipment = [konstrukt('Kernkörper', {
        sockets: [{ id: 'c1', child: konstrukt('Arm', {
          script: 'effectActive { strength += 6 }',
        }) }],
      })];
      expect(svc.calculateStrength(sheet)).toBe(16);
    });

    it('runs nothing at all inside an inert machine', () => {
      const sheet = makeSheet();
      sheet.intelligence.base = 0; // Fokus max 5
      const m = konstrukt('Kernkörper', {
        sockets: [
          { id: 'c1', child: konstrukt('A', { script: 'effectActive { strength += 6 }',
            sockets: [{ id: 'a1', child: konstrukt('A2') }] }) },
          { id: 'c2', child: konstrukt('B', { sockets: [{ id: 'b1', child: konstrukt('B2') }] }) },
          { id: 'c3', child: konstrukt('C') },
        ],
      });
      sheet.equipment = [m];
      expect(svc.calculateFokusUsed(sheet)).toBe(7); // 1+2 + 1+2 + 1
      expect(svc.isConstructActive(sheet, m)).toBe(false);
      expect(svc.calculateStrength(sheet)).toBe(10);
    });

    it('re-derives when a part changes — the cache key reaches into the tree', () => {
      const sheet = makeSheet();
      const arm = konstrukt('Arm', { script: 'effectActive { strength += 6 }' });
      const m = konstrukt('Kernkörper', { sockets: [{ id: 'c1', child: arm }] });
      sheet.equipment = [m];
      expect(svc.calculateStrength(sheet)).toBe(16);

      // Breaking a part deep in the machine must invalidate the memo, not leave the old buff up.
      arm.broken = true;
      expect(svc.calculateStrength(sheet)).toBe(10);

      arm.broken = false;
      arm.script = 'effectActive { strength += 2 }';
      expect(svc.calculateStrength(sheet)).toBe(12);
    });

    it('keeps two same-named parts apart, as long as they carry ids', () => {
      const sheet = makeSheet();
      const left = merkmalPart('Arm', 'Schärfe', 'effectActive { item.effectivity += 1 * merkmalLevel }',
        { id: 'k_links', efficiency: 5 });
      const right = konstrukt('Arm', { id: 'k_rechts', efficiency: 5 });
      sheet.equipment = [konstrukt('Kernkörper', {
        sockets: [{ id: 'c1', child: left }, { id: 'c2', child: right }],
      })];
      expect(svc.resolveEfficiency(sheet, left)).toBe(7);
      expect(svc.resolveEfficiency(sheet, right)).toBe(5);
    });
  });
});
