/** Breakpoints per ROM (by ROM hash) in localStorage. Everything is validated, nothing may throw. */

const KEY = 'atari2600.breakpoints.v1';
export const MAX_ROMS = 60;
export const MAX_PER_ROM = 64;

export type BreakpointMap = Record<string, number[]>;

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): KeyValueStorage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

/** Parses the stored JSON; invalid parts are dropped, addresses are 13 bit. */
export function parseBreakpoints(raw: string | null): BreakpointMap {
  const out: BreakpointMap = {};
  if (!raw) return out;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return out; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, list] of Object.entries(v as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const set = new Set<number>();
    for (const a of list) if (typeof a === 'number' && Number.isInteger(a) && a >= 0) set.add(a & 0x1fff);
    if (set.size > 0) out[k] = [...set].sort((x, y) => x - y).slice(0, MAX_PER_ROM);
  }
  return out;
}

export function loadBreakpoints(romKey: string, storage: KeyValueStorage | null = defaultStorage()): number[] {
  if (!romKey || !storage) return [];
  try { return parseBreakpoints(storage.getItem(KEY))[romKey] ?? []; } catch { return []; }
}

/** Stores the list for one ROM (an empty list removes the entry) and keeps only the MAX_ROMS most recently saved ROMs. */
export function saveBreakpoints(romKey: string, addrs: Iterable<number>, storage: KeyValueStorage | null = defaultStorage()): boolean {
  if (!romKey || !storage) return false;
  try {
    const map = parseBreakpoints(storage.getItem(KEY));
    delete map[romKey];
    const list = [...new Set([...addrs].map((a) => a & 0x1fff))].sort((x, y) => x - y).slice(0, MAX_PER_ROM);
    if (list.length > 0) map[romKey] = list;
    const keys = Object.keys(map);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ROMS))) delete map[k];
    storage.setItem(KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}
