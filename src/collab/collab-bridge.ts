import type { CanvasEngine } from '../canvas/canvas-engine';
import type {
  GeometricShape,
  ImageObject,
  SerializedPageData,
  Stroke,
  StrokePoint,
} from '../models/stroke';
import type { AssetManager } from '../pdf/asset-manager';
import { CollabAssetStore } from './asset-store';
import { computeSha256Hex, toOwnedArrayBuffer } from './binary-framing';
import type { SessionManager } from './session-manager';
import type {
  CollabAssetKind,
  CollabAssetMeta,
  CollabEngineAdapter,
  CollabImagePatchPayload,
  CollabNotebookSnapshot,
  CollabOp,
  CollabOpKind,
  CollabPagePdfPayload,
  CollabRole,
  CollabStrokePatchPayload,
  CollabSyncProgress,
  LiveStrokeEvent,
} from './types';

const LIVE_FLUSH_INTERVAL_MS = 33;
const FORMAT_FLUSH_INTERVAL_MS = 45;
const PROGRESS_CLEAR_DELAY_MS = 2200;

function r1(n: number): number {
  return Math.round(n * 10) / 10;
}

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

function r3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function r4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function mimeToExt(mime: string): string {
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('gif')) return 'gif';
  if (mime.includes('pdf')) return 'pdf';
  return 'png';
}

function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function compactPoint(p: StrokePoint): StrokePoint {
  return { x: r1(p.x), y: r1(p.y), pressure: r3(p.pressure) };
}

function compactShape(shape: GeometricShape): GeometricShape {
  if (shape.kind === 'line') {
    return {
      kind: 'line',
      x1: r1(shape.x1),
      y1: r1(shape.y1),
      x2: r1(shape.x2),
      y2: r1(shape.y2),
    };
  }
  if (shape.kind === 'polygon') {
    return {
      kind: 'polygon',
      vertices: shape.vertices.map((v) => ({ x: r1(v.x), y: r1(v.y) })),
    };
  }
  return {
    kind: 'ellipse',
    cx: r1(shape.cx),
    cy: r1(shape.cy),
    rx: r1(shape.rx),
    ry: r1(shape.ry),
    rotation: r4(shape.rotation),
  };
}

function compactStroke(s: Stroke): Stroke {
  return {
    ...s,
    size: r2(s.size),
    points: s.points.map(compactPoint),
    shape: s.shape ? compactShape(s.shape) : undefined,
    bbox: s.bbox
      ? {
          minX: r1(s.bbox.minX),
          minY: r1(s.bbox.minY),
          maxX: r1(s.bbox.maxX),
          maxY: r1(s.bbox.maxY),
        }
      : undefined,
  };
}

function compactImageObject(im: ImageObject): ImageObject {
  return {
    ...im,
    x: r1(im.x),
    y: r1(im.y),
    width: r1(im.width),
    height: r1(im.height),
    rotation: r4(im.rotation),
    crop: {
      sx: r4(im.crop.sx),
      sy: r4(im.crop.sy),
      sw: r4(im.crop.sw),
      sh: r4(im.crop.sh),
    },
  };
}

function compactPatch(patch: CollabStrokePatchPayload): CollabStrokePatchPayload {
  return {
    pageId: patch.pageId,
    upsert: patch.upsert.map(compactStroke),
    removeIds: patch.removeIds,
  };
}

function compactImagePatch(
  patch: CollabImagePatchPayload
): CollabImagePatchPayload {
  return {
    pageId: patch.pageId,
    upsert: patch.upsert.map(compactImageObject),
    removeIds: patch.removeIds,
  };
}

function compactSerializedPage(page: SerializedPageData): SerializedPageData {
  return {
    ...page,
    pdfBackground: page.pdfBackground ? { ...page.pdfBackground } : undefined,
    images: (page.images ?? []).map(compactImageObject),
    strokes: (page.strokes ?? []).map(compactStroke),
  };
}

function compactOpPayload(kind: CollabOpKind, payload: unknown): unknown {
  if (kind === 'stroke:patch' && typeof payload === 'object' && payload !== null) {
    return compactPatch(payload as CollabStrokePatchPayload);
  }
  if (kind === 'image:patch' && typeof payload === 'object' && payload !== null) {
    return compactImagePatch(payload as CollabImagePatchPayload);
  }
  if (kind === 'page:add' || kind === 'page:reset') {
    const obj = payload as { page?: SerializedPageData };
    if (obj?.page) {
      return {
        ...obj,
        page: compactSerializedPage(obj.page),
      };
    }
  }
  return payload;
}

