/**
 * Per-module choices (controllers, TIA revision), kept in localStorage keyed by the ROM hash.
 * Independent of the recent list, so it also works for the demo and without IndexedDB.
 * A missing choice (null) means: use the global default from the settings.
 */
import type { ControllerType, TiaRevision } from '../core/types';
import { isControllerType } from './controllers';
import { isTiaRevision } from './settings';

export interface RomPrefs {
  controllers: [ControllerType | null, ControllerType | null];
  tia: TiaRevision | null;
  /** Last use (ms), for trimming. */
  used: number;
}

export const MAX_PREFS = 300;
export const emptyPrefs = (): RomPrefs => ({ controllers: [null, null], tia: null, used: 0 });
export const isEmptyPrefs = (p: RomPrefs): boolean => p.controllers[0] === null && p.controllers[1] === null && p.tia === null;

/** Validates one stored entry; unknown controller types or revisions (the sets may change) become "default". */
export function sanitizePrefs(raw: unknown): RomPrefs {
  const out = emptyPrefs();
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  const c = Array.isArray(r.controllers) ? r.controllers : [];
  out.controllers = [isControllerType(c[0]) ? c[0] : null, isControllerType(c[1]) ? c[1] : null];
  out.tia = isTiaRevision(r.tia) ? r.tia : null;
  out.used = typeof r.used === 'number' && Number.isFinite(r.used) ? r.used : 0;
  return out;
}

export type PrefsTable = Record<string, RomPrefs>;

export function sanitizeTable(raw: unknown): PrefsTable {
  const out: PrefsTable = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k.length === 0 || k.length > 64) continue;
    const p = sanitizePrefs(v);
    if (!isEmptyPrefs(p)) out[k] = p;
  }
  return out;
}

/** Returns a table with `prefs` stored under `key` (removed if empty), trimmed to the `max` most recently used. */
export function putPrefs(table: PrefsTable, key: string, prefs: RomPrefs, max = MAX_PREFS): PrefsTable {
  const out: PrefsTable = { ...table };
  if (isEmptyPrefs(prefs)) delete out[key];
  else out[key] = { ...prefs, controllers: [prefs.controllers[0], prefs.controllers[1]] };
  const keys = Object.keys(out);
  if (keys.length > max) {
    keys.sort((a, b) => out[b].used - out[a].used);
    for (const k of keys.slice(max)) delete out[k];
  }
  return out;
}

const KEY = 'atari2600.romprefs.v1';

export class RomPrefsStore {
  private table: PrefsTable;
  constructor() {
    try {
      const s = globalThis.localStorage?.getItem(KEY);
      this.table = sanitizeTable(s ? JSON.parse(s) : null);
    } catch {
      this.table = {};
    }
  }

  get(key: string): RomPrefs {
    const p = this.table[key];
    return p ? { ...p, controllers: [p.controllers[0], p.controllers[1]] } : emptyPrefs();
  }

  set(key: string, prefs: RomPrefs): void {
    this.table = putPrefs(this.table, key, { ...prefs, used: Date.now() });
    try { globalThis.localStorage?.setItem(KEY, JSON.stringify(this.table)); } catch { /* storage blocked: choice stays for this session */ }
  }
}
