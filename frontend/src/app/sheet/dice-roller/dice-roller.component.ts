import { Component, Input, Output, EventEmitter, OnInit, OnDestroy, signal, computed, inject } from '@angular/core';
import { scaledVolume } from '../../shared/sound/sound-settings';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { CharacterSheet } from '../../model/character-sheet-model';
import { SKILL_DEFINITIONS } from '../../data/skill-definitions';
import { skillsInEffect } from '../../utils/skill-active.util';
import { TrueStatsService } from '../../services/true-stats.service';
import { TALENT_DEFINITIONS, TalentStatKey, talentStatLabel } from '../../data/talent-definitions';
import { computeSkillTalentBonuses } from '../../utils/skill-talent-bonus.utils';
import { WorldSocketService, DiceRollEvent } from '../../services/world-socket.service';
import { LibraryStoreService } from '../../services/library-store.service';
import { StatusEffect } from '../../model/status-effect.model';
import { Subscription } from 'rxjs';
import { ROLL_MODES, RollMode, chooseRollSet, rollModeLabel, rollSetCount } from '../../utils/dice-roll-mode.util';

export interface DiceRoll {
  id: string;
  characterName: string;
  diceType: number;
  diceCount: number;
  bonuses: DiceBonus[];
  result: number;
  rolls: number[];
  timestamp: Date;
  isSecret?: boolean;
  /** Vorteil/Nachteil: two or three full roll sets; see `chooseRollSet`. */
  advantage?: boolean;
  rollMode?: RollMode;
  advantageRolls?: number[][];
  advantageTotals?: number[];
  chosenAdvantageIndex?: number;
}

export interface DiceBonus {
  name: string;
  value: number;
  source: string; // 'skill', 'stat', 'manual'
  context?: string; // e.g., "auf Zauber mit voller Mana"
}

export interface DiceConfig {
  id: string;
  name: string;
  diceType: number;
  diceCount: number;
  bonusNames: string[];
  manualBonus: number;
}

export interface RollHistory {
  rolls: DiceRoll[];
}

/** Baseline level for dice sounds; scaled by the user's master SFX volume. */
const DICE_BASE_LEVEL = 0.3;

@Component({
  selector: 'app-dice-roller',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './dice-roller.component.html',
  styleUrls: ['./dice-roller.component.css']
})
export class DiceRollerComponent implements OnInit, OnDestroy {
  @Input({ required: true }) sheet!: CharacterSheet;
  @Output() close = new EventEmitter<void>();

  private worldSocket = inject(WorldSocketService);
  private libraryStore = inject(LibraryStoreService);
  private trueStats = inject(TrueStatsService);
  private diceRollSub?: Subscription;

  // Dice rolling state
  selectedDiceType = signal<number>(20);
  diceCount = signal<number>(1);
  selectedBonuses = signal<Set<string>>(new Set());
  manualBonus = signal<number>(0);
  isSecretRoll = signal<boolean>(false); // Secret roll - only GM sees
  rollMode = signal<RollMode>('normal');
  readonly rollModes = ROLL_MODES;
  readonly rollModeLabel = rollModeLabel;
  
  // Animation state
  isRolling = signal<boolean>(false);
  isAnimating = signal<boolean>(false);
  lastRoll = signal<DiceRoll | null>(null);
  
  // Received rolls from other players
  receivedRolls = signal<DiceRollEvent[]>([]);
  
  // Roll history (last 10 unique roll configurations)
  rollHistory = signal<RollHistory>({ rolls: [] });
  
  // Saved configurations
  savedConfigs = signal<DiceConfig[]>([]);
  showSavedList = signal<boolean>(true);
  showHistoryList = signal<boolean>(true);
  newConfigName = '';
  
  // Skill filter for searching
  skillFilter = signal<string>('');
  
  // Expose Math for template
  Math = Math;
  
  // Audio for dice roll
  private rollSound: HTMLAudioElement | null = null;

  // Available options
  diceTypes = [4, 6, 8, 10, 12, 20, 100];

  // Computed dice formula string (e.g., "2d20+5")
  diceFormula = computed(() => {
    const count = this.diceCount();
    const type = this.selectedDiceType();
    const bonus = this.totalBonus();
    let formula = `${count}d${type}`;
    if (bonus !== 0) {
      formula += bonus > 0 ? `+${bonus}` : `${bonus}`;
    }
    return formula;
  });