function extractOpAssetIds(
  kind: CollabOpKind,
  payload: unknown
): { imageIds: Set<string>; pdfIds: Set<string> } {
  const imageIds = new Set<string>();
  const pdfIds = new Set<string>();
  if (typeof payload !== 'object' || payload === null) {
    return { imageIds, pdfIds };
  }

  if (kind === 'image:patch') {
    const patch = payload as CollabImagePatchPayload;
    for (const im of patch.upsert ?? []) {
      if (im.assetId) imageIds.add(im.assetId);
    }
  } else if (kind === 'page:pdf') {
    const pdfPayload = payload as CollabPagePdfPayload;
    if (pdfPayload.pdfBackground?.pdfId) {
      pdfIds.add(pdfPayload.pdfBackground.pdfId);
    }
  } else if (kind === 'page:add' || kind === 'page:reset') {
    const pagePayload = payload as { page?: SerializedPageData };
    if (pagePayload.page?.pdfBackground?.pdfId) {
      pdfIds.add(pagePayload.page.pdfBackground.pdfId);
    }
    for (const im of pagePayload.page?.images ?? []) {
      if (im.assetId) imageIds.add(im.assetId);
    }
  }

  return { imageIds, pdfIds };
}

export interface CollabBridgeOptions {
  engine: CanvasEngine;
  assetManager: AssetManager;
  session: SessionManager;
  setLocalSavePaused: (paused: boolean) => void;
  setReadOnlyUI: (readOnly: boolean) => void;
  syncUIAfterCollab: () => void;
  onAssetsUpdated?: () => void;
  onProgress?: (progress: CollabSyncProgress | null) => void;
  onLog?: (text: string) => void;
}

interface CachedAssetDigest {
  byteLength: number;
  sha256?: string;
}

export class CollabBridge {
  private readonly engine: CanvasEngine;
  private readonly assetManager: AssetManager;
  private readonly session: SessionManager;
  private readonly assetStore = new CollabAssetStore();
  private readonly opts: CollabBridgeOptions;

  private liveTimer: number | null = null;
  private pendingLiveBuffer: {
    pageId: string;
    strokeId: string;
    points: StrokePoint[];
  } | null = null;

  private formatTimer: number | null = null;
  private pendingFormat: {
    pageIndex: number;
    patch: CollabStrokePatchPayload;
  } | null = null;

  private progressClearTimer: number | null = null;
  private authEpoch = 0;
  private sessionScope = 'default';
  private isGuestSession = false;

  private readonly remoteKnownAssets = new Set<string>();
  private readonly announcedOutAssets = new Set<string>();
  private readonly pendingIncomingMeta = new Map<string, CollabAssetMeta>();
  private readonly digestCache = new Map<string, CachedAssetDigest>();

  constructor(opts: CollabBridgeOptions) {
    this.opts = opts;
    this.engine = opts.engine;
    this.assetManager = opts.assetManager;
    this.session = opts.session;
    void this.assetStore.pruneOldScopes();
  }

  handleAuthenticated(role: CollabRole): void {
    const isHost = this.session.getIsHost();
    const myEpoch = ++this.authEpoch;
    this.isGuestSession = !isHost;
    this.sessionScope = `room:${this.session.getRoomId() ?? 'default'}`;
    this.remoteKnownAssets.clear();
    this.announcedOutAssets.clear();
    this.pendingIncomingMeta.clear();
    this.digestCache.clear();

    const adapter: CollabEngineAdapter = {
      onLocalOp: (kind, pageIndex, payload) => {
        this.flushPendingFormat();
        this.session.sendOp(kind, pageIndex, compactOpPayload(kind, payload));
        const { imageIds, pdfIds } = extractOpAssetIds(kind, payload);
        if (imageIds.size > 0 || pdfIds.size > 0) {
          void this.announceAssetsIfNeeded(imageIds, pdfIds, myEpoch);
        }
      },
      onLocalFormatPatch: (pageIndex, patch) => {
        this.queueFormatPatch(pageIndex, compactPatch(patch));
      },
      onLocalImagePatch: (pageIndex, patch) => {
        const compacted = compactImagePatch(patch);
        this.session.sendOp('image:patch', pageIndex, compacted);
        const imageIds = new Set<string>();
        for (const im of compacted.upsert) {
          if (im.assetId) imageIds.add(im.assetId);
        }
        if (imageIds.size > 0) {
          void this.announceAssetsIfNeeded(imageIds, new Set(), myEpoch);
        }
      },
      onLocalLiveStroke: (event) => {
        this.handleLocalLiveStroke(event);
      },
    };

    this.engine.setCollabAdapter(adapter);

    if (isHost) {
      this.engine.setReadOnly(false);
      this.opts.setReadOnlyUI(false);
      const snapshot = this.engine.exportCollabSnapshot();
      const compactSnap: CollabNotebookSnapshot = {
        currentPageIndex: snapshot.currentPageIndex,
        pages: snapshot.pages.map(compactSerializedPage),
      };
      void this.sendInitialSnapshotAsync(compactSnap, myEpoch);
    } else {
      const readOnly = role !== 'editor';
      this.opts.setLocalSavePaused(true);
      this.engine.setReadOnly(readOnly);
      this.opts.setReadOnlyUI(readOnly);
    }
  }

