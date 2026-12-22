import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { SavedNotebookState } from '../models/stroke';
import type { NotebookStorage } from '../storage/notebook-storage';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface LoadedImageAsset {
  id: string;
  name: string;
  blob: Blob;
  bitmap: ImageBitmap;
  naturalWidth: number;
  naturalHeight: number;
}

export interface LoadedPdfAsset {
  id: string;
  filename: string;
  numPages: number;
  doc: pdfjsLib.PDFDocumentProxy;
  bytes: Uint8Array;
}

export interface ExportedAssetsBundle {
  images: Record<
    string,
    { ext: string; mimeType: string; name?: string; bytes: Uint8Array }
  >;
  pdfs: Record<string, { filename?: string; bytes: Uint8Array }>;
}

interface CachedPageBitmap {
  bitmap: ImageBitmap;
  width: number;
}

function createAssetId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}

function mimeToExt(mime: string): string {
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('gif')) return 'gif';
  return 'png';
}

async function decodeBlobToImageBitmap(blob: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(blob);
  } catch {
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('No se pudo decodificar la imagen'));
        el.src = objectUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || img.width || 1;
      canvas.height = img.naturalHeight || img.height || 1;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      return await createImageBitmap(canvas);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

export class AssetManager {
  private storage: NotebookStorage;
  private images = new Map<string, LoadedImageAsset>();
  private retainedImages = new Map<string, LoadedImageAsset>();
  private pdfs = new Map<string, LoadedPdfAsset>();
  private activePdfId: string | null = null;
  private dismissedPdfPages = new Set<number>();

  private bakedBlobs = new Map<string, Blob>();
  private pageBitmapCache = new Map<string, CachedPageBitmap>();
  private pendingPageRenders = new Set<string>();

  private thumbCache = new Map<string, string>();
  private pendingThumbRenders = new Set<string>();

  constructor(storage: NotebookStorage) {
    this.storage = storage;
  }

  private pageKey(pdfId: string, pageNumber: number): string {
    return `${pdfId}:${pageNumber}`;
  }

  private async openPdfDocument(bytes: Uint8Array): Promise<pdfjsLib.PDFDocumentProxy> {
    const loadingTask = pdfjsLib.getDocument({ data: bytes.slice() });
    return await loadingTask.promise;
  }

  private clearPdfCachesForId(pdfId: string): void {
    const prefix = `${pdfId}:`;
    for (const [key, cached] of Array.from(this.pageBitmapCache.entries())) {
      if (key.startsWith(prefix)) {
        cached.bitmap.close();
        this.pageBitmapCache.delete(key);
      }
    }
    for (const key of Array.from(this.pendingPageRenders)) {
      if (key.startsWith(prefix)) {
        this.pendingPageRenders.delete(key);
      }
    }
    for (const key of Array.from(this.thumbCache.keys())) {
      if (key.startsWith(prefix)) {
        this.thumbCache.delete(key);
      }
    }
    for (const key of Array.from(this.pendingThumbRenders)) {
      if (key.startsWith(prefix)) {
        this.pendingThumbRenders.delete(key);
      }
    }
    for (const key of Array.from(this.bakedBlobs.keys())) {
      if (key.startsWith(prefix)) {
        this.bakedBlobs.delete(key);
      }
    }
  }

  public async restoreFromStorage(): Promise<void> {
    try {
      const savedImages = await this.storage.getAllImages();
      for (const rec of savedImages) {
        if (!rec?.blob) continue;
        try {
          const bitmap = await decodeBlobToImageBitmap(rec.blob);
          this.images.set(rec.id, {
            id: rec.id,
            name: rec.name || 'Imagen',
            blob: rec.blob,
            bitmap,
            naturalWidth: bitmap.width,
            naturalHeight: bitmap.height,
          });
        } catch (imgErr) {
          console.warn('Imagen omitida al restaurar:', imgErr);
        }
      }
    } catch (err) {
      console.error('Error restaurando imágenes desde IndexedDB:', err);
    }

    try {
      const activePdf = await this.storage.getActivePdf();
      if (activePdf?.blob) {
        const buf = await activePdf.blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const doc = await this.openPdfDocument(bytes);
        this.pdfs.set(activePdf.id, {
          id: activePdf.id,
          filename: activePdf.name || 'documento.pdf',
          numPages: doc.numPages,
          doc,
          bytes,
        });
        this.activePdfId = activePdf.id;
        this.dismissedPdfPages.clear();
      }
    } catch (err) {
      console.error('Error restaurando PDF activo desde IndexedDB:', err);
    }

    try {
      const savedPageBlobs = await this.storage.getAllPdfPageBlobs();
      if (savedPageBlobs instanceof Map) {
        for (const [k, blob] of savedPageBlobs.entries()) {
          if (blob) this.bakedBlobs.set(k, blob);
        }
      }
    } catch (err) {
      console.error('Error restaurando páginas horneadas de PDF:', err);
    }
  }

