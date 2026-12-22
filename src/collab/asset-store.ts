import type { CollabAssetKind } from './types';

const DB_NAME = 'pizarra-collab-assets';
const DB_VERSION = 1;
const STORE_NAME = 'assets';
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 días

export interface StoredCollabAsset {
  key: string; 
  scope: string;
  assetId: string;
  kind: CollabAssetKind;
  name: string;
  mimeType: string;
  ext: string;
  byteLength: number;
  sha256?: string;
  blob: Blob;
  savedAt: number;
}

function makeKey(scope: string, assetId: string): string {
  return `${scope}:${assetId}`;
}

export class CollabAssetStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
          store.createIndex('by_scope', 'scope', { unique: false });
          store.createIndex('by_savedAt', 'savedAt', { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => {
          this.dbPromise = null;
        };
        db.onerror = () => {
          // errores por transacción se manejan en cada método
        };
        resolve(db);
      };
      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error ?? new Error('No se pudo abrir pizarra-collab-assets'));
      };
    });
    return this.dbPromise;
  }

  public async getAsset(
    scope: string,
    assetId: string
  ): Promise<StoredCollabAsset | null> {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(makeKey(scope, assetId));
      req.onsuccess = () => resolve((req.result as StoredCollabAsset) ?? null);
      req.onerror = () => reject(req.error);
    });
  }

  public async saveAsset(
    record: Omit<StoredCollabAsset, 'key' | 'savedAt'>
  ): Promise<void> {
    const db = await this.openDb();
    const entry: StoredCollabAsset = {
      ...record,
      key: makeKey(record.scope, record.assetId),
      savedAt: Date.now(),
    };
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Transacción abortada'));
    });
  }

  public async deleteScope(scope: string): Promise<void> {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const index = tx.objectStore(STORE_NAME).index('by_scope');
      const req = index.openCursor(IDBKeyRange.only(scope));
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  public async pruneOldScopes(maxAgeMs = DEFAULT_MAX_AGE_MS): Promise<void> {
    try {
      const db = await this.openDb();
      const cutoff = Date.now() - maxAgeMs;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const index = tx.objectStore(STORE_NAME).index('by_savedAt');
        const req = index.openCursor(IDBKeyRange.upperBound(cutoff));
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            cursor.delete();
            cursor.continue();
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // limpieza
    }
  }
}