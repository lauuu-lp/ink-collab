import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { NotebookStorage } from '../storage/notebook-storage';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface LoadedImageAsset {
  id: string;
  name: string;
  bitmap: ImageBitmap;
  thumbnailUrl: string;
  naturalWidth: number;
  naturalHeight: number;
}

export interface LoadedPdfAsset {
  id: string;
  name: string;
  numPages: number;
  doc: pdfjsLib.PDFDocumentProxy;
  loadingTask: ReturnType<typeof pdfjsLib.getDocument>;
  objectUrl: string;
  thumbnailCache: Map<number, string>;
}

function makeAssetId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  type = 'image/webp',
  quality = 0.86
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('No se pudo serializar el canvas a Blob'));
      },
      type,
      quality
    );
  });
}

const MAX_ACTIVE_PAGE_BITMAPS = 3;

export class AssetManager {
  private storage: NotebookStorage;
  private images = new Map<string, LoadedImageAsset>();
  private pdfs = new Map<string, LoadedPdfAsset>();

  private bakedPageBlobs = new Map<string, Blob>();
  private activePageBitmaps = new Map<string, ImageBitmap>();
  private pendingPageLoads = new Set<string>();
  private pdfRenderQueue: Promise<void> = Promise.resolve();
  private pdfGeneration = 0;

  constructor(storage: NotebookStorage) {
    this.storage = storage;
  }