  // Computed values
  availableDiceBonuses = computed(() => {
    if (!this.sheet) return [];
    
    const bonuses: DiceBonus[] = [];
    
    // Get all dice_bonus skills that the character has
    // Only skills that count right now (class still held, not switched off).
    const characterSkills = skillsInEffect(this.sheet);
    
    characterSkills.forEach(skill => {
      // Check if this skill is a dice_bonus type (either from the skill itself or the definition)
      const isDiceBonus = skill.type === 'dice_bonus';
      
      if (isDiceBonus) {
        // Match by skill name to get description for parsing bonus value
        const definition = SKILL_DEFINITIONS.find(s => s.name === skill.name);
        const description = definition?.description || skill.description || '';
        
        // Extract bonus value from description – supports both "+N" (bad) and "-N" (good) modifiers
        const match = description.match(/([+-]\d+)/);
        if (match) {
          // Extract context from description (everything after the number)
          const contextMatch = description.match(/[+-]\d+\s*(.+)/);
          const skillLevel = skill.level || 1; // Default to 1 if not set
          bonuses.push({
            name: skill.name,
            value: parseInt(match[1]) * skillLevel, // Preserves sign: negative = good, positive = bad
            source: 'skill',
            context: contextMatch?.[1] || undefined
          });
        }
      }
    });
    
    // Add dice bonuses from equipped items
    if (this.sheet.equipment) {
      this.sheet.equipment.forEach(item => {
        if (item.diceBonuses && item.diceBonuses.length > 0) {
          item.diceBonuses.forEach(diceBonus => {
            bonuses.push({
              name: `${item.name}: ${diceBonus.name}`,
              value: diceBonus.value,
              source: 'item',
              context: `von ${item.name}`
            });
          });
        }
      });
    }
    
    // Add dice bonuses from active status effects
    if (this.sheet.activeStatusEffects) {
      this.sheet.activeStatusEffects.forEach(active => {
        const effect = this.resolveStatusEffect(active.statusEffectId, active.customEffect);
        if (!effect) return;
        const diceBonuses = active.customDiceBonuses ?? effect.diceBonuses;
        if (diceBonuses && diceBonuses.length > 0) {
          const stacks = active.stacks || 1;
          diceBonuses.forEach(db => {
            bonuses.push({
              name: `${effect.name}: ${db.name}`,
              value: db.value * stacks,
              source: 'status_effect',
              context: stacks > 1 ? `${stacks}× Stapel` : `von ${effect.name}`
            });
          });
        }
      });
    }
    
    // Script-declared bonuses: `effectActive { diceBonus("Athletik", -3) }` on any active status
    // effect, skill, spell or worn item. Derived on demand, so they vanish with their source.
    for (const derived of this.trueStats.getDerivedDiceBonuses(this.sheet)) {
      bonuses.push({
        name: `${derived.source}: ${derived.name}`,
        value: derived.value,
        source: 'skill',
        context: `von ${derived.source}`,
      });
    }

    return bonuses;
  });

  // Filtered and sorted dice bonuses based on search filter
  filteredDiceBonuses = computed(() => {
    const filter = this.skillFilter().toLowerCase().trim();
    let bonuses = this.availableDiceBonuses();
    
    // Filter by search term
    if (filter) {
      bonuses = bonuses.filter(b => 
        b.name.toLowerCase().includes(filter) || 
        (b.context && b.context.toLowerCase().includes(filter))
      );
    }
    
    // Sort by name
    return bonuses.sort((a, b) => a.name.localeCompare(b.name));
  });

  private resolveStatusEffect(statusEffectId: string, customEffect?: StatusEffect): StatusEffect | undefined {
    if (customEffect) return customEffect;
    for (const lib of this.libraryStore.allLibraries) {
      const found = lib.statusEffects?.find((se: StatusEffect) => se.id === statusEffectId);
      if (found) return found;
    }
    return undefined;
  }

