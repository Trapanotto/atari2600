/**
 * Fullscreen for the screen area: standard API, WebKit prefix (Safari up to 16, iPadOS), and a
 * CSS-only "pseudo fullscreen" where the element API does not exist at all (iPhone Safari).
 */

export interface FsElementLike {
  requestFullscreen?: (opts?: unknown) => Promise<void> | void;
  webkitRequestFullscreen?: () => Promise<void> | void;
}
export interface FsDocLike {
  fullscreenElement?: unknown;
  webkitFullscreenElement?: unknown;
  exitFullscreen?: () => Promise<void> | void;
  webkitExitFullscreen?: () => Promise<void> | void;
}

export type FullscreenMode = 'standard' | 'webkit' | 'pseudo';

export function fullscreenMode(el: FsElementLike): FullscreenMode {
  if (typeof el.requestFullscreen === 'function') return 'standard';
  if (typeof el.webkitRequestFullscreen === 'function') return 'webkit';
  return 'pseudo';
}

export function nativeFullscreenElement(doc: FsDocLike): unknown {
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

const PSEUDO = 'pseudo-full';

export class FullscreenController {
  private pseudo = false;

  constructor(private readonly doc: Document, private readonly area: HTMLElement, private readonly onChange: () => void) {
    for (const ev of ['fullscreenchange', 'webkitfullscreenchange']) doc.addEventListener(ev, () => this.onChange());
    doc.addEventListener('keydown', (e) => { if (this.pseudo && e.key === 'Escape') this.exitPseudo(); });
  }

  get active(): boolean { return this.pseudo || nativeFullscreenElement(this.doc as FsDocLike) !== null; }

  /** Returns a German message if fullscreen could not be entered, otherwise null. */
  async toggle(): Promise<string | null> {
    const d = this.doc as FsDocLike;
    if (this.pseudo) { this.exitPseudo(); return null; }
    if (nativeFullscreenElement(d)) {
      try { await (d.exitFullscreen ?? d.webkitExitFullscreen)?.call(d); } catch { /* already left */ }
      return null;
    }
    const el = this.area as HTMLElement & FsElementLike;
    const mode = fullscreenMode(el);
    if (mode !== 'pseudo') {
      try {
        const r = mode === 'standard' ? el.requestFullscreen?.({ navigationUI: 'hide' }) : el.webkitRequestFullscreen?.();
        await r;
        return null;
      } catch { /* refused, e.g. inside an iframe without permission: fall back to the CSS variant */ }
    }
    this.enterPseudo();
    return null;
  }

  private enterPseudo(): void {
    this.pseudo = true;
    this.area.classList.add(PSEUDO);
    this.doc.documentElement.classList.add('has-pseudo-full');
    this.onChange();
  }

  private exitPseudo(): void {
    this.pseudo = false;
    this.area.classList.remove(PSEUDO);
    this.doc.documentElement.classList.remove('has-pseudo-full');
    this.onChange();
  }
}
