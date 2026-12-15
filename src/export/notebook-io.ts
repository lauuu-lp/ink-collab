import { PDFDocument } from 'pdf-lib';
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import type { CanvasEngine } from '../canvas/canvas-engine';
import { PAGE_HEIGHT, PAGE_WIDTH, type SavedNotebookState } from '../models/stroke';
import type { AssetManager } from '../pdf/asset-manager';

export interface InkArchiveManifest {
  version: 1;
  app: 'pizarra-ink';
  createdAt: number;
  notebook: SavedNotebookState;
  assets: {
    images: Record<string, { ext: string; mimeType: string; name?: string }>;
    pdfs: Record<string, { filename?: string }>;
  };
}

export interface ParsedInkArchive {
  fileName: string;
  manifest: InkArchiveManifest;
  files: Record<string, Uint8Array>;
}

function toArrayBufferUint8(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy;
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  window.setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 1500);
}

function sanitizeFilename(raw: string, fallback: string): string {
  const clean = raw
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, '_');
  return clean.length > 0 ? clean : fallback;
}

function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      async (blob) => {
        if (!blob) {
          reject(new Error('No se pudo serializar la página a PNG'));
          return;
        }
        const buf = await blob.arrayBuffer();
        resolve(new Uint8Array(buf));
      },
      'image/png',
      1.0
    );
  });
}

export async function exportNotebookToPdf(
  engine: CanvasEngine,
  baseFilename = 'cuaderno',
  onProgress?: (current: number, total: number) => void
): Promise<void> {
  const pages = engine.getPages();
  const pdfDoc = await PDFDocument.create();

  const maxDim = Math.max(PAGE_WIDTH, PAGE_HEIGHT);
  const exportScale = Math.min(2.5, 4096 / maxDim);

  const pdfWidthPt = PAGE_WIDTH * 0.75;
  const pdfHeightPt = PAGE_HEIGHT * 0.75;

  for (let i = 0; i < pages.length; i++) {
    onProgress?.(i + 1, pages.length);

    const pageCanvas = await engine.renderPageToCanvas(i, exportScale);
    try {
      const pngBytes = await canvasToPngBytes(pageCanvas);
      const embeddedImage = await pdfDoc.embedPng(pngBytes);

      const pdfPage = pdfDoc.addPage([pdfWidthPt, pdfHeightPt]);
      pdfPage.drawImage(embeddedImage, {
        x: 0,
        y: 0,
        width: pdfWidthPt,
        height: pdfHeightPt,
      });
    } finally {
      pageCanvas.width = 0;
      pageCanvas.height = 0;
    }
  }

  const pdfBytes = await pdfDoc.save();
  const blob = new Blob([toArrayBufferUint8(pdfBytes)], { type: 'application/pdf' });
  const safeName = sanitizeFilename(baseFilename, 'cuaderno');
  triggerBrowserDownload(blob, `${safeName}.pdf`);
}

export async function exportNotebookToInk(
  engine: CanvasEngine,
  assetManager: AssetManager,
  baseFilename = 'cuaderno'
): Promise<void> {
  const notebook = engine.exportNotebookState();
  const packedAssets = await assetManager.exportReferencedAssets(notebook);

  const manifest: InkArchiveManifest = {
    version: 1,
    app: 'pizarra-ink',
    createdAt: Date.now(),
    notebook,
    assets: {
      images: {},
      pdfs: {},
    },
  };

  const archiveEntries: Zippable = {};

  for (const [assetId, imgEntry] of Object.entries(packedAssets.images)) {
    manifest.assets.images[assetId] = {
      ext: imgEntry.ext,
      mimeType: imgEntry.mimeType,
      name: imgEntry.name,
    };
    archiveEntries[`images/${assetId}.${imgEntry.ext}`] = [imgEntry.bytes, { level: 0 }];
  }

  for (const [pdfId, pdfEntry] of Object.entries(packedAssets.pdfs)) {
    manifest.assets.pdfs[pdfId] = {
      filename: pdfEntry.filename,
    };
    archiveEntries[`pdfs/${pdfId}.pdf`] = [pdfEntry.bytes, { level: 0 }];
  }

  archiveEntries['manifest.json'] = [strToU8(JSON.stringify(manifest)), { level: 6 }];

  const zipped = zipSync(archiveEntries);
  const blob = new Blob([toArrayBufferUint8(zipped)], { type: 'application/octet-stream' });
  const safeName = sanitizeFilename(baseFilename, 'cuaderno');
  triggerBrowserDownload(blob, `${safeName}.ink`);
}

export async function parseInkArchive(file: File): Promise<ParsedInkArchive> {
  const buffer = await file.arrayBuffer();
  const files = unzipSync(new Uint8Array(buffer));

  const manifestRaw = files['manifest.json'];
  if (!manifestRaw) {
    throw new Error('El archivo .ink no es válido (falta manifest.json).');
  }

  const manifest = JSON.parse(strFromU8(manifestRaw)) as InkArchiveManifest;
  if (!manifest.notebook || !Array.isArray(manifest.notebook.pages)) {
    throw new Error('Estructura de cuaderno dañada dentro del archivo .ink.');
  }

  return {
    fileName: file.name,
    manifest,
    files,
  };
}

export async function applyParsedInkArchive(
  parsed: ParsedInkArchive,
  engine: CanvasEngine,
  assetManager: AssetManager,
  mode: 'replace' | 'append' = 'replace'
): Promise<void> {
  const { manifest, files } = parsed;
  const imageIdMap = new Map<string, string>();
  const pdfIdMap = new Map<string, string>();

  const imageEntries = manifest.assets?.images ?? {};
  for (const [oldAssetId, meta] of Object.entries(imageEntries)) {
    const path = `images/${oldAssetId}.${meta.ext}`;
    const bytes = files[path];
    if (!bytes) continue;
    const blob = new Blob([toArrayBufferUint8(bytes)], {
      type: meta.mimeType || 'image/png',
    });
    const newId = await assetManager.restoreImageBlobWithId(oldAssetId, blob, meta.name);
    imageIdMap.set(oldAssetId, newId);
  }

  const pdfEntries = manifest.assets?.pdfs ?? {};
  for (const [oldPdfId, meta] of Object.entries(pdfEntries)) {
    const path = `pdfs/${oldPdfId}.pdf`;
    const bytes = files[path];
    if (!bytes) continue;
    const newId = await assetManager.restorePdfBytesWithId(oldPdfId, bytes, meta.filename);
    pdfIdMap.set(oldPdfId, newId);
  }

  const remappedNotebook: SavedNotebookState = {
    ...manifest.notebook,
    pages: manifest.notebook.pages.map((p) => ({
      ...p,
      pdfBackground: p.pdfBackground
        ? {
            ...p.pdfBackground,
            pdfId: pdfIdMap.get(p.pdfBackground.pdfId) ?? p.pdfBackground.pdfId,
          }
        : undefined,
      images: (p.images || []).map((im) => ({
        ...im,
        assetId: imageIdMap.get(im.assetId) ?? im.assetId,
      })),
    })),
  };

  if (mode === 'append') {
    engine.appendNotebookState(remappedNotebook);
  } else {
    engine.importNotebookState(remappedNotebook);
  }
}

export async function importNotebookFromInk(
  file: File,
  engine: CanvasEngine,
  assetManager: AssetManager,
  mode: 'replace' | 'append' = 'replace'
): Promise<void> {
  const parsed = await parseInkArchive(file);
  await applyParsedInkArchive(parsed, engine, assetManager, mode);
}
