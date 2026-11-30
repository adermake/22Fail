import {
  ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal,
} from '@angular/core';
import { LobbySocketService } from '../../services/lobby-socket.service';
import { WorldSocketService } from '../../services/world-socket.service';
import { CharacterSocketService } from '../../services/character-socket.service';

/**
 * Sperrt die Oberfläche, solange eine Live-Verbindung weg ist.
 *
 * Was jemand ohne Verbindung tut, baut auf einem Stand auf, der beim Wiederverbinden schon alt
 * sein kann — genau so wurden in der Sitzung vom 29.11. Token-Positionen und NSC-Leben
 * überschrieben. Statt das hinterher aufzulösen, lässt diese Ebene gar nichts durch (Maus und
 * Tastenkürzel), bis die Verbindung wieder steht; danach laden Karte, Welt und Bögen neu.
 *
 * Erscheint erst nach kurzer Verzögerung, damit ein Wackler von Sekundenbruchteilen nicht flackert.
 */
@Component({
  selector: 'app-connection-overlay',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (visible()) {
      <div class="conn-overlay" role="alertdialog" aria-live="assertive"
           (pointerdown)="$event.stopPropagation(); $event.preventDefault()"
           (contextmenu)="$event.preventDefault()">
        <div class="conn-card">
          <div class="conn-spinner" aria-hidden="true"></div>
          <div class="conn-title">Verbindung unterbrochen</div>
          <div class="conn-text">
            Eingaben sind gesperrt, bis die Verbindung wieder steht — sonst könnten Änderungen
            auf einem veralteten Stand landen. Danach wird alles automatisch neu geladen.
          </div>
          <div class="conn-meta">{{ lostLabel() }}</div>
        </div>
      </div>
    }
  `,
  styles: [`
    .conn-overlay {
      position: fixed; inset: 0; z-index: 100000;
      display: flex; align-items: center; justify-content: center;
      background: rgba(0, 0, 0, 0.55); backdrop-filter: blur(2px);
      cursor: wait;
    }
    .conn-card {
      max-width: 420px; padding: 24px 28px; border-radius: 12px;
      background: var(--card); border: 1px solid var(--border); color: var(--text);
      text-align: center; box-shadow: 0 10px 40px rgba(0, 0, 0, 0.5);
    }
    .conn-spinner {
      width: 32px; height: 32px; margin: 0 auto 14px; border-radius: 50%;
      border: 3px solid var(--border); border-top-color: var(--accent);
      animation: conn-spin 0.9s linear infinite;
    }
    .conn-title { font-size: 1.15rem; font-weight: 600; margin-bottom: 8px; }
    .conn-text { font-size: 0.9rem; opacity: 0.85; line-height: 1.4; }
    .conn-meta { margin-top: 12px; font-size: 0.8rem; opacity: 0.6; }
    @keyframes conn-spin { to { transform: rotate(360deg); } }
  `],
})
export class ConnectionOverlayComponent {
  private lobby = inject(LobbySocketService);
  private world = inject(WorldSocketService);
  private character = inject(CharacterSocketService);

  /** Which live connections are currently lost (only ones that were up before count). */
  private readonly lost = computed(() => {
    const names: string[] = [];
    if (this.lobby.state() === 'down') names.push('Karte');
    if (this.world.state() === 'down') names.push('Welt');
    if (this.character.state() === 'down') names.push('Charakterbögen');
    return names;
  });

  readonly visible = signal(false);
  readonly lostLabel = computed(() => `Betroffen: ${this.lost().join(', ')}`);

  private showTimer?: ReturnType<typeof setTimeout>;

  /** Tastenkürzel (Strg+Z, Token-Hotkeys, …) dürfen ohne Verbindung auch nichts auslösen. */
  private readonly swallowKeys = (e: KeyboardEvent) => {
    if (!this.visible()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  constructor() {
    effect(() => {
      const down = this.lost().length > 0;
      if (down && !this.visible() && !this.showTimer) {
        this.showTimer = setTimeout(() => {
          this.showTimer = undefined;
          if (this.lost().length > 0) this.visible.set(true);
        }, 400);
      } else if (!down) {
        if (this.showTimer) clearTimeout(this.showTimer);
        this.showTimer = undefined;
        this.visible.set(false);
      }
    });

    document.addEventListener('keydown', this.swallowKeys, true);
    document.addEventListener('keyup', this.swallowKeys, true);
    inject(DestroyRef).onDestroy(() => {
      document.removeEventListener('keydown', this.swallowKeys, true);
      document.removeEventListener('keyup', this.swallowKeys, true);
      if (this.showTimer) clearTimeout(this.showTimer);
    });
  }
}
