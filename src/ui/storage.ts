/** IndexedDB store for savestates (several slots per ROM, thumbnail and time). */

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
  private db: Promise<IDBDatabase> | null = null;

  get available(): boolean { return typeof indexedDB !== 'undefined'; }

  private open(): Promise<IDBDatabase> {
    if (!this.db) {
      this.db = new Promise((resolve, reject) => {
        if (!this.available) { reject(new Error('IndexedDB ist in diesem Browser nicht verfügbar.')); return; }
        let req: IDBOpenDBRequest;
        try { req = indexedDB.open(DB_NAME, 1); } catch (e) { reject(e); return; }
        req.onupgradeneeded = () => {
          const store = req.result.createObjectStore(STORE, { keyPath: 'key' });
          store.createIndex('romKey', 'romKey');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(new Error('Speicher konnte nicht geöffnet werden (privater Modus?).'));
        req.onblocked = () => reject(new Error('Speicher ist durch einen anderen Tab blockiert.'));
      });
      this.db.catch(() => { this.db = null; });
    }
    return this.db;
  }

  private async run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(new Error('Speichern fehlgeschlagen: ' + (tx.error?.message ?? 'unbekannter Fehler')));
      tx.onabort = () => reject(new Error('Speichern abgebrochen: ' + (tx.error?.message ?? 'Speicher voll?')));
    });
  }

  async put(romKey: string, slot: number, thumb: string, data: Uint8Array): Promise<StateRecord> {
    const rec: StateRecord = { key: `${romKey}:${slot}`, romKey, slot, time: Date.now(), thumb, data };
    await this.run('readwrite', (s) => s.put(rec));
    return rec;
  }

  async get(romKey: string, slot: number): Promise<StateRecord | undefined> {
    return (await this.run('readonly', (s) => s.get(`${romKey}:${slot}`))) as StateRecord | undefined;
  }

  async list(romKey: string): Promise<StateRecord[]> {
    const all = (await this.run('readonly', (s) => s.index('romKey').getAll(romKey))) as StateRecord[];
    return all.sort((a, b) => a.slot - b.slot);
  }

  async remove(romKey: string, slot: number): Promise<void> {
    await this.run('readwrite', (s) => s.delete(`${romKey}:${slot}`));
  }
}