  private enqueuePdfRender<T>(task: () => Promise<T>): Promise<T> {
    const run = this.pdfRenderQueue.then(task, task);
    this.pdfRenderQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private putActiveBitmap(key: string, bitmap: ImageBitmap): void {
    const prev = this.activePageBitmaps.get(key);
    if (prev) {
      prev.close();
      this.activePageBitmaps.delete(key);
    }
    this.activePageBitmaps.set(key, bitmap);

    while (this.activePageBitmaps.size > MAX_ACTIVE_PAGE_BITMAPS) {
      const oldestKey = this.activePageBitmaps.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.activePageBitmaps.get(oldestKey);
      oldest?.close();
      this.activePageBitmaps.delete(oldestKey);
    }
  }

  private clearActiveBitmaps(): void {
    for (const bitmap of this.activePageBitmaps.values()) {
      bitmap.close();
    }
    this.activePageBitmaps.clear();
  }

  private async decodeImageAsset(
    id: string,
    name: string,
    source: Blob
  ): Promise<LoadedImageAsset> {
    const bitmap = await createImageBitmap(source);

    const maxThumb = 180;
    const scale = Math.min(1, maxThumb / Math.max(bitmap.width, bitmap.height));
    const tw = Math.max(1, Math.round(bitmap.width * scale));
    const th = Math.max(1, Math.round(bitmap.height * scale));
    const off = document.createElement('canvas');
    off.width = tw;
    off.height = th;
    off.getContext('2d')!.drawImage(bitmap, 0, 0, tw, th);
    const thumbnailUrl = off.toDataURL('image/webp', 0.82);
    off.width = 0;
    off.height = 0;

    const asset: LoadedImageAsset = {
      id,
      name,
      bitmap,
      thumbnailUrl,
      naturalWidth: bitmap.width,
      naturalHeight: bitmap.height,
    };

    this.images.set(id, asset);
    return asset;
  }

  public async restoreFromStorage(): Promise<void> {
    // 1. restaurar imagenes ya subidas
    const savedImages = await this.storage.getAllImages();
    for (const rec of savedImages) {
      if (!this.images.has(rec.id)) {
        try {
          await this.decodeImageAsset(rec.id, rec.name, rec.blob);
        } catch (err) {
          console.error('Error restaurando imagen:', err);
        }
      }
    }

    // 2. restaurar paginas de PDF en lienzos
    const savedPdfBlobs = await this.storage.getAllPdfPageBlobs();
    for (const [key, blob] of savedPdfBlobs.entries()) {
      this.bakedPageBlobs.set(key, blob);
    }

    // 3. restaurar ultimo PDF en barra lateral izquierda
    const activePdf = await this.storage.getActivePdf();
    if (activePdf && this.pdfs.size === 0) {
      try {
        await this.loadPdfFromBlob(activePdf.id, activePdf.name, activePdf.blob, false);
      } catch (err) {
        console.error('Error restaurando PDF activo:', err);
      }
    }
  }

  public async discardAllPdfs(): Promise<void> {
    this.pdfGeneration++;
    this.pendingPageLoads.clear();
    this.clearActiveBitmaps();

    const existing = Array.from(this.pdfs.values());
    this.pdfs.clear();

    for (const pdf of existing) {
      pdf.thumbnailCache.clear();
      try {
        await pdf.doc.cleanup();
        await pdf.loadingTask.destroy();
      } catch {
        // ignorara si estaba cerrada ya
      }
      URL.revokeObjectURL(pdf.objectUrl);
    }

    await new Promise((r) => window.setTimeout(r, 60));
  }

  public async addImageFile(file: File): Promise<LoadedImageAsset> {
    const id = makeAssetId('img');
    const asset = await this.decodeImageAsset(id, file.name, file);
    void this.storage.saveImage({ id, name: file.name, blob: file });
    return asset;
  }

  public getImageAsset(id: string): LoadedImageAsset | undefined {
    return this.images.get(id);
  }

  public getAllImages(): LoadedImageAsset[] {
    return Array.from(this.images.values());
  }

  private async loadPdfFromBlob(
    id: string,
    name: string,
    blob: Blob,
    persistToStorage: boolean
  ): Promise<LoadedPdfAsset> {
    await this.discardAllPdfs();

    const gen = this.pdfGeneration;
    const objectUrl = URL.createObjectURL(blob);
    const loadingTask = pdfjsLib.getDocument({ url: objectUrl });

    try {
      const doc = await loadingTask.promise;

      if (gen !== this.pdfGeneration) {
        await doc.cleanup();
        await loadingTask.destroy();
        URL.revokeObjectURL(objectUrl);
        throw new Error('Carga de PDF cancelada por una más reciente');
      }

      const asset: LoadedPdfAsset = {
        id,
        name,
        numPages: doc.numPages,
        doc,
        loadingTask,
        objectUrl,
        thumbnailCache: new Map<number, string>(),
      };

      this.pdfs.set(id, asset);
      if (persistToStorage) {
        void this.storage.saveActivePdf({ id, name, blob });
      }
      return asset;
    } catch (err) {
      try {
        await loadingTask.destroy();
      } catch {
        // ignorar si esta destruida ya
      }
      URL.revokeObjectURL(objectUrl);
      throw err;
    }
  }

  public async addPdfFile(file: File): Promise<LoadedPdfAsset> {
    const id = makeAssetId('pdf');
    return this.loadPdfFromBlob(id, file.name, file, true);
  }

  public getPdfAsset(id: string): LoadedPdfAsset | undefined {
    return this.pdfs.get(id);
  }

  public getAllPdfs(): LoadedPdfAsset[] {
    return Array.from(this.pdfs.values());
  }

  public async bakePdfPages(
    pdfId: string,
    pageNumbers: number[],
    onProgress?: (done: number, total: number) => void
  ): Promise<void> {
    const asset = this.pdfs.get(pdfId);
    if (!asset) return;

    const total = pageNumbers.length;
    for (let i = 0; i < total; i++) {
      const pageNumber = pageNumbers[i];
      const key = `${pdfId}:${pageNumber}`;

      if (!this.bakedPageBlobs.has(key)) {
        await this.enqueuePdfRender(async () => {
          if (this.bakedPageBlobs.has(key) || !this.pdfs.has(pdfId)) return;
          let page: pdfjsLib.PDFPageProxy | null = null;
          try {
            page = await asset.doc.getPage(pageNumber);
            const baseViewport = page.getViewport({ scale: 1 });
            const scale = 1350 / baseViewport.width;
            const viewport = page.getViewport({ scale });

            const off = document.createElement('canvas');
            off.width = Math.max(1, Math.floor(viewport.width));
            off.height = Math.max(1, Math.floor(viewport.height));

            await page.render({ canvas: off, viewport }).promise;
            const blob = await canvasToBlob(off, 'image/webp', 0.86);
            off.width = 0;
            off.height = 0;

            this.bakedPageBlobs.set(key, blob);
            void this.storage.savePdfPageBlob(key, blob);
          } finally {
            page?.cleanup();
          }
        });
      }

      onProgress?.(i + 1, total);
    }
  }

  public async getPdfThumbnail(pdfId: string, pageNumber: number): Promise<string | null> {
    const asset = this.pdfs.get(pdfId);
    if (!asset) return null;

    const cached = asset.thumbnailCache.get(pageNumber);
    if (cached) return cached;

    const gen = this.pdfGeneration;

    return this.enqueuePdfRender(async () => {
      if (gen !== this.pdfGeneration || !this.pdfs.has(pdfId)) return null;

      const again = asset.thumbnailCache.get(pageNumber);
      if (again) return again;

      let page: pdfjsLib.PDFPageProxy | null = null;
      try {
        page = await asset.doc.getPage(pageNumber);
        if (gen !== this.pdfGeneration) return null;

        const baseViewport = page.getViewport({ scale: 1 });
        const scale = 130 / baseViewport.width;
        const viewport = page.getViewport({ scale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));

        await page.render({ canvas, viewport }).promise;
        const url = canvas.toDataURL('image/webp', 0.78);
        canvas.width = 0;
        canvas.height = 0;

        if (gen === this.pdfGeneration) {
          asset.thumbnailCache.set(pageNumber, url);
          return url;
        }
        return null;
      } catch (err) {
        if (gen === this.pdfGeneration) {
          console.error(`Error generando miniatura pág. ${pageNumber}:`, err);
        }
        return null;
      } finally {
        page?.cleanup();
      }
    });
  }

  public getCachedActiveBitmap(pdfId: string, pageNumber: number): ImageBitmap | null {
    return this.activePageBitmaps.get(`${pdfId}:${pageNumber}`) || null;
  }

  public requestPdfPageBitmap(
    pdfId: string,
    pageNumber: number,
    onReady: () => void
  ): ImageBitmap | null {
    const key = `${pdfId}:${pageNumber}`;
    const existing = this.activePageBitmaps.get(key);
    if (existing) {
      this.activePageBitmaps.delete(key);
      this.activePageBitmaps.set(key, existing);
      return existing;
    }

    if (this.pendingPageLoads.has(key)) return null;

    const bakedBlob = this.bakedPageBlobs.get(key);
    if (bakedBlob) {
      this.pendingPageLoads.add(key);
      createImageBitmap(bakedBlob)
        .then((bitmap) => {
          this.putActiveBitmap(key, bitmap);
          onReady();
        })
        .catch((err) => console.error('Error decodificando página PDF:', err))
        .finally(() => {
          this.pendingPageLoads.delete(key);
        });
      return null;
    }

    const asset = this.pdfs.get(pdfId);
    if (!asset) return null;

    this.pendingPageLoads.add(key);
    const gen = this.pdfGeneration;

    this.enqueuePdfRender(async () => {
      let page: pdfjsLib.PDFPageProxy | null = null;
      try {
        if (gen !== this.pdfGeneration || !this.pdfs.has(pdfId)) return;
        page = await asset.doc.getPage(pageNumber);
        if (gen !== this.pdfGeneration) return;

        const baseViewport = page.getViewport({ scale: 1 });
        const scale = 1350 / baseViewport.width;
        const viewport = page.getViewport({ scale });

        const off = document.createElement('canvas');
        off.width = Math.max(1, Math.floor(viewport.width));
        off.height = Math.max(1, Math.floor(viewport.height));

        await page.render({ canvas: off, viewport }).promise;
        const blob = await canvasToBlob(off, 'image/webp', 0.86);
        off.width = 0;
        off.height = 0;

        this.bakedPageBlobs.set(key, blob);
        void this.storage.savePdfPageBlob(key, blob);

        const bitmap = await createImageBitmap(blob);
        this.putActiveBitmap(key, bitmap);
        onReady();
      } catch (err) {
        if (gen === this.pdfGeneration) {
          console.error('Error renderizando página PDF:', err);
        }
      } finally {
        page?.cleanup();
        this.pendingPageLoads.delete(key);
      }
    });

    return null;
  }
}
