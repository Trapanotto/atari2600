/** DOM-free keyboard mapping. Keys are identified by KeyboardEvent.code. */
import { KEYPAD_KEYS, type ControllerType } from '../core/types';
import { usesStickKeys } from './controllers';

/** Name of a keypad key inside an action id (the symbols * and # are not id friendly). */
export type KeypadName = '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'star' | '0' | 'hash';
export type KeypadAction = `kp${0 | 1}.${KeypadName}`;

export type Action =
  | 'p0.up' | 'p0.down' | 'p0.left' | 'p0.right' | 'p0.fire'
  | 'p1.up' | 'p1.down' | 'p1.left' | 'p1.right' | 'p1.fire'
  | KeypadAction
  | 'select' | 'reset' | 'rewind' | 'quicksave' | 'quickload' | 'pause' | 'mute' | 'debugger';

const KEYPAD_NAMES: readonly KeypadName[] = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'star', '0', 'hash'];

/** Action id of keypad key `index` (order of KEYPAD_KEYS) at `port`. */
export function keypadAction(port: number, index: number): KeypadAction {
  return `kp${port === 1 ? 1 : 0}.${KEYPAD_NAMES[index]}` as KeypadAction;
}

function keypadActions(): { id: Action; label: string }[] {
  const out: { id: Action; label: string }[] = [];
  for (let p = 0; p < 2; p++) {
    KEYPAD_KEYS.forEach((k, i) => out.push({ id: keypadAction(p, i), label: `Tastenfeld ${p === 0 ? 'links' : 'rechts'}: ${k}` }));
  }
  return out;
}

export const ACTIONS: { id: Action; label: string }[] = [
  { id: 'p0.up', label: 'Links: Hoch' }, { id: 'p0.down', label: 'Links: Runter' },
  { id: 'p0.left', label: 'Links: Links' }, { id: 'p0.right', label: 'Links: Rechts' },
  { id: 'p0.fire', label: 'Links: Feuer' },
  { id: 'p1.up', label: 'Rechts: Hoch' }, { id: 'p1.down', label: 'Rechts: Runter' },
  { id: 'p1.left', label: 'Rechts: Links' }, { id: 'p1.right', label: 'Rechts: Rechts' },
  { id: 'p1.fire', label: 'Rechts: Feuer' },
  ...keypadActions(),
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
  // Keypad left: 1 2 3 / Q W E / A S D / Y X C (physical positions, as on a German keyboard); right: number block.
  'kp0.1': ['Digit1'], 'kp0.2': ['Digit2'], 'kp0.3': ['Digit3'],
  'kp0.4': ['KeyQ'], 'kp0.5': ['KeyW'], 'kp0.6': ['KeyE'],
  'kp0.7': ['KeyA'], 'kp0.8': ['KeyS'], 'kp0.9': ['KeyD'],
  'kp0.star': ['KeyZ'], 'kp0.0': ['KeyX'], 'kp0.hash': ['KeyC'],
  'kp1.1': ['Numpad7'], 'kp1.2': ['Numpad8'], 'kp1.3': ['Numpad9'],
  'kp1.4': ['Numpad4'], 'kp1.5': ['Numpad5'], 'kp1.6': ['Numpad6'],
  'kp1.7': ['Numpad1'], 'kp1.8': ['Numpad2'], 'kp1.9': ['Numpad3'],
  'kp1.star': ['Numpad0'], 'kp1.0': ['NumpadDecimal'], 'kp1.hash': ['NumpadEnter'],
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

export type Controllers = readonly [ControllerType, ControllerType];
const STICKS: Controllers = ['joystick', 'joystick'];

/** Which part of the keyboard layout an action belongs to. */
export type ActionGroup = 'global' | 'stick0' | 'stick1' | 'keypad0' | 'keypad1';

export function actionGroup(a: Action): ActionGroup {
  if (a.startsWith('kp')) return a.startsWith('kp0') ? 'keypad0' : 'keypad1';
  if (a.startsWith('p0.')) return 'stick0';
  if (a.startsWith('p1.')) return 'stick1';
  return 'global';
}

/** Whether the keys of the group are evaluated at all with these controllers attached. */
export function groupEnabled(g: ActionGroup, controllers: Controllers): boolean {
  switch (g) {
    case 'stick0': return usesStickKeys(controllers[0]);
    case 'stick1': return usesStickKeys(controllers[1]);
    case 'keypad0': return controllers[0] === 'keypad';
    case 'keypad1': return controllers[1] === 'keypad';
    default: return true;
  }
}

export function actionEnabled(a: Action, controllers: Controllers): boolean {
  return groupEnabled(actionGroup(a), controllers);
}

/** Two actions can be needed at the same time, so they must not share a key. */
export function actionsConflict(a: Action, b: Action, controllers: Controllers): boolean {
  if (a === b) return false;
  return actionEnabled(a, controllers) && actionEnabled(b, controllers);
}

/**
 * Assigns `code` to `action`. It is removed from every action that could be pressed at the same time with
 * these controllers (keys of controller types that are not attached do not count, so defaults may overlap).
 */
export function bindKey(map: KeyMap, action: Action, code: string, controllers: Controllers = STICKS): KeyMap {
  const out = cloneKeyMap(map);
  for (const a of ACTIONS) if (actionsConflict(a.id, action, controllers)) out[a.id] = out[a.id].filter((c) => c !== code);
  out[action] = [code];
  return out;
}

/** Keys that are bound twice among actions that are active at the same time. */
export function findConflicts(map: KeyMap, controllers: Controllers): { code: string; actions: Action[] }[] {
  const byCode = new Map<string, Action[]>();
  for (const a of ACTIONS) {
    if (!actionEnabled(a.id, controllers)) continue;
    for (const c of map[a.id]) { const l = byCode.get(c); if (l) l.push(a.id); else byCode.set(c, [a.id]); }
  }
  return [...byCode].filter(([, l]) => l.length > 1).map(([code, actions]) => ({ code, actions }));
}

let layoutMap: { get(code: string): string | undefined } | null = null;
/** Layout of the user's keyboard (navigator.keyboard.getLayoutMap), so letter keys are named by their printed letter. */
export function setKeyLayout(m: { get(code: string): string | undefined } | null): void { layoutMap = m; }

export function keyLabel(code: string): string {
  if (code.startsWith('Key')) {
    const l = layoutMap?.get(code);
    return l && l.length === 1 ? l.toUpperCase() : code.slice(3);
  }
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) {
    const n = code.slice(6);
    const named: Record<string, string> = { Decimal: ',', Enter: 'Eingabe', Add: '+', Subtract: '-', Multiply: '*', Divide: '/' };
    return `Num ${named[n] ?? n}`;
  }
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
  constructor(map: KeyMap, enabled?: (a: Action) => boolean) { this.setMap(map, enabled); }

  /** Only actions for which `enabled` holds are bound; keys of controllers that are not attached pass through. */
  setMap(map: KeyMap, enabled: (a: Action) => boolean = () => true): void {
    this.lookup = new Map();
    for (const a of ACTIONS) {
      if (!enabled(a.id)) continue;
      for (const c of map[a.id]) {
        const l = this.lookup.get(c);
        if (l) l.push(a.id); else this.lookup.set(c, [a.id]);
      }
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