  statBonuses = computed(() => {
    if (!this.sheet) return [];
    
    const statKeys: Array<{ name: string; key: 'strength' | 'dexterity' | 'speed' | 'intelligence' | 'constitution' | 'chill' }> = [
      { name: 'Stärke', key: 'strength' },
      { name: 'Geschicklichkeit', key: 'dexterity' },
      { name: 'Konstitution', key: 'constitution' },
      { name: 'Intelligenz', key: 'intelligence' },
      { name: 'Wille', key: 'chill' },
      { name: 'Geschwindigkeit', key: 'speed' },
    ];
    
    const stats: DiceBonus[] = statKeys
      .map(({ name, key }) => ({
        name,
        value: this.trueStats.calculateStatDiceModifier(this.sheet, key),
        source: 'stat' as const,
      }))
      .filter(b => b.value !== 0);
    // Always listed, even at 0 — players need to see it. On the sheet higher is better, on the
    // dice lower is, so it goes in negated.
    const grundbonus = this.trueStats.calculateGrundbonus(this.sheet);
    return [{ name: 'Grundbonus', value: grundbonus === 0 ? 0 : -grundbonus, source: 'stat' }, ...stats];
  });

  /** Talent bonuses — matches talents tab: -(statModifier + ranks + Charakterbonus + skill bonuses).
   *  Includes the free-form "Sonstige Talente", which may have no base stat. */
  talentBonuses = computed(() => {
    if (!this.sheet) return [];
    const ranks = this.sheet.talentRanks ?? {};
    const charBonuses = this.sheet.talentCharacterBonus ?? {};
    const skillBonuses = computeSkillTalentBonuses(this.sheet);

    type TalentLine = { id: string; name: string; stat: TalentStatKey | null; statLabel: string; rank: number; charBonus: number };
    const lines: TalentLine[] = [
      ...TALENT_DEFINITIONS.map(t => ({
        id: t.id,
        name: t.name,
        stat: t.stat as TalentStatKey | null,
        statLabel: t.statLabel,
        rank: ranks[t.id] ?? 0,
        charBonus: charBonuses[t.id] ?? 0,
      })),
      ...(this.sheet.herstellenEntries ?? [])
        .filter(e => (e.label ?? '').trim().length > 0)
        .map(e => ({
          id: e.id,
          name: e.label,
          stat: e.stat ?? null,
          statLabel: talentStatLabel(e.stat),
          rank: e.rank ?? 0,
          charBonus: e.charBonus ?? 0,
        })),
    ];

    return lines
      .map(t => {
        const statModifier = t.stat ? this.trueStats.calculateStatModifier(this.sheet, t.stat) : 0;
        const skillBonus = skillBonuses.get(t.id) ?? 0;
        const totalValue = -(statModifier + t.rank + t.charBonus + skillBonus);
        const contextParts: string[] = [];
        if (t.stat) contextParts.push(`${t.statLabel}: ${statModifier >= 0 ? '+' : ''}${statModifier}`);
        contextParts.push(`${t.rank} Ränge`);
        if (t.charBonus !== 0) contextParts.push(`${t.charBonus > 0 ? '+' : ''}${t.charBonus} Charakter`);
        if (skillBonus !== 0) contextParts.push(`+${skillBonus} Fähigkeiten`);
        return {
          bonus: {
            name: `Talent: ${t.name}`,
            value: totalValue,
            source: 'talent' as const,
            context: contextParts.join(', '),
          } as DiceBonus,
          relevant: t.rank > 0 || t.charBonus !== 0 || skillBonus !== 0,
        };
      })
      .filter(x => x.bonus.value !== 0 || x.relevant)
      .map(x => x.bonus);
  });

  totalBonus = computed(() => {
    let total = this.manualBonus();
    
    // Add selected bonuses
    const allBonuses = [...this.availableDiceBonuses(), ...this.statBonuses(), ...this.talentBonuses()];
    this.selectedBonuses().forEach(bonusName => {
      const bonus = allBonuses.find(b => b.name === bonusName);
      if (bonus) {
        total += bonus.value;
      }
    });
    
    return total;
  });

