/**
 * "Zuletzt gespielt": recently loaded ROMs kept in this browser's IndexedDB (never uploaded).
 * The list logic is pure (planRecents) so it can be tested without a database.
 */
import type { MapperType, Region } from '../core/types';
import { Idb } from './idb';

export const MAX_RECENT = 12;

export interface RecentRom {
  /** ROM hash (fnv1aHex); also the primary key. */
  key: string;
  name: string;
  size: number;
  bytes: Uint8Array;
  mapper: MapperType | 'auto';
  region: Region | 'auto';
  lastUsed: number;
}

/** Inserts or refreshes `entry`, sorts newest first and drops everything beyond `max`. */
export function planRecents<T extends { key: string; lastUsed: number }>(
  existing: readonly T[], entry: T, max = MAX_RECENT,
): { keep: T[]; dropped: string[] } {
  const all = [entry, ...existing.filter((e) => e.key !== entry.key)]
    .sort((a, b) => b.lastUsed - a.lastUsed);
  return { keep: all.slice(0, max), dropped: all.slice(max).map((e) => e.key) };
}

/** Validates a record read from the database (it may come from an older or broken version). */
export function sanitizeRecent(raw: unknown): RecentRom | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.key !== 'string' || typeof r.name !== 'string' || !(r.bytes instanceof Uint8Array)) return null;
  if (r.bytes.length === 0) return null;
  const region = r.region === 'NTSC' || r.region === 'PAL' || r.region === 'SECAM' ? r.region : 'auto';
  return {
    key: r.key,
    name: r.name,
    size: r.bytes.length,
    bytes: r.bytes,
    mapper: typeof r.mapper === 'string' && r.mapper !== '' ? (r.mapper as MapperType | 'auto') : 'auto',
    region,
    lastUsed: typeof r.lastUsed === 'number' && Number.isFinite(r.lastUsed) ? r.lastUsed : 0,
  };
}

const STORE = 'roms';

export class RomLibrary {
  private readonly idb = new Idb({
    name: 'atari2600-roms',
    version: 1,
    upgrade: (db) => { db.createObjectStore(STORE, { keyPath: 'key' }); },
  }, STORE);
  /** Set once the database turned out to be unusable (private mode, blocked storage ...). */
  failed = false;

  get available(): boolean { return this.idb.available && !this.failed; }

  /** Newest first. Never throws: an unusable database yields an empty list and `failed`. */
  async list(): Promise<RecentRom[]> {
    if (!this.available) return [];
    try {
      const raw = (await this.idb.run('readonly', (s) => s.getAll())) as unknown[];
      return raw.map(sanitizeRecent).filter((r): r is RecentRom => r !== null).sort((a, b) => b.lastUsed - a.lastUsed);
    } catch {
      this.failed = true;
      return [];
    }
  }

  /** Stores or refreshes a ROM and trims the library to MAX_RECENT entries. Returns false if storing failed. */
  async remember(entry: RecentRom): Promise<boolean> {
    if (!this.available) return false;
    try {
      const existing = await this.list();
      if (this.failed) return false;
      const { dropped } = planRecents(existing, entry);
      await this.idb.run('readwrite', (s) => s.put(entry));
      for (const k of dropped) await this.idb.run('readwrite', (s) => s.delete(k));
      return true;
    } catch {
      return false;
    }
  }

  async remove(key: string): Promise<boolean> {
    if (!this.available) return false;
    try { await this.idb.run('readwrite', (s) => s.delete(key)); return true; } catch { return false; }
  }

  async clear(): Promise<boolean> {
    if (!this.available) return false;
    try { await this.idb.run('readwrite', (s) => s.clear()); return true; } catch { return false; }
  }
}
