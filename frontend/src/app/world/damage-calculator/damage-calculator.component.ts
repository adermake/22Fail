import {
  Component, Input, Output, EventEmitter, OnChanges, OnInit, OnDestroy, SimpleChanges,
  ChangeDetectionStrategy, ChangeDetectorRef, inject,
} from '@angular/core';
import { scaledVolume } from '../../shared/sound/sound-settings';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DiceRollEvent, WorldSocketService } from '../../services/world-socket.service';

export interface DamageSeverity {
  label: string;
  /** Dice count for standard severities; display hint for special ones */
  multiplier: number;
  color: string;
  icon: string;
}

export interface DamageRollPlan {
  diceCount: number;
  flatBonus: number;
  formula: string;
  displayMulti: string;
}

export interface DamageRollResult {
  formula: string;
  individualRolls: number[];
  flatBonus: number;
  total: number;
  severity: DamageSeverity;
  effektivitaet: number;
  stabilitaet: number;
  finalDamage: number;
  timestamp: Date;
}

const SEVERITY_OPTIONS: DamageSeverity[] = [
  { label: 'Schwacher Treffer',   multiplier: 1, color: '#eab308', icon: '\u25E6' },
  { label: 'Normaler Treffer',    multiplier: 2, color: '#f59e0b', icon: '\u25C8' },
  { label: 'Starker Treffer',     multiplier: 3, color: '#f97316', icon: '\u25C9' },
  { label: 'Kritischer Treffer',  multiplier: 3, color: '#ef4444', icon: '\u25CE' },
  { label: 'T\u00F6dlicher Treffer',   multiplier: 3, color: '#dc2626', icon: '\u2726' },
];

/**
 * Static cheat sheet shown as a ruler under the calculator: the brackets the GM uses to
 * pick a Trefferstärke from the roll difference between attacker and defender.
 * Nothing here reacts to the rolled damage.
 */
export interface DamageThreshold { icon: string; label: string; color: string; }
const DAMAGE_THRESHOLDS: DamageThreshold[] = [
  { icon: '○',       label: '0–2',   color: '#9ca3af' },
  { icon: '●',       label: '3–6',   color: '#eab308' },
  { icon: '◆',       label: '7–10',  color: '#f59e0b' },
  { icon: '✸',       label: '11–17', color: '#f97316' },
  { icon: '☠',       label: '18–21', color: '#ef4444' },
  { icon: '☠🏹', label: '22+',  color: '#dc2626' },
];

const STORAGE_KEY_HISTORY = 'dmg-calc-history';
const MAX_HISTORY = 20;

/** Baseline level for dice sounds; scaled by the user's master SFX volume. */
const DICE_BASE_LEVEL = 0.3;