  ngOnInit() {
    this.loadRollHistory();
    this.loadSavedConfigs();
    this.initRollSound();
    this.loadSyncedActionRolls();
    
    // Prevent background scrolling
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    
    // Listen for rolls from other players in the world
    if (this.sheet.worldName) {
      // Pre-fill with buffered events that arrived while the dice roller was closed
      const buffered = this.worldSocket.rollBuffer.filter(
        r => r.characterId !== this.sheet.id && !r.isSecret
      );
      this.receivedRolls.set(buffered.slice(0, 100));

      this.diceRollSub = this.worldSocket.diceRoll$.subscribe(roll => {
        // Don't add our own rolls (we already show them)
        if (roll.characterId !== this.sheet.id) {
          // For secret rolls, only show if we're a GM (checked by component using this)
          if (!roll.isSecret) {
            this.receivedRolls.update(rolls => [roll, ...rolls.slice(0, 99)]); // Keep last 100
          }
        }
      });
    }
  }

  // Load synced roll results from action macros
  private loadSyncedActionRolls() {
    const stored = localStorage.getItem('action-roll-results');
    if (stored) {
      try {
        const results = JSON.parse(stored);
        if (results && results.length > 0) {
          // Convert action roll results to our history format
          results.forEach((result: any) => {
            const roll: DiceRoll = {
              id: result.id,
              characterName: this.sheet.name,
              diceType: parseInt(result.formula.split('d')[1]) || 20,
              diceCount: parseInt(result.formula.split('d')[0]) || 1,
              bonuses: [],
              result: result.total,
              rolls: result.rolls,
              timestamp: new Date()
            };
            this.rollHistory.update(h => ({
              rolls: [roll, ...h.rolls.slice(0, 9)]
            }));
          });
          // Clear after reading to avoid duplicates
          localStorage.removeItem('action-roll-results');
        }
      } catch (e) {
        console.error('Failed to load synced action rolls:', e);
      }
    }
  }

  ngOnDestroy() {
    this.diceRollSub?.unsubscribe();
    // Restore background scrolling
    document.body.style.overflow = '';
    document.documentElement.style.overflow = '';
  }

  // Initialize dice roll sound
  private initRollSound() {
    // Create a simple dice roll sound using Web Audio API
    this.rollSound = new Audio('data:audio/wav;base64,UklGRnoGAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQoGAACBhYqFbF1fdJivrJBhNjVgodDbq2EcBj+a2teleVQIj6PLwZ14MQ+E1uvl0pZlAQBfnNPq7LqBT+7uubvV8ei/Nx1u0fbuqXkmAKzw//+rZTofrdnt/5Z3LyKWy+/+tX0vH4fG7f/Hi0osaMjq/7eYPyZYsuT/1aNREV657/z/l2wdB1qf2er9qnwyDl+XyvKvhT4UUInB7rKKRxVGbJ/Xx5dOICdOXoO2s2orCBYrVHOhsGszCgAJGEBniqhiOwobJy9EYoOUZEoqKjQaHSw+VGmBbkguNjwsGRQhNERZbmtSQUxNQy0eDRQjN05mZU5DSkI9Ly0hERUiMEhebVZAPz02Li8oIiMiLDZIVk1BP0E8NjM0Li4sJiorNEFMRDs+QDs3NDUyNDEvMjY8Q0M9PD8+Ozg3NjY2NzQ4PEA+Ozw+Pjo5ODg5ODk6Ozw8Ozs8PDw7Ozs7PDw8PD08PD09PT4+Pj4+Pz8/Pz9AQEBAQEBAQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFB');
  }

  // Play the dice roll sound
  private playRollSound() {
    if (this.rollSound) {
      this.rollSound.currentTime = 0;
      const v = scaledVolume(DICE_BASE_LEVEL);
      if (v <= 0) return; // muted via the SFX volume setting
      this.rollSound.volume = v;
      this.rollSound.play().catch(() => {}); // Ignore autoplay restrictions
    }
  }

  // Parse dice formula like "2d6+3" or "1d20-5"
  parseDiceFormula(formula: string) {
    const match = formula.match(/^(\d+)?d(\d+)([+-]\d+)?$/i);
    if (match) {
      const count = match[1] ? parseInt(match[1]) : 1;
      const type = parseInt(match[2]);
      const bonus = match[3] ? parseInt(match[3]) : 0;
      
      if (this.diceTypes.includes(type) || type > 0) {
        this.diceCount.set(Math.min(20, Math.max(1, count)));
        this.selectedDiceType.set(type);
        this.manualBonus.set(bonus);
      }
    }
  }

