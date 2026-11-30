import { Component, EventEmitter, Input, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ForgeTrait, createEmptyForgeTrait } from '../../model/forging.model';
import {
  KNOWLEDGE_TIERS, KnowledgeTier, knowledgeTierOf, setKnowledgeTier,
} from '../../utils/knowledge-tier.util';
import { ScriptEditorComponent } from '../../scripting/script-editor/script-editor.component';

@Component({
  selector: 'app-forge-trait-editor',
  standalone: true,
  imports: [CommonModule, FormsModule, ScriptEditorComponent],
  templateUrl: './forge-trait-editor.component.html',
  styleUrl: './forge-trait-editor.component.css',
})
export class ForgeTraitEditorComponent implements OnInit {
  // ── Wissensstufe (geheim | unbekannt | bekannt) ──────────────────────────────
  readonly knowledgeTiers = KNOWLEDGE_TIERS;

  get tier(): KnowledgeTier { return knowledgeTierOf(this.edit); }
  get tierHint(): string {
    return KNOWLEDGE_TIERS.find(t => t.value === this.tier)?.hint ?? '';
  }
  setTier(tier: KnowledgeTier): void { setKnowledgeTier(this.edit, tier); }

  @Input() trait: ForgeTrait = createEmptyForgeTrait();
  /**
   * A character's own Merkmal (Wissen → Merkmale), stored on the sheet. No Wissensstufe — it is
   * known to exactly that character.
   */
  @Input() personal = false;
  /**
   * Whether the FailScript "Wirkung" may be edited. Off for players' own Merkmale: a script runs
   * as real stat changes while the item is worn, which is the GM's call. Their text effect is
   * applied at the table like any script-less Merkmal.
   */
  @Input() allowScript = true;
  @Output() save = new EventEmitter<ForgeTrait>();
  @Output() cancel = new EventEmitter<void>();

  edit: ForgeTrait = createEmptyForgeTrait();

  /** Live preview of the effect at level 1 */
  get previewEffect(): string {
    if (!this.edit.scalable) return this.edit.effect;
    return this.edit.effect.replace(/\[L\]/g, '1');
  }

  ngOnInit(): void {
    this.edit = JSON.parse(JSON.stringify(this.trait));
    if (this.edit.maxLevel == null) this.edit.maxLevel = 1;
    if (!this.edit.appliesTo) this.edit.appliesTo = 'all';
  }

  onScalableChange(): void {
    if (!this.edit.scalable) {
      this.edit.maxLevel = 1;
    }
  }

  onSave(): void {
    if (!this.edit.name?.trim()) return;
    this.save.emit(this.edit);
  }

  onCancel(): void {
    this.cancel.emit();
  }
}