  handleSyncState(
    snapshot: CollabNotebookSnapshot,
    assetsManifest: CollabAssetMeta[] = []
  ): void {
    this.engine.applyCollabSnapshot(snapshot);
    this.opts.syncUIAfterCollab();
    this.opts.onLog?.(
      `Cuaderno sincronizado (${snapshot.pages.length} pág., ${assetsManifest.length} archivo(s))`
    );
    if (assetsManifest.length > 0) {
      void this.reconcileIncomingAssets(assetsManifest, this.authEpoch);
    }
  }

  handleAssetsAnnounce(assets: CollabAssetMeta[]): void {
    for (const meta of assets) {
      this.remoteKnownAssets.add(meta.assetId);
    }
    if (assets.length > 0) {
      void this.reconcileIncomingAssets(assets, this.authEpoch);
    }
  }

  handleAssetsRequest(assetIds: string[]): void {
    const myEpoch = this.authEpoch;
    void this.serveAssetsRequestAsync(assetIds, myEpoch);
  }

  async handleAssetComplete(
    meta: CollabAssetMeta,
    bytes: Uint8Array
  ): Promise<void> {
    const isHost = this.session.getIsHost();
    const mimeType =
      meta.mimeType ||
      (meta.kind === 'pdf' ? 'application/pdf' : 'image/png');
    const blob = new Blob([toOwnedArrayBuffer(bytes)], { type: mimeType });

    // guarda en caché aislada por sala (7 días para auto limpieza)
    void this.assetStore
      .saveAsset({
        scope: this.sessionScope,
        assetId: meta.assetId,
        kind: meta.kind,
        name: meta.name,
        mimeType,
        ext: meta.ext || mimeToExt(mimeType),
        byteLength: meta.byteLength,
        sha256: meta.sha256,
        blob,
      })
      .catch((err) => {
        console.warn('No se pudo guardar asset colaborativo en caché:', err);
      });

    // solo el host persiste en el IndexedDB del cuaderno principal
    // el invitado mantiene persist=false para no contaminar cuaderno local.
    if (meta.kind === 'image') {
      await this.assetManager.restoreImageBlobWithId(
        meta.assetId,
        blob,
        meta.name || 'Imagen',
        isHost
      );
    } else {
      await this.assetManager.restorePdfBytesWithId(
        meta.assetId,
        bytes,
        meta.name || 'documento.pdf',
        isHost
      );
    }

    this.digestCache.set(meta.assetId, {
      byteLength: bytes.byteLength,
      sha256: meta.sha256,
    });
    this.remoteKnownAssets.add(meta.assetId);
    this.pendingIncomingMeta.delete(meta.assetId);

    this.engine.refreshAssets();
    this.opts.onAssetsUpdated?.();
    this.opts.syncUIAfterCollab();
    this.opts.onLog?.(
      `Archivo recibido: ${meta.name} (${formatBytesShort(bytes.byteLength)})`
    );
  }

  handleAssetAck(assetId: string, ok: boolean): void {
    if (ok) {
      this.remoteKnownAssets.add(assetId);
    } else {
      this.announcedOutAssets.delete(assetId);
      this.opts.onLog?.(`Peer reportó error con asset ${assetId}`);
    }
  }