  // Select a dice type
  selectDice(type: number) {
    this.selectedDiceType.set(type);
  }

  // Save/Load configurations
  saveConfiguration() {
    if (!this.newConfigName.trim()) return;
    
    const config: DiceConfig = {
      id: `config-${Date.now()}`,
      name: this.newConfigName.trim(),
      diceType: this.selectedDiceType(),
      diceCount: this.diceCount(),
      bonusNames: Array.from(this.selectedBonuses()),
      manualBonus: this.manualBonus()
    };
    
    this.savedConfigs.update(configs => [...configs, config]);
    this.saveSavedConfigs();
    this.newConfigName = '';
  }

  loadConfiguration(config: DiceConfig) {
    this.selectedDiceType.set(config.diceType);
    this.diceCount.set(config.diceCount);
    this.manualBonus.set(config.manualBonus);
    this.selectedBonuses.set(new Set(config.bonusNames));
  }

  deleteConfiguration(id: string) {
    this.savedConfigs.update(configs => configs.filter(c => c.id !== id));
    this.saveSavedConfigs();
  }

  private loadSavedConfigs() {
    try {
      const saved = localStorage.getItem(`dice-configs-${this.sheet.name}`);
      if (saved) {
        this.savedConfigs.set(JSON.parse(saved));
      }
    } catch (e) {
      console.error('Failed to load saved configs', e);
    }
  }

  private saveSavedConfigs() {
    try {
      localStorage.setItem(`dice-configs-${this.sheet.name}`, JSON.stringify(this.savedConfigs()));
    } catch (e) {
      console.error('Failed to save configs', e);
    }
  }

  toggleBonus(bonusName: string) {
    const current = new Set(this.selectedBonuses());
    if (current.has(bonusName)) {
      current.delete(bonusName);
    } else {
      current.add(bonusName);
    }
    this.selectedBonuses.set(current);
  }

  isBonusSelected(bonusName: string): boolean {
    return this.selectedBonuses().has(bonusName);
  }

  async roll() {
    if (this.isRolling()) return;
    
    this.isRolling.set(true);
    this.isAnimating.set(false);
    
    // Play sound
    this.playRollSound();
    
    // Animate rolling
    await this.animateRoll();
    
    // Calculate actual roll
    const diceType = this.selectedDiceType();
    const count = this.diceCount();
    const bonus = this.totalBonus();

    const rollOnce = (): number[] => {
      const r: number[] = [];
      for (let i = 0; i < count; i++) {
        r.push(Math.floor(Math.random() * diceType) + 1);
      }
      return r;
    };

    let rolls: number[];
    let advantageRolls: number[][] | undefined;
    let advantageTotals: number[] | undefined;
    let chosenAdvantageIndex: number | undefined;

    const mode = this.rollMode();
    if (mode !== 'normal') {
      advantageRolls = Array.from({ length: rollSetCount(mode) }, () => rollOnce());
      advantageTotals = advantageRolls.map(set => set.reduce((a, b) => a + b, 0) + bonus);
      chosenAdvantageIndex = chooseRollSet(advantageTotals, mode);
      rolls = advantageRolls[chosenAdvantageIndex];
    } else {
      rolls = rollOnce();
    }
    
    const diceSum = rolls.reduce((a, b) => a + b, 0);
    const total = diceSum + bonus;
    
    // Get selected bonuses
    const allBonuses = [...this.availableDiceBonuses(), ...this.statBonuses(), ...this.talentBonuses()];
    const appliedBonuses: DiceBonus[] = [];
    
    this.selectedBonuses().forEach(bonusName => {
      const bonus = allBonuses.find(b => b.name === bonusName);
      if (bonus) {
        appliedBonuses.push(bonus);
      }
    });
    
    if (this.manualBonus() !== 0) {
      appliedBonuses.push({
        name: 'Manuell',
        value: this.manualBonus(),
        source: 'manual'
      });
    }
    
    const roll: DiceRoll = {
      id: `${Date.now()}-${Math.random()}`,
      characterName: this.sheet.name,
      diceType,
      diceCount: count,
      bonuses: appliedBonuses,
      result: total,
      rolls,
      timestamp: new Date(),
      isSecret: this.isSecretRoll(),
      advantage: mode !== 'normal' || undefined,
      rollMode: mode !== 'normal' ? mode : undefined,
      advantageRolls,
      advantageTotals,
      chosenAdvantageIndex,
    };
    
    this.lastRoll.set(roll);
    this.isRolling.set(false);
    
    // Trigger animation
    this.isAnimating.set(true);
    setTimeout(() => this.isAnimating.set(false), 600);
    
    // Add to history
    this.addToHistory(roll);
    
    // Broadcast to world via WebSocket
    if (this.sheet.worldName) {
      const rollEvent: DiceRollEvent = {
        id: roll.id,
        worldName: this.sheet.worldName,
        characterName: roll.characterName,
        characterId: this.sheet.id || '',
        diceType: roll.diceType,
        diceCount: roll.diceCount,
        bonuses: roll.bonuses,
        result: roll.result,
        rolls: roll.rolls,
        timestamp: roll.timestamp,
        isSecret: roll.isSecret || false,
        rollMode: roll.rollMode ? rollModeLabel(roll.rollMode) : undefined,
        rollModeTotals: roll.advantageTotals,
        rollModeChosen: roll.chosenAdvantageIndex,
      };
      this.worldSocket.sendDiceRoll(rollEvent);
    }
  }

