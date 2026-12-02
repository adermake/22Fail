import { Component, EventEmitter, Input, Output,inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { CharacterSheet } from '../../model/character-sheet-model';
import { ItemBlock } from '../../model/item-block.model';
import { TrueStatsService } from '../../services/true-stats.service';
import { JsonPatch } from '../../model/json-patch.model';
import { ItemComponent } from '../item/item.component';
import { ItemEditorComponent } from '../item-editor/item-editor.component';
import { CardComponent } from '../../shared/card/card.component';
import { CdkDragDrop, CdkDragStart, DragDropModule } from '@angular/cdk/drag-drop';
import { WorldSocketService } from '../../services/world-socket.service';
import { NotificationService } from '../../services/notification.service';
import { getEquipSlot } from '../../utils/equip-slot.utils';
import { constructContents, constructWeight } from '../../utils/construct.util';
import { roundTo } from '../../utils/round.util';

@Component({
  selector: 'app-equipment',
  imports: [CommonModule, ItemComponent, ItemEditorComponent, CardComponent, DragDropModule],
  templateUrl: './equipment.component.html',
  styleUrl: './equipment.component.css',
})
export class EquipmentComponent {
  @Input({ required: true }) sheet!: CharacterSheet;
  @Output() patch = new EventEmitter<JsonPatch>();
  @Output() rollWeaponDamage = new EventEmitter<number>();
  
  private worldSocket = inject(WorldSocketService);
  private notification = inject(NotificationService);
  private trueStats = inject(TrueStatsService);

  private editingItems = new Set<number>();
  placeholderHeight = '90px';
  placeholderWidth = '100%';
  
  // Item editor state
  showItemEditor = false;
  editingItemIndex: number | null = null;
  editingItem: ItemBlock | null = null;

  // Connected drop lists - safely connect to inventory and other slots
  get connectedDropLists(): string[] {
    try {
      return ['inventoryList', 'helmetSlot', 'chestplateSlot', 'armschienenSlot', 'leggingsSlot', 'bootsSlot', 'weaponSlot', 'extraSlot'];
    } catch {
      return [];
    }
  }

  ngOnInit() {
    if (!this.sheet.equipment) {
      this.sheet.equipment = [];
    }
  }

  get armorWeight(): number {
    // A Konstrukt weighs what all its parts weigh, not just the frame.
    return roundTo(this.sheet.equipment?.reduce((sum, item) => sum + constructWeight(item), 0) || 0);
  }

  get totalArmorDebuff(): number {
    return this.trueStats.calculateTotalArmorDebuff(this.sheet);
  }

  get effectiveSpeed(): number {
    return this.trueStats.calculateEffectiveSpeed(this.sheet);
  }

  get movementSpeed(): number {
    return this.trueStats.calculateMovementSpeed(this.sheet);
  }

  get combinedDefense(): number {
    return this.trueStats.calculateTotalStability(this.sheet);
  }

  deleteItem(index: number) {
    const item = this.sheet.equipment[index];

    // Same guard as the inventory: a Konstrukt takes its parts with it, and the Papierkorb would
    // only show one line for all of them.
    const contents = constructContents(item);
    if (contents.length) {
      const names = contents.map(c => `• ${c.name}`).join('\n');
      const ok = confirm(
        `„${item.name}" ist zusammengebaut. Wegwerfen nimmt ${contents.length} `
        + `${contents.length === 1 ? 'Teil' : 'Teile'} mit:\n\n${names}\n\n`
        + `Alles landet gemeinsam im Papierkorb und kann von dort zurückgeholt werden. `
        + `Zum Auseinandernehmen stattdessen den Bauplan öffnen.`,
      );
      if (!ok) return;
    }

    this.sheet.equipment = this.sheet.equipment.filter((_, i) => i !== index);

    // Add to trash
    const trash = this.sheet.trash || [];
    trash.push({
      type: 'equipment',
      data: item,
      deletedAt: Date.now()
    });

    // Update editing state: remove the deleted item and shift indices
    const newSet = new Set<number>();
    this.editingItems.forEach(i => {
      if (i < index) {
        newSet.add(i);
      } else if (i > index) {
        newSet.add(i - 1);
      }
    });
    this.editingItems = newSet;

    this.patch.emit({
      path: 'equipment',
      value: this.sheet.equipment,
    });
    this.patch.emit({
      path: 'trash',
      value: trash,
    });
  }

  updateItem(index: number, patch: JsonPatch) {
    const pathParts = patch.path.split('.');
    
    if (pathParts.length === 1) {
      (this.sheet.equipment[index] as any)[patch.path] = patch.value;
    } else if (pathParts[0] === 'requirements') {
      if (!this.sheet.equipment[index].requirements) {
        this.sheet.equipment[index].requirements = {};
      }
      (this.sheet.equipment[index].requirements as any)[pathParts[1]] = patch.value;
    }
    
    this.sheet.equipment = [...this.sheet.equipment];
    
    this.patch.emit({
      path: `equipment.${index}.${patch.path}`,
      value: patch.value,
    });
  }

  onDragStarted(event: CdkDragStart) {
    const element = event.source.element.nativeElement;
    const rect = element.getBoundingClientRect();
    this.placeholderHeight = `${rect.height}px`;
    this.placeholderWidth = `${rect.width}px`;
  }

  // Get items for a specific armor slot
  getArmorSlot(slotType: 'helmet' | 'chestplate' | 'armschienen' | 'leggings' | 'boots' | 'weapon' | 'extra'): ItemBlock[] {
    if (!this.sheet.equipment) return [];
    return this.sheet.equipment.filter(item => getEquipSlot(item) === slotType);
  }

  // Get the global equipment index for an item
  getItemIndex(item: ItemBlock): number {
    return this.sheet.equipment?.indexOf(item) ?? -1;
  }

  // Handle drop into armor slots with validation
  onSlotDrop(event: CdkDragDrop<ItemBlock[]>, targetSlot: string) {
    if (event.previousContainer === event.container) {
      // Every slot stacks now (several armour pieces, several weapons), so reordering is allowed
      // everywhere — the order decides which weapon counts as first/second in the lobby.
      const item = event.previousContainer.data[event.previousIndex];
      if (!item) return;

      // Remove and re-add to equipment in new position
      const equipmentIndex = this.sheet.equipment.indexOf(item);
      if (equipmentIndex === -1) return;
      this.sheet.equipment.splice(equipmentIndex, 1);

      // Find new position among the items of this slot
      const slotItems = this.getArmorSlot(targetSlot as any);
      const beforeItem = slotItems[event.currentIndex];
      if (beforeItem) {
        const beforeIndex = this.sheet.equipment.indexOf(beforeItem);
        this.sheet.equipment.splice(beforeIndex, 0, item);
      } else {
        this.sheet.equipment.push(item);
      }
      
      this.patch.emit({
        path: 'equipment',
        value: this.sheet.equipment,
      });
    } else {
      // Use event.item.data (the cdkDragData = actual ItemBlock) instead of data[previousIndex]
      // because the inventory array may contain null gaps, making previousIndex unreliable.
      const item: ItemBlock | null = event.item.data ?? event.previousContainer.data[event.previousIndex];
      const isFromInventory = event.previousContainer.id === 'inventoryList';
      
      // Guard against null items (inventory slots can be nulled-out after removal)
      if (!item) return;
      
      // Set the armor type when moving from inventory or when slot changes
      item.armorType = targetSlot as any;
      
      if (isFromInventory) {
        // Slots STACK: an item already sitting here stays put, the new one joins it. (This used to
        // swap the occupant back into the inventory, which capped every slot at one item.)
        const invCopy = [...(this.sheet.inventory || [])] as (ItemBlock | null)[];
        const realIdx = invCopy.indexOf(item);
        if (realIdx !== -1) invCopy[realIdx] = null;
        while (invCopy.length > 0 && invCopy[invCopy.length - 1] === null) invCopy.pop();
        this.sheet.inventory = invCopy as typeof this.sheet.inventory;
        this.sheet.equipment.push(item);

        this.patch.emit({ path: 'inventory', value: this.sheet.inventory });
        this.patch.emit({ path: 'equipment', value: this.sheet.equipment });
      } else {
        // Moving between equipment slots
        // Item is already in equipment, just update its armorType
        const equipmentIndex = this.sheet.equipment.indexOf(item);
        if (equipmentIndex !== -1) {
          this.sheet.equipment[equipmentIndex].armorType = targetSlot as any;
          this.sheet.equipment = [...this.sheet.equipment];
          
          this.patch.emit({
            path: 'equipment',
            value: this.sheet.equipment,
          });
        }
      }
    }
  }

  onEditingChange(index: number, isEditing: boolean) {
    if (isEditing) {
      this.editingItems.add(index);
    } else {
      this.editingItems.delete(index);
    }
  }

  isItemEditing(index: number): boolean {
    return this.editingItems.has(index);
  }

  // Open full-screen item editor
  openItemEditor(index: number) {
    this.editingItemIndex = index;
    this.editingItem = this.sheet.equipment[index];
    this.showItemEditor = true;
  }

  closeItemEditor() {
    this.showItemEditor = false;
    this.editingItemIndex = null;
    this.editingItem = null;
  }

  saveItemFromEditor(item: ItemBlock) {
    if (this.editingItemIndex !== null) {
      // Update existing item
      this.sheet.equipment[this.editingItemIndex] = item;
      this.sheet.equipment = [...this.sheet.equipment];
      this.patch.emit({
        path: `equipment.${this.editingItemIndex}`,
        value: item,
      });
    }
    this.closeItemEditor();
  }

  // Break test for equipment items
  async performBreakTest(index: number) {
    const item = this.sheet.equipment[index];
    if (!item || item.broken) return;

    // Calculate break test modifier
    const durability = item.durability || 0;
    const modifier = Math.floor(-5 + (100 - durability) / 10);

    // Roll d20
    const roll = Math.floor(Math.random() * 20) + 1;
    const total = roll + modifier;
    
    const survived = total <= 10;
    const resultText = survived ? 'überlebt' : 'zerbrochen';
    
    // Send roll to lobby
    if (this.sheet.worldName) {
      this.worldSocket.sendDiceRoll({
        id: `${Date.now()}-${Math.random()}`,
        worldName: this.sheet.worldName,
        characterName: this.sheet.name,
        characterId: this.sheet.id || '',
        diceType: 20,
        diceCount: 1,
        bonuses: modifier !== 0 ? [{ name: 'Bruchtest-Modifier', value: modifier, source: 'item' }] : [],
        result: total,
        rolls: [roll],
        timestamp: new Date(),
        isSecret: false
      });
    }

    // Update item state
    if (!survived) {
      this.sheet.equipment[index].broken = true;
      this.sheet.equipment = [...this.sheet.equipment];
      this.patch.emit({
        path: `equipment.${index}.broken`,
        value: true,
      });
    }
    
    const message = `Bruchtest für ${item.name}: ${roll} ${modifier !== 0 ? (modifier > 0 ? '+' : '') + modifier : ''} = ${total}\n${item.name} ${resultText}!`;
    if (survived) {
      this.notification.success(message, 5000);
    } else {
      this.notification.error(message, 5000);
    }
  }

  // Get available skills from sheet for item editor
  getAvailableSkills(): { id: string; name: string }[] {
    return (this.sheet.skills || []).map(s => ({ id: s.name, name: s.name }));
  }

  // Get available spells from sheet for item editor
  getAvailableSpells(): { id: string; name: string }[] {
    return (this.sheet.spells || []).map(s => ({ id: s.name, name: s.name }));
  }

  // Predicate functions to prevent invalid drops
  canDropInHelmet = (drag: any, drop: any) => {
    const item = drag?.data as ItemBlock;
    if (!item) return false;
    return this.canDropInSlot(item, 'helmet');
  };

  canDropInChestplate = (drag: any, drop: any) => {
    const item = drag?.data as ItemBlock;
    if (!item) return false;
    return this.canDropInSlot(item, 'chestplate');
  };

  canDropInArmschienen = (drag: any, drop: any) => {
    const item = drag?.data as ItemBlock;
    if (!item) return false;
    return this.canDropInSlot(item, 'armschienen');
  };

  canDropInLeggings = (drag: any, drop: any) => {
    const item = drag?.data as ItemBlock;
    if (!item) return false;
    return this.canDropInSlot(item, 'leggings');
  };

  canDropInBoots = (drag: any, drop: any) => {
    const item = drag?.data as ItemBlock;
    if (!item) return false;
    return this.canDropInSlot(item, 'boots');
  };

  canDropInWeapon = (drag: any, drop: any) => {
    const item = drag?.data as ItemBlock;
    if (!item) return false;
    return this.canDropInSlot(item, 'weapon');
  };

  canDropInExtra = (drag: any, drop: any) => {
    const item = drag?.data as ItemBlock;
    if (!item) return false;
    return this.canDropInSlot(item, 'extra');
  };

  private canDropInSlot(item: ItemBlock, targetSlot: string): boolean {
    if (!item) return false;

    if (targetSlot === 'weapon') {
      // A Konstrukt may be wielded as well as worn — its parts can be blades.
      return item.itemType === 'weapon' || item.itemType === 'construct';
    }

    if (targetSlot === 'extra') {
      return item.itemType !== 'weapon';
    }

    // A Konstrukt is worn wherever it is strapped on: an Armschiene with an Armbrust goes on the
    // arms, and its parts still fight as weapons from there (getWieldedWeapons reads every slot).
    if (item.itemType === 'construct') return true;

    if (item.itemType !== 'armor') {
      return false;
    }

    const itemSlot = getEquipSlot(item);
    if (itemSlot !== targetSlot && itemSlot !== 'extra' && itemSlot !== 'weapon') {
      return false;
    }

    // Armour slots stack, like weapons and Extra already do: several pieces may share a slot and
    // their stability is summed and divided by 5 (calculateTotalStability), so nothing here needs
    // to cap a slot at one piece.
    return true;
  }
}