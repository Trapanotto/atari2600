/** DOM-free keyboard mapping. Keys are identified by KeyboardEvent.code. */

export type Action =
  | 'p0.up' | 'p0.down' | 'p0.left' | 'p0.right' | 'p0.fire'
  | 'p1.up' | 'p1.down' | 'p1.left' | 'p1.right' | 'p1.fire'
  | 'select' | 'reset' | 'rewind' | 'quicksave' | 'quickload' | 'pause' | 'mute' | 'debugger';

export const ACTIONS: { id: Action; label: string }[] = [
  { id: 'p0.up', label: 'Links: Hoch' }, { id: 'p0.down', label: 'Links: Runter' },
  { id: 'p0.left', label: 'Links: Links' }, { id: 'p0.right', label: 'Links: Rechts' },
  { id: 'p0.fire', label: 'Links: Feuer' },
  { id: 'p1.up', label: 'Rechts: Hoch' }, { id: 'p1.down', label: 'Rechts: Runter' },
  { id: 'p1.left', label: 'Rechts: Links' }, { id: 'p1.right', label: 'Rechts: Rechts' },
  { id: 'p1.fire', label: 'Rechts: Feuer' },
  { id: 'select', label: 'Game Select' }, { id: 'reset', label: 'Game Reset' },
  { id: 'rewind', label: 'Zurückspulen (halten)' },
  { id: 'quicksave', label: 'Schnellspeichern' }, { id: 'quickload', label: 'Schnellladen' },
  { id: 'pause', label: 'Pause' }, { id: 'mute', label: 'Ton stumm' }, { id: 'debugger', label: 'Debugger ein/aus' },
];

export type KeyMap = Record<Action, string[]>;

export const DEFAULT_KEYMAP: KeyMap = {
  'p0.up': ['ArrowUp'], 'p0.down': ['ArrowDown'], 'p0.left': ['ArrowLeft'], 'p0.right': ['ArrowRight'],
  'p0.fire': ['Space', 'ControlLeft', 'ControlRight'],
  'p1.up': ['KeyW'], 'p1.down': ['KeyS'], 'p1.left': ['KeyA'], 'p1.right': ['KeyD'], 'p1.fire': ['KeyF'],
  select: ['F1'], reset: ['F2'], rewind: ['Backspace'],
  quicksave: ['F5'], quickload: ['F9'], pause: ['KeyP'], mute: ['KeyM'], debugger: ['Backquote'],
};

export function cloneKeyMap(m: KeyMap): KeyMap {
  const out = {} as KeyMap;
  for (const a of ACTIONS) out[a.id] = [...m[a.id]];
  return out;
}

/** Validates untrusted (stored) data; unknown actions are dropped, missing ones get defaults. */
export function normalizeKeyMap(raw: unknown): KeyMap {
  const out = cloneKeyMap(DEFAULT_KEYMAP);
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  for (const a of ACTIONS) {
    const v = r[a.id];
    if (Array.isArray(v) && v.every((c) => typeof c === 'string' && c.length > 0 && c.length < 32)) {
      out[a.id] = v.slice(0, 4) as string[];
    }
  }
  return out;
}

/** Assigns `code` exclusively to `action` (removed from every other action). */
export function bindKey(map: KeyMap, action: Action, code: string): KeyMap {
  const out = cloneKeyMap(map);
  for (const a of ACTIONS) out[a.id] = out[a.id].filter((c) => c !== code);
  out[action] = [code];
  return out;
}

export function keyLabel(code: string): string {
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  const names: Record<string, string> = {
    ArrowUp: 'Pfeil hoch', ArrowDown: 'Pfeil runter', ArrowLeft: 'Pfeil links', ArrowRight: 'Pfeil rechts',
    Space: 'Leertaste', ControlLeft: 'Strg links', ControlRight: 'Strg rechts', ShiftLeft: 'Umschalt links',
    ShiftRight: 'Umschalt rechts', Backspace: 'Rücktaste', Enter: 'Eingabe', Backquote: '^ / `', Tab: 'Tab',
  };
  return names[code] ?? code;
}

/** Whether keyboard events from this element are text entry and must not steer the game. */
export function isTypingTarget(tag: string, inputType: string, editable: boolean): boolean {
  if (editable) return true;
  const t = tag.toUpperCase();
  if (t === 'TEXTAREA' || t === 'SELECT') return true;
  if (t === 'INPUT') return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image'].includes(inputType.toLowerCase());
  return false;
}

/** Ctrl is a fire key by default, so only keys that make sense with it are taken; Ctrl+R etc. stay with the browser. */
export function shouldHandleKey(code: string, ctrl: boolean, alt: boolean, meta: boolean): boolean {
  if (alt || meta) return false;
  if (ctrl) return code.startsWith('Arrow') || code === 'Space' || code.startsWith('Control');
  return true;
}

/** Tracks held keys and answers which actions are active. */
export class KeyboardState {
  private readonly held = new Set<string>();
  private lookup = new Map<string, Action[]>();
  constructor(map: KeyMap) { this.setMap(map); }

  setMap(map: KeyMap): void {
    this.lookup = new Map();
    for (const a of ACTIONS) for (const c of map[a.id]) {
      const l = this.lookup.get(c);
      if (l) l.push(a.id); else this.lookup.set(c, [a.id]);
    }
    this.held.clear();
  }

  actionsFor(code: string): Action[] | undefined { return this.lookup.get(code); }
  /** Returns true if the key is bound; `fresh` is false for auto-repeat. */
  down(code: string): { bound: boolean; fresh: boolean } {
    const bound = this.lookup.has(code);
    if (!bound) return { bound, fresh: false };
    const fresh = !this.held.has(code);
    this.held.add(code);
    return { bound, fresh };
  }
  up(code: string): boolean { this.held.delete(code); return this.lookup.has(code); }
  releaseAll(): void { this.held.clear(); }

  isActive(action: Action): boolean {
    for (const code of this.held) if (this.lookup.get(code)?.includes(action)) return true;
    return false;
  }
}
