import { Component, HostListener, Input, Output, EventEmitter } from '@angular/core';
import { CommonModule } from '@angular/common';
import { SkillDefinition } from '../../../model/skill-definition.model';
import { TALENT_DEFINITIONS } from '../../../data/talent-definitions';
import { talentPointCostForTier } from '../../../utils/skill-tree-rules.util';

@Component({
  selector: 'app-skill-detail',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './skill-detail.component.html',
  styleUrl: './skill-detail.component.css'
})
export class SkillDetailComponent {
  @Input() className: string = '';
  @Input() set skills(value: SkillDefinition[]) {
    this._skills = this.sortSkills(value);
  }
  get skills(): SkillDefinition[] {
    return this._skills;
  }
  private _skills: SkillDefinition[] = [];

  @Input() learnedSkillIds: string[] = [];
  @Input() availablePoints: number = 0;
  @Input() canLearnFromClass: boolean = true;  // Has 3 skills from parent class
  @Input() isPrimaryClass: boolean = false;
  @Input() isSecondaryClass: boolean = false;
  @Input() isTier1Class: boolean = false;  // Only tier 1 classes can be selected as primary/secondary
  @Input() classTier: number = 1;  // Tier of the class for TP cost calculation
  @Input() lockedReason: string = '';
  /** Planning mode: picks are free, grant nothing and only leave markers. */
  @Input() planMode: boolean = false;
  @Input() plannedSkillIds: string[] = [];
  @Input() isMastered: boolean = false;
  @Input() masteryConfirmed: boolean = false;
  @Input() isGM: boolean = false;
  @Input() gmUnlocked: boolean = false;

  /** "Sonstiges": levels bought in this class and the price of one more. */
  @Input() miscLevels = 0;
  @Input() miscCost = 1;
  @Output() addMisc = new EventEmitter<void>();
  @Output() removeMisc = new EventEmitter<void>();

  get canAddMisc(): boolean {
    return this.canLearnFromClass && this.availablePoints >= this.miscCost;
  }

  @Output() learnSkill = new EventEmitter<SkillDefinition>();
  @Output() unlearnSkill = new EventEmitter<SkillDefinition>();
  @Output() close = new EventEmitter<void>();
  @Output() togglePlanned = new EventEmitter<SkillDefinition>();
  @Output() toggleMasteryConfirmed = new EventEmitter<void>();
  @Output() toggleGmUnlock = new EventEmitter<void>();
  /** GM/out-of-rule: copy the skill straight onto the character, free of cost and prerequisites. */
  @Output() copySkillToCharacter = new EventEmitter<SkillDefinition>();
  @Output() setPrimary = new EventEmitter<void>();
  @Output() setSecondary = new EventEmitter<void>();

  private sortSkills(skills: SkillDefinition[]): SkillDefinition[] {
    // Sort order: dice_bonus, active, passive, stat_bonus
    const typeOrder = { 'dice_bonus': 0, 'active': 1, 'passive': 2, 'stat_bonus': 3, 'talent_bonus': 4 };
    return [...skills].sort((a, b) => {
      const orderA = typeOrder[a.type] ?? 4;
      const orderB = typeOrder[b.type] ?? 4;
      return orderA - orderB;
    });
  }

  onSetPrimary() {
    // Check if at least one skill is learned from this class
    if (!this.hasLearnedSkill()) {
      return;
    }
    this.setPrimary.emit();
  }

  onSetSecondary() {
    // Check if at least one skill is learned from this class
    if (!this.hasLearnedSkill()) {
      return;
    }
    this.setSecondary.emit();
  }

  hasLearnedSkill(): boolean {
    return this.skills.some(skill => this.isLearned(skill));
  }

  isLearned(skill: SkillDefinition): boolean {
    return this.learnedSkillIds.includes(skill.id);
  }

  isPlanned(skill: SkillDefinition): boolean {
    return this.plannedSkillIds.includes(skill.id);
  }

  /** In plan mode anything can be picked — it is an assist tool, not a second rules engine. */
  onPlanClick(skill: SkillDefinition): void {
    this.togglePlanned.emit(skill);
  }

  // Right-click menu on a skill row (out-of-rule copy).
  ctxSkill: SkillDefinition | null = null;
  ctxX = 0;
  ctxY = 0;

  onSkillRightClick(event: MouseEvent, skill: SkillDefinition): void {
    event.preventDefault();
    event.stopPropagation();
    this.ctxSkill = skill;
    this.ctxX = event.clientX;
    this.ctxY = event.clientY;
  }

  closeSkillCtx(): void { this.ctxSkill = null; }

  copyToCharacter(): void {
    if (this.ctxSkill) this.copySkillToCharacter.emit(this.ctxSkill);
    this.closeSkillCtx();
  }

  onToggleMastery(): void { this.toggleMasteryConfirmed.emit(); }
  onToggleGmUnlock(): void { this.toggleGmUnlock.emit(); }

  getSkillLevel(skill: SkillDefinition): number {
    return this.learnedSkillIds.filter(id => id === skill.id).length;
  }