@Component({
  selector: 'app-damage-calculator',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './damage-calculator.component.html',
  styleUrl: './damage-calculator.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DamageCalculatorComponent implements OnChanges, OnInit, OnDestroy {
  @Input() worldName: string = '';
  @Input() characterName: string = 'Spielleiter';
  @Input() characterId: string = 'dm';
  /** Pre-fills the Effektivit\u00E4t field (e.g. from weapon efficiency) */
  @Input() initialEffektivitaet?: number;
  /**
   * Quick picks for the Effektivität field — the attacker's weapons (Konstrukt parts included)
   * and Waffenlos. Picking one only fills the field; typing a custom number stays possible.
   *
   * Deliberately NOT reacted to in ngOnChanges: callers bind a getter, so this array is a new
   * object every change-detection pass, and re-seeding the choice on it would undo the user's pick.
   */
  @Input() weapons: { label: string; effectivity: number }[] = [];
  @Output() rolled = new EventEmitter<DamageRollResult>();
  @Output() close = new EventEmitter<void>();

  private worldSocket = inject(WorldSocketService);
  private cdr = inject(ChangeDetectorRef);

  readonly severityOptions = SEVERITY_OPTIONS;
  readonly damageThresholds = DAMAGE_THRESHOLDS;

  effektivitaet: number = 6;
  selectedSeverity: DamageSeverity = SEVERITY_OPTIONS[1]; // Normaler Treffer default

  lastResult: DamageRollResult | null = null;
  isRolling = false;
  rollHistory: DamageRollResult[] = [];

  private rollSound: HTMLAudioElement | null = null;

  get formula(): string {
    return this.getRollPlan(this.selectedSeverity, this.effektivitaet).formula;
  }

  getSeverityDisplay(severity: DamageSeverity): string {
    return this.getRollPlan(severity, this.effektivitaet).displayMulti;
  }

  private getRollPlan(severity: DamageSeverity, eff: number): DamageRollPlan {
    const sides = Math.max(2, eff || 2);
    switch (severity.label) {
      case 'Kritischer Treffer':
        return {
          diceCount: 3,
          flatBonus: sides,
          formula: `${sides} + 3d${sides}`,
          displayMulti: `Eff + ×3`,
        };
      case 'T\u00F6dlicher Treffer':
        return {
          diceCount: 3,
          flatBonus: sides * 2,
          formula: `${sides * 2} + 3d${sides}`,
          displayMulti: `2×Eff + ×3`,
        };
      default:
        return {
          diceCount: severity.multiplier,
          flatBonus: 0,
          formula: `${severity.multiplier}d${sides}`,
          displayMulti: `×${severity.multiplier}`,
        };
    }
  }

  ngOnInit(): void {
    // Lock background scroll
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';

    this.initRollSound();

    // Opened without a value (e.g. the F hotkey on the sheet): start on the first weapon.
    if (this.initialEffektivitaet == null && this.weapons.length) this.pickWeapon(0);

    const savedHistory = localStorage.getItem(STORAGE_KEY_HISTORY);
    if (savedHistory) {
      try {
        const parsed: DamageRollResult[] = JSON.parse(savedHistory);
        // Restore Date objects (JSON.parse turns them into strings)
        this.rollHistory = parsed.map(e => ({ ...e, timestamp: new Date(e.timestamp) }));
      } catch {
        this.rollHistory = [];
      }
    }
  }

  ngOnDestroy(): void {
    // Restore background scroll
    document.body.style.overflow = '';
    document.documentElement.style.overflow = '';
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['initialEffektivitaet'] && changes['initialEffektivitaet'].currentValue != null) {
      this.effektivitaet = changes['initialEffektivitaet'].currentValue;
      // Mark the weapon the value came from, so the roll is labelled with it.
      const idx = this.weapons.findIndex(w => w.effectivity === this.effektivitaet);
      this.pickedWeapon = idx >= 0 ? idx : null;
      this.cdr.markForCheck();
    }
  }

  /** Index into `weapons` of the quick pick in use; null = a typed-in value. */
  pickedWeapon: number | null = null;

  pickWeapon(index: number): void {
    const weapon = this.weapons[index];
    if (!weapon) return;
    this.pickedWeapon = index;
    this.effektivitaet = weapon.effectivity;
    this.cdr.markForCheck();
  }

  /**
   * The pick only counts while the field still holds its number — typing over it makes the roll
   * a custom one, without needing a separate handler on the input.
   */
  get activeWeapon(): { label: string; effectivity: number } | null {
    if (this.pickedWeapon === null) return null;
    const weapon = this.weapons[this.pickedWeapon];
    return weapon && weapon.effectivity === this.effektivitaet ? weapon : null;
  }

  selectSeverity(severity: DamageSeverity): void {
    this.selectedSeverity = severity;
    this.cdr.markForCheck();
  }

  rollDamage(): void {
    if (this.isRolling) return;
    if (!this.effektivitaet || this.effektivitaet < 2) return;

    this.isRolling = true;
    this.playRollSound();
    this.cdr.markForCheck();

    const plan = this.getRollPlan(this.selectedSeverity, this.effektivitaet);
    const count = plan.diceCount;
    const sides = this.effektivitaet;
    const rolls: number[] = [];

    for (let i = 0; i < count; i++) {
      rolls.push(Math.floor(Math.random() * sides) + 1);
    }

    const diceSum = rolls.reduce((a, b) => a + b, 0);
    const total = plan.flatBonus + diceSum;
    const formula = plan.formula;
    // Raw damage only — the defender applies their own stability when taking it.
    const result: DamageRollResult = {
      formula,
      individualRolls: rolls,
      flatBonus: plan.flatBonus,
      total,
      severity: this.selectedSeverity,
      effektivitaet: sides,
      stabilitaet: 0,
      finalDamage: total,
      timestamp: new Date(),
    };

    this.lastResult = result;
    this.rollHistory = [result, ...this.rollHistory].slice(0, MAX_HISTORY);
    localStorage.setItem(STORAGE_KEY_HISTORY, JSON.stringify(this.rollHistory));

    if (this.worldName) {
      const rollEvent: DiceRollEvent = {
        id: `dmg-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
        worldName: this.worldName,
        characterId: this.characterId,
        characterName: this.characterName,
        diceType: sides,
        diceCount: count,
        rolls,
        result: total,
        rawResult: total,
        stabilitaet: 0,
        finalDamage: total,
        bonuses: [],
        timestamp: result.timestamp,
        isSecret: false,
        actionName: `${this.selectedSeverity.icon} ${this.selectedSeverity.label}`
          + (this.activeWeapon ? ` — ${this.activeWeapon.label}` : ''),
        actionIcon: this.selectedSeverity.icon,
        actionColor: this.selectedSeverity.color,
      };
      this.worldSocket.sendDiceRoll(rollEvent);
    }

    this.rolled.emit(result);

    setTimeout(() => {
      this.isRolling = false;
      this.cdr.markForCheck();
    }, 400);

    this.cdr.markForCheck();
  }

  /** Load a history entry's values back into the inputs */
  useHistoryEntry(entry: DamageRollResult): void {
    this.effektivitaet = entry.effektivitaet;
    const sev = SEVERITY_OPTIONS.find(s => s.label === entry.severity.label);
    if (sev) this.selectedSeverity = sev;
    this.cdr.markForCheck();
  }

  trackBySeverity(_: number, s: DamageSeverity): string {
    return s.label;
  }

  trackByTimestamp(_: number, r: DamageRollResult): number {
    return r.timestamp.getTime();
  }

  private initRollSound(): void {
    this.rollSound = new Audio('data:audio/wav;base64,UklGRnoGAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQoGAACBhYqFbF1fdJivrJBhNjVgodDbq2EcBj+a2teleVQIj6PLwZ14MQ+E1uvl0pZlAQBfnNPq7LqBT+7uubvV8ei/Nx1u0fbuqXkmAKzw//+rZTofrdnt/5Z3LyKWy+/+tX0vH4fG7f/Hi0osaMjq/7eYPyZYsuT/1aNREV657/z/l2wdB1qf2er9qnwyDl+XyvKvhT4UUInB7rKKRxVGbJ/Xx5dOICdOXoO2s2orCBYrVHOhsGszCgAJGEBniqhiOwobJy9EYoOUZEoqKjQaHSw+VGmBbkguNjwsGRQhNERZbmtSQUxNQy0eDRQjN05mZU5DSkI9Ly0hERUiMEhebVZAPz02Li8oIiMiLDZIVk1BP0E8NjM0Li4sJiorNEFMRDs+QDs3NDUyNDEvMjY8Q0M9PD8+Ozg3NjY2NzQ4PEA+Ozw+Pjo5ODg5ODk6Ozw8Ozs8PDw7Ozs7PDw8PD08PD09PT4+Pj4+Pz8/Pz9AQEBAQEBAQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFB');
  }

  private playRollSound(): void {
    if (this.rollSound) {
      this.rollSound.currentTime = 0;
      const v = scaledVolume(DICE_BASE_LEVEL);
      if (v <= 0) return; // muted via the SFX volume setting
      this.rollSound.volume = v;
      this.rollSound.play().catch(() => {});
    }
  }
}