  public getImageAsset(id: string): LoadedImageAsset | undefined {
    return this.images.get(id) ?? this.retainedImages.get(id);
  }

  public getAllImages(): LoadedImageAsset[] {
    return Array.from(this.images.values());
  }

  public async addImageFile(file: File): Promise<LoadedImageAsset> {
    return this.addImageBlob(file, file.name);
  }

  public async addImageBlob(blob: Blob, name = 'Imagen'): Promise<LoadedImageAsset> {
    const id = createAssetId();
    const bitmap = await decodeBlobToImageBitmap(blob);
    const asset: LoadedImageAsset = {
      id,
      name,
      blob,
      bitmap,
      naturalWidth: bitmap.width,
      naturalHeight: bitmap.height,
    };
    this.images.set(id, asset);
    void this.storage
      .saveImage({ id, name, blob })
      .catch((err) => console.warn('No se pudo persistir imagen en IndexedDB:', err));
    return asset;
  }

  public async removeImage(id: string): Promise<void> {
    const existing = this.images.get(id);
    if (existing) {
      this.retainedImages.set(id, existing);
      this.images.delete(id);
    }
    try {
      await this.storage.deleteImage(id);
    } catch (err) {
      console.warn('No se pudo eliminar imagen de IndexedDB:', err);
    }
  }

  public async clearAllImages(): Promise<void> {
    for (const [id, asset] of this.images.entries()) {
      this.retainedImages.set(id, asset);
    }
    this.images.clear();
    try {
      await this.storage.clearAllImages();
    } catch (err) {
      console.warn('No se pudieron limpiar imágenes de IndexedDB:', err);
    }
  }

  public async restoreImageBlobWithId(
    preferredId: string,
    blob: Blob,
    name = 'Imagen',
    persist = true
  ): Promise<string> {
    const id = preferredId || createAssetId();
    const safeName = name || 'Imagen';
    const bitmap = await decodeBlobToImageBitmap(blob);

    const existing = this.images.get(id) ?? this.retainedImages.get(id);
    if (existing) {
      existing.bitmap.close();
      this.retainedImages.delete(id);
    }

    this.images.set(id, {
      id,
      name: safeName,
      blob,
      bitmap,
      naturalWidth: bitmap.width,
      naturalHeight: bitmap.height,
    });

    if (persist) {
      try {
        await this.storage.saveImage({ id, name: safeName, blob });
      } catch (err) {
        console.warn('No se pudo persistir imagen restaurada:', err);
      }
    }

    return id;
  }

  public getPdfAsset(pdfId: string): LoadedPdfAsset | undefined {
    return this.pdfs.get(pdfId);
  }

  public getActivePdf(): LoadedPdfAsset | undefined {
    if (!this.activePdfId) return undefined;
    return this.pdfs.get(this.activePdfId);
  }