  handleSyncProgress(progress: CollabSyncProgress): void {
    if (this.progressClearTimer !== null) {
      window.clearTimeout(this.progressClearTimer);
      this.progressClearTimer = null;
    }
    this.opts.onProgress?.(progress);
    if (progress.loadedBytes >= progress.totalBytes) {
      this.progressClearTimer = window.setTimeout(() => {
        this.progressClearTimer = null;
        this.opts.onProgress?.(null);
      }, PROGRESS_CLEAR_DELAY_MS);
    }
  }

  handleRemoteLiveStroke(event: LiveStrokeEvent): void {
    this.engine.applyRemoteLiveStroke(event);
  }

  handleRemoteOp(op: CollabOp): void {
    this.engine.applyRemoteOp(op.kind, op.payload);
    this.opts.syncUIAfterCollab();
  }

  detach(): void {
    this.authEpoch += 1;
    this.clearTimers();
    this.remoteKnownAssets.clear();
    this.announcedOutAssets.clear();
    this.pendingIncomingMeta.clear();
    this.digestCache.clear();
    this.opts.onProgress?.(null);
    this.engine.clearRemoteLiveStrokes();
    this.engine.setCollabAdapter(null);
    this.engine.setReadOnly(false);
    this.opts.setReadOnlyUI(false);
    // si fue invitado se deja pausado el autoguardado para nunca pisar el cuaderno local
    if (!this.isGuestSession) {
      this.opts.setLocalSavePaused(false);
    }
    this.opts.syncUIAfterCollab();
  }

  private async sendInitialSnapshotAsync(
    compactSnap: CollabNotebookSnapshot,
    myEpoch: number
  ): Promise<void> {
    const imageIds = new Set<string>();
    const pdfIds = new Set<string>();
    for (const page of compactSnap.pages) {
      if (page.pdfBackground?.pdfId) pdfIds.add(page.pdfBackground.pdfId);
      for (const im of page.images ?? []) {
        if (im.assetId) imageIds.add(im.assetId);
      }
    }

    if (imageIds.size > 0 || pdfIds.size > 0) {
      this.opts.onLog?.(
        `Preparando manifiesto (${imageIds.size} img, ${pdfIds.size} PDF)...`
      );
    }

    const manifest = await this.buildAssetsManifest(imageIds, pdfIds);
    if (myEpoch !== this.authEpoch) return;

    for (const meta of manifest) {
      this.announcedOutAssets.add(meta.assetId);
    }

    const ok = this.session.sendSyncState(compactSnap, manifest);
    this.opts.onLog?.(
      ok
        ? `Estado inicial enviado (${compactSnap.pages.length} pág., ${manifest.length} archivo(s))`
        : 'No se pudo enviar el estado inicial'
    );
  }

  private async getOrComputeSha256(
    assetId: string,
    bytes: Uint8Array
  ): Promise<string | undefined> {
    const cached = this.digestCache.get(assetId);
    if (cached && cached.byteLength === bytes.byteLength && cached.sha256) {
      return cached.sha256;
    }
    const sha256 = await computeSha256Hex(bytes);
    this.digestCache.set(assetId, { byteLength: bytes.byteLength, sha256 });
    return sha256;
  }

  private async readLocalAssetWithMeta(
    kind: CollabAssetKind,
    assetId: string
  ): Promise<{ meta: CollabAssetMeta; bytes: Uint8Array } | null> {
    if (kind === 'image') {
      const asset = this.assetManager.getImageAsset(assetId);
      if (!asset) return null;
      const buf = await asset.blob.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const mimeType = asset.blob.type || 'image/png';
      const sha256 = await this.getOrComputeSha256(assetId, bytes);
      return {
        bytes,
        meta: {
          assetId,
          kind: 'image',
          name: asset.name || 'Imagen',
          mimeType,
          ext: mimeToExt(mimeType),
          byteLength: bytes.byteLength,
          sha256,
        },
      };
    }

    const pdf = this.assetManager.getPdfAsset(assetId);
    if (!pdf) return null;
    const bytes = pdf.bytes.slice();
    const sha256 = await this.getOrComputeSha256(assetId, bytes);
    return {
      bytes,
      meta: {
        assetId,
        kind: 'pdf',
        name: pdf.filename || 'documento.pdf',
        mimeType: 'application/pdf',
        ext: 'pdf',
        byteLength: bytes.byteLength,
        sha256,
      },
    };
  }