  async animateRoll() {
    // Simple animation - could be enhanced with CSS animations
    return new Promise(resolve => setTimeout(resolve, 500));
  }

  repeatRoll(roll: DiceRoll) {
    // Set up the same configuration
    this.selectedDiceType.set(roll.diceType);
    this.diceCount.set(roll.diceCount);
    
    // Set bonuses
    const newBonuses = new Set<string>();
    let manualBonusValue = 0;
    
    roll.bonuses.forEach(bonus => {
      if (bonus.source === 'manual') {
        manualBonusValue = bonus.value;
      } else {
        newBonuses.add(bonus.name);
      }
    });
    
    this.selectedBonuses.set(newBonuses);
    this.manualBonus.set(manualBonusValue);
    
    // Roll immediately
    this.roll();
  }

  private addToHistory(roll: DiceRoll) {
    const history = this.rollHistory();
    
    // Check if this configuration already exists
    const existingIndex = history.rolls.findIndex(r => 
      r.diceType === roll.diceType &&
      r.diceCount === roll.diceCount &&
      JSON.stringify(r.bonuses) === JSON.stringify(roll.bonuses)
    );
    
    if (existingIndex >= 0) {
      // Update existing entry
      history.rolls[existingIndex] = roll;
    } else {
      // Add new entry
      history.rolls.unshift(roll);
      
      // Keep only last 10 unique configurations
      if (history.rolls.length > 10) {
        history.rolls = history.rolls.slice(0, 10);
      }
    }
    
    this.rollHistory.set({ rolls: [...history.rolls] });
    this.saveRollHistory();
  }

  private loadRollHistory() {
    try {
      const saved = localStorage.getItem(`dice-history-${this.sheet.name}`);
      if (saved) {
        const history = JSON.parse(saved) as RollHistory;
        // Convert timestamp strings back to Date objects
        history.rolls.forEach(r => r.timestamp = new Date(r.timestamp));
        this.rollHistory.set(history);
      }
    } catch (e) {
      console.error('Failed to load roll history', e);
    }
  }

  private saveRollHistory() {
    try {
      localStorage.setItem(`dice-history-${this.sheet.name}`, JSON.stringify(this.rollHistory()));
    } catch (e) {
      console.error('Failed to save roll history', e);
    }
  }

  getRollLabel(roll: DiceRoll): string {
    const bonusStr = roll.bonuses.length > 0 
      ? ` +${roll.bonuses.reduce((sum, b) => sum + b.value, 0)}`
      : '';
    return `${roll.diceCount}d${roll.diceType}${bonusStr}`;
  }

  getTimeAgo(date: Date): string {
    const seconds = Math.floor((new Date().getTime() - new Date(date).getTime()) / 1000);
    
    if (seconds < 60) return 'Gerade eben';
    if (seconds < 3600) return `vor ${Math.floor(seconds / 60)}m`;
    if (seconds < 86400) return `vor ${Math.floor(seconds / 3600)}h`;
    return `vor ${Math.floor(seconds / 86400)}d`;
  }

  onClose() {
    this.close.emit();
  }
}
