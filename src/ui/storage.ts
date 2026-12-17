/** IndexedDB store for savestates (several slots per ROM, thumbnail and time). */
import { Idb } from './idb';

export interface StateRecord {
  key: string;
  romKey: string;
  slot: number;
  time: number;
  thumb: string;
  data: Uint8Array;
}

const DB_NAME = 'atari2600';
const STORE = 'states';

/** Quick-save uses slot 0, manual slots are 1..SLOT_COUNT. */
export const SLOT_COUNT = 5;

export function fnv1aHex(data: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) h = Math.imul(h ^ data[i], 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0') + '-' + data.length.toString(16);
}

export class StateStore {
  private readonly idb = new Idb({
    name: DB_NAME,
    version: 1,
    upgrade: (db) => {
      const store = db.createObjectStore(STORE, { keyPath: 'key' });
      store.createIndex('romKey', 'romKey');
    },
  }, STORE);

  get available(): boolean { return this.idb.available; }

  async put(romKey: string, slot: number, thumb: string, data: Uint8Array): Promise<StateRecord> {
    const rec: StateRecord = { key: `${romKey}:${slot}`, romKey, slot, time: Date.now(), thumb, data };
    await this.idb.run('readwrite', (s) => s.put(rec));
    return rec;
  }

  async get(romKey: string, slot: number): Promise<StateRecord | undefined> {
    return (await this.idb.run('readonly', (s) => s.get(`${romKey}:${slot}`))) as StateRecord | undefined;
  }

  async list(romKey: string): Promise<StateRecord[]> {
    const all = (await this.idb.run('readonly', (s) => s.index('romKey').getAll(romKey))) as StateRecord[];
    return all.sort((a, b) => a.slot - b.slot);
  }

  async remove(romKey: string, slot: number): Promise<void> {
    await this.idb.run('readwrite', (s) => s.delete(`${romKey}:${slot}`));
  }
}