  private async buildAssetsManifest(
    imageIds: Iterable<string>,
    pdfIds: Iterable<string>
  ): Promise<CollabAssetMeta[]> {
    const manifest: CollabAssetMeta[] = [];

    for (const id of imageIds) {
      const info = await this.readLocalAssetWithMeta('image', id);
      if (info) manifest.push(info.meta);
    }
    for (const id of pdfIds) {
      const info = await this.readLocalAssetWithMeta('pdf', id);
      if (info) manifest.push(info.meta);
    }

    return manifest;
  }

  private async announceAssetsIfNeeded(
    imageIds: Set<string>,
    pdfIds: Set<string>,
    myEpoch: number
  ): Promise<void> {
    const needImg: string[] = [];
    const needPdf: string[] = [];

    for (const id of imageIds) {
      if (!this.remoteKnownAssets.has(id) && !this.announcedOutAssets.has(id)) {
        needImg.push(id);
      }
    }
    for (const id of pdfIds) {
      if (!this.remoteKnownAssets.has(id) && !this.announcedOutAssets.has(id)) {
        needPdf.push(id);
      }
    }

    if (needImg.length === 0 && needPdf.length === 0) return;

    const manifest = await this.buildAssetsManifest(needImg, needPdf);
    if (myEpoch !== this.authEpoch || manifest.length === 0) return;

    for (const meta of manifest) {
      this.announcedOutAssets.add(meta.assetId);
    }
    this.session.sendAssetsAnnounce(manifest);
  }

  private async reconcileIncomingAssets(
    assets: CollabAssetMeta[],
    myEpoch: number
  ): Promise<void> {
    const missingIds: string[] = [];
    let restoredFromCache = false;
    const isHost = this.session.getIsHost();

    for (const meta of assets) {
      if (myEpoch !== this.authEpoch) return;

      // si ya existe en memoria con mismo tamaño/hash
      const inMemImg =
        meta.kind === 'image' ? this.assetManager.getImageAsset(meta.assetId) : undefined;
      const inMemPdf =
        meta.kind === 'pdf' ? this.assetManager.getPdfAsset(meta.assetId) : undefined;
      const cachedDigest = this.digestCache.get(meta.assetId);
      if (inMemImg && inMemImg.blob.size === meta.byteLength) {
        if (!meta.sha256 || !cachedDigest || cachedDigest.sha256 === meta.sha256) {
          this.remoteKnownAssets.add(meta.assetId);
          continue;
        }
      }
      if (inMemPdf && inMemPdf.bytes.byteLength === meta.byteLength) {
        if (!meta.sha256 || !cachedDigest || cachedDigest.sha256 === meta.sha256) {
          this.remoteKnownAssets.add(meta.assetId);
          continue;
        }
      }

      // si existe en caché IndexedDB aislada para esta sala
      try {
        const stored = await this.assetStore.getAsset(this.sessionScope, meta.assetId);
        if (myEpoch !== this.authEpoch) return;
        if (
          stored &&
          stored.byteLength === meta.byteLength &&
          (!meta.sha256 || !stored.sha256 || stored.sha256 === meta.sha256)
        ) {
          if (meta.kind === 'image') {
            await this.assetManager.restoreImageBlobWithId(
              meta.assetId,
              stored.blob,
              meta.name || stored.name,
              isHost
            );
          } else {
            const buf = await stored.blob.arrayBuffer();
            await this.assetManager.restorePdfBytesWithId(
              meta.assetId,
              new Uint8Array(buf),
              meta.name || stored.name,
              isHost
            );
          }
          this.digestCache.set(meta.assetId, {
            byteLength: stored.byteLength,
            sha256: stored.sha256,
          });
          this.remoteKnownAssets.add(meta.assetId);
          restoredFromCache = true;
          continue;
        }
      } catch {
        // continuar y pedir por red P2P
      }

      // pedir al peer por el túnel binario WebRTC
      if (!this.pendingIncomingMeta.has(meta.assetId)) {
        this.pendingIncomingMeta.set(meta.assetId, meta);
        missingIds.push(meta.assetId);
      }
    }

    if (restoredFromCache && myEpoch === this.authEpoch) {
      this.engine.refreshAssets();
      this.opts.onAssetsUpdated?.();
      this.opts.syncUIAfterCollab();
    }

    if (missingIds.length > 0 && myEpoch === this.authEpoch) {
      this.opts.onLog?.(`Solicitando ${missingIds.length} archivo(s) por P2P...`);
      this.session.sendAssetsRequest(missingIds);
    }
  }