  public getVisiblePdfPages(pdfId: string): number[] {
    const pdf = this.pdfs.get(pdfId);
    if (!pdf) return [];
    const pages: number[] = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      if (pdfId !== this.activePdfId || !this.dismissedPdfPages.has(p)) {
        pages.push(p);
      }
    }
    return pages;
  }

  public async removePdfPageFromDrawer(pdfId: string, pageNumber: number): Promise<void> {
    if (this.activePdfId !== pdfId) return;
    const pdf = this.pdfs.get(pdfId);
    if (!pdf) return;

    this.dismissedPdfPages.add(pageNumber);
    this.thumbCache.delete(this.pageKey(pdfId, pageNumber));

    if (this.dismissedPdfPages.size >= pdf.numPages) {
      await this.clearActivePdf();
    }
  }

  public async clearActivePdf(): Promise<void> {
    this.clearActivePdfCaches();
    this.pdfs.clear();
    this.activePdfId = null;
    this.dismissedPdfPages.clear();
    try {
      await this.storage.clearActivePdf();
    } catch (err) {
      console.warn('No se pudo limpiar PDF activo de IndexedDB:', err);
    }
  }

  private clearActivePdfCaches(): void {
    for (const cached of this.pageBitmapCache.values()) {
      cached.bitmap.close();
    }
    this.pageBitmapCache.clear();
    this.pendingPageRenders.clear();
    this.thumbCache.clear();
    this.pendingThumbRenders.clear();
  }

  public async addPdfFile(file: File): Promise<LoadedPdfAsset> {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const doc = await this.openPdfDocument(bytes);

    const id = createAssetId();
    this.clearActivePdfCaches();
    this.pdfs.clear();
    this.dismissedPdfPages.clear();

    const asset: LoadedPdfAsset = {
      id,
      filename: file.name,
      numPages: doc.numPages,
      doc,
      bytes,
    };
    this.pdfs.set(id, asset);
    this.activePdfId = id;

    const copyForBlob = new Uint8Array(bytes.byteLength);
    copyForBlob.set(bytes);
    const pdfBlob = new Blob([copyForBlob], { type: 'application/pdf' });
    void this.storage
      .saveActivePdf({ id, name: file.name, blob: pdfBlob })
      .catch((err) => console.warn('No se pudo persistir PDF activo en IndexedDB:', err));

    return asset;
  }

  public async restorePdfBytesWithId(
    preferredId: string,
    bytes: Uint8Array,
    filename = 'documento.pdf',
    persist = true
  ): Promise<string> {
    const id = preferredId || createAssetId();
    const safeFilename = filename || 'documento.pdf';
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);

    const doc = await this.openPdfDocument(copy);

    if (this.pdfs.has(id)) {
      this.clearPdfCachesForId(id);
    }

    this.pdfs.set(id, {
      id,
      filename: safeFilename,
      numPages: doc.numPages,
      doc,
      bytes: copy,
    });
    this.activePdfId = id;
    this.dismissedPdfPages.clear();

    if (persist) {
      try {
        const copyForBlob = new Uint8Array(copy.byteLength);
        copyForBlob.set(copy);
        const pdfBlob = new Blob([copyForBlob], { type: 'application/pdf' });
        await this.storage.saveActivePdf({ id, name: safeFilename, blob: pdfBlob });
      } catch (err) {
        console.warn('No se pudo persistir PDF restaurado:', err);
      }
    }

    return id;
  }

  private async renderPdfPageToCanvas(
    pdf: LoadedPdfAsset,
    pageNumber: number,
    targetWidth: number
  ): Promise<HTMLCanvasElement> {
    const page = await pdf.doc.getPage(pageNumber);
    const unscaled = page.getViewport({ scale: 1 });
    const scale = Math.max(0.5, targetWidth / Math.max(1, unscaled.width));
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({
      canvasContext: ctx,
      viewport,
      canvas,
    } as Parameters<typeof page.render>[0]).promise;
    page.cleanup();
    return canvas;
  }

  private canvasToCompressedBlob(canvas: HTMLCanvasElement, quality = 0.9): Promise<Blob> {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error('No se pudo generar blob de página PDF'));
        },
        'image/webp',
        quality
      );
    });
  }

  public async bakePdfPages(
    pdfId: string,
    pageNumbers: number[],
    onProgress?: (done: number, total: number) => void
  ): Promise<void> {
    const pdf = this.pdfs.get(pdfId);
    if (!pdf) return;

    const uniquePages = Array.from(new Set(pageNumbers));
    for (let i = 0; i < uniquePages.length; i++) {
      const pageNum = uniquePages[i];
      onProgress?.(i + 1, uniquePages.length);
      const key = this.pageKey(pdfId, pageNum);

      if (!this.bakedBlobs.has(key)) {
        const canvas = await this.renderPdfPageToCanvas(pdf, pageNum, 1800);
        try {
          const blob = await this.canvasToCompressedBlob(canvas, 0.92);
          this.bakedBlobs.set(key, blob);
          void this.storage
            .savePdfPageBlob(key, blob)
            .catch((err) => console.warn('Error guardando página PDF en IndexedDB:', err));

          const bitmap = await createImageBitmap(blob);
          const old = this.pageBitmapCache.get(key);
          old?.bitmap.close();
          this.pageBitmapCache.set(key, { bitmap, width: bitmap.width });
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
    }
  }

  public getCachedActiveBitmap(pdfId: string, pageNumber: number): ImageBitmap | null {
    return this.pageBitmapCache.get(this.pageKey(pdfId, pageNumber))?.bitmap ?? null;
  }

  public requestPdfPageBitmap(
    pdfId: string,
    pageNumber: number,
    onReady: () => void,
    desiredWidth = 1400
  ): ImageBitmap | null {
    const key = this.pageKey(pdfId, pageNumber);
    const cached = this.pageBitmapCache.get(key);
    const pdf = this.pdfs.get(pdfId);

    // marco 3 escalones para evitar que me reescalerice los pdf, me tranca todo el zoom sino
    const clamped = Math.min(3000, Math.max(1200, desiredWidth));
    const targetWidth = clamped <= 1500 ? 1400 : clamped <= 2300 ? 2200 : 3000;

    if (cached && (!pdf || cached.width >= targetWidth)) {
      return cached.bitmap;
    }

    if (!this.pendingPageRenders.has(key)) {
      this.pendingPageRenders.add(key);
      void (async () => {
        try {
          if (pdf) {
            const canvas = await this.renderPdfPageToCanvas(pdf, pageNumber, targetWidth);
            try {
              const bitmap = await createImageBitmap(canvas);
              const prev = this.pageBitmapCache.get(key);
              prev?.bitmap.close();
              this.pageBitmapCache.set(key, { bitmap, width: bitmap.width });
            } finally {
              canvas.width = 0;
              canvas.height = 0;
            }
            onReady();
          } else {
            const baked = this.bakedBlobs.get(key);
            if (baked) {
              const bitmap = await createImageBitmap(baked);
              const prev = this.pageBitmapCache.get(key);
              prev?.bitmap.close();
              this.pageBitmapCache.set(key, { bitmap, width: bitmap.width });
              onReady();
            }
          }
        } catch (err) {
          console.error(`Error renderizando página PDF ${pageNumber}:`, err);
        } finally {
          this.pendingPageRenders.delete(key);
        }
      })();
    }

    return cached?.bitmap ?? null;
  }

  public requestPdfThumbnail(
    pdfId: string,
    pageNumber: number,
    onReady: (dataUrl: string) => void
  ): string | null {
    const key = this.pageKey(pdfId, pageNumber);
    const existing = this.thumbCache.get(key);
    if (existing) {
      return existing;
    }

    const pdf = this.pdfs.get(pdfId);
    if (!pdf || this.pendingThumbRenders.has(key)) {
      return null;
    }

    this.pendingThumbRenders.add(key);
    void (async () => {
      try {
        const canvas = await this.renderPdfPageToCanvas(pdf, pageNumber, 220);
        try {
          const dataUrl = canvas.toDataURL('image/webp', 0.8);
          this.thumbCache.set(key, dataUrl);
          onReady(dataUrl);
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      } catch (err) {
        console.error(`Error generando miniatura PDF ${pageNumber}:`, err);
      } finally {
        this.pendingThumbRenders.delete(key);
      }
    })();

    return null;
  }

  public async exportReferencedAssets(
    notebook: SavedNotebookState
  ): Promise<ExportedAssetsBundle> {
    const bundle: ExportedAssetsBundle = {
      images: {},
      pdfs: {},
    };

    const usedImageIds = new Set<string>();
    const usedPdfIds = new Set<string>();

    for (const page of notebook.pages) {
      if (page.pdfBackground?.pdfId) {
        usedPdfIds.add(page.pdfBackground.pdfId);
      }
      for (const im of page.images || []) {
        if (im.assetId) usedImageIds.add(im.assetId);
      }
    }

    for (const imgId of usedImageIds) {
      const asset = this.getImageAsset(imgId);
      if (!asset) continue;
      const buf = await asset.blob.arrayBuffer();
      const mimeType = asset.blob.type || 'image/png';
      bundle.images[imgId] = {
        ext: mimeToExt(mimeType),
        mimeType,
        name: asset.name,
        bytes: new Uint8Array(buf),
      };
    }

    for (const pdfId of usedPdfIds) {
      const pdf = this.pdfs.get(pdfId);
      if (!pdf) continue;
      bundle.pdfs[pdfId] = {
        filename: pdf.filename,
        bytes: pdf.bytes,
      };
    }

    return bundle;
  }
}