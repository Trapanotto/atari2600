/**
 * Small IndexedDB wrapper shared by savestates and the ROM library.
 * Handles what real browsers do to it: no IndexedDB at all, private modes that reject open(),
 * another tab blocking an upgrade, and connections that the browser closes behind our back
 * (Safari does this when the page was in the background).
 */

export interface DbSpec {
  name: string;
  version: number;
  upgrade(db: IDBDatabase): void;
}

export class Idb {
  private db: Promise<IDBDatabase> | null = null;

  constructor(private readonly spec: DbSpec, private readonly store: string) {}

  get available(): boolean {
    try { return typeof indexedDB !== 'undefined' && indexedDB !== null; } catch { return false; }
  }

  private open(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    const p = new Promise<IDBDatabase>((resolve, reject) => {
      if (!this.available) { reject(new Error('IndexedDB ist in diesem Browser nicht verfügbar.')); return; }
      let req: IDBOpenDBRequest;
      try { req = indexedDB.open(this.spec.name, this.spec.version); } catch (e) { reject(e); return; }
      req.onupgradeneeded = () => this.spec.upgrade(req.result);
      req.onsuccess = () => {
        const db = req.result;
        const drop = (): void => { if (this.db === p) this.db = null; };
        db.onclose = drop;
        db.onversionchange = () => { db.close(); drop(); };
        resolve(db);
      };
      req.onerror = () => reject(new Error('Speicher konnte nicht geöffnet werden (privater Modus?).'));
      req.onblocked = () => reject(new Error('Speicher ist durch einen anderen Tab blockiert.'));
    });
    this.db = p;
    p.catch(() => { if (this.db === p) this.db = null; });
    return p;
  }

  private attempt<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return this.open().then((db) => new Promise<T>((resolve, reject) => {
      const tx = db.transaction(this.store, mode);
      const req = fn(tx.objectStore(this.store));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(new Error('Speichern fehlgeschlagen: ' + (tx.error?.message ?? 'unbekannter Fehler')));
      tx.onabort = () => reject(new Error('Speichern abgebrochen: ' + (tx.error?.message ?? 'Speicher voll?')));
    }));
  }

  async run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    try {
      return await this.attempt(mode, fn);
    } catch (e) {
      // A connection closed by the browser throws InvalidStateError on transaction(); reopen once.
      if (e instanceof DOMException && e.name === 'InvalidStateError') {
        this.db = null;
        return this.attempt(mode, fn);
      }
      throw e;
    }
  }
}