  private async serveAssetsRequestAsync(
    assetIds: string[],
    myEpoch: number
  ): Promise<void> {
    const unique = Array.from(new Set(assetIds));
    for (const id of unique) {
      if (myEpoch !== this.authEpoch) return;
      const imgEntry = await this.readLocalAssetWithMeta('image', id);
      if (myEpoch !== this.authEpoch) return;
      if (imgEntry) {
        this.opts.onLog?.(
          `Enviando ${imgEntry.meta.name} (${formatBytesShort(imgEntry.meta.byteLength)})...`
        );
        void this.session.sendAsset(imgEntry.meta, imgEntry.bytes);
        continue;
      }

      const pdfEntry = await this.readLocalAssetWithMeta('pdf', id);
      if (myEpoch !== this.authEpoch) return;
      if (pdfEntry) {
        this.opts.onLog?.(
          `Enviando ${pdfEntry.meta.name} (${formatBytesShort(pdfEntry.meta.byteLength)})...`
        );
        void this.session.sendAsset(pdfEntry.meta, pdfEntry.bytes);
        continue;
      }

      this.opts.onLog?.(`Asset solicitado no disponible localmente: ${id}`);
    }
  }

  private handleLocalLiveStroke(event: LiveStrokeEvent): void {
    if (event.phase === 'start') {
      this.clearLiveBuffer();
      this.session.sendLiveStroke({
        phase: 'start',
        pageId: event.pageId,
        stroke: compactStroke(event.stroke),
      });
      return;
    }

    if (event.phase === 'shape') {
      this.clearLiveBuffer();
      this.session.sendLiveStroke({
        phase: 'shape',
        pageId: event.pageId,
        strokeId: event.strokeId,
        shape: compactShape(event.shape),
        points: event.points.map(compactPoint),
        isStylus: event.isStylus,
      });
      return;
    }

    if (event.phase === 'end') {
      this.clearLiveBuffer();
      this.session.sendLiveStroke(event);
      return;
    }

    const compactPts = event.points.map(compactPoint);
    if (
      !this.pendingLiveBuffer ||
      this.pendingLiveBuffer.strokeId !== event.strokeId ||
      this.pendingLiveBuffer.pageId !== event.pageId
    ) {
      this.flushPendingLivePoints();
      this.pendingLiveBuffer = {
        pageId: event.pageId,
        strokeId: event.strokeId,
        points: compactPts,
      };
    } else {
      this.pendingLiveBuffer.points.push(...compactPts);
    }

    if (this.liveTimer === null) {
      this.liveTimer = window.setTimeout(() => {
        this.liveTimer = null;
        this.flushPendingLivePoints();
      }, LIVE_FLUSH_INTERVAL_MS);
    }
  }

  private flushPendingLivePoints(): void {
    if (!this.pendingLiveBuffer || this.pendingLiveBuffer.points.length === 0) {
      return;
    }
    const batch = this.pendingLiveBuffer;
    this.pendingLiveBuffer = null;
    this.session.sendLiveStroke({
      phase: 'points',
      pageId: batch.pageId,
      strokeId: batch.strokeId,
      points: batch.points,
    });
  }

  private queueFormatPatch(
    pageIndex: number,
    patch: CollabStrokePatchPayload
  ): void {
    this.pendingFormat = { pageIndex, patch };
    if (this.formatTimer === null) {
      this.formatTimer = window.setTimeout(() => {
        this.formatTimer = null;
        this.flushPendingFormat();
      }, FORMAT_FLUSH_INTERVAL_MS);
    }
  }

  private flushPendingFormat(): void {
    if (this.formatTimer !== null) {
      window.clearTimeout(this.formatTimer);
      this.formatTimer = null;
    }
    if (!this.pendingFormat) return;
    const { pageIndex, patch } = this.pendingFormat;
    this.pendingFormat = null;
    this.session.sendOp('stroke:patch', pageIndex, patch);
  }

  private clearLiveBuffer(): void {
    if (this.liveTimer !== null) {
      window.clearTimeout(this.liveTimer);
      this.liveTimer = null;
    }
    this.pendingLiveBuffer = null;
  }

  private clearTimers(): void {
    this.clearLiveBuffer();
    if (this.formatTimer !== null) {
      window.clearTimeout(this.formatTimer);
      this.formatTimer = null;
    }
    if (this.progressClearTimer !== null) {
      window.clearTimeout(this.progressClearTimer);
      this.progressClearTimer = null;
    }
    this.pendingFormat = null;
  }
}