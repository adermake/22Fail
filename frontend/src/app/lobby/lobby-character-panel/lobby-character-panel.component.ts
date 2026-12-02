/**
 * Lobby Character Panel
 *
 * Right-side permanent panel for the lobby.
 * Always present — no layout shift = no canvas flash.
 * When a token is selected: shows full character action panel.
 * When nothing selected: shows dice roller + roll history.
 */

import {
  Component, Input, Output, EventEmitter, ChangeDetectionStrategy,
  inject, signal, ChangeDetectorRef, OnChanges, SimpleChanges,
  ViewChild, ElementRef, AfterViewInit
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';

import { CharacterSheet, createEmptySheet } from '../../model/character-sheet-model';
import { NpcStatblock } from '../../model/npc-statblock.model';
import { Token, TokenStatusEffect, LinkedTokenType } from '../../model/lobby.model';
import { DiceRollEvent, WorldSocketService } from '../../services/world-socket.service';
import { rollModeClass, rollModeDiscarded } from '../../utils/dice-roll-mode.util';
import { TrueStatsService } from '../../services/true-stats.service';
import { FormulaType } from '../../model/formula-type.enum';
import { SkillBlock } from '../../model/skill-block.model';
import { SpellBlock, CastingSpellEntry, ActiveSkillEntry } from '../../model/spell-block-model';
import { CharacterSocketService } from '../../services/character-socket.service';
import { ImageUrlPipe } from '../../shared/image-url.pipe';
import { ImageService } from '../../services/image.service';
import { TokenDrawEditorComponent } from '../token-draw-editor/token-draw-editor.component';
import { LibraryStoreService } from '../../services/library-store.service';
import { DiceRollerComponent } from '../../sheet/dice-roller/dice-roller.component';
import { DamageCalculatorComponent } from '../../world/damage-calculator/damage-calculator.component';
import { SpellcastWindowComponent } from '../../sheet/spellcast-window/spellcast-window.component';
import { StatusEffect, ActiveStatusEffect } from '../../model/status-effect.model';
import { ItemBlock } from '../../model/item-block.model';
import { isItemEquipped, isWieldedWeapon } from '../../utils/equip-slot.utils';
import {
  ConstructStatProp, ConstructWeapon, constructStability, constructWeapons, isConstruct, rawStatResolver,
} from '../../utils/construct.util';
import { applyStability } from '../../utils/stability.util';
import { JsonPatch } from '../../model/json-patch.model';
import { hiddenTokenLabel, isTokenNameHidden, tokenLabel } from '../../utils/entry-preview.util';
import { committedFokus } from '../../utils/spell-costs.util';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { LobbyTokenActionsService } from '../lobby-token-actions.service';
import { LobbyMapManagerComponent, MapManagerPlayer } from '../lobby-map-manager/lobby-map-manager.component';
import { formatCurrencyAsUnits, isEmptyCurrency } from '../../model/current-events.model';
import { NpcSheetTokenState, buildNpcSheet, npcSkillBlocks } from '../../utils/npc-sheet.util';
import { isSkillInEffect } from '../../utils/skill-active.util';
import { NpcEdit, NpcGearValues } from '../../utils/npc-edit.util';
import { NpcDerivedAdjust, NpcStatKey } from '../../model/npc-statblock.model';

interface StatDisplay {
  label: string;
  value: number;
  bonus: number;
}

type PanelTab = 'actions' | 'rolls' | 'aussehen' | 'linked' | 'equipment';
const PANEL_TAB_KEY = 'lobby:panel-tab';

@Component({
  selector: 'app-lobby-character-panel',
  standalone: true,
  imports: [CommonModule, FormsModule, ImageUrlPipe, DiceRollerComponent, DamageCalculatorComponent, SpellcastWindowComponent, LobbyMapManagerComponent, TokenDrawEditorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
<div class="char-panel">

  @if (!token) {
    <!-- GM without a selection: map management (folders, send players), dice history below. -->
    @if (isGM) {
      <app-lobby-map-manager class="panel-map-manager" [players]="players" [currentMapId]="currentMapId" />
    }

    <!-- No token selected: show dice + roll history -->
    <div class="panel-header">
      <span class="panel-title"><span class="app-icon i-dice"></span> Würfelverlauf</span>
    </div>

    <!-- No "Würfelansicht öffnen" here: with no token selected diceSheet is null, so the
         overlay could never open. The working button lives under "Freier Wurf" once a
         token is selected. -->

    <div class="roll-history" [class.roll-history--compact]="isGM">
      @if (rolls.length === 0) {
        <div class="empty-rolls">Noch keine Würfe in dieser Sitzung</div>
      }
      @for (roll of displayRolls; track roll.id) {
        <div class="roll-entry" [class.secret]="roll.isSecret">
          <div class="roll-meta">
            <span class="roll-char">{{ roll.characterName }}</span>
            @if (roll.actionName) { <span class="roll-action-name">{{ roll.actionName }}</span> }
            @if (roll.rollMode) {
              <span class="roll-mode-badge" [class]="rollModeClass(roll.rollMode)"
                    [title]="rollModeDiscarded(roll.rollModeTotals, roll.rollModeChosen)">{{ roll.rollMode }}</span>
            }
            <span class="roll-time">{{ formatTime(roll.timestamp) }}</span>
          </div>
          <div class="roll-dice-row">
            @for (d of roll.rolls; track $index) {
              <span class="die-val"
                [class.crit-low]="d === 1 && roll.diceType === 20"
                [class.crit-high]="d === roll.diceType && roll.diceType === 20">{{ d }}</span>
            }
            @if (getTotalBonus(roll) !== 0) {
              <span class="roll-bonus" [class.pos]="getTotalBonus(roll) < 0" [class.neg]="getTotalBonus(roll) > 0">
                {{ getTotalBonus(roll) > 0 ? '+' : '' }}{{ getTotalBonus(roll) }}
              </span>
            }
            @if (getRollRawResult(roll) !== null) {
              <span class="roll-eq">{{ getRollRawResult(roll) }} → <strong>{{ getRollDisplayResult(roll) }}</strong> <span class="roll-stab">(<span class="app-icon i-stability"></span>{{ roll.stabilitaet }})</span></span>
            } @else {
              <span class="roll-eq">= <strong>{{ getRollDisplayResult(roll) }}</strong></span>
            }
          </div>
        </div>
      }
    </div>

  } @else {

    <!-- Token selected: full character action panel -->

    <!-- Header -->
    <div class="token-header">
      @if (token.portrait) {
        <img class="token-portrait" [src]="token.portrait | imageUrl" alt="" />
      } @else {
        <div class="token-portrait-placeholder">{{ (headerName(token) || '?').charAt(0).toUpperCase() }}</div>
      }
      <!-- Name gets the full width (wraps, never "…"); GM controls sit on their own row below.
           No close button: deselecting the token is how you clear the panel. -->
      <div class="token-header-main">
        @if (editMode()) {
          <input class="token-name-input" type="text" [value]="token.name" title="Name"
                 (change)="editName($event)" (keydown.enter)="$any($event.target).blur()" />
        } @else {
          <span class="token-name">{{ headerName(token) }}</span>
        }
        @if (npcEditable || (npcRollable && npc) || (isGM && token.isQuickToken)) {
          <div class="token-header-actions">
            @if (isGM && token.isQuickToken) {
              <!-- NSC names are hidden from players until revealed here. -->
              <button class="npc-reroll-btn" [class.active]="token.nameRevealed"
                      (click)="tokenUpdate.emit({ nameRevealed: !token.nameRevealed })"
                      [title]="token.nameRevealed ? 'Spieler sehen den Namen — klicken zum Verbergen' : 'Name ist für Spieler verborgen („Unbekannt“) — klicken zum Aufdecken'">
                <span class="app-icon" [class.i-visibility-on]="token.nameRevealed" [class.i-visibility-off]="!token.nameRevealed"></span>
              </button>
            }
            @if (npcEditable) {
              <button class="npc-reroll-btn" [class.active]="editMode()" (click)="toggleEditMode()"
                      [title]="editMode() ? 'Bearbeiten beenden' : 'Werte bearbeiten — Name, Grundwerte, Effektivität, Stabilität, Reaktion, Bewegung'">
                <span class="app-icon i-draw"></span>
              </button>
            }
            @if (npcRollable && npc && !editMode()) {
              <label class="npc-level" title="Level — eine Änderung würfelt das NSC auf diesem Level neu">
                <span>Lv</span>
                <input class="npc-level-input" type="number" min="1" [value]="npc.level"
                       (change)="onNpcLevelInput($event)" (keydown.enter)="$any($event.target).blur()" />
              </label>
              <button class="npc-reroll-btn" (click)="npcRoll.emit({})"
                      title="NSC neu würfeln — Werte, Ausrüstung und Beute">
                <span class="app-icon i-sync"></span>
              </button>
            }
          </div>
        }
      </div>
    </div>

    @if (!canViewStats) {
      <div class="privacy-notice">
        <span>🔒 Statistiken anderer Spieler sind verborgen.</span>
      </div>
    }

    <!-- Reiter direkt unter dem Namen — sie stehen VOR den Ressourcen, sonst säße die Leiste im
         Aktionen-Reiter unter den Leisten und in allen anderen oben (sie würde springen).
         Status-Effekte stehen oben in der Status-Leiste, Zauber & Fähigkeiten unten im Dock.
         Aussehen steht auch bei fremden Token offen — Zeichnen und Umbenennen darf jeder. -->
    <div class="panel-tabs">
      @if (canViewStats) {
        <button class="ptab" [class.active]="activeTab() === 'actions'" (click)="setTab('actions')" title="Aktionen"><span class="app-icon i-effektivity"></span></button>
        <button class="ptab" [class.active]="activeTab() === 'rolls'" (click)="setTab('rolls')" title="Würfelverlauf"><span class="app-icon i-dice"></span></button>
      }
      <button class="ptab" [class.active]="activeTab() === 'aussehen'" (click)="setTab('aussehen')" title="Aussehen &amp; Zeichnen"><span class="app-icon i-appearance"></span></button>
      @if (canViewStats) {
        <button class="ptab" [class.active]="activeTab() === 'equipment'" (click)="setTab('equipment')" title="Ausrüstung &amp; Beute"><span class="app-icon i-equipment"></span></button>
        <button class="ptab" [class.active]="activeTab() === 'linked'" (click)="setTab('linked')" title="Verknüpfte Token"><span class="app-icon i-tokenlink"></span></button>
      }
    </div>

    <!-- Ressourcen und Werte nur im Aktionen-Reiter: die anderen Reiter bekommen die volle Höhe. -->
    @if (canViewStats && activeTab() === 'actions') {

    <!-- Resources: HP / Mana / Energy -->
    <div class="resources">
      <!-- LP -->
      <div class="res-row">
        <span class="res-icon"><span class="app-icon i-life"></span></span>
        <span class="res-label">LP</span>
        <div class="res-controls">
          <button class="res-btn minus" (click)="openHealthPopup('damage')" title="Schaden nehmen">−</button>
          <input class="res-input" type="number"
            [value]="currentHealth"
            (input)="setResource('health', $event)"
            [max]="maxHealth" />
          <button class="res-btn plus" (click)="openHealthPopup('gain')" title="Leben gewinnen">+</button>
        </div>
        <span class="res-max">/ {{ maxHealth }}</span>
      </div>
      <div class="res-bar-wrap"><div class="res-bar hp" [style.width.%]="healthPct()"></div></div>

      @if (healthPopup) {
        <div class="hp-popup" [class.damage]="healthPopup === 'damage'">
          @if (healthPopup === 'gain') {
            <div class="hp-popup-title"><span class="app-icon i-life"></span> Leben gewinnen</div>
            <div class="hp-popup-row">
              <input class="hp-popup-input" type="number" min="0" placeholder="Menge"
                     [(ngModel)]="healthPopupValue"
                     (keydown.enter)="confirmHealthPopup()" (keydown.escape)="closeHealthPopup()" />
              <button class="hp-popup-go gain" (click)="confirmHealthPopup()">+{{ healthPopupValue || 0 }}</button>
            </div>
          } @else {
            <div class="hp-popup-title"><span class="app-icon i-stability"></span> Schaden nehmen</div>
            <div class="hp-popup-row">
              <label class="hp-popup-lbl">Schaden</label>
              <input class="hp-popup-input" type="number" min="0" placeholder="roher Schaden"
                     [(ngModel)]="healthPopupValue"
                     (keydown.enter)="confirmHealthPopup()" (keydown.escape)="closeHealthPopup()" />
            </div>
            <div class="hp-popup-row">
              <label class="hp-popup-lbl"><span class="app-icon i-stability"></span> Stabilität</label>
              <input class="hp-popup-input" type="number" min="0" [(ngModel)]="healthPopupStability"
                     (keydown.enter)="confirmHealthPopup()" />
            </div>
            <div class="hp-popup-result">
              Tatsächlicher Schaden: <strong>{{ healthPopupDamage }}</strong>
            </div>
            <button class="hp-popup-go damage" (click)="confirmHealthPopup()">−{{ healthPopupDamage }} LP</button>
          }
          <button class="hp-popup-close" (click)="closeHealthPopup()">✕</button>
        </div>
      }

      @if (maxMana > 0) {
        <div class="res-row">
          <span class="res-icon"><span class="app-icon i-mana"></span></span>
          <span class="res-label">Mana</span>
          <div class="res-controls">
            <button class="res-btn minus" (click)="adjustResource('mana', -1)">−</button>
            <input class="res-input" type="number"
              [value]="currentMana"
              (input)="setResource('mana', $event)"
              min="0" [max]="maxMana" />
            <button class="res-btn plus" (click)="adjustResource('mana', 1)">+</button>
          </div>
          <span class="res-max">/ {{ maxMana }}</span>
        </div>
        <div class="res-bar-wrap"><div class="res-bar mana" [style.width.%]="manaPct()"></div></div>
      }

      @if (maxEnergy > 0) {
        <div class="res-row">
          <span class="res-icon"><span class="app-icon i-energy"></span></span>
          <span class="res-label">Energie</span>
          <div class="res-controls">
            <button class="res-btn minus" (click)="adjustResource('energy', -1)">−</button>
            <input class="res-input" type="number"
              [value]="currentEnergy"
              (input)="setResource('energy', $event)"
              min="0" [max]="maxEnergy" />
            <button class="res-btn plus" (click)="adjustResource('energy', 1)">+</button>
          </div>
          <span class="res-max">/ {{ maxEnergy }}</span>
        </div>
        <div class="res-bar-wrap"><div class="res-bar energy" [style.width.%]="energyPct()"></div></div>
      }

      @if (fokusMax > 0) {
        <div class="res-row" title="Freier Fokus / Maximum — laufende Zauber binden Fokus">
          <span class="res-icon"><span class="app-icon i-focus"></span></span>
          <span class="res-label">Fokus</span>
          <div class="res-controls">
            <span class="res-fokus-val">{{ fokusAvailable }}</span>
          </div>
          <span class="res-max">/ {{ fokusMax }}</span>
        </div>
        <div class="res-bar-wrap"><div class="res-bar fokus" [style.width.%]="fokusPct()"></div></div>
      }
    </div>

    <!-- Key Stats: icon-only so all fit in the narrow panel (tooltip has the full label). -->
    @if (editMode()) {
    <!-- Edit mode: same row, every value an input. Effektivität/Stabilität show even at 0. -->
    <div class="key-stats-row editing">
      <label class="key-stat-item" [title]="npc?.body?.useWeaponEffizienz ? 'Effektivität (Waffe + Bonus)' : 'Effektivität (angeboren)'">
        <span class="app-icon i-effektivity key-stat-ico"></span>
        <input class="key-stat-input" type="number" min="0" [value]="weaponEfficiency" (change)="editEffizienz($event)" />
      </label>
      <label class="key-stat-item" [title]="npc?.body?.useArmorStabilitaet ? 'Stabilität (Rüstung + Bonus)' : 'Stabilität (angeboren)'">
        <span class="app-icon i-stability key-stat-ico"></span>
        <input class="key-stat-input" type="number" min="0" [value]="totalStability" (change)="editStabilitaet($event)" />
      </label>
      <label class="key-stat-item" title="Grundbonus">
        <span class="app-icon i-grundbonus key-stat-ico"></span>
        <input class="key-stat-input" type="number" [value]="panelGrundbonus" (change)="editDerived('grundbonus', $event)" />
      </label>
      <label class="key-stat-item" title="Reaktionswert (niedriger ist besser)">
        <span class="app-icon i-reaction key-stat-ico"></span>
        <input class="key-stat-input" type="number" [value]="panelReaktion" (change)="editDerived('reaktion', $event)" />
      </label>
      <label class="key-stat-item" title="Bewegungsgeschwindigkeit">
        <span class="app-icon i-movement key-stat-ico"></span>
        <input class="key-stat-input" type="number" min="0" [value]="panelMovement" (change)="editDerived('bewegung', $event)" />
      </label>
    </div>
    } @else {
    <div class="key-stats-row">
      @if (weaponEfficiency > 0) {
        <div class="key-stat-item" title="Waffeneffizienz der gewählten Waffe">
          <span class="app-icon i-effektivity key-stat-ico"></span>
          <span class="key-stat-val">{{ weaponEfficiency }}</span>
        </div>
      }
      @if (totalStability > 0) {
        <div class="key-stat-item" title="Verteidigung (Summe Stabilität ÷ 5)">
          <span class="app-icon i-stability key-stat-ico"></span>
          <span class="key-stat-val">{{ totalStability }}</span>
        </div>
      }
      <div class="key-stat-item" title="Grundbonus">
        <span class="app-icon i-grundbonus key-stat-ico"></span>
        <span class="key-stat-val">{{ panelGrundbonus }}</span>
      </div>
      <div class="key-stat-item" title="Reaktionswert">
        <span class="app-icon i-reaction key-stat-ico"></span>
        <span class="key-stat-val">{{ panelReaktion }}</span>
      </div>
      <div class="key-stat-item" title="Bewegungsgeschwindigkeit">
        <span class="app-icon i-movement key-stat-ico"></span>
        <span class="key-stat-val">{{ panelMovement }}</span>
      </div>
    </div>
    }

    <!-- Weapon picker: the weapon slot stacks, so choose which blade the Effektivität refers to. -->
    @if (wieldedWeapons.length > 1) {
      <div class="weapon-choice">
        @for (w of wieldedWeapons; track $index) {
          <button class="wc-btn" [class.active]="isWeaponChoice($index)"
                  (click)="setWeaponChoice($index)" [title]="w.label + ' — Effektivität ' + w.effectivity">
            {{ w.label }} <span class="wc-eff">{{ w.effectivity }}</span>
          </button>
        }
        <button class="wc-btn wc-both" [class.active]="isWeaponChoice('both')"
                (click)="setWeaponChoice('both')" title="Beide Waffen zusammen">
          Beide <span class="wc-eff">{{ chosenWeaponEfficiency }}</span>
        </button>
      </div>
    }
    }<!-- /Aktionen-Kopf -->

    <div class="panel-body">

      @if (canViewStats && activeTab() === 'actions') {

        <!-- Schnellwürfe -->
        @if (editMode()) {
        <!-- Edit mode: the base values (before skills and effects), editable in place. -->
        <div class="section-header"><span class="app-icon i-draw"></span> Grundwerte bearbeiten</div>
        <div class="stats-grid">
          @for (stat of baseStats; track stat.key) {
            <label class="stat-roll-btn stat-edit">
              <span class="stat-lbl">{{ stat.label }}</span>
              <input class="stat-edit-input" type="number" min="1" [value]="stat.value"
                     (change)="editStat(stat.key, $event)" (keydown.enter)="$any($event.target).blur()" />
              <span class="stat-mod" [class.mod-good]="diceBonus(stat.value) < 0" [class.mod-bad]="diceBonus(stat.value) > 0">
                {{ diceBonus(stat.value) >= 0 ? '+' : '' }}{{ diceBonus(stat.value) }}
              </span>
            </label>
          }
        </div>
        } @else {
        <div class="section-header"><span class="app-icon i-effektivity"></span> Schnellwürfe</div>
        <div class="stats-grid">
          @for (stat of stats; track stat.label) {
            <button class="stat-roll-btn" (click)="rollStat(stat)"
              title="1d20 {{ stat.bonus >= 0 ? '+' : '' }}{{ stat.bonus }}">
              <span class="stat-lbl">{{ stat.label }}</span>
              <span class="stat-val">{{ stat.value }}</span>
              <span class="stat-mod" [class.mod-good]="stat.bonus < 0" [class.mod-bad]="stat.bonus > 0">
                {{ stat.bonus >= 0 ? '+' : '' }}{{ stat.bonus }}
              </span>
            </button>
          }
        </div>
        }

        <!-- Freier Wurf -->
        <div class="section-header"><span class="app-icon i-dice"></span> Freier Wurf</div>
        <div class="free-roll-section">
          <button class="open-dice-btn" (click)="openDiceRoller()"><span class="app-icon i-dice"></span> Würfelansicht öffnen</button>
          <!-- Always available: unarmed attacks are valid, the GM just fills in Effektivität. -->
          <button class="open-dice-btn dmg-btn" (click)="openDamageRoller()"><span class="app-icon i-effektivity"></span> Schaden würfeln</button>
        </div>

        <!-- Alle Fertigkeiten & Zauber Vollansicht -->
        @if (allSkills.length > 0 || spells.length > 0) {
          <div class="free-roll-section">
            <button class="open-dice-btn abilities-btn" (click)="openAbilitiesOverlay()"><span class="app-icon i-spell"></span> Fertigkeiten &amp; Zauber (Vollansicht)</button>
          </div>
        }

        <!-- Leise melden: nur GM und der Spieler selbst sehen das Leuchten. -->
        <div class="free-roll-section">
          <button class="open-dice-btn wants-act-btn" [class.active]="!!token.wantsToAct"
                  (click)="toggleWantsToAct()"
                  [title]="token.wantsToAct
                    ? 'Meldung zurücknehmen'
                    : 'Der Spielleitung leise zeigen, dass du etwas tun möchtest — nur sie sieht es'">
            <span class="app-icon i-active"></span>
            {{ token.wantsToAct ? (isGM ? 'Meldung erledigt' : 'Meldung zurücknehmen') : 'Ich möchte was tun' }}
          </button>
        </div>

        @if (stats.length === 0) {
          <div class="empty-rolls">Keine Daten für diesen Token</div>
        }
      }

      @if (canViewStats && activeTab() === 'rolls') {
        <div class="roll-history">
          @if (rolls.length === 0) {
            <div class="empty-rolls">Noch keine Würfe in dieser Sitzung</div>
          }
          @for (roll of displayRolls; track roll.id) {
            <div class="roll-entry" [class.secret]="roll.isSecret">
              <div class="roll-meta">
                <span class="roll-char">{{ roll.characterName }}</span>
                @if (roll.actionName) { <span class="roll-action-name">{{ roll.actionName }}</span> }
                @if (roll.rollMode) {
                  <span class="roll-mode-badge" [class]="rollModeClass(roll.rollMode)"
                        [title]="rollModeDiscarded(roll.rollModeTotals, roll.rollModeChosen)">{{ roll.rollMode }}</span>
                }
                <span class="roll-time">{{ formatTime(roll.timestamp) }}</span>
              </div>
              <div class="roll-dice-row">
                @for (d of roll.rolls; track $index) {
                  <span class="die-val"
                    [class.crit-low]="d === 1 && roll.diceType === 20"
                    [class.crit-high]="d === roll.diceType && roll.diceType === 20">{{ d }}</span>
                }
                @if (getTotalBonus(roll) !== 0) {
                  <span class="roll-bonus" [class.pos]="getTotalBonus(roll) < 0" [class.neg]="getTotalBonus(roll) > 0">
                    {{ getTotalBonus(roll) > 0 ? '+' : '' }}{{ getTotalBonus(roll) }}
                  </span>
                }
                @if (getRollRawResult(roll) !== null) {
                  <span class="roll-eq">{{ getRollRawResult(roll) }} → <strong>{{ getRollDisplayResult(roll) }}</strong> <span class="roll-stab">(<span class="app-icon i-stability"></span>{{ roll.stabilitaet }})</span></span>
                } @else {
                  <span class="roll-eq">= <strong>{{ getRollDisplayResult(roll) }}</strong></span>
                }
              </div>
            </div>
          }
        </div>
      }

      <!-- ── Aussehen (für alle, auch bei fremden Token) ── -->
      @if (activeTab() === 'aussehen') {
        <div class="aussehen-tab">

          <!-- Rename — not for a player looking at an NSC whose name is still hidden. -->
          @if (!nameHiddenForViewer(token)) {
            <div class="section-header">📛 Name</div>
            <div class="aussehen-row">
              <input class="fx-input name-input" [(ngModel)]="localName" placeholder="Token-Name" />
              <button class="action-btn" (click)="saveName()">Speichern</button>
            </div>
          }

          <!-- Scale -->
          <div class="section-header"><span class="app-icon i-ruler"></span> Skalierung</div>
          <div class="aussehen-row uniform-row">
            <label class="fx-check">
              <input type="checkbox" [(ngModel)]="uniformScale" /> Einheitlich
            </label>
            <div class="scale-quick-btns">
              <button class="quick-btn" (click)="adjustScale(-0.25)">−¼</button>
              <input type="number" class="fx-input scale-number-input"
                [value]="uniformScale ? localScaleX : localScaleX"
                min="0.1" max="20" step="0.1"
                (change)="onScaleInputChange($any($event.target).value)" />
              <button class="quick-btn" (click)="adjustScale(0.25)">+¼</button>
            </div>
          </div>
          @if (!uniformScale) {
            <div class="aussehen-slider-row">
              <span class="slider-label">X</span>
              <input type="range" class="slider" min="0.1" max="10" step="0.05"
                [value]="localScaleX" (input)="localScaleX = +$any($event.target).value; applyCosmetic()" />
              <span class="slider-val">{{ localScaleX.toFixed(2) }}</span>
            </div>
            <div class="aussehen-slider-row">
              <span class="slider-label">Y</span>
              <input type="range" class="slider" min="0.1" max="10" step="0.05"
                [value]="localScaleY" (input)="localScaleY = +$any($event.target).value; applyCosmetic()" />
              <span class="slider-val">{{ localScaleY.toFixed(2) }}</span>
            </div>
          } @else {
            <div class="aussehen-slider-row">
              <span class="slider-label">Scale</span>
              <input type="range" class="slider" min="0.1" max="10" step="0.05"
                [value]="localScaleX" (input)="localScaleX = +$any($event.target).value; localScaleY = localScaleX; applyCosmetic()" />
              <span class="slider-val">{{ localScaleX.toFixed(2) }}</span>
            </div>
          }

          <!-- Rotation -->
          <div class="section-header">🔄 Drehung</div>
          <div class="aussehen-slider-row">
            <span class="slider-label">°</span>
            <input type="range" class="slider" min="0" max="360" step="1"
              [value]="localRotation" (input)="localRotation = +$any($event.target).value; applyCosmetic()" />
            <span class="slider-val">{{ localRotation }}°</span>
          </div>
          <div class="rotation-btns">
            <button class="quick-btn" (click)="rotateBy(-60)" title="-60°">↺ 60°</button>
            <button class="quick-btn" (click)="rotateBy(60)" title="+60°">↻ 60°</button>
            <button class="quick-btn" (click)="localRotation = 0; applyCosmetic()" title="Reset">Reset</button>
          </div>

          <!-- Image mode -->
          <div class="section-header"><span class="app-icon i-image"></span> Bildmodus</div>
          <div class="imagemode-row">
            <button class="mode-btn" [class.active]="localImageMode === 'fill'" (click)="localImageMode = 'fill'; applyCosmetic()">Füllen</button>
            <button class="mode-btn" [class.active]="localImageMode === 'stretch'" (click)="localImageMode = 'stretch'; applyCosmetic()">Strecken</button>
          </div>

          <!-- Custom portrait -->
          <div class="section-header"><span class="app-icon i-image"></span> Portrait</div>
          @if (token.customPortraitData) {
            <div class="portrait-preview-row">
              <img [src]="token.customPortraitData" class="portrait-preview" alt="Portrait" />
              <button class="quick-btn danger-btn" (click)="clearCustomPortrait()"
                      title="Eigenes Bild entfernen — der Token zeigt wieder sein Originalbild">Zurück zum Original</button>
            </div>
          }
          <!-- Upload portrait -->
          <div class="aussehen-row">
            <label class="add-fx-btn upload-portrait-label" style="cursor:pointer;">
              <span class="app-icon i-folder"></span> Bild hochladen
              <input type="file" accept="image/*" style="display:none" (change)="uploadPortrait($event)" />
            </label>
          </div>
          <!-- Draw portrait: full-screen painter -->
          <button class="add-fx-btn draw-btn" (click)="openDrawCanvas()">
            <span class="app-icon i-draw"></span> {{ token.customPortraitData ? 'Zeichnung bearbeiten' : 'Auf Token zeichnen' }}
          </button>
          @if (showDrawCanvas()) {
            <app-token-draw-editor
              [title]="headerName(token)"
              [initialImage]="token.customPortraitData ?? null"
              [originalSrc]="drawOriginalSrc"
              (save)="saveDrawCanvas($event)"
              (cancel)="closeDrawCanvas()" />
          }

        </div>
      }

      <!-- ── Verknüpfung Tab ── -->
      @if (canViewStats && activeTab() === 'linked') {
        <div class="linked-tab">

          <!-- Parent info -->
          @if (token.parentTokenId) {
            <div class="linked-parent-info">
              <span class="fx-icon"><span class="app-icon i-tokenlink"></span></span>
              <span>Verknüpft mit: <strong>{{ getParentName() }}</strong></span>
              <span class="linked-type-badge">{{ getLinkedTypeLabel(token!.linkedTokenType) }}</span>
              <button class="fx-remove-btn" (click)="detachFromParent()" title="Trennen">Trennen</button>
            </div>
          }

          <!-- Children list -->
          @if (linkedChildren.length > 0) {
            <div class="section-header">Verknüpfte Token</div>
            @for (child of linkedChildren; track child.id) {
              <div class="fx-entry">
                <span class="fx-icon"><span class="app-icon i-tokenlink"></span></span>
                <span class="fx-name">{{ child.name }}</span>
                <span class="linked-type-badge">{{ getLinkedTypeLabel(child.linkedTokenType) }}</span>
                <button class="fx-remove-btn" (click)="detachChild(child.id)" title="Trennen">Trennen</button>
              </div>
            }
          }

          <!-- Create new linked token via drag -->
          <div class="section-header">Neuer verknüpfter Token</div>
          <div class="linked-drag-types">
            <div class="linked-drag-card"
                 draggable="true"
                 (dragstart)="onLinkedDragStart($event, 'free')"
                 title="Frei – Folgt dem Eltern-Token nicht automatisch">
              <span class="linked-drag-icon"><span class="app-icon i-tokenlink"></span></span>
              <div class="linked-drag-info">
                <span class="linked-drag-label">Frei</span>
                <span class="linked-drag-sub">Freie Platzierung</span>
              </div>
              <span class="linked-drag-arrow">⋮⋮</span>
            </div>
            <div class="linked-drag-card"
                 draggable="true"
                 (dragstart)="onLinkedDragStart($event, 'keepDistance')"
                 title="Abstand – Hält denselben Abstand zum Eltern-Token">
              <span class="linked-drag-icon"><span class="app-icon i-ruler"></span></span>
              <div class="linked-drag-info">
                <span class="linked-drag-label">Abstand</span>
                <span class="linked-drag-sub">Gleicher Abstand</span>
              </div>
              <span class="linked-drag-arrow">⋮⋮</span>
            </div>
            <div class="linked-drag-card"
                 draggable="true"
                 (dragstart)="onLinkedDragStart($event, 'keepOffset')"
                 title="Versatz – Hält denselben relativen Versatz zum Eltern-Token">
              <span class="linked-drag-icon">🔄</span>
              <div class="linked-drag-info">
                <span class="linked-drag-label">Versatz</span>
                <span class="linked-drag-sub">Relativer Versatz</span>
              </div>
              <span class="linked-drag-arrow">⋮⋮</span>
            </div>
          </div>

        </div>
      }

      <!-- ── Ausrüstung Tab ── -->
      @if (canViewStats && activeTab() === 'equipment') {
        <div class="equip-tab">
          @if (equipment.length === 0) {
            <div class="empty-rolls">Keine Ausrüstung vorhanden</div>
          } @else {
            @for (item of equipment; track item.name) {
              <div class="equip-entry"
                [class.equip-entry--weapon]="item.itemType === 'weapon'"
                [class.equip-entry--armor]="item.itemType === 'armor'">
                <div class="equip-top">
                  <span class="equip-type-icon"><span class="app-icon" [class.i-effektivity]="item.itemType === 'weapon'" [class.i-stability]="item.itemType === 'armor'" [class.i-equipment]="item.itemType !== 'weapon' && item.itemType !== 'armor'"></span></span>
                  <span class="equip-name">{{ item.lost ? '[Verloren] ' : '' }}{{ item.name }}</span>
                  @if (item.broken) { <span class="equip-broken-badge">💔 Kaputt</span> }
                </div>
                @if (item.itemType === 'weapon' && item.efficiency !== undefined) {
                  <div class="equip-stat-row">
                    <span class="equip-stat-label"><span class="app-icon i-effektivity"></span> Effizienz</span>
                    <span class="equip-stat-val">{{ itemEffectivity(item) }}</span>
                  </div>
                }
                @if (item.itemType === 'armor' && item.stability !== undefined) {
                  <div class="equip-stat-row">
                    <span class="equip-stat-label"><span class="app-icon i-stability"></span> Stabilität</span>
                    <span class="equip-stat-val">{{ item.stability }}</span>
                  </div>
                }
                @if (isConstructItem(item)) {
                  @if (constructStabilityOf(item); as stab) {
                    <div class="equip-stat-row">
                      <span class="equip-stat-label"><span class="app-icon i-stability"></span> Stabilität (gesamt)</span>
                      <span class="equip-stat-val">{{ stab }}</span>
                    </div>
                  }
                  @for (w of constructWeaponsOf(item); track $index) {
                    <div class="equip-stat-row">
                      <span class="equip-stat-label"><span class="app-icon i-effektivity"></span> {{ w.label }}</span>
                      <span class="equip-stat-val">{{ w.effectivity }}</span>
                    </div>
                  }
                }
                @if (item.description) {
                  <div class="equip-desc">{{ item.description }}</div>
                }
              </div>
            }
          }

          @if (tokenPurse) {
            <div class="equip-section-label">Cetris</div>
            <div class="equip-entry">
              <div class="equip-top">
                <span class="equip-type-icon"><span class="app-icon i-currency"></span></span>
                <span class="equip-name">{{ tokenPurse }}</span>
              </div>
            </div>
          }

          <!-- Inventar: die Beute, die der NSC bei sich hat (pro Token, nicht pro Statblock) -->
          @if (inventory.length > 0) {
            <div class="equip-section-label">Inventar</div>
            @for (item of inventory; track $index) {
              <div class="equip-entry">
                <div class="equip-top">
                  <span class="equip-type-icon"><span class="app-icon i-item"></span></span>
                  <span class="equip-name">{{ item.name }}</span>
                  @if (item.stackable && (item.amount ?? 1) > 1) {
                    <span class="equip-amount">×{{ item.amount }}</span>
                  }
                </div>
                @if (item.description) {
                  <div class="equip-desc">{{ item.description }}</div>
                }
              </div>
            }
          }
        </div>
      }

    </div><!-- /panel-body -->

    <!-- ── Würfelansicht Overlay ── -->
    @if (showDiceRoller() && rollerSheet) {
      <div class="dice-overlay-backdrop" (click)="showDiceRoller.set(false)">
        <div class="dice-overlay-panel" (click)="$event.stopPropagation()">
          <button class="dice-overlay-close" (click)="showDiceRoller.set(false)" title="Schließen">✕</button>
          <app-dice-roller [sheet]="rollerSheet" (close)="showDiceRoller.set(false)"></app-dice-roller>
        </div>
      </div>
    }

    <!-- ── Schaden würfeln Overlay ── -->
    @if (showDamageRoller()) {
      <div class="dice-overlay-backdrop" (click)="showDamageRoller.set(false)">
        <div class="dice-overlay-panel" (click)="$event.stopPropagation()">
          <button class="dice-overlay-close" (click)="showDamageRoller.set(false)" title="Schließen">✕</button>
          <app-damage-calculator
            [worldName]="worldName"
            [characterName]="character?.name ?? npc?.name ?? 'Spielleiter'"
            [characterId]="character?.id ?? token.id ?? 'dm'"
            [initialEffektivitaet]="weaponEfficiency > 0 ? weaponEfficiency : undefined"
            [weapons]="damageWeaponOptions"
            (close)="showDamageRoller.set(false)">
          </app-damage-calculator>
        </div>
      </div>
    }

    <!-- ── Fertigkeiten & Zauber Vollansicht ── -->
    @if (showAbilitiesOverlay() && diceSheet) {
      <app-spellcast-window
        [sheet]="diceSheet"
        [defaultTab]="currentAbilityTab"
        [initialSpellId]="pendingCastSpellId"
        (patch)="handleAbilitiesPatch($event)"
        (tabChange)="onAbilityTabChange($event)"
        (close)="showAbilitiesOverlay.set(false); pendingCastSpellId = null">
      </app-spellcast-window>
    }

  }

</div>
  `,
  styles: [`
    /* Weapon picker (weapon slot stacks: first / second / both) */
    .weapon-choice {
      display: flex; flex-wrap: wrap; gap: 4px;
      padding: 4px 8px 6px;
    }
    .wc-btn {
      display: inline-flex; align-items: center; gap: 5px;
      max-width: 100%;
      padding: 2px 8px;
      background: #0f1829;
      border: 1px solid var(--border, #2d3748);
      border-radius: 999px;
      color: var(--text-muted, #9ca3af);
      font-size: 0.68rem;
      cursor: pointer;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      transition: border-color 0.15s, color 0.15s;
    }
    .wc-btn:hover { color: var(--text, #e5e7eb); border-color: #f59e0b; }
    .wc-btn.active { border-color: #f59e0b; color: #fbbf24; background: rgba(245, 158, 11, 0.12); }
    .wc-eff { font-weight: 800; color: #fbbf24; }
    .wc-btn.wc-both.active { background: rgba(245, 158, 11, 0.2); }

    .char-panel {
      height: 100%;
      width: 100%;
      background: #111827;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      font-family: inherit;
      color: #e5e7eb;
    }

    /* ---- Panel Header / Token Header ---- */
    .panel-header {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 10px 12px;
      background: #1e293b;
      border-bottom: 1px solid #334155;
      flex-shrink: 0;
    }
    .panel-title {
      font-size: 13px;
      font-weight: 700;
      color: #94a3b8;
      letter-spacing: 0.05em;
      text-transform: uppercase;
    }

    .token-header {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      background: #1e293b;
      border-bottom: 1px solid #334155;
      flex-shrink: 0;
    }
    .privacy-notice {
      padding: 24px 16px;
      text-align: center;
      color: #94a3b8;
      font-size: 0.9rem;
    }
    .token-portrait {
      flex-shrink: 0;
      width: 36px;
      height: 36px;
      border-radius: 50%;
      object-fit: cover;
      border: 2px solid #6366f1;
    }
    .token-portrait-placeholder {
      width: 36px;
      height: 36px;
      border-radius: 50%;
      background: #374151;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 16px;
      font-weight: 700;
      color: #9ca3af;
      border: 2px solid #4b5563;
      flex-shrink: 0;
    }
    .token-header-main {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .token-name {
      font-size: 14px;
      font-weight: 700;
      line-height: 1.25;
      color: #f1f5f9;
      /* Full name, wrapped if needed — never cut off. */
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .token-header-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .npc-level { display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0; font-size: 11px; font-weight: 600; color: #94a3b8; }
    .npc-level-input {
      width: 42px; padding: 2px 4px; text-align: center;
      background: #0f172a; border: 1px solid #374151; border-radius: 4px;
      color: #f1f5f9; font-size: 12px; font-weight: 700;
    }
    .npc-level-input:focus { outline: none; border-color: var(--accent, #8b5cf6); }
    .npc-reroll-btn {
      background: none; border: 1px solid #374151; color: #94a3b8; border-radius: 4px;
      width: 24px; height: 24px; cursor: pointer; flex-shrink: 0;
      display: flex; align-items: center; justify-content: center;
      transition: background 0.15s, color 0.15s;
    }
    .npc-reroll-btn:hover { background: #374151; color: var(--accent, #8b5cf6); }
    .npc-reroll-btn.active { background: var(--accent, #8b5cf6); border-color: var(--accent, #8b5cf6); color: #fff; }
    .token-name-input {
      flex: 1; min-width: 0; padding: 3px 6px;
      background: #0f172a; border: 1px solid var(--accent, #8b5cf6); border-radius: 4px;
      color: #f1f5f9; font-size: 14px; font-weight: 700;
    }
    .token-name-input:focus { outline: none; }
    /* Edit mode: same tiles, values become inputs. */
    .key-stats-row.editing .key-stat-item { border-color: var(--accent, #8b5cf6); cursor: text; }
    .key-stat-input, .stat-edit-input {
      width: 100%; min-width: 0; padding: 0; margin-left: auto;
      background: transparent; border: none; text-align: right;
      color: #f1f5f9; font-size: 14px; font-weight: 800;
      -moz-appearance: textfield;
    }
    .stat-edit-input { text-align: center; font-size: 15px; font-weight: 700; }
    .key-stat-input:focus, .stat-edit-input:focus { outline: none; background: #0f172a; border-radius: 3px; }
    .key-stat-input::-webkit-inner-spin-button, .stat-edit-input::-webkit-inner-spin-button { -webkit-appearance: none; }
    .stat-roll-btn.stat-edit { cursor: text; border-color: var(--accent, #8b5cf6); }
    .stat-roll-btn.stat-edit:hover { transform: none; }

    /* ---- Resources ---- */
    .resources {
      padding: 8px 10px 4px;
      background: #1a2332;
      border-bottom: 1px solid #2d3748;
      flex-shrink: 0;
    }
    .res-row {
      display: flex;
      align-items: center;
      gap: 4px;
      margin-bottom: 2px;
    }
    .res-icon { font-size: 12px; flex-shrink: 0; }
    .res-label {
      font-size: 10px;
      font-weight: 700;
      color: #9ca3af;
      width: 42px;
      flex-shrink: 0;
    }
    .res-controls {
      display: flex;
      align-items: center;
      gap: 2px;
      flex: 1;
    }
    .res-btn {
      width: 20px;
      height: 20px;
      border-radius: 3px;
      border: 1px solid #374151;
      background: #1f2937;
      color: #d1d5db;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s;
      flex-shrink: 0;
      padding: 0;
      line-height: 1;
    }
    .res-btn.minus:hover { background: #7f1d1d; border-color: #ef4444; }
    .res-btn.plus:hover { background: #14532d; border-color: #22c55e; }

    /* Health gain / damage popup */
    .hp-popup {
      position: relative;
      margin: 6px 0 2px;
      padding: 8px 10px 10px;
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .hp-popup.damage { border-color: #7f1d1d; }
    .hp-popup-title {
      display: flex; align-items: center; gap: 5px;
      font-size: 11px; font-weight: 800; color: #cbd5e1; text-transform: uppercase; letter-spacing: 0.03em;
    }
    .hp-popup.damage .hp-popup-title { color: #fca5a5; }
    .hp-popup-row { display: flex; align-items: center; gap: 6px; }
    .hp-popup-lbl { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: #9ca3af; min-width: 62px; }
    .hp-popup-input {
      flex: 1; min-width: 0; width: 100%;
      background: #1e293b; border: 1px solid #334155; border-radius: 5px;
      color: #f1f5f9; font-size: 14px; font-weight: 700; padding: 4px 7px;
    }
    .hp-popup-input:focus { outline: none; border-color: #60a5fa; }
    .hp-popup-result { font-size: 12px; color: #cbd5e1; text-align: center; }
    .hp-popup-result strong { color: #fca5a5; font-size: 15px; }
    .hp-popup-go {
      border: none; border-radius: 6px; cursor: pointer;
      font-size: 13px; font-weight: 800; padding: 6px 10px; color: #fff;
    }
    .hp-popup-go.gain { background: #15803d; }
    .hp-popup-go.gain:hover { background: #16a34a; }
    .hp-popup-go.damage { background: #b91c1c; }
    .hp-popup-go.damage:hover { background: #dc2626; }
    .hp-popup-close {
      position: absolute; top: 5px; right: 6px;
      background: none; border: none; color: #64748b; cursor: pointer; font-size: 12px; line-height: 1;
    }
    .hp-popup-close:hover { color: #e5e7eb; }
    .res-input {
      width: 46px;
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 3px;
      color: #f1f5f9;
      font-size: 12px;
      text-align: center;
      padding: 2px 4px;
      flex: 1;
      min-width: 0;
    }
    .res-input:focus { outline: none; border-color: #6366f1; }
    .res-max {
      font-size: 10px;
      color: #6b7280;
      flex-shrink: 0;
    }
    .res-bar-wrap {
      height: 4px;
      background: #1f2937;
      border-radius: 2px;
      margin-bottom: 6px;
      overflow: hidden;
    }
    .res-bar {
      height: 100%;
      border-radius: 2px;
      transition: width 0.3s ease;
    }
    .res-bar.hp { background: linear-gradient(90deg, #ef4444, #f87171); }
    .res-bar.mana { background: linear-gradient(90deg, #6366f1, #818cf8); }
    .res-bar.energy { background: linear-gradient(90deg, #eab308, #fde047); }

    /* ---- Panel Tabs ---- */
    .panel-tabs {
      display: flex;
      background: #0f172a;
      border-bottom: 1px solid #334155;
      flex-shrink: 0;
    }
    .ptab {
      flex: 1;
      padding: 7px 4px;
      background: transparent;
      border: none;
      color: #6b7280;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.15s;
    }
    .ptab:hover { color: #d1d5db; background: #1e293b; }
    .ptab.active {
      color: #818cf8;
      background: #1e293b;
      border-bottom: 2px solid #6366f1;
    }

    /* ---- Panel Body (scrollable) ---- */
    .panel-body {
      flex: 1;
      overflow-y: auto;
      overflow-x: hidden;
      padding: 0;
    }
    .panel-body::-webkit-scrollbar { width: 4px; }
    .panel-body::-webkit-scrollbar-track { background: #0f172a; }
    .panel-body::-webkit-scrollbar-thumb { background: #334155; border-radius: 2px; }


    /* Fokus row: read-only (derived), so a value instead of the ± input */
    .res-fokus-val { min-width: 40px; text-align: center; font-size: 13px; font-weight: 700; color: #e2e8f0; }
    .res-bar.fokus { background: #a78bfa; }

    /* ---- Section headers ---- */
    .section-header {
      font-size: 10px;
      font-weight: 700;
      color: #6b7280;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      padding: 8px 10px 4px;
      background: #0f172a;
      position: sticky;
      top: 0;
      z-index: 1;
    }

    /* ---- Stats grid ---- */
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 4px;
      padding: 4px 8px 8px;
    }
    .stat-roll-btn {
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 6px 4px;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 6px;
      cursor: pointer;
      transition: all 0.15s;
      gap: 2px;
    }
    .stat-roll-btn:hover {
      background: #2d3748;
      border-color: #6366f1;
      transform: translateY(-1px);
    }
    .stat-lbl {
      font-size: 9px;
      font-weight: 700;
      color: #94a3b8;
      text-transform: uppercase;
    }
    .stat-val {
      font-size: 15px;
      font-weight: 700;
      color: #f1f5f9;
    }
    .stat-mod {
      font-size: 10px;
      font-weight: 700;
      padding: 1px 4px;
      border-radius: 3px;
    }
    .stat-mod.mod-good { color: #22c55e; background: rgba(34,197,94,0.1); }
    .stat-mod.mod-bad { color: #f87171; background: rgba(248,113,113,0.1); }

    /* ---- Quick dice / free roll ---- */
    .quick-dice-section, .free-roll-section {
      padding: 8px 10px;
      border-bottom: 1px solid #1e293b;
    }
    .dice-type-row {
      display: flex;
      gap: 3px;
      flex-wrap: wrap;
      margin-bottom: 6px;
    }
    .dice-btn {
      padding: 3px 6px;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 4px;
      color: #9ca3af;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.15s;
    }
    .dice-btn:hover { background: #2d3748; color: #d1d5db; }
    .dice-btn.active { background: #4338ca; border-color: #6366f1; color: #e0e7ff; }
    .bonus-roll-row {
      display: flex;
      gap: 6px;
      align-items: center;
    }
    .bonus-input {
      width: 56px;
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 4px;
      color: #f1f5f9;
      font-size: 12px;
      text-align: center;
      padding: 4px 6px;
    }
    .bonus-input:focus { outline: none; border-color: #6366f1; }
    .do-roll-btn {
      flex: 1;
      padding: 5px 8px;
      background: linear-gradient(135deg, #4338ca, #7c3aed);
      border: none;
      border-radius: 5px;
      color: white;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      transition: opacity 0.15s;
    }
    .do-roll-btn:hover { opacity: 0.85; }

    /* ---- Skills ---- */
    .skill-list, .spell-list {
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding: 4px 8px 8px;
    }
    .skill-entry, .spell-entry {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 5px 8px;
      background: #1e293b;
      border: 1px solid #2d3748;
      border-radius: 6px;
      transition: background 0.15s;
    }
    .skill-entry:hover, .spell-entry:hover { background: #243044; }
    .skill-meta, .spell-meta {
      flex: 1;
      display: flex;
      align-items: center;
      gap: 4px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .skill-name, .spell-name {
      font-size: 12px;
      font-weight: 600;
      color: #e2e8f0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .spell-icon { font-size: 13px; flex-shrink: 0; }
    .skill-tag {
      font-size: 9px;
      font-weight: 700;
      padding: 1px 4px;
      border-radius: 3px;
      white-space: nowrap;
    }
    .action-tag { background: rgba(99,102,241,0.2); color: #a5b4fc; border: 1px solid rgba(99,102,241,0.3); }
    .cost-tag { background: rgba(234,179,8,0.15); color: #fde047; border: 1px solid rgba(234,179,8,0.2); }

    .action-btn {
      padding: 4px 8px;
      background: #1f2937;
      border: 1px solid #374151;
      border-radius: 4px;
      color: #9ca3af;
      font-size: 10px;
      font-weight: 700;
      cursor: pointer;
      transition: all 0.15s;
      flex-shrink: 0;
      white-space: nowrap;
    }
    .action-btn:hover { background: #374151; color: #f1f5f9; border-color: #6366f1; }
    .action-btn--active { background: rgba(34,197,94,0.15); border-color: rgba(34,197,94,0.4); color: #4ade80; }
    .action-btn--active:hover { background: rgba(239,68,68,0.15); border-color: rgba(239,68,68,0.4); color: #f87171; }
    .spell-btn:hover { border-color: #8b5cf6; }

    /* ---- Roll History ---- */
    .roll-history {
      flex: 1;
      overflow-y: auto;
      padding: 4px 8px;
    }
    /* GM view without selection: map manager takes most of the height, dice history the rest. */
    .panel-map-manager { flex: 1 1 60%; min-height: 180px; display: flex; flex-direction: column; border-bottom: 1px solid #334155; }
    .roll-history.roll-history--compact { flex: 0 1 35%; min-height: 80px; }
    .roll-history::-webkit-scrollbar { width: 4px; }
    .roll-history::-webkit-scrollbar-track { background: #0f172a; }
    .roll-history::-webkit-scrollbar-thumb { background: #334155; border-radius: 2px; }

    .empty-rolls {
      padding: 20px;
      text-align: center;
      color: #4b5563;
      font-size: 12px;
    }

    .roll-entry {
      padding: 6px 8px;
      background: #1a2130;
      border: 1px solid #1e293b;
      border-radius: 6px;
      margin-bottom: 4px;
      transition: background 0.15s;
    }
    .roll-entry:hover { background: #1e2a3f; }
    .roll-entry.secret { border-color: #5b21b6; }
    .roll-meta {
      display: flex;
      align-items: center;
      gap: 4px;
      margin-bottom: 3px;
      flex-wrap: wrap;
    }
    .roll-char {
      font-size: 11px;
      font-weight: 700;
      color: #818cf8;
    }
    .roll-action-name {
      font-size: 10px;
      color: #f59e0b;
      font-weight: 600;
    }
    .roll-time {
      font-size: 9px;
      color: #4b5563;
      margin-left: auto;
    }
    .roll-dice-row {
      display: flex;
      align-items: center;
      gap: 3px;
      flex-wrap: wrap;
    }
    .die-val {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 20px;
      height: 20px;
      padding: 0 3px;
      background: #1f2937;
      border: 1px solid #374151;
      border-radius: 3px;
      font-size: 11px;
      font-weight: 700;
      color: #d1d5db;
    }
    .die-val.crit-low { background: rgba(34,197,94,0.2); border-color: #22c55e; color: #4ade80; }
    .die-val.crit-high { background: rgba(239,68,68,0.2); border-color: #ef4444; color: #f87171; }
    .roll-bonus { font-size: 11px; font-weight: 700; padding: 0 3px; }
    .roll-bonus.pos { color: #22c55e; }
    .roll-bonus.neg { color: #f87171; }
    .roll-eq { font-size: 12px; color: #d1d5db; margin-left: 4px; }
    .roll-eq strong { color: #fbbf24; font-size: 14px; }

    /* ---- Status Effects Tab ---- */
    .status-tab, .aussehen-tab, .linked-tab {
      padding: 0 0 16px;
    }
    .fx-entry {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 10px;
      background: #1a2130;
      border: 1px solid #1e293b;
      border-radius: 6px;
      margin: 3px 8px;
    }
    .fx-entry.debuff { border-color: #7f1d1d; background: #1f0f0f; }
    .fx-icon { font-size: 14px; flex-shrink: 0; }
    .fx-name { font-size: 12px; font-weight: 600; color: #e2e8f0; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .fx-controls { display: flex; align-items: center; gap: 3px; flex-shrink: 0; }
    .fx-stacks-label, .fx-dur-label { font-size: 9px; color: #6b7280; }
    .fx-btn {
      width: 18px; height: 18px;
      background: #1f2937; border: 1px solid #374151; border-radius: 3px;
      color: #d1d5db; font-size: 13px; font-weight: 700;
      cursor: pointer; display: flex; align-items: center; justify-content: center;
      padding: 0; line-height: 1;
    }
    .fx-btn:hover { background: #374151; }
    .fx-val { font-size: 11px; font-weight: 700; color: #f1f5f9; min-width: 14px; text-align: center; }
    .fx-remove-btn {
      width: 18px; height: 18px;
      background: none; border: 1px solid #374151; border-radius: 3px;
      color: #ef4444; font-size: 10px; font-weight: 700; cursor: pointer;
      display: flex; align-items: center; justify-content: center; padding: 0;
    }
    .fx-remove-btn:hover { background: #7f1d1d; border-color: #ef4444; }
    .add-fx-btn {
      display: block; width: calc(100% - 16px); margin: 6px 8px 0;
      padding: 7px 10px;
      background: #1e293b; border: 1px dashed #334155; border-radius: 6px;
      color: #6b7280; font-size: 12px; font-weight: 600; cursor: pointer;
      text-align: center; transition: all 0.15s;
    }
    .add-fx-btn:hover { border-color: #6366f1; color: #a5b4fc; background: #1e2540; }
    .add-fx-form {
      margin: 4px 8px; padding: 8px; background: #1e293b; border: 1px solid #334155; border-radius: 6px;
      display: flex; flex-direction: column; gap: 6px;
    }
    .form-row { display: flex; gap: 6px; align-items: center; }
    .fx-input {
      background: #0f172a; border: 1px solid #334155; border-radius: 4px;
      color: #f1f5f9; font-size: 12px; padding: 4px 6px;
    }
    .fx-input:focus { outline: none; border-color: #6366f1; }
    .fx-check { display: flex; align-items: center; gap: 4px; font-size: 11px; color: #9ca3af; cursor: pointer; }
    .fx-check input { cursor: pointer; }
    .small-btn { flex: 1; padding: 5px 8px !important; font-size: 11px !important; }

    .scale-number-input {
      width: 52px !important;
      text-align: center;
      font-size: 13px !important;
      font-weight: 700 !important;
      padding: 3px 4px !important;
      -moz-appearance: textfield;
    }
    .scale-number-input::-webkit-outer-spin-button,
    .scale-number-input::-webkit-inner-spin-button { -webkit-appearance: none; }
    .upload-portrait-label {
      display: flex; align-items: center; justify-content: center; gap: 6px;
    }
    /* ---- Aussehen Tab ---- */
    .aussehen-row { display: flex; align-items: center; gap: 8px; padding: 4px 10px 6px; }
    .uniform-row { justify-content: space-between; }
    .scale-quick-btns { display: flex; align-items: center; gap: 6px; }
    .scale-label { font-size: 12px; font-weight: 700; color: #f1f5f9; min-width: 36px; text-align: center; }
    .quick-btn {
      padding: 3px 8px; background: #1e293b; border: 1px solid #334155; border-radius: 4px;
      color: #9ca3af; font-size: 12px; font-weight: 600; cursor: pointer; transition: all 0.15s;
    }
    .quick-btn:hover { background: #2d3748; border-color: #6366f1; color: #e2e8f0; }
    .aussehen-slider-row { display: flex; align-items: center; gap: 8px; padding: 2px 10px 4px; }
    .slider-label { font-size: 10px; font-weight: 700; color: #6b7280; width: 16px; flex-shrink: 0; }
    .slider { flex: 1; accent-color: #6366f1; }
    .slider-val { font-size: 11px; color: #94a3b8; min-width: 36px; text-align: right; }
    .rotation-btns { display: flex; gap: 6px; padding: 2px 10px 6px; }
    .imagemode-row { display: flex; gap: 6px; padding: 4px 10px 6px; }
    .mode-btn {
      flex: 1; padding: 5px 8px; background: #1e293b; border: 1px solid #334155;
      border-radius: 5px; color: #6b7280; font-size: 11px; font-weight: 700; cursor: pointer; transition: all 0.15s;
    }
    .mode-btn:hover { border-color: #6366f1; color: #a5b4fc; }
    .mode-btn.active { background: #312e81; border-color: #6366f1; color: #e0e7ff; }
    .name-input { flex: 1; }
    .portrait-preview-row { display: flex; align-items: center; gap: 8px; padding: 4px 10px; }
    .portrait-preview { width: 48px; height: 48px; border-radius: 6px; object-fit: cover; border: 2px solid #6366f1; }
    .danger-btn { color: #ef4444 !important; border-color: #7f1d1d !important; }
    .danger-btn:hover { background: #7f1d1d !important; color: #fca5a5 !important; }
    .draw-btn { margin-top: 4px; }

    /* ---- Linked Tab ---- */
    .linked-parent-info {
      display: flex; align-items: center; gap: 6px; padding: 6px 10px;
      background: #1a2130; border: 1px solid #1e3a5f; border-radius: 6px; margin: 4px 8px;
    }
    .linked-type-badge {
      font-size: 9px; font-weight: 700; padding: 1px 5px; border-radius: 3px;
      background: rgba(99,102,241,0.2); color: #a5b4fc; border: 1px solid rgba(99,102,241,0.3);
    }
    .linked-drag-hint-info { font-size: 10px; color: #4b5563; font-style: italic; padding: 2px 10px 6px; }
    .linked-drag-types { display: flex; flex-direction: column; gap: 4px; padding: 2px 8px 6px; }
    .linked-drag-card {
      display: flex; align-items: center; gap: 8px;
      padding: 7px 10px; background: #1a2130;
      border: 1px solid #2d3748; border-radius: 6px;
      cursor: grab; transition: border-color 0.15s, background 0.15s;
      user-select: none;
    }
    .linked-drag-card:hover:not(.linked-drag-card--disabled) {
      background: #1e293b; border-color: #8b5cf6;
    }
    .linked-drag-card--disabled { opacity: 0.4; cursor: not-allowed; }
    .linked-drag-icon { font-size: 16px; flex-shrink: 0; }
    .linked-drag-info { display: flex; flex-direction: column; flex: 1; min-width: 0; }
    .linked-drag-label { font-size: 12px; font-weight: 700; color: #e5e7eb; }
    .linked-drag-sub { font-size: 9px; color: #6b7280; }
    .linked-drag-arrow { font-size: 14px; color: #4b5563; flex-shrink: 0; letter-spacing: 1px; }

    /* ---- Key Stats Row (Weapon Efficiency + Defense) ---- */
    .key-stats-row {
      display: flex; flex-wrap: wrap; gap: 5px; padding: 6px 8px;
      background: #0f172a; border-bottom: 1px solid #1e293b; flex-shrink: 0;
    }
    .key-stat-item {
      display: flex; align-items: center; gap: 4px; flex: 1 1 auto; min-width: 0;
      background: #1a2130; border: 1px solid #2d3748; border-radius: 6px; padding: 4px 7px;
    }
    .key-stat-label { font-size: 10px; font-weight: 700; color: #9ca3af; }
    .key-stat-ico { font-size: 15px; color: #9ca3af; }
    /* Colour-coded so each stat reads at a glance */
    .key-stat-ico.i-stability, .key-stat-ico.i-effektivity { color: #3b82f6; }
    .key-stat-ico.i-grundbonus { color: #eab308; }
    .key-stat-ico.i-reaction { color: #a78bfa; }
    .key-stat-ico.i-movement { color: #34d399; }
    .key-stat-val { font-size: 14px; font-weight: 800; color: #f1f5f9; margin-left: auto; }

    /* ---- Open Dice Button ---- */
    .open-dice-btn {
      display: block; width: 100%; padding: 9px 12px;
      background: #1e293b; border: 1px solid #4338ca; border-radius: 6px;
      color: #a5b4fc; font-size: 13px; font-weight: 700; cursor: pointer;
      text-align: center; transition: all 0.15s;
    }
    .open-dice-btn:hover { background: #2d3748; border-color: #6366f1; color: #e0e7ff; }
    .open-dice-btn.dmg-btn { background: rgba(220,38,38,0.1); border-color: #991b1b; color: #fca5a5; margin-top: 6px; }
    .open-dice-btn.dmg-btn:hover { background: rgba(220,38,38,0.2); border-color: #ef4444; color: #fecaca; }
    .open-dice-btn.abilities-btn { background: rgba(99,102,241,0.1); border-color: #4f46e5; color: #c7d2fe; }
    .open-dice-btn.abilities-btn:hover { background: rgba(99,102,241,0.2); border-color: #6366f1; color: #e0e7ff; }
    .open-dice-btn.wants-act-btn { background: rgba(245,158,11,0.08); border-color: #92400e; color: #fcd34d; }
    .open-dice-btn.wants-act-btn:hover { background: rgba(245,158,11,0.16); border-color: #f59e0b; }
    .open-dice-btn.wants-act-btn.active { background: #f59e0b; border-color: #fbbf24; color: #1c1206; font-weight: 700; }

    /* ---- Lobby Skill Cards ---- */
    .skill-cards-list { display: flex; flex-direction: column; gap: 4px; padding: 2px 8px 8px; }
    .lsc {
      border-radius: 6px; overflow: hidden; border: 1px solid #2d3748;
      background: #1a2130; transition: box-shadow 0.15s, border-color 0.15s;
    }
    .lsc[data-type="active"] { border-color: #3730a3; }
    .lsc[data-type="passive"] { border-color: #166534; }
    .lsc[data-type="stat_bonus"] { border-color: #92400e; }
    .lsc[data-type="dice_bonus"] { border-color: #1e3a5f; }
    .lsc--clickable { cursor: pointer; }
    .lsc--clickable:hover { box-shadow: 0 0 0 2px rgba(99,102,241,0.4); border-color: #4f46e5; }
    .lsc--active { box-shadow: 0 0 0 2px rgba(99,102,241,0.6) !important; border-color: #6366f1 !important; }
    .lsc-bar {
      display: flex; align-items: center; gap: 4px; padding: 5px 8px 4px;
      background: rgba(255,255,255,0.03); flex-wrap: wrap;
    }
    .lsc-type-icon { font-size: 11px; flex-shrink: 0; }
    .lsc-type-lbl {
      font-size: 9px; font-weight: 700; text-transform: uppercase;
      color: #6b7280; letter-spacing: 0.05em; flex-shrink: 0;
    }
    .lsc[data-type="active"] .lsc-type-lbl { color: #818cf8; }
    .lsc[data-type="passive"] .lsc-type-lbl { color: #4ade80; }
    .lsc[data-type="stat_bonus"] .lsc-type-lbl { color: #fbbf24; }
    .lsc[data-type="dice_bonus"] .lsc-type-lbl { color: #38bdf8; }
    .lsc-name {
      flex: 1; font-size: 12px; font-weight: 700; color: #f1f5f9;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .lsc-action-tag {
      font-size: 9px; font-weight: 700; padding: 1px 5px; border-radius: 3px; flex-shrink: 0;
      background: rgba(99,102,241,0.2); color: #a5b4fc; border: 1px solid rgba(99,102,241,0.3);
    }
    .lsc-action-tag[data-action="Reaktion"] { background: rgba(245,158,11,0.2); color: #fbbf24; border-color: rgba(245,158,11,0.3); }
    .lsc-action-tag[data-action="Freie Aktion"] { background: rgba(74,222,128,0.2); color: #4ade80; border-color: rgba(74,222,128,0.3); }
    .lsc-enl { font-size: 11px; color: #fbbf24; flex-shrink: 0; }
    .lsc-active-badge {
      font-size: 9px; font-weight: 700; padding: 1px 5px; border-radius: 3px; flex-shrink: 0;
      background: rgba(99,102,241,0.3); color: #c7d2fe; border: 1px solid rgba(99,102,241,0.4);
    }
    .lsc-desc { font-size: 11px; color: #94a3b8; padding: 3px 8px 4px; line-height: 1.4; }
    .lsc-footer { display: flex; align-items: center; justify-content: space-between; padding: 3px 8px 5px; gap: 6px; }
    .lsc-class { font-size: 9px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.05em; }
    .lsc-cost { font-size: 11px; font-weight: 700; padding: 1px 5px; border-radius: 3px; }
    .lsc-cost[data-resource="mana"] { background: rgba(99,102,241,0.2); color: #c4b5fd; }
    .lsc-cost[data-resource="energy"] { background: rgba(251,191,36,0.2); color: #fcd34d; }
    .lsc-cost[data-resource="life"] { background: rgba(239,68,68,0.2); color: #fca5a5; }

    /* ---- Library Picker ---- */
    .lib-picker { margin: 4px 8px; background: #1e293b; border: 1px solid #334155; border-radius: 6px; overflow: hidden; }
    .lib-picker-search { width: calc(100% - 16px); margin: 8px; display: block; }
    .lib-picker-list { max-height: 220px; overflow-y: auto; }
    .lib-picker-item {
      display: flex; align-items: center; gap: 8px; padding: 6px 10px; cursor: pointer;
      border-top: 1px solid #1e293b; transition: background 0.12s;
    }
    .lib-picker-item:hover { background: #2d3748; }
    .lib-picker-icon { font-size: 14px; flex-shrink: 0; }
    .lib-picker-info { display: flex; flex-direction: column; flex: 1; min-width: 0; }
    .lib-picker-name { font-size: 12px; font-weight: 600; color: #e2e8f0; }
    .lib-picker-dur { font-size: 10px; color: #6b7280; }

    /* ---- Ausrüstung Tab ---- */
    .equip-tab { padding: 4px 8px 12px; }
    .equip-entry { background: #1a2130; border: 1px solid #2d3748; border-radius: 6px; padding: 7px 10px; margin-bottom: 4px; }
    .equip-entry--weapon { border-color: #1e3a5f; }
    .equip-entry--armor { border-color: #1a3a1f; }
    .equip-top { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
    .equip-type-icon { font-size: 13px; flex-shrink: 0; }
    .equip-name { flex: 1; font-size: 12px; font-weight: 700; color: #f1f5f9; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .equip-broken-badge { font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 3px; background: rgba(239,68,68,0.15); color: #fca5a5; border: 1px solid rgba(239,68,68,0.2); flex-shrink: 0; }
    .equip-stat-row { display: flex; align-items: center; justify-content: space-between; margin-bottom: 2px; }
    .equip-stat-label { font-size: 10px; color: #6b7280; }
    .equip-stat-val { font-size: 13px; font-weight: 700; color: #fbbf24; }
    .equip-desc { font-size: 10px; color: #6b7280; margin-top: 3px; line-height: 1.3; }
    .equip-section-label { margin: 10px 0 4px; font-size: 10px; font-weight: 700; letter-spacing: 0.06em;
      text-transform: uppercase; color: #9ca3af; }
    .equip-amount { margin-left: auto; font-size: 10px; font-weight: 600; color: #9ca3af; }

    /* ---- Dice Roller Overlay ---- */
    .dice-overlay-backdrop {
      position: fixed; inset: 0; background: rgba(0,0,0,0.75); z-index: 9999;
      display: flex; align-items: center; justify-content: center;
    }
    .dice-overlay-panel {
      position: relative; max-width: 580px; width: calc(100vw - 32px);
      max-height: calc(100vh - 48px); overflow: auto; background: #111827;
      border-radius: 12px; border: 1px solid #334155;
      box-shadow: 0 20px 60px rgba(0,0,0,0.8);
    }
    .dice-overlay-close {
      position: absolute; top: 10px; right: 10px; z-index: 10;
      background: #1e293b; border: 1px solid #374151; color: #94a3b8;
      border-radius: 4px; width: 28px; height: 28px; cursor: pointer;
      font-size: 14px; display: flex; align-items: center; justify-content: center;
    }
    .dice-overlay-close:hover { background: #374151; color: #ef4444; }
  `]
})
export class LobbyCharacterPanelComponent implements OnChanges, AfterViewInit {

  @Input() token: Token | null = null;
  @Input() character: CharacterSheet | null = null;
  @Input() npc: NpcStatblock | null = null;
  @Input() rolls: DiceRollEvent[] = [];
  @Input() worldName: string = '';
  @Input() isGM: boolean = false;
  @Input() canViewStats = true;
  @Input() allTokens: Token[] = [];
  /** Show Level + Neu würfeln in the header (GM, library NSC). */
  @Input() npcRollable = false;
  /** Party characters for the map manager (who is where, "send player"). */
  @Input() players: MapManagerPlayer[] = [];
  /** Map this client has open (highlighted in the map manager). */
  @Input() currentMapId = '';

  /** Reroll the NSC; `level` set = the GM changed the level field. */
  @Output() npcRoll = new EventEmitter<{ level?: number }>();
  /** Edit mode changed one NSC value — with what the gear gives, so a geared value becomes a bonus. */
  @Output() npcEdit = new EventEmitter<{ edit: NpcEdit; gear: NpcGearValues }>();
  @Output() tokenUpdate = new EventEmitter<Partial<Omit<Token, 'id'>>>();
  @Output() requestTokenDraw = new EventEmitter<string>(); // Emits tokenId
  @Output() requestLinkedTokenPlacement = new EventEmitter<{ parentId: string; type: LinkedTokenType; name: string }>();
  @Output() tokenChildDetach = new EventEmitter<{ childId: string }>();
  /** Fired when the panel directly patches the character sheet (so lobby can update worldCharacters locally). */
  @Output() sheetPatched = new EventEmitter<{ characterId: string; patch: import('../../model/json-patch.model').JsonPatch }>();

  private worldSocket = inject(WorldSocketService);
  private trueStats = inject(TrueStatsService);
  private imageService = inject(ImageService);
  private charSocket = inject(CharacterSocketService);
  private libraryStore = inject(LibraryStoreService);
  private cdr = inject(ChangeDetectorRef);

  /**
   * Der offene Reiter. Nur einer füllt das Panel — untereinander müsste man scrollen, und die
   * Auswahl bleibt über Token-Wechsel hinweg stehen (pro Browser gemerkt).
   */
  activeTab = signal<PanelTab>(LobbyCharacterPanelComponent.readTab());

  setTab(tab: PanelTab): void {
    this.activeTab.set(tab);
    try { localStorage.setItem(PANEL_TAB_KEY, tab); } catch { /* private mode */ }
  }

  private static readTab(): PanelTab {
    try {
      const stored = localStorage.getItem(PANEL_TAB_KEY);
      if (stored === 'actions' || stored === 'rolls' || stored === 'aussehen'
        || stored === 'linked' || stored === 'equipment') return stored;
    } catch { /* unreadable storage */ }
    return 'actions';
  }
  selectedDiceType = signal(20);
  customBonus = signal(0);
  showDiceRoller = signal(false);
  showDamageRoller = signal(false);
  showAbilitiesOverlay = signal(false);
  /** Spell picked in the abilities dock; the cast window opens straight on it. */
  pendingCastSpellId: string | null = null;
  private tokenActions = inject(LobbyTokenActionsService, { optional: true });
  private castRequestSub = this.tokenActions?.castRequest.pipe(takeUntilDestroyed()).subscribe(spellId => {
    this.currentAbilityTab = 'spells';
    this.pendingCastSpellId = spellId;
    this.showAbilitiesOverlay.set(true);
    this.cdr.markForCheck();
  });
  showLibraryPicker = signal(false);
  libraryPickerSearch = '';
  private libraryLoaded = false;

  // ── Per-token ability overlay state ──────────────────────────────────────
  /** Remembered tab per tokenId so reopening restores the last-viewed tab */
  private abilityTabMemory = new Map<string, 'spells' | 'skills'>();
  currentAbilityTab: 'spells' | 'skills' = 'spells';

  // ── Cached NPC sheet (mutable, persists mutations from SpellcastWindow) ──
  private _cachedNpcSheet: CharacterSheet | null = null;
  private _cachedNpcSheetId: string | null = null;

  // Status effect form state
  showAddEffectForm = signal(false);
  newEffectName = '';
  newEffectIcon = '';
  newEffectIsDebuff = false;
  newEffectDuration: number | null = null;

  // Draw canvas state
  /** The full-screen token painter is open. */
  showDrawCanvas = signal(false);

  // Cosmetic state (local mirrors of token values)
  localName = '';
  localScaleX = 1.0;
  localScaleY = 1.0;
  localRotation = 0;
  localImageMode: 'fill' | 'stretch' = 'fill';
  uniformScale = true;

  // Linked token creation state
  newLinkedType: LinkedTokenType = 'keepOffset';
  newLinkedName = '';

  readonly diceTypes = [4, 6, 8, 10, 12, 20, 100];

  ngOnChanges(changes: SimpleChanges): void {
    // Switch to actions tab and sync local state whenever the selected token changes
    if (changes['token'] && this.token?.id !== changes['token'].previousValue?.id) {
      this.syncCosmeticLocals();
      this.editMode.set(false);
      this.showAddEffectForm.set(false);
      this.showDrawCanvas.set(false);
      this.showDiceRoller.set(false);
      this.showDamageRoller.set(false);
      this.showAbilitiesOverlay.set(false);
      this.showLibraryPicker.set(false);
      this.cdr.markForCheck();
    }
    // Someone else's token: only the cosmetics tab is open to us, so land there.
    if ((changes['token'] || changes['canViewStats']) && !this.canViewStats && this.activeTab() !== 'aussehen') {
      this.activeTab.set('aussehen');
    }
    // Rebuild NPC sheet cache whenever token or NPC changes
    if (changes['token'] || changes['npc']) {
      const tokenId = this.token?.id ?? null;
      if (tokenId !== this._cachedNpcSheetId || changes['npc']) {
        this._cachedNpcSheetId = tokenId;
        this._cachedNpcSheet = this.npc ? this._buildNpcSheet() : null;
      } else if (this._cachedNpcSheet && this.npc) {
        // Same token, but its dynamic state may have changed — rebuild in place (same object, so
        // mutations from the cast window survive) instead of hand-copying a subset of the fields:
        // `activeSkillEntries` and the token's status effects were missing from that subset, which
        // is exactly what kept a skill activated at the table from ever running its effectActive.
        Object.assign(this._cachedNpcSheet, buildNpcSheet(this.npc, this.npcTokenState()));
      }
    }
  }

  ngAfterViewInit(): void {
    // Canvas is rendered lazily; init happens in openDrawCanvas()
  }

  private syncCosmeticLocals(): void {
    if (this.token) {
      this.localName = this.token.name;
      this.localScaleX = this.token.scaleX ?? 1.0;
      this.localScaleY = this.token.scaleY ?? 1.0;
      this.localRotation = this.token.rotation ?? 0;
      this.localImageMode = this.token.imageMode ?? 'fill';
    }
  }

  // ---- Resource getters ----

  // Players: the sheet is the only truth (a stale token value used to win here). NPCs: the token.
  get currentHealth(): number {
    if (this.character) {
      return this.character.statuses?.find(s => s.formulaType === FormulaType.LIFE)?.statusCurrent ?? 0;
    }
    return this.token?.currentHealth ?? this.npc?.maxHealth ?? 0;
  }

  get maxHealth(): number {
    if (this.character) {
      return this.trueStats.calculateResourceMax(this.character, FormulaType.LIFE);
    }
    return this.npcResourceMax(FormulaType.LIFE, this.npc?.maxHealth);
  }

  get currentMana(): number {
    if (this.character) {
      return this.character.statuses?.find(s => s.formulaType === FormulaType.MANA)?.statusCurrent ?? 0;
    }
    return this.token?.currentMana ?? this.npc?.maxMana ?? 0;
  }

  get maxMana(): number {
    if (this.character) {
      return this.trueStats.calculateResourceMax(this.character, FormulaType.MANA);
    }
    return this.npcResourceMax(FormulaType.MANA, this.npc?.maxMana);
  }

  get currentEnergy(): number {
    if (this.character) {
      return this.character.statuses?.find(s => s.formulaType === FormulaType.ENERGY)?.statusCurrent ?? 0;
    }
    return this.token?.currentEnergy ?? this.npc?.maxEnergy ?? 0;
  }

  get maxEnergy(): number {
    if (this.character) {
      return this.trueStats.calculateResourceMax(this.character, FormulaType.ENERGY);
    }
    return this.npcResourceMax(FormulaType.ENERGY, this.npc?.maxEnergy);
  }

  /**
   * An NSC's pool through the same calculator the sheet uses, so Fähigkeiten und Ausrüstung mit
   * `+30 Leben` wirken und das flache Leben pro Stufe auch für NSCs gilt. Falls (noch) kein
   * Blatt gebaut ist, bleibt der Wert aus dem Statblock — der ist bereits derselbe Wert.
   */
  private npcResourceMax(formula: FormulaType, fallback: number | undefined): number {
    const sheet = this._cachedNpcSheet;
    if (!sheet) return fallback ?? 0;
    return this.trueStats.calculateResourceMax(sheet, formula);
  }

  // ---- Stat displays ----

  get stats(): StatDisplay[] {
    if (this.character) {
      const s = this.trueStats.getAllStats(this.character);
      return [
        { label: 'STR', value: s.strength,    bonus: this.diceBonus(s.strength) },
        { label: 'GES', value: s.dexterity,   bonus: this.diceBonus(s.dexterity) },
        { label: 'SPD', value: s.speed,        bonus: this.diceBonus(s.speed) },
        { label: 'INT', value: s.intelligence, bonus: this.diceBonus(s.intelligence) },
        { label: 'KON', value: s.constitution, bonus: this.diceBonus(s.constitution) },
        { label: 'WIL', value: s.wille,        bonus: this.diceBonus(s.wille) },
      ];
    }
    if (this.npc) {
      // Route through the synthetic sheet so active/passive skill & spell effectActive blocks apply.
      const sheet = this.diceSheet;
      const s = sheet ? this.trueStats.getAllStats(sheet) : {
        strength: this.npc.strength, dexterity: this.npc.dexterity, speed: this.npc.speed,
        intelligence: this.npc.intelligence, constitution: this.npc.constitution, wille: this.npc.wille,
      };
      return [
        { label: 'STR', value: s.strength,     bonus: this.diceBonus(s.strength) },
        { label: 'GES', value: s.dexterity,    bonus: this.diceBonus(s.dexterity) },
        { label: 'SPD', value: s.speed,         bonus: this.diceBonus(s.speed) },
        { label: 'INT', value: s.intelligence,  bonus: this.diceBonus(s.intelligence) },
        { label: 'KON', value: s.constitution,  bonus: this.diceBonus(s.constitution) },
        { label: 'WIL', value: s.wille,         bonus: this.diceBonus(s.wille) },
      ];
    }
    return [];
  }

  get activeSkills(): SkillBlock[] {
    if (this.character) return (this.character.skills || []).filter(s => s.type === 'active' && isSkillInEffect(s, this.character!));
    if (this.npc) return npcSkillBlocks(this.npc).filter(s => s.type === 'active');
    return [];
  }

  /** All skill types sorted: Active → Passive → Dice Bonus → Stat Bonus */
  get allSkills(): SkillBlock[] {
    const TYPE_ORDER: Record<string, number> = {
      'active': 0, 'passive': 1, 'dice_bonus': 2, 'stat_bonus': 3,
    };
    const sortByType = (skills: SkillBlock[]) =>
      [...skills].sort((a, b) => (TYPE_ORDER[a.type] ?? 99) - (TYPE_ORDER[b.type] ?? 99));

    if (this.character) return sortByType((this.character.skills || []).filter(s => isSkillInEffect(s, this.character!)));
    if (this.npc) {
      // Shared materialisation: a Klassenbaum-Fertigkeit keeps its `statModifiers` here, the way
      // learning it does on a player sheet.
      return sortByType(npcSkillBlocks(this.npc));
    }
    return [];
  }

  get spells(): SpellBlock[] {
    if (this.character) return this.character.spells || [];
    if (this.npc)       return this.npc.spells || [];
    return [];
  }

  /** Name samt Kennzeichnung ("Kultist 2") — sonst sehen alle gleichnamigen Token gleich aus. */
  tokenLabel = tokenLabel;

  /** Header name: players read "Unbekannt" for an NSC whose name the GM hasn't revealed. */
  headerName(token: Token): string {
    return this.nameHiddenForViewer(token) ? hiddenTokenLabel(token) : tokenLabel(token);
  }

  /** Is this token's real name hidden from whoever is looking at the panel? */
  nameHiddenForViewer(token: Token): boolean {
    return !this.isGM && !this.canViewStats && isTokenNameHidden(token);
  }

  /** Die Cetris am Token als Text, leer wenn keine. */
  get tokenPurse(): string {
    const purse = this.token?.currency;
    return isEmptyCurrency(purse) ? '' : formatCurrencyAsUnits(purse!);
  }

  // ---- Edit mode (GM, NSC tokens): the actions view with inputs instead of roll buttons ----

  editMode = signal(false);

  get npcEditable(): boolean {
    return this.isGM && !!this.npc && this.canViewStats;
  }

  toggleEditMode(): void {
    this.editMode.set(!this.editMode());
    if (this.editMode()) this.setTab('actions');
  }

  /** The base values the edit grid shows — before skills and effects, the ones that are stored. */
  get baseStats(): { key: NpcStatKey; label: string; value: number }[] {
    const npc = this.npc;
    if (!npc) return [];
    return [
      { key: 'strength', label: 'STR', value: npc.strength },
      { key: 'dexterity', label: 'GES', value: npc.dexterity },
      { key: 'speed', label: 'SPD', value: npc.speed },
      { key: 'intelligence', label: 'INT', value: npc.intelligence },
      { key: 'constitution', label: 'KON', value: npc.constitution },
      { key: 'wille', label: 'WIL', value: npc.wille },
    ];
  }

  private emitEdit(edit: NpcEdit): void {
    const sheet = this.diceSheet;
    this.npcEdit.emit({
      edit,
      gear: {
        weapon: this.chosenWeaponEfficiency,
        armor: sheet ? this.trueStats.calculateTotalStability(sheet) : 0,
      },
    });
  }

  private numberFrom(event: Event): number | null {
    const value = Number((event.target as HTMLInputElement).value);
    return Number.isFinite(value) ? value : null;
  }

  editName(event: Event): void {
    const name = (event.target as HTMLInputElement).value.trim();
    if (name && name !== this.token?.name) this.emitEdit({ name });
  }

  editStat(key: NpcStatKey, event: Event): void {
    const value = this.numberFrom(event);
    if (value !== null) this.emitEdit({ stat: { key, value } });
  }

  editEffizienz(event: Event): void {
    const value = this.numberFrom(event);
    if (value !== null && value !== this.weaponEfficiency) this.emitEdit({ effizienz: value });
  }

  editStabilitaet(event: Event): void {
    const value = this.numberFrom(event);
    if (value !== null && value !== this.totalStability) this.emitEdit({ stabilitaet: value });
  }

  /**
   * Reaktion / Grundbonus / Bewegung are formulas; the typed number is turned into a delta on top
   * (old delta + the difference to what is shown now), so the field then shows exactly that.
   */
  editDerived(kind: keyof NpcDerivedAdjust, event: Event): void {
    const value = this.numberFrom(event);
    if (value === null) return;
    const shown = kind === 'reaktion' ? this.panelReaktion
      : kind === 'grundbonus' ? this.panelGrundbonus
      : this.panelMovement;
    if (value === shown) return;
    const delta = (this.npc?.adjust?.[kind] ?? 0) + Math.round(value) - shown;
    this.emitEdit({ adjust: { [kind]: delta } });
  }

  /** Level field in the header: a real change rerolls the NSC at that level. */
  onNpcLevelInput(event: Event): void {
    const input = event.target as HTMLInputElement;
    const level = Math.max(1, Math.floor(Number(input.value)) || 1);
    input.value = String(level);
    if (level !== this.npc?.level) this.npcRoll.emit({ level });
  }

  /** Die Beute des Tokens. Liegt am Token, nicht am geteilten Statblock — siehe `Token.inventory`. */
  get inventory(): ItemBlock[] {
    return this.token?.inventory ?? [];
  }

  get equipment(): ItemBlock[] {
    return this.character?.equipment ?? this.npc?.equipment ?? [];
  }

  /**
   * Every wielded (non-stowed) weapon, in slot order — the weapon slot stacks.
   *
   * A Konstrukt contributes one entry per cutting part rather than one for the machine: a frame
   * with two blade-arms and a saw fights as three weapons, each pickable on its own.
   */
  get wieldedWeapons(): ConstructWeapon[] {
    // The NPC stub carries the same equipment objects, so Begleiter go through the identical
    // Konstrukt rules as players — including the Fokus budget.
    const sheet = this.diceSheet;
    if (sheet) return this.trueStats.getWieldedWeapons(sheet);
    // No sheet to resolve against: forged values, every Konstrukt counted as running.
    const out: ConstructWeapon[] = [];
    for (const item of this.equipment) {
      if (isConstruct(item)) {
        if (isItemEquipped(item)) out.push(...constructWeapons(item, rawStatResolver));
        continue;
      }
      if (isWieldedWeapon(item) && item.efficiency !== undefined) {
        out.push({ item, effectivity: item.efficiency, label: item.name, depth: 0 });
      }
    }
    return out;
  }

  /**
   * Quick picks for the Schadensrechner: every weapon, plus Waffenlos for a player. The number
   * field stays free to type in — these only fill it.
   *
   * An NSC whose body has its own Effizienz does not fight with its gear, so it gets no picks.
   */
  get damageWeaponOptions(): { label: string; effectivity: number }[] {
    const body = this.npc?.body;
    if (this.npc && !body?.useWeaponEffizienz) return [];
    const bonus = this.npc ? (body?.effizienzBonus ?? 0) : 0;
    const out = this.wieldedWeapons.map(w => ({ label: w.label, effectivity: w.effectivity + bonus }));
    const sheet = this.character;
    if (sheet) {
      const unarmed = this.trueStats.calculateUnarmedEffectiveness(sheet);
      if (unarmed > 0) out.push({ label: 'Waffenlos', effectivity: unarmed });
    }
    return out;
  }

  /** Which wielded weapon the effectivity refers to: an index, or 'both' to add them up. */
  weaponChoice = signal<number | 'both'>(0);

  setWeaponChoice(choice: number | 'both'): void {
    this.weaponChoice.set(choice);
  }

  isWeaponChoice(choice: number | 'both'): boolean {
    return this.weaponChoice() === choice;
  }

  /**
   * A weapon's effectivity after its Schmiedemerkmale have run.
   *
   * Only resolvable for a player sheet — an NPC statblock has no `effectActive` collection to
   * draw item modifiers from, so its gear reports its forged value.
   */
  isConstructItem(item: ItemBlock): boolean { return isConstruct(item); }

  private partResolver = (part: ItemBlock, prop: ConstructStatProp): number => {
    const sheet = this.diceSheet;
    return sheet ? this.trueStats.resolveItemStat(sheet, part, prop) : rawStatResolver(part, prop);
  };

  /** Summed Stabilität of a Konstrukt's working parts. */
  constructStabilityOf(item: ItemBlock): number {
    return constructStability(item, this.partResolver);
  }

  /** A Konstrukt's cutting parts, each as its own weapon. */
  constructWeaponsOf(item: ItemBlock): ConstructWeapon[] {
    return constructWeapons(item, this.partResolver);
  }

  itemEffectivity(item: ItemBlock): number {
    const sheet = this.diceSheet;
    return sheet ? this.trueStats.resolveEfficiency(sheet, item) : (item.efficiency ?? 0);
  }

  /** Effectivity of the chosen weapon — or the sum of all of them when 'both' is picked. */
  get chosenWeaponEfficiency(): number {
    const weapons = this.wieldedWeapons;
    if (!weapons.length) return 0;
    const choice = this.weaponChoice();
    if (choice === 'both') return weapons.reduce((sum, w) => sum + w.effectivity, 0);
    const picked = weapons[Math.min(choice, weapons.length - 1)];
    return picked ? picked.effectivity : 0;
  }

  /** Effectivity used by the panel and the damage calculator. NPCs use their body Effizienz
   *  unless the body opts to use the weapon's efficiency instead. */
  get weaponEfficiency(): number {
    const weaponEff = this.chosenWeaponEfficiency;
    if (this.npc) {
      const body = this.npc.body;
      return body?.useWeaponEffizienz ? weaponEff + (body.effizienzBonus ?? 0) : (body?.effizienz ?? 0);
    }
    return weaponEff;
  }

  /** Defense value: NPCs use their body Stabilität unless the body opts to use the armor's stability
   *  (equipment stability ÷5 + modifiers) instead. Players always use the armor-derived value. */
  get totalStability(): number {
    const sheet = this.diceSheet;
    const armorBased = sheet ? this.trueStats.calculateTotalStability(sheet) : 0;
    if (this.npc) {
      const body = this.npc.body;
      return body?.useArmorStabilitaet ? armorBased + (body.stabilitaetBonus ?? 0) : (body?.stabilitaet ?? 0);
    }
    return armorBased;
  }

  /** CharacterSheet for the dice roller / spellcast window.
   *  For characters: returns the live character (mutations persist on the real object).
   *  For NPCs:       returns a cached stub so mutations (activeSkillNames etc.) survive
   *                  change detection cycles. Only rebuilt when the token changes.
   */
  get diceSheet(): CharacterSheet | null {
    if (this.character) return this.character;
    return this._cachedNpcSheet;
  }

  /**
   * Sheet for the Würfelansicht. A plain Schnell-Token has neither character nor statblock, so
   * `diceSheet` is null and the overlay never opened — it gets an empty sheet carrying only its
   * name and the token id (the id is what places the roll popup over the token, as for NSCs).
   * Kept separate from `diceSheet` so the stat getters don't start reporting zero-stat values.
   */
  get rollerSheet(): CharacterSheet | null {
    if (this.diceSheet || !this.token) return this.diceSheet;
    if (this._quickSheet?.id !== this.token.id) {
      this._quickSheet = createEmptySheet();
      this._quickSheet.id = this.token.id;
    }
    this._quickSheet.name = tokenLabel(this.token);
    if (this.worldName) this._quickSheet.worldName = this.worldName;
    return this._quickSheet;
  }
  private _quickSheet: CharacterSheet | null = null;

  /**
   * The NSC as a sheet — built by `buildNpcSheet`, the one builder the Statblock-Berechnung and the
   * Makro-Ausführung share. Skills (incl. Klassenbaum-Fertigkeiten mit ihren `statModifiers`),
   * Ausrüstung, Zauber, Statuseffekte und beide Aktivierungs-Kanäle kommen mit, damit
   * `effectActive`, `diceBonus(…)` und die Ressourcenmaxima genauso rechnen wie bei Spielern.
   */
  private _buildNpcSheet(): CharacterSheet {
    return buildNpcSheet(this.npc!, this.npcTokenState());
  }

  /** Live-Zustand des Tokens für den Blattbau (nur die Felder, die sich im Spiel ändern). */
  private npcTokenState(): NpcSheetTokenState {
    return {
      id: this.token?.id,
      worldName: this.worldName,
      currentHealth: this.token?.currentHealth,
      currentMana: this.token?.currentMana,
      currentEnergy: this.token?.currentEnergy,
      activeSkillNames: this.token?.activeSkillNames ?? [],
      activeSkillEntries: this.token?.activeSkillEntries ?? [],
      castingSpells: this.token?.castingSpells ?? [],
      activeStatusEffects: this.token?.activeStatusEffects ?? [],
    };
  }

  /** Status effects from all loaded libraries */
  get filteredLibraryEffects(): StatusEffect[] {
    const search = this.libraryPickerSearch.toLowerCase().trim();
    const effects: StatusEffect[] = [];
    for (const lib of this.libraryStore.allLibraries) {
      for (const effect of (lib.statusEffects ?? [])) {
        effects.push(effect);
      }
    }
    if (!search) return effects;
    return effects.filter(e =>
      e.name.toLowerCase().includes(search) ||
      (e.tags ?? []).some((t: string) => t.toLowerCase().includes(search))
    );
  }

  get displayRolls(): DiceRollEvent[] {
    return this.rolls.slice(0, 40);
  }

  get panelGrundbonus(): number {
    const sheet = this.diceSheet;
    if (sheet) return this.trueStats.calculateGrundbonus(sheet);
    return this.npc?.grundbonus ?? 0;
  }

  get panelReaktion(): number {
    const sheet = this.diceSheet;
    if (sheet) return this.trueStats.calculateReaktionswert(sheet);
    return this.npc?.reaktionswert ?? 0;
  }

  get panelMovement(): number {
    const sheet = this.diceSheet;
    if (sheet) return this.trueStats.calculateMovementSpeed(sheet);
    return this.token?.movementSpeed ?? 0;
  }

  // ---- Formulas ----

  diceBonus(val: number): number {
    // Inverted: lower stat value = higher bonus (worse roll) = bad. (10 − val) / 4, neutral at 10.
    return ((10 - val) / 4) | 0;
  }

  healthPct(): number  { const m = this.maxHealth;  return m > 0 ? Math.max(0, Math.min(100, (this.currentHealth  / m) * 100)) : 0; }
  manaPct():   number  { const m = this.maxMana;    return m > 0 ? Math.max(0, Math.min(100, (this.currentMana    / m) * 100)) : 0; }
  energyPct(): number  { const m = this.maxEnergy;  return m > 0 ? Math.max(0, Math.min(100, (this.currentEnergy  / m) * 100)) : 0; }

  // ---- Fokus (not a pool: running spells bind part of the maximum) ----

  get fokusMax(): number {
    const sheet = this.diceSheet;
    return sheet ? this.trueStats.calculateFokusMax(sheet) : 0;
  }

  get fokusAvailable(): number {
    const sheet = this.diceSheet;
    if (!sheet) return 0;
    const runes = (sheet.runes ?? []).filter((r): r is NonNullable<typeof r> => !!r);
    return Math.max(0, this.fokusMax - this.trueStats.constructFokus(sheet)
      - committedFokus(sheet.spells ?? [], this.characterCastingSpells, runes));
  }

  fokusPct(): number { const m = this.fokusMax; return m > 0 ? Math.max(0, Math.min(100, (this.fokusAvailable / m) * 100)) : 0; }

  // ---- Resource editing ----

  adjustResource(resource: 'health' | 'mana' | 'energy', delta: number): void {
    if (!this.token) return;
    const cur = resource === 'health' ? this.currentHealth : resource === 'mana' ? this.currentMana : this.currentEnergy;
    const max = resource === 'health' ? this.maxHealth    : resource === 'mana' ? this.maxMana    : this.maxEnergy;
    const newVal = resource === 'health'
      ? Math.min(max, cur + delta)
      : Math.max(0, Math.min(max, cur + delta));
    this.emitResource(resource, newVal);
  }

  // ---- Health gain / damage popups ----
  // The bare ±1 buttons were useless (nothing moves HP by one). + opens a gain-by-number
  // entry; − opens a damage entry with the defender's stability autofilled, showing the
  // computed damage before it's applied (and the resulting HP syncs to everyone).
  healthPopup: 'gain' | 'damage' | null = null;
  healthPopupValue: number | null = null;
  healthPopupStability = 0;

  openHealthPopup(mode: 'gain' | 'damage'): void {
    if (!this.token) return;
    this.healthPopup = mode;
    this.healthPopupValue = null;
    if (mode === 'damage') {
      const sheet = this.diceSheet;
      this.healthPopupStability = sheet ? this.trueStats.calculateTotalStability(sheet) : 0;
    }
    this.cdr.markForCheck();
    // Focus the input once it renders.
    setTimeout(() => document.querySelector<HTMLInputElement>('.hp-popup-input')?.focus(), 0);
  }

  closeHealthPopup(): void {
    this.healthPopup = null;
    this.healthPopupValue = null;
    this.cdr.markForCheck();
  }

  /** Damage actually taken after stability mitigation (for the live preview). */
  get healthPopupDamage(): number {
    const v = Math.max(0, this.healthPopupValue ?? 0);
    return applyStability(v, this.healthPopupStability);
  }

  confirmHealthPopup(): void {
    if (!this.token || this.healthPopup === null) return;
    const raw = Math.max(0, this.healthPopupValue ?? 0);
    if (raw <= 0) { this.closeHealthPopup(); return; }
    if (this.healthPopup === 'gain') {
      this.emitResource('health', Math.min(this.maxHealth, this.currentHealth + raw));
    } else {
      // Health may go below 0 (down/dying is tracked elsewhere); do not clamp at 0 here.
      this.emitResource('health', Math.min(this.maxHealth, this.currentHealth - this.healthPopupDamage));
    }
    this.closeHealthPopup();
  }

  setResource(resource: 'health' | 'mana' | 'energy', event: Event): void {
    if (!this.token) return;
    const raw = parseInt((event.target as HTMLInputElement).value, 10);
    if (isNaN(raw)) return;
    const max = resource === 'health' ? this.maxHealth : resource === 'mana' ? this.maxMana : this.maxEnergy;
    const value = resource === 'health'
      ? Math.min(max, raw)
      : Math.max(0, Math.min(max, raw));
    this.emitResource(resource, value);
  }

  /**
   * A player's Leben/Mana/Ausdauer live on the character sheet — write there, like the bottom
   * panel does. Writing the token instead meant lobby damage never reached the sheet, and the token
   * value then shadowed every later change from the sheet (rests, potions) in this panel.
   */
  private emitResource(resource: 'health' | 'mana' | 'energy', value: number): void {
    if (this.character) {
      const ft = resource === 'health' ? FormulaType.LIFE : resource === 'mana' ? FormulaType.MANA : FormulaType.ENERGY;
      const idx = (this.character.statuses ?? []).findIndex(s => s.formulaType === ft);
      const charId = this._charId;
      if (idx < 0 || !charId) return;
      const statuses = this.character.statuses.map((s, i) => (i === idx ? { ...s, statusCurrent: value } : s));
      this.character.statuses = statuses;
      this.sheetPatched.emit({ characterId: charId, patch: { path: 'statuses', value: statuses } });
      // Only the one value goes out. The whole `statuses` array from this panel's copy would put
      // back any Leben/Mana/Ausdauer change it had not seen yet (a potion on the sheet, a rest).
      this.charSocket.sendPatch(charId, { path: `statuses.${idx}.statusCurrent`, value });
      this.cdr.markForCheck();
      return;
    }
    if (resource === 'health')  this.tokenUpdate.emit({ currentHealth: value });
    else if (resource === 'mana')   this.tokenUpdate.emit({ currentMana: value });
    else                            this.tokenUpdate.emit({ currentEnergy: value });
  }

  // ---- Skill type helpers ----

  getSkillTypeIcon(type: string): string {
    const icons: Record<string, string> = {
      'active': 'i-active', 'passive': 'i-passive', 'stat_bonus': 'i-stat', 'dice_bonus': 'i-dice',
    };
    return icons[type] ?? 'i-ability';
  }

  getSkillTypeLabel(type: string): string {
    const labels: Record<string, string> = {
      'active': 'Aktiv', 'passive': 'Passiv', 'stat_bonus': 'Stat-Bonus', 'dice_bonus': 'Würfelbonus',
    };
    return labels[type] ?? type;
  }

  onSkillCardClick(skill: SkillBlock): void {
    if (skill.type === 'active') this.activateSkill(skill);
  }

  // ---- Dice Roller ----

  openDiceRoller(): void {
    this.showDiceRoller.set(true);
  }

  openDamageRoller(): void {
    this.showDamageRoller.set(true);
  }

  /** "Ich möchte was tun" an/aus — the player raises it, either side can lower it. */
  toggleWantsToAct(): void {
    if (!this.token || !this.canViewStats) return;
    this.tokenUpdate.emit({ wantsToAct: !this.token.wantsToAct || undefined });
  }

  openAbilitiesOverlay(): void {
    this.pendingCastSpellId = null;
    const key = this.token?.id ?? 'no-token';
    this.currentAbilityTab = this.abilityTabMemory.get(key) ?? 'spells';
    this.showAbilitiesOverlay.set(true);
  }

  onAbilityTabChange(tab: 'spells' | 'skills'): void {
    const key = this.token?.id ?? 'no-token';
    this.abilityTabMemory.set(key, tab);
    this.currentAbilityTab = tab;
  }

  /** Forward patches from SpellcastWindow to the character socket (ignored for NPCs) */
  handleAbilitiesPatch(patch: JsonPatch): void {
    if (this.character) {
      // ── Player character ──────────────────────────────────────────────
      // When the SpellcastWindow toggles skills (activeSkillNames), also keep
      // activeSkillEntries in sync so the bottom panel's "Aktiv" tab reflects
      // the change immediately (without waiting for a server round-trip).
      if (patch.path === 'activeSkillNames') {
        const names: string[] = patch.value ?? [];
        this._syncActiveSkillEntriesFromNames(names);
      }
      const charId = this.character.id;
      if (charId) {
        // Mirror into the lobby's own character list too — the server does not echo to the sender.
        this.sheetPatched.emit({ characterId: charId, patch });
        this.charSocket.sendPatch(charId, patch);
        this.charSocket.notifyLocalUpdate();
      }
    } else if (this.token) {
      // ── NPC / no-character token ──────────────────────────────────────
      // Patches are not forwarded to a server character socket; instead we
      // translate them into tokenUpdate emissions so the bottom panel and map
      // stay in sync.
      if (patch.path === 'activeSkillNames') {
        const names: string[] = patch.value ?? [];
        const updated = this._buildSkillEntriesFromNames(names, this.token.activeSkillEntries ?? []);
        this.tokenUpdate.emit({ activeSkillNames: names, activeSkillEntries: updated });
      } else if (patch.path === 'castingSpells') {
        this.tokenUpdate.emit({ castingSpells: patch.value });
      } else if (patch.path.startsWith('statuses.')) {
        // The cast window spends Mana as `statuses.<i>.statusCurrent`; for an NPC that is a token field.
        const status = this._cachedNpcSheet?.statuses?.[Number(patch.path.split('.')[1])];
        if (status?.formulaType === FormulaType.MANA) this.tokenUpdate.emit({ currentMana: patch.value });
        else if (status?.formulaType === FormulaType.ENERGY) this.tokenUpdate.emit({ currentEnergy: patch.value });
        else if (status?.formulaType === FormulaType.LIFE) this.tokenUpdate.emit({ currentHealth: patch.value });
      }
      this.cdr.markForCheck();
    }
  }

  /** Build a synced activeSkillEntries array from a list of skill names.
   *  Keeps existing entries (with their runtime state) and adds new ones. */
  private _buildSkillEntriesFromNames(names: string[], current: ActiveSkillEntry[]): ActiveSkillEntry[] {
    const kept = current.filter(e => names.includes(e.skillName ?? ''));
    const existingNames = new Set(kept.map(e => e.skillName ?? ''));
    const newEntries: ActiveSkillEntry[] = names
      .filter(n => !existingNames.has(n))
      .map(n => {
        const skill = this.allSkills.find(s => s.name === n);
        return {
          entryId: `skill-${skill?.skillId ?? n}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          skillId: skill?.skillId,
          skillName: n,
          roundsActive: 0,
          counters: (skill?.counters ?? []).map(c => ({ ...c })),
        } as ActiveSkillEntry;
      });
    return [...kept, ...newEntries];
  }

  private _syncActiveSkillEntriesFromNames(names: string[]): void {
    if (!this.character) return;
    const updated = this._buildSkillEntriesFromNames(names, this.character.activeSkillEntries ?? []);
    this.character.activeSkillEntries = updated;
    const charId = this.character.id;
    if (charId) this.charSocket.sendPatch(charId, { path: 'activeSkillEntries', value: updated });
  }

  // ---- Library Picker ----

  openLibraryPicker(): void {
    if (!this.libraryLoaded) {
      this.libraryLoaded = true;
      // Subscribe to allLibraries$ so the view re-renders when HTTP data actually arrives
      this.libraryStore.allLibraries$.subscribe(() => this.cdr.markForCheck());
      this.libraryStore.loadAllLibraries();
    }
    this.showLibraryPicker.set(!this.showLibraryPicker());
  }

  applyLibraryStatusEffect(effect: StatusEffect): void {
    if (!this.token) return;
    const existing = this.tokenStatusEffects.find(e => e.name === effect.name);
    if (existing) {
      this.adjustFxStacks(existing, 1);
    } else {
      const newFx: TokenStatusEffect = {
        id: `fx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        statusEffectId: effect.id,
        name: effect.name,
        icon: effect.icon,
        color: effect.color,
        stacks: 1,
        duration: effect.defaultDuration,
        isDebuff: effect.isDebuff,
      };
      this.saveStatusEffects([...this.tokenStatusEffects, newFx]);
    }
    this.showLibraryPicker.set(false);
  }

  // ---- Dice Rolling ----

  rollStat(stat: StatDisplay): void {
    this.doRoll(20, 1,
      [{ name: stat.label, value: stat.bonus, source: 'stat' }],
      stat.label + '-Wurf', '⚔️');
  }

  rollSkill(_skill: SkillBlock): void { /* replaced by activateSkill */ }
  rollSpell(_spell: SpellBlock): void { /* replaced by activateSpell */ }

  // ---- Activation ----

  private get _charId(): string | null {
    return this.token?.characterId ?? null;
  }

  get characterCastingSpells(): CastingSpellEntry[] {
    if (this.character) return this.character.castingSpells ?? [];
    return this.token?.castingSpells ?? [];
  }

  private get _activeSkillEntries(): ActiveSkillEntry[] {
    if (this.character) return this.character.activeSkillEntries ?? [];
    return this.token?.activeSkillEntries ?? [];
  }

  isSkillActive(skill: SkillBlock): boolean {
    return this._activeSkillEntries.some(e =>
      (e.skillId && skill.skillId && e.skillId === skill.skillId) || e.skillName === skill.name
    );
  }

  isSpellActive(spell: SpellBlock): boolean {
    return this.characterCastingSpells.some(e => e.spellId === spell.id);
  }

  activateSkill(skill: SkillBlock): void {
    const entryId = `skill-${skill.skillId ?? skill.name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const entry: ActiveSkillEntry = {
      entryId,
      skillId: skill.skillId,
      skillName: skill.name,
      roundsActive: 0,
      counters: (skill.counters ?? []).map(c => ({ ...c })),
    };
    const updated = [...this._activeSkillEntries, entry];

    if (this.character) {
      this.character.activeSkillEntries = updated;
      const charId = this._charId;
      if (charId) this.charSocket.sendPatch(charId, { path: 'activeSkillEntries', value: updated });
    } else {
      this.tokenUpdate.emit({ activeSkillEntries: updated });
    }
    this.charSocket.notifyLocalUpdate();
    this.cdr.markForCheck();
  }

  activateSpell(spell: SpellBlock): void {
    const entryId = `${spell.id ?? 'spell'}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const entry: CastingSpellEntry = {
      spellId: spell.id ?? entryId,
      spellName: spell.name,
      castLevel: 0,
      entryId,
      remainingCast: 0,
      roundsActive: 0,
    };
    const updated = [...this.characterCastingSpells, entry];

    if (this.character) {
      this.character.castingSpells = updated;
      const manaCost = spell.costMana ?? 0;
      if (manaCost > 0) {
        const statuses = [...(this.character.statuses || [])];
        const manaIdx = statuses.findIndex(s => s.formulaType === FormulaType.MANA);
        if (manaIdx >= 0) {
          const newVal = Math.max(0, (statuses[manaIdx].statusCurrent || 0) - manaCost);
          statuses[manaIdx] = { ...statuses[manaIdx], statusCurrent: newVal };
          this.character.statuses = statuses;
          const charId = this._charId;
          if (charId) this.charSocket.sendPatch(charId, { path: 'statuses', value: statuses });
        }
      }
      const charId = this._charId;
      if (charId) this.charSocket.sendPatch(charId, { path: 'castingSpells', value: updated });
    } else {
      this.tokenUpdate.emit({ castingSpells: updated });
    }
    this.charSocket.notifyLocalUpdate();
    this.cdr.markForCheck();
  }

  rollCustom(): void {
    const b = this.customBonus();
    const bonuses: { name: string; value: number; source: string }[] = [];
    if (b !== 0) bonuses.push({ name: 'Bonus', value: b, source: 'manual' });
    this.doRoll(this.selectedDiceType(), 1, bonuses, 'Freier Wurf', '🎲');
  }

  private doRoll(
    diceType: number,
    diceCount: number,
    bonuses: { name: string; value: number; source: string }[],
    actionName?: string,
    actionIcon?: string
  ): void {
    const rolls: number[] = [];
    for (let i = 0; i < diceCount; i++) {
      rolls.push(Math.floor(Math.random() * diceType) + 1);
    }
    const result = rolls.reduce((a, b) => a + b, 0) + bonuses.reduce((a, b) => a + b.value, 0);
    const event: DiceRollEvent = {
      id: `${Date.now()}-${Math.random()}`,
      worldName: this.worldName,
      characterName: this.token?.name ?? this.character?.name ?? this.npc?.name ?? 'Unbekannt',
      characterId: this.token?.characterId ?? '',
      diceType,
      diceCount,
      bonuses,
      result,
      rolls,
      timestamp: new Date(),
      isSecret: false,
      actionName,
      actionIcon,
    };
    this.worldSocket.sendDiceRoll(event);
  }

  // ---- Helpers ----

  getTotalBonus(roll: DiceRollEvent): number {
    return roll.bonuses.reduce((sum, b) => sum + b.value, 0);
  }

  getRollDisplayResult(roll: DiceRollEvent): number {
    return roll.finalDamage ?? roll.result;
  }

  getRollRawResult(roll: DiceRollEvent): number | null {
    if (roll.rawResult !== undefined && roll.stabilitaet && roll.stabilitaet > 0) {
      return roll.rawResult;
    }
    return null;
  }

  readonly rollModeClass = rollModeClass;
  readonly rollModeDiscarded = rollModeDiscarded;

  formatTime(timestamp: Date): string {
    const diff = Date.now() - new Date(timestamp).getTime();
    const s = Math.floor(diff / 1000);
    const m = Math.floor(s / 60);
    const h = Math.floor(m / 60);
    if (s < 10)  return 'Gerade eben';
    if (s < 60)  return `Vor ${s}s`;
    if (m < 60)  return `Vor ${m}min`;
    return `Vor ${h}h`;
  }

  // ============================================================
  // Status Effects
  // ============================================================

  /**
   * Convert ActiveStatusEffect (sheet model) → TokenStatusEffect (panel display model).
   * Uses the libraryStore to resolve the display name for library-backed effects.
   */
  private activeToTokenEffect(ae: ActiveStatusEffect): TokenStatusEffect {
    if (ae.customEffect) {
      return {
        id: ae.statusEffectId + '_' + ae.appliedAt,
        statusEffectId: ae.statusEffectId,
        customEffect: ae.customEffect,
        name: ae.customName ?? ae.customEffect.name,
        icon: ae.customEffect.icon,
        color: ae.customEffect.color,
        stacks: ae.stacks ?? 1,
        duration: ae.duration,
        isDebuff: ae.customEffect.isDebuff ?? false,
      };
    }
    // Library-backed: resolve name from library or fall back to customName/id
    const resolved = this.resolveLibraryEffect(ae.statusEffectId);
    return {
      id: ae.statusEffectId + '_' + ae.appliedAt,
      statusEffectId: ae.statusEffectId,
      name: ae.customName ?? resolved?.name ?? ae.statusEffectId,
      icon: resolved?.icon,
      color: resolved?.color,
      stacks: ae.stacks ?? 1,
      duration: ae.duration,
      isDebuff: resolved?.isDebuff ?? false,
    };
  }

  private resolveLibraryEffect(statusEffectId: string | undefined): StatusEffect | undefined {
    if (!statusEffectId) return undefined;
    for (const lib of this.libraryStore.allLibraries) {
      const found = (lib.statusEffects ?? []).find(e => e.id === statusEffectId);
      if (found) return found;
    }
    return undefined;
  }

  /**
   * Convert TokenStatusEffect (panel display model) → ActiveStatusEffect (sheet model).
   */
  private tokenToActiveEffect(fx: TokenStatusEffect): ActiveStatusEffect {
    if (fx.statusEffectId) {
      return {
        statusEffectId: fx.statusEffectId,
        sourceLibraryId: '',
        appliedAt: Date.now(),
        duration: fx.duration,
        stacks: fx.stacks ?? 1,
        customName: fx.name,
      } as ActiveStatusEffect;
    }
    return {
      statusEffectId: fx.id,
      sourceLibraryId: '',
      appliedAt: Date.now(),
      duration: fx.duration,
      stacks: fx.stacks ?? 1,
      customName: fx.name,
      customEffect: {
        id: fx.id,
        name: fx.name,
        description: '',
        icon: fx.icon,
        color: fx.color,
        isDebuff: fx.isDebuff ?? false,
      } as ActiveStatusEffect['customEffect'],
    } as ActiveStatusEffect;
  }

  /**
   * The displayed list of status effects.
   * For character tokens: derived from character sheet (single source of truth).
   * For NPC tokens: stored directly on the token.
   */
  get tokenStatusEffects(): TokenStatusEffect[] {
    if (this.character) {
      return (this.character.activeStatusEffects ?? []).map(ae => this.activeToTokenEffect(ae));
    }
    return this.token?.activeStatusEffects ?? [];
  }

  /**
   * Persist an updated status effect list.
   * For character tokens: patch the character sheet via socket.
   * For NPC tokens: emit tokenUpdate for lobby-map storage.
   */
  private saveStatusEffects(effects: TokenStatusEffect[]): void {
    if (this.character) {
      const charId = this._charId;
      if (!charId) return;
      const activeEffects = effects.map(fx => this.tokenToActiveEffect(fx));
      // Apply locally for immediate UI feedback (OnPush)
      this.character.activeStatusEffects = activeEffects;
      const patch = { path: 'activeStatusEffects', value: activeEffects };
      // Notify lobby so it can update worldCharacters without waiting for socket echo
      this.sheetPatched.emit({ characterId: charId, patch });
      // Persist + broadcast via character socket
      this.charSocket.sendPatch(charId, patch);
      this.cdr.markForCheck();
    } else {
      this.tokenUpdate.emit({ activeStatusEffects: effects });
    }
  }

  openAddEffectForm(): void {
    this.newEffectName = '';
    this.newEffectIcon = '';
    this.newEffectIsDebuff = false;
    this.newEffectDuration = null;
    this.showAddEffectForm.set(true);
  }

  addStatusEffect(): void {
    if (!this.token || !this.newEffectName.trim()) return;
    const newFx: TokenStatusEffect = {
      id: `fx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: this.newEffectName.trim(),
      icon: this.newEffectIcon.trim() || undefined,
      stacks: 1,
      duration: this.newEffectDuration ? +this.newEffectDuration : undefined,
      isDebuff: this.newEffectIsDebuff,
    };
    this.saveStatusEffects([...this.tokenStatusEffects, newFx]);
    this.showAddEffectForm.set(false);
  }

  removeStatusEffect(id: string): void {
    if (!this.token) return;
    this.saveStatusEffects(this.tokenStatusEffects.filter(e => e.id !== id));
  }

  adjustFxStacks(fx: TokenStatusEffect, delta: number): void {
    if (!this.token) return;
    this.saveStatusEffects(this.tokenStatusEffects.map(e =>
      e.id === fx.id ? { ...e, stacks: Math.max(1, e.stacks + delta) } : e
    ));
  }

  adjustFxDuration(fx: TokenStatusEffect, delta: number): void {
    if (!this.token) return;
    this.saveStatusEffects(this.tokenStatusEffects.map(e =>
      e.id === fx.id ? { ...e, duration: Math.max(0, (e.duration ?? 0) + delta) } : e
    ));
  }

  // ============================================================
  // Cosmetic
  // ============================================================

  saveName(): void {
    if (!this.token || !this.localName.trim() || this.nameHiddenForViewer(this.token)) return;
    this.tokenUpdate.emit({ name: this.localName.trim() });
  }

  applyCosmetic(): void {
    if (!this.token) return;
    this.tokenUpdate.emit({
      scaleX: this.localScaleX,
      scaleY: this.localScaleY,
      rotation: this.localRotation,
      imageMode: this.localImageMode,
    });
  }

  adjustScale(delta: number): void {
    this.localScaleX = Math.max(0.1, Math.round((this.localScaleX + delta) * 100) / 100);
    if (this.uniformScale) this.localScaleY = this.localScaleX;
    this.applyCosmetic();
  }

  onScaleInputChange(value: string): void {
    const v = Math.max(0.1, +value);
    this.localScaleX = v;
    if (this.uniformScale) this.localScaleY = v;
    this.applyCosmetic();
  }

  rotateBy(degrees: number): void {
    this.localRotation = ((this.localRotation + degrees) % 360 + 360) % 360;
    this.applyCosmetic();
  }

  clearCustomPortrait(): void {
    if (!this.token) return;
    this.tokenUpdate.emit({ customPortraitData: undefined });
  }

  uploadPortrait(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      this.tokenUpdate.emit({ customPortraitData: reader.result as string });
    };
    reader.readAsDataURL(file);
    // Reset input so the same file can be re-selected
    input.value = '';
  }

  openDrawCanvas(): void {
    this.showDrawCanvas.set(true);
    this.cdr.markForCheck();
  }

  closeDrawCanvas(): void {
    this.showDrawCanvas.set(false);
    this.cdr.markForCheck();
  }

  saveDrawCanvas(dataUrl: string): void {
    if (!this.token) return;
    this.tokenUpdate.emit({ customPortraitData: dataUrl });
    this.closeDrawCanvas();
  }

  /**
   * The picture the token had before anyone drew on it: its own portrait, else the character's.
   * Offered in the painter as "Originalbild laden".
   */
  get drawOriginalSrc(): string | null {
    return this.imageService.getImageUrl(this.token?.portrait || this.character?.portrait || null);
  }

  // ============================================================
  // Linked Tokens
  // ============================================================

  get linkedChildren(): Token[] {
    if (!this.token) return [];
    return this.allTokens.filter(t => t.parentTokenId === this.token!.id);
  }

  getParentName(): string {
    if (!this.token?.parentTokenId) return '';
    const parent = this.allTokens.find(t => t.id === this.token!.parentTokenId);
    return parent?.name ?? '(Unbekannt)';
  }

  getLinkedTypeLabel(type: LinkedTokenType | undefined): string {
    switch (type) {
      case 'free': return 'Frei';
      case 'keepDistance': return 'Abstand';
      case 'keepOffset': return 'Versatz';
      default: return 'Verknüpft';
    }
  }

  detachFromParent(): void {
    if (!this.token) return;
    this.tokenUpdate.emit({ parentTokenId: undefined, linkedTokenType: undefined, linkedOffset: undefined, linkedDistance: undefined });
  }

  detachChild(childId: string): void {
    this.tokenChildDetach.emit({ childId });
  }

  startLinkedTokenPlacement(): void {
    if (!this.token || !this.newLinkedName.trim()) return;
    this.requestLinkedTokenPlacement.emit({
      parentId: this.token.id,
      type: this.newLinkedType,
      name: this.newLinkedName.trim(),
    });
  }

  onLinkedDragStart(event: DragEvent, type: LinkedTokenType): void {
    if (!this.token) {
      event.preventDefault();
      return;
    }
    const name = this.newLinkedName.trim() || '';
    event.dataTransfer?.setData('text/plain', JSON.stringify({
      type: 'linked-token',
      parentId: this.token.id,
      linkedType: type,
      name,
    }));
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'copy';
    }
  }
}