  canLearn(skill: SkillDefinition): boolean {
    const cost = this.getSkillTPCost();
    
    // For infinite level skills, always allow if we have enough talent points
    if (skill.infiniteLevel) {
      if (this.availablePoints < cost) return false;
      if (!this.canLearnFromClass) return false;
      
      // Check required skill(s)
      if (skill.requiresSkill) {
        const requiredSkills = Array.isArray(skill.requiresSkill) ? skill.requiresSkill : [skill.requiresSkill];
        for (const requiredSkillId of requiredSkills) {
          if (!this.learnedSkillIds.includes(requiredSkillId)) {
            return false;
          }
        }
      }
      
      return true;
    }
    
    // For normal skills, can't learn if already learned
    if (this.isLearned(skill)) return false;
    if (this.availablePoints < cost) return false;
    if (!this.canLearnFromClass) return false;

    // Check required skill(s)
    if (skill.requiresSkill) {
      const requiredSkills = Array.isArray(skill.requiresSkill) ? skill.requiresSkill : [skill.requiresSkill];
      for (const requiredSkillId of requiredSkills) {
        if (!this.learnedSkillIds.includes(requiredSkillId)) {
          return false;
        }
      }
    }

    return true;
  }

  /** Why this particular skill cannot be bought right now — never empty. */
  lockedHint(skill: SkillDefinition): string {
    if (!this.canLearnFromClass) return this.getLockedReason() || 'Gesperrt';
    const cost = this.getSkillTPCost();
    if (this.availablePoints < cost) {
      return `Braucht ${cost} FP (${this.availablePoints} übrig)`;
    }
    if (skill.requiresSkill) {
      const required = Array.isArray(skill.requiresSkill) ? skill.requiresSkill : [skill.requiresSkill];
      const missing = required.filter(id => !this.learnedSkillIds.includes(id));
      if (missing.length) return 'Voraussetzung fehlt';
    }
    if (this.isLearned(skill)) return 'Gelernt';
    return 'Nicht verfügbar';
  }

  onLearn(skill: SkillDefinition) {
    if (this.canLearn(skill)) {
      this.learnSkill.emit(skill);
    }
  }

  onUnlearn(skill: SkillDefinition) {
    if (this.isLearned(skill)) {
      this.unlearnSkill.emit(skill);
    }
  }

  onClose() {
    this.close.emit();
  }

  @HostListener('document:click')
  onDocumentClick(): void { this.closeSkillCtx(); }

  getTypeLabel(type: string): string {
    switch (type) {
      case 'dice_bonus': return 'Dice';
      case 'active': return 'Aktiv';
      case 'passive': return 'Passiv';
      case 'stat_bonus': return 'Bonus';
      case 'talent_bonus': return 'Talent';
      default: return type;
    }
  }

  getTypeClass(type: string): string {
    return `type-${type.replace('_', '-')}`;
  }

  getCostDisplay(skill: SkillDefinition): string {
    const parts: string[] = [];

    if (skill.cost) {
      const typeLabels: Record<string, string> = {
        'mana': 'Mana',
        'energy': 'Ausdauer',
        'life': 'Leben'
      };
      let costText = `${skill.cost.amount} ${typeLabels[skill.cost.type] || skill.cost.type}`;
      if (skill.cost.perRound) {
        costText += '/Runde';
      }
      parts.push(costText);
    }

    const actionType = skill.actionType || (skill.bonusAction ? 'Bonusaktion' : 'Aktion');
    parts.push(actionType);

    return parts.join(' · ');
  }

  getStatBonusDisplay(skill: SkillDefinition): string {
    if (!skill.statBonus) return '';

    const statLabels: Record<string, string> = {
      'intelligence': 'Intelligenz',
      'strength': 'Stärke',
      'dexterity': 'Geschicklichkeit',
      'speed': 'Tempo',
      'constitution': 'Konstitution',
      'chill': 'Wille',
      'mana': 'Mana',
      'life': 'Leben',
      'energy': 'Ausdauer',
      'focus': 'Fokus',
      'maxCastValue': 'Max. Castwert',
      'spellRadius': 'Zauberradius'
    };

    const label = statLabels[skill.statBonus.stat] || skill.statBonus.stat;
    const sign = skill.statBonus.amount >= 0 ? '+' : '';
    return `${sign}${skill.statBonus.amount} ${label}`;
  }

  getTalentBonusDisplay(skill: SkillDefinition): string {
    const parts: string[] = [];
    if (skill.talentBonus) {
      const name = TALENT_DEFINITIONS.find(t => t.id === skill.talentBonus!.talent)?.name ?? skill.talentBonus.talent;
      const sign = skill.talentBonus.amount >= 0 ? '+' : '';
      parts.push(`${sign}${skill.talentBonus.amount} ${name}`);
    }
    if (skill.talentBonuses) {
      for (const bonus of skill.talentBonuses) {
        const name = TALENT_DEFINITIONS.find(t => t.id === bonus.talent)?.name ?? bonus.talent;
        const sign = bonus.amount >= 0 ? '+' : '';
        parts.push(`${sign}${bonus.amount} ${name}`);
      }
    }
    return parts.join(', ');
  }

  getLockedReason(): string {
    if (this.canLearnFromClass) return '';
    return this.lockedReason || 'Benötigt die Hälfte der Fähigkeiten einer Vorgängerklasse';
  }

  /** TP cost by class tier (1 · 2 · 2 · 3 · 3). */
  getSkillTPCost(): number {
    return talentPointCostForTier(this.classTier);
  }
}
