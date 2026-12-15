import type { SavedNotebookState } from '../models/stroke';

const DB_NAME = 'ink-web-local-db';
const DB_VERSION = 1;

const STORE_NOTEBOOK = 'notebook';
const STORE_IMAGES = 'images';
const STORE_PDF_PAGES = 'pdfPages';
const STORE_ACTIVE_PDF = 'activePdf';

export interface StoredFileRecord {
  id: string;
  name: string;
  blob: Blob;
}

interface StoredPdfPageRecord {
  key: string;
  blob: Blob;
}

type PdfBlobMap = Map<string, Blob>;

export class NotebookStorage {
  private dbPromise: Promise<IDBDatabase>;

  constructor() {
    this.dbPromise = this.openDatabase();
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      navigator.storage.persist().catch(() => {});
    }
  }

  private openDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NOTEBOOK)) {
          db.createObjectStore(STORE_NOTEBOOK);
        }
        if (!db.objectStoreNames.contains(STORE_IMAGES)) {
          db.createObjectStore(STORE_IMAGES, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_PDF_PAGES)) {
          db.createObjectStore(STORE_PDF_PAGES, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_ACTIVE_PDF)) {
          db.createObjectStore(STORE_ACTIVE_PDF);
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  private async runWrite(
    storeName: string,
    operation: (store: IDBObjectStore) => void
  ): Promise<void> {
    const db = await this.dbPromise;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      operation(tx.objectStore(storeName));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  private async runRead<T>(
    storeName: string,
    operation: (store: IDBObjectStore) => IDBRequest
  ): Promise<T> {
    const db = await this.dbPromise;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = operation(tx.objectStore(storeName));
      req.onsuccess = () => resolve(req.result as T);
      req.onerror = () => reject(req.error);
    });
  }

  public async saveNotebook(state: SavedNotebookState): Promise<void> {
    try {
      await this.runWrite(STORE_NOTEBOOK, (store) => {
        store.put(state, 'current');
      });
    } catch (err) {
      console.error('Error guardando cuaderno en IndexedDB:', err);
    }
  }

  public async loadNotebook(): Promise<SavedNotebookState | null> {
    try {
      const result = await this.runRead<SavedNotebookState | undefined>(
        STORE_NOTEBOOK,
        (store) => store.get('current')
      );
      return result ?? null;
    } catch (err) {
      console.error('Error cargando cuaderno desde IndexedDB:', err);
      return null;
    }
  }

  public async saveImage(record: StoredFileRecord): Promise<void> {
    try {
      await this.runWrite(STORE_IMAGES, (store) => {
        store.put(record);
      });
    } catch (err) {
      console.error('Error guardando imagen en IndexedDB:', err);
    }
  }
    public async deleteImage(id: string): Promise<void> {
    const db = await this.openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('images', 'readwrite');
      tx.objectStore('images').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  public async clearAllImages(): Promise<void> {
    const db = await this.openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('images', 'readwrite');
      tx.objectStore('images').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  public async clearActivePdf(): Promise<void> {
    const db = await this.openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('activePdf', 'readwrite');
      tx.objectStore('activePdf').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }


  public async getAllImages(): Promise<StoredFileRecord[]> {
    try {
      const result = await this.runRead<StoredFileRecord[] | undefined>(
        STORE_IMAGES,
        (store) => store.getAll()
      );
      return result ?? [];
    } catch (err) {
      console.error('Error leyendo imágenes desde IndexedDB:', err);
      return [];
    }
  }

  public async savePdfPageBlob(key: string, blob: Blob): Promise<void> {
    try {
      const record: StoredPdfPageRecord = { key, blob };
      await this.runWrite(STORE_PDF_PAGES, (store) => {
        store.put(record);
      });
    } catch (err) {
      console.error('Error guardando página PDF en IndexedDB:', err);
    }
  }

  public async getAllPdfPageBlobs(): Promise<PdfBlobMap> {
    const map: PdfBlobMap = new Map();
    try {
      const records = await this.runRead<StoredPdfPageRecord[] | undefined>(
        STORE_PDF_PAGES,
        (store) => store.getAll()
      );
      for (const rec of records ?? []) {
        map.set(rec.key, rec.blob);
      }
    } catch (err) {
      console.error('Error leyendo páginas PDF desde IndexedDB:', err);
    }
    return map;
  }

  public async saveActivePdf(record: StoredFileRecord | null): Promise<void> {
    try {
      await this.runWrite(STORE_ACTIVE_PDF, (store) => {
        if (record) store.put(record, 'current');
        else store.delete('current');
      });
    } catch (err) {
      console.error('Error guardando PDF activo en IndexedDB:', err);
    }
  }

  public async getActivePdf(): Promise<StoredFileRecord | null> {
    try {
      const result = await this.runRead<StoredFileRecord | undefined>(
        STORE_ACTIVE_PDF,
        (store) => store.get('current')
      );
      return result ?? null;
    } catch (err) {
      console.error('Error leyendo PDF activo desde IndexedDB:', err);
      return null;
    }
  }
}
