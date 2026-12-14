import {
  PAGE_HEIGHT,
  PAGE_WIDTH,
  type BoundingBox,
  type ImageObject,
  type PageData,
  type PageSnapshot,
  type PageTemplate,
  type PdfBackgroundRef,
  type SavedNotebookState,
  type Stroke,
  type StrokePoint,
  type ToolType,
} from '../models/stroke';
import type { AssetManager } from '../pdf/asset-manager';
import { renderPageBackground } from './page-background';
import { renderStrokeToContext } from './stroke-renderer';

function createId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}

function computeStrokeBBox(points: StrokePoint[], padding = 8): BoundingBox {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    minX: minX - padding,
    minY: minY - padding,
    maxX: maxX + padding,
    maxY: maxY + padding,
  };
}

export interface EngineCallbacks {
  onPageChanged: (currentIndex: number, totalPages: number) => void;
  onHistoryChanged: (canUndo: boolean, canRedo: boolean) => void;
  onSelectionChanged: (hasSelection: boolean) => void;
  onImageSelectionChanged: (
    selectedImage: ImageObject | null,
    isCropping: boolean,
    lockAspectRatio: boolean
  ) => void;
  onZoomChanged: (zoom: number) => void;
  onCanvasPointerDown?: () => void;
  onStateDirty?: () => void;
}


interface SelectionBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

type ImageHandleType = 'move' | 'rotate' | 'tl' | 'tr' | 'br' | 'bl';

interface ImageTransformState {
  handle: ImageHandleType;
  startPointer: { x: number; y: number };
  initialImg: ImageObject;
  fixedWorldCorner: { x: number; y: number };
}

export class CanvasEngine {
  private viewport: HTMLElement;
  private zoomStage: HTMLElement;
  private wrapper: HTMLElement;
  private staticCanvas: HTMLCanvasElement;
  private activeCanvas: HTMLCanvasElement;
  private staticCtx: CanvasRenderingContext2D;
  private activeCtx: CanvasRenderingContext2D;
  private assetManager: AssetManager;
  private callbacks: EngineCallbacks;

  private pages: PageData[] = [];
  private currentPageIndex = 0;

  private baseWidth = 0;
  private baseHeight = 0;
  private renderDpr = 1;
  private resolutionTimer: number | null = null;

  private currentStroke: Stroke | null = null;
  private activePointerId: number | null = null;

  // herramientas y grosores indep.
  public currentTool: ToolType = 'pen';
  public currentColor = '#111827';
  public penSize = 4;
  public highlighterSize = 24;
  public eraserSize = 26;
  public palmRejection = true;

  // estado lazo y seleccion lazo
  private lassoPoints: { x: number; y: number }[] = [];
  private selectedStrokeIds = new Set<string>();
  private selectionBounds: SelectionBounds | null = null;
  private isDraggingSelection = false;
  private dragLastLogical: { x: number; y: number } | null = null;
  private didDragMove = false;

  // estado seleccion y transformacion imagenes
  private selectedImageId: string | null = null;
  private isCroppingImage = false;
  public lockImageAspectRatio = false;
  private imageTransformState: ImageTransformState | null = null;
  private didImageTransformMove = false;

  // estado gotero
  private eyedropperCallback: ((hex: string) => void) | null = null;

  // estado zoom y visual
  private activeTouches = new Map<number, { x: number; y: number }>();
  private touchDownPos: { x: number; y: number } | null = null;
  private touchMoved = false;
  private zoom = 1;
  private panX = 0;
  private panY = 0;
  private lastPinchDist = 0;
  private lastPinchMid = { x: 0, y: 0 };

  constructor(
    viewport: HTMLElement,
    zoomStage: HTMLElement,
    wrapper: HTMLElement,
    staticCanvas: HTMLCanvasElement,
    activeCanvas: HTMLCanvasElement,
    assetManager: AssetManager,
    callbacks: EngineCallbacks
  ) {
    this.viewport = viewport;
    this.zoomStage = zoomStage;
    this.wrapper = wrapper;
    this.staticCanvas = staticCanvas;
    this.activeCanvas = activeCanvas;
    this.assetManager = assetManager;
    this.callbacks = callbacks;

    const sCtx = staticCanvas.getContext('2d', { willReadFrequently: true });
    const aCtx = activeCanvas.getContext('2d');
    if (!sCtx || !aCtx) {
      throw new Error('No se pudo inicializar el contexto 2D del lienzo');
    }
    this.staticCtx = sCtx;
    this.activeCtx = aCtx;

    this.pages.push(this.createEmptyPage('blank', '#FFFFFF'));
    this.resize();
    window.addEventListener('resize', () => this.resize());
    this.bindGestureEvents();
    this.bindDrawingEvents();
    this.notifyAllState();
  }

  private createEmptyPage(
    template: PageTemplate,
    backgroundColor: string,
    pdfBackground?: PdfBackgroundRef
  ): PageData {
    return {
      id: createId(),
      template,
      backgroundColor,
      pdfBackground,
      images: [],
      strokes: [],
      undoStack: [],
      redoStack: [],
    };
  }

  public getCurrentPage(): PageData {
    return this.pages[this.currentPageIndex];
  }

  public getPages(): PageData[] {
    return this.pages;
  }

  public getCurrentPageIndex(): number {
    return this.currentPageIndex;
  }

  public exportNotebookState(): SavedNotebookState {
  return {
    pages: this.pages.map((p) => ({
      id: p.id,
      template: p.template,
      backgroundColor: p.backgroundColor,
      pdfBackground: p.pdfBackground ? { ...p.pdfBackground } : undefined,
      images: p.images.map((im) => ({
        ...im,
        crop: { ...im.crop },
      })),
      strokes: p.strokes.map((s) => ({
        ...s,
        bbox: s.bbox ? { ...s.bbox } : undefined,
        points: s.points.map((pt) => ({ ...pt })),
      })),
    })),
    currentPageIndex: this.currentPageIndex,
    toolState: {
      currentTool: this.currentTool,
      currentColor: this.currentColor,
      penSize: this.penSize,
      highlighterSize: this.highlighterSize,
      eraserSize: this.eraserSize,
      palmRejection: this.palmRejection,
      lockImageAspectRatio: this.lockImageAspectRatio,
    },
    updatedAt: Date.now(),
  };
}

public importNotebookState(saved: SavedNotebookState): void {
  if (!saved.pages || saved.pages.length === 0) return;

  this.pages = saved.pages.map((p) => ({
    id: p.id || createId(),
    template: p.template || 'blank',
    backgroundColor: p.backgroundColor || '#FFFFFF',
    pdfBackground: p.pdfBackground ? { ...p.pdfBackground } : undefined,
    images: (p.images || []).map((im) => ({
      ...im,
      crop: im.crop ? { ...im.crop } : { sx: 0, sy: 0, sw: 1, sh: 1 },
    })),
    strokes: (p.strokes || []).map((s) => ({
      ...s,
      bbox: s.bbox ? { ...s.bbox } : computeStrokeBBox(s.points || []),
      points: (s.points || []).map((pt) => ({ ...pt })),
    })),
    undoStack: [],
    redoStack: [],
  }));

  this.currentPageIndex = Math.max(
    0,
    Math.min(saved.currentPageIndex ?? 0, this.pages.length - 1)
  );

  if (saved.toolState) {
    this.currentTool = saved.toolState.currentTool ?? 'pen';
    this.currentColor = saved.toolState.currentColor ?? '#111827';
    this.penSize = saved.toolState.penSize ?? 4;
    this.highlighterSize = saved.toolState.highlighterSize ?? 24;
    this.eraserSize = saved.toolState.eraserSize ?? 26;
    this.palmRejection = saved.toolState.palmRejection ?? true;
    this.lockImageAspectRatio = saved.toolState.lockImageAspectRatio ?? false;
  }

  this.clearSelection();
  this.clearImageSelection();
  this.redrawStaticLayer();
  this.redrawActiveLayer();
  this.notifyAllState();
}


  public addPage(pdfBackground?: PdfBackgroundRef): void {
    const current = this.getCurrentPage();
    const newPage = this.createEmptyPage(
      pdfBackground ? 'blank' : current.template,
      pdfBackground ? '#FFFFFF' : current.backgroundColor,
      pdfBackground
    );
    this.pages.splice(this.currentPageIndex + 1, 0, newPage);
    this.goToPage(this.currentPageIndex + 1);
  }

  public goToPage(index: number): void {
    if (index < 0 || index >= this.pages.length) return;
    this.clearSelection();
    this.clearImageSelection();
    this.currentPageIndex = index;
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  public deletePage(index: number): void {
    if (this.pages.length <= 1) {
      const page = this.getCurrentPage();
      this.pushUndoSnapshot();
      page.strokes = [];
      page.images = [];
      page.pdfBackground = undefined;
      this.clearSelection();
      this.clearImageSelection();
      this.redrawStaticLayer();
      this.notifyAllState();
      return;
    }
    this.pages.splice(index, 1);
    if (this.currentPageIndex >= this.pages.length) {
      this.currentPageIndex = this.pages.length - 1;
    }
    this.clearSelection();
    this.clearImageSelection();
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  public setPageStyle(template: PageTemplate, backgroundColor: string): void {
    const page = this.getCurrentPage();
    page.template = template;
    page.backgroundColor = backgroundColor;
    this.redrawStaticLayer();
    this.callbacks.onStateDirty?.();
    this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
  }

  // insercion imagenes y PDFs
  public insertImageAsset(assetId: string): void {
  const asset = this.assetManager.getImageAsset(assetId);
  if (!asset) return;

  this.pushUndoSnapshot();
  const aspect = asset.naturalWidth / asset.naturalHeight;
  const maxW = 460;
  const maxH = 580;
  const scale = Math.min(maxW / asset.naturalWidth, maxH / asset.naturalHeight, 1);
  let width = asset.naturalWidth * scale;
  let height = asset.naturalHeight * scale;

  if (width < 80) {
    width = 80;
    height = width / aspect;
  }
  if (height < 80) {
    height = 80;
    width = height * aspect;
  }

  const newImg: ImageObject = {
    id: createId(),
    assetId,
    x: Math.round((PAGE_WIDTH - width) / 2),
    y: Math.round((PAGE_HEIGHT - height) / 2),
    width: Math.round(width),
    height: Math.round(height),
    rotation: 0,
    crop: { sx: 0, sy: 0, sw: 1, sh: 1 },
  };

  const page = this.getCurrentPage();
  page.images.push(newImg);
  this.clearSelection();
  this.selectImage(newImg.id);
  this.redrawStaticLayer();
  this.notifyAllState();
  }


  public applyPdfPageToCurrent(pdfId: string, pageNumber: number): void {
    this.pushUndoSnapshot();
    const page = this.getCurrentPage();
    page.pdfBackground = { pdfId, pageNumber };
    this.redrawStaticLayer();
    this.notifyAllState();
  }

    public async insertPdfPages(
    pdfId: string,
    pageNumbers: number[],
    mode: 'overwrite' | 'append',
    onProgress?: (done: number, total: number) => void
  ): Promise<void> {
    if (pageNumbers.length === 0) return;

    await this.assetManager.bakePdfPages(pdfId, pageNumbers, onProgress);

    if (mode === 'overwrite') {
      let targetIdx = this.currentPageIndex;
      for (let i = 0; i < pageNumbers.length; i++) {
        const ref: PdfBackgroundRef = { pdfId, pageNumber: pageNumbers[i] };
        if (targetIdx < this.pages.length) {
          if (targetIdx === this.currentPageIndex) this.pushUndoSnapshot();
          this.pages[targetIdx].pdfBackground = ref;
        } else {
          this.pages.push(this.createEmptyPage('blank', '#FFFFFF', ref));
        }
        targetIdx++;
      }
      this.redrawStaticLayer();
      this.notifyAllState();
    } else {
      const insertAt = this.currentPageIndex + 1;
      const newPages = pageNumbers.map((pNum) =>
        this.createEmptyPage('blank', '#FFFFFF', { pdfId, pageNumber: pNum })
      );
      this.pages.splice(insertAt, 0, ...newPages);
      this.goToPage(insertAt);
    }
  }


  // seleccion, rotacion y recorte de imagenes
  public getSelectedImage(): ImageObject | null {
    if (!this.selectedImageId) return null;
    return this.getCurrentPage().images.find((im) => im.id === this.selectedImageId) || null;
  }

  public selectImage(imageId: string): void {
    this.selectedImageId = imageId;
    this.isCroppingImage = false;
    this.redrawActiveLayer();
    this.callbacks.onImageSelectionChanged(
      this.getSelectedImage(),
      false,
      this.lockImageAspectRatio
    );
  }

  public clearImageSelection(): void {
    if (!this.selectedImageId && !this.isCroppingImage) return;
    this.selectedImageId = null;
    this.isCroppingImage = false;
    this.imageTransformState = null;
    this.redrawActiveLayer();
    this.callbacks.onImageSelectionChanged(null, false, this.lockImageAspectRatio);
  }

  public toggleImageCropMode(): void {
    const img = this.getSelectedImage();
    if (!img) return;
    this.isCroppingImage = !this.isCroppingImage;
    this.redrawActiveLayer();
    this.callbacks.onImageSelectionChanged(
      img,
      this.isCroppingImage,
      this.lockImageAspectRatio
    );
  }

  private getImageNaturalAspect(img: ImageObject): number {
  const asset = this.assetManager.getImageAsset(img.assetId);
  if (!asset || asset.naturalHeight === 0 || img.crop.sh === 0) {
    return img.width / Math.max(1, img.height);
  }
  return (asset.naturalWidth * img.crop.sw) / (asset.naturalHeight * img.crop.sh);
}

  public toggleImageAspectLock(): void {
    this.lockImageAspectRatio = !this.lockImageAspectRatio;
    const img = this.getSelectedImage();

    // proporcion fija restaura de inmediato la proporcion de la imagen real
    if (this.lockImageAspectRatio && img && !this.isCroppingImage) {
      const trueAspect = this.getImageNaturalAspect(img);
      const currentAspect = img.width / Math.max(1, img.height);
      if (Math.abs(currentAspect - trueAspect) > 0.005) {
        this.pushUndoSnapshot();
        const cx = img.x + img.width / 2;
        const cy = img.y + img.height / 2;
        img.height = img.width / trueAspect;
        img.x = cx - img.width / 2;
        img.y = cy - img.height / 2;
        this.redrawStaticLayer();
        this.redrawActiveLayer();
        this.notifyAllState();
      }
    }

    this.callbacks.onImageSelectionChanged(
      img,
      this.isCroppingImage,
      this.lockImageAspectRatio
    );
  }



  public deleteSelectedImage(): void {
    if (!this.selectedImageId) return;
    this.pushUndoSnapshot();
    const page = this.getCurrentPage();
    page.images = page.images.filter((im) => im.id !== this.selectedImageId);
    this.clearImageSelection();
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  private getImageLocalPoint(
    img: ImageObject,
    pt: { x: number; y: number }
  ): { lx: number; ly: number } {
    const cx = img.x + img.width / 2;
    const cy = img.y + img.height / 2;
    const dx = pt.x - cx;
    const dy = pt.y - cy;
    const cos = Math.cos(-img.rotation);
    const sin = Math.sin(-img.rotation);
    return {
      lx: dx * cos - dy * sin,
      ly: dx * sin + dy * cos,
    };
  }

  private localToWorld(
    cx: number,
    cy: number,
    rotation: number,
    lx: number,
    ly: number
  ): { x: number; y: number } {
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    return {
      x: cx + lx * cos - ly * sin,
      y: cy + lx * sin + ly * cos,
    };
  }

  private hitTestImageHandle(
    img: ImageObject,
    pt: { x: number; y: number }
  ): ImageHandleType | null {
    const { lx, ly } = this.getImageLocalPoint(img, pt);
    const hw = img.width / 2;
    const hh = img.height / 2;
    const hitR = 26 / this.zoom;

    // punto de rotación arriba del borde superior (fuera de modo recorte)
    if (!this.isCroppingImage) {
      const rotY = -hh - 36 / this.zoom;
      if (Math.hypot(lx, ly - rotY) <= hitR) return 'rotate';
    }

    // 4 esquinas
    if (Math.hypot(lx - -hw, ly - -hh) <= hitR) return 'tl';
    if (Math.hypot(lx - hw, ly - -hh) <= hitR) return 'tr';
    if (Math.hypot(lx - hw, ly - hh) <= hitR) return 'br';
    if (Math.hypot(lx - -hw, ly - hh) <= hitR) return 'bl';

    // interior imagen
    if (Math.abs(lx) <= hw && Math.abs(ly) <= hh) return 'move';

    return null;
  }

  private findTopImageAt(pt: { x: number; y: number }): ImageObject | null {
    const images = this.getCurrentPage().images;
    for (let i = images.length - 1; i >= 0; i--) {
      const img = images[i];
      const { lx, ly } = this.getImageLocalPoint(img, pt);
      if (Math.abs(lx) <= img.width / 2 && Math.abs(ly) <= img.height / 2) {
        return img;
      }
    }
    return null;
  }

  private beginImageTransform(
    img: ImageObject,
    handle: ImageHandleType,
    pt: { x: number; y: number }
  ): void {
    const cx = img.x + img.width / 2;
    const cy = img.y + img.height / 2;
    const hw = img.width / 2;
    const hh = img.height / 2;

    let oppLocal = { x: 0, y: 0 };
    if (handle === 'tl') oppLocal = { x: hw, y: hh };
    else if (handle === 'tr') oppLocal = { x: -hw, y: hh };
    else if (handle === 'br') oppLocal = { x: -hw, y: -hh };
    else if (handle === 'bl') oppLocal = { x: hw, y: -hh };

    this.pushUndoSnapshot();
    this.didImageTransformMove = false;
    this.imageTransformState = {
      handle,
      startPointer: { x: pt.x, y: pt.y },
      initialImg: { ...img, crop: { ...img.crop } },
      fixedWorldCorner: this.localToWorld(cx, cy, img.rotation, oppLocal.x, oppLocal.y),
    };
  }

  private updateImageTransform(pt: { x: number; y: number }): void {
    const st = this.imageTransformState;
    if (!st) return;
    const img = this.getSelectedImage();
    if (!img) return;

    const init = st.initialImg;
    this.didImageTransformMove = true;

    if (st.handle === 'move') {
      const dx = pt.x - st.startPointer.x;
      const dy = pt.y - st.startPointer.y;
      img.x = init.x + dx;
      img.y = init.y + dy;
    } else if (st.handle === 'rotate') {
      const cx = init.x + init.width / 2;
      const cy = init.y + init.height / 2;
      img.rotation = Math.atan2(pt.y - cy, pt.x - cx) + Math.PI / 2;
    } else {
      // recorte desde esquina manteniendo anclada la esquina opuesta
      const fx = st.fixedWorldCorner.x;
      const fy = st.fixedWorldCorner.y;
      const dx = pt.x - fx;
      const dy = pt.y - fy;
      const cos = Math.cos(-init.rotation);
      const sin = Math.sin(-init.rotation);
      const localX = dx * cos - dy * sin;
      const localY = dx * sin + dy * cos;

      const minDim = 36;
      let newW = Math.max(minDim, Math.abs(localX));
      let newH = Math.max(minDim, Math.abs(localY));

      if (!this.isCroppingImage && this.lockImageAspectRatio) {
        const aspect = this.getImageNaturalAspect(img);
        if (newW / aspect >= newH) {
          newW = Math.max(minDim, minDim * aspect, newW);
          newH = newW / aspect;
        } else {
          newH = Math.max(minDim, minDim / aspect, newH);
          newW = newH * aspect;
        }
      }


      const signX = st.handle === 'tr' || st.handle === 'br' ? 1 : -1;
      const signY = st.handle === 'bl' || st.handle === 'br' ? 1 : -1;

      const newCxWorld = this.localToWorld(
        fx,
        fy,
        init.rotation,
        (signX * newW) / 2,
        (signY * newH) / 2
      );

      img.width = newW;
      img.height = newH;
      img.x = newCxWorld.x - newW / 2;
      img.y = newCxWorld.y - newH / 2;

      if (this.isCroppingImage) {
        // recorte no destructivo (proporcional al desplazamiento esquina)
        const ratioW = Math.min(1, newW / init.width);
        const ratioH = Math.min(1, newH / init.height);
        const nextSw = Math.max(0.08, Math.min(1, init.crop.sw * ratioW));
        const nextSh = Math.max(0.08, Math.min(1, init.crop.sh * ratioH));

        if (st.handle === 'tl' || st.handle === 'bl') {
          img.crop.sx = Math.max(0, init.crop.sx + (init.crop.sw - nextSw));
        } else {
          img.crop.sx = init.crop.sx;
        }

        if (st.handle === 'tl' || st.handle === 'tr') {
          img.crop.sy = Math.max(0, init.crop.sy + (init.crop.sh - nextSh));
        } else {
          img.crop.sy = init.crop.sy;
        }

        img.crop.sw = Math.min(1 - img.crop.sx, nextSw);
        img.crop.sh = Math.min(1 - img.crop.sy, nextSh);
      }
    }

    this.redrawStaticLayer();
    this.redrawActiveLayer();
  }

  // config herramientas
  public getActiveToolSize(): number {
    if (this.currentTool === 'pen') return this.penSize;
    if (this.currentTool === 'highlighter') return this.highlighterSize;
    if (this.currentTool === 'eraser') return this.eraserSize;
    return 4;
  }

  public setActiveToolSize(size: number): void {
    if (this.currentTool === 'pen') this.penSize = size;
    else if (this.currentTool === 'highlighter') this.highlighterSize = size;
    else if (this.currentTool === 'eraser') this.eraserSize = size;
  }

  public startEyedropper(onPicked: (hex: string) => void): void {
    this.eyedropperCallback = onPicked;
    this.activeCanvas.style.cursor = 'crosshair';
  }

  public resize(): void {
    const availW = this.viewport.clientWidth - 36;
    const availH = this.viewport.clientHeight - 135;

    const ratio = PAGE_WIDTH / PAGE_HEIGHT;
    let width = Math.max(240, availW);
    let height = width / ratio;

    if (height > Math.max(300, availH)) {
      height = Math.max(300, availH);
      width = height * ratio;
    }

    this.baseWidth = Math.floor(width);
    this.baseHeight = Math.floor(height);

    this.wrapper.style.width = `${this.baseWidth}px`;
    this.wrapper.style.height = `${this.baseHeight}px`;

    this.updateCanvasBackingStore();
  }

  private updateCanvasBackingStore(): void {
    if (this.baseWidth === 0 || this.baseHeight === 0) return;

    const deviceDpr = window.devicePixelRatio || 1;
    const zoomBoost = Math.max(1, Math.min(this.zoom, 2.5));
    const maxBufferDim = 3200;
    const rawDpr = deviceDpr * zoomBoost;
    const maxAllowedDpr = Math.min(
      maxBufferDim / this.baseWidth,
      maxBufferDim / this.baseHeight
    );
    this.renderDpr = Math.min(rawDpr, maxAllowedDpr);

    const backingW = Math.floor(this.baseWidth * this.renderDpr);
    const backingH = Math.floor(this.baseHeight * this.renderDpr);

    for (const canvas of [this.staticCanvas, this.activeCanvas]) {
      canvas.width = backingW;
      canvas.height = backingH;
      const ctx = canvas.getContext('2d')!;
      ctx.setTransform(this.renderDpr, 0, 0, this.renderDpr, 0, 0);
    }

    this.redrawStaticLayer();
    this.redrawActiveLayer();
  }

  private scheduleSharpRedraw(): void {
    if (this.resolutionTimer !== null) {
      window.clearTimeout(this.resolutionTimer);
    }
    this.resolutionTimer = window.setTimeout(() => {
      this.resolutionTimer = null;
      this.updateCanvasBackingStore();
    }, 140);
  }

  // zoom y movimiento vision
  private clampPan(): void {
    const maxPanX = this.baseWidth * this.zoom * 0.75;
    const maxPanY = this.baseHeight * this.zoom * 0.75;
    this.panX = Math.max(-maxPanX, Math.min(maxPanX, this.panX));
    this.panY = Math.max(-maxPanY, Math.min(maxPanY, this.panY));
  }

  private applyViewportTransform(): void {
    this.clampPan();
    this.zoomStage.style.transform = `translate3d(${this.panX}px, ${this.panY}px, 0) scale(${this.zoom})`;
    this.callbacks.onZoomChanged(this.zoom);
    this.scheduleSharpRedraw();
  }

  public resetZoom(): void {
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.applyViewportTransform();
  }

  private handleFingerTap(logicalPt: StrokePoint): void {
    const selImg = this.getSelectedImage();
    if (selImg && this.hitTestImageHandle(selImg, logicalPt)) {
      return;
    }
    const hit = this.findTopImageAt(logicalPt);
    if (hit) {
      this.clearSelection();
      this.selectImage(hit.id);
    } else if (this.selectedImageId) {
      this.clearImageSelection();
    }
  }

  private bindGestureEvents(): void {
    this.viewport.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;

      this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this.activeTouches.size === 1) {
        this.touchDownPos = { x: e.clientX, y: e.clientY };
        this.touchMoved = false;

        // si el usuario toca una esquina o el interior de una imagen ya seleccionada con 1 dedo
        if (this.palmRejection) {
          const pt = this.toLogicalPoint(e.clientX, e.clientY, 0.5);
          const selImg = this.getSelectedImage();
          if (selImg) {
            const handle = this.hitTestImageHandle(selImg, pt);
            if (handle) {
              this.activePointerId = e.pointerId;
              this.beginImageTransform(selImg, handle, pt);
            }
          }
        }
      } else if (this.activeTouches.size === 2) {
        this.currentStroke = null;
        this.activePointerId = null;
        this.imageTransformState = null;
        this.touchDownPos = null;
        this.touchMoved = true;
        this.redrawActiveLayer();

        const pts = Array.from(this.activeTouches.values());
        this.lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        this.lastPinchMid = {
          x: (pts[0].x + pts[1].x) / 2,
          y: (pts[0].y + pts[1].y) / 2,
        };
      }
    });

    window.addEventListener('pointermove', (e: PointerEvent) => {
      if (e.pointerType !== 'touch' || !this.activeTouches.has(e.pointerId)) return;

      const prev = this.activeTouches.get(e.pointerId)!;
      this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

      // transformando imagen con 1 dedo
      if (
        this.activeTouches.size === 1 &&
        this.imageTransformState &&
        e.pointerId === this.activePointerId
      ) {
        this.touchMoved = true;
        this.updateImageTransform(this.toLogicalPoint(e.clientX, e.clientY, 0.5));
        return;
      }

      // 1 dedo desplazar la vista 
      if (this.activeTouches.size === 1 && this.palmRejection) {
        if (
          !this.touchMoved &&
          this.touchDownPos &&
          Math.hypot(e.clientX - this.touchDownPos.x, e.clientY - this.touchDownPos.y) > 6
        ) {
          this.touchMoved = true;
        }

        if (this.touchMoved) {
          this.panX += e.clientX - prev.x;
          this.panY += e.clientY - prev.y;
          this.applyViewportTransform();
        }
        return;
      }

      // 2 dedos es zoom + desplazamiento
      if (this.activeTouches.size === 2) {
        const pts = Array.from(this.activeTouches.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const mid = {
          x: (pts[0].x + pts[1].x) / 2,
          y: (pts[0].y + pts[1].y) / 2,
        };

        if (this.lastPinchDist > 0) {
          const scaleDelta = dist / this.lastPinchDist;
          const nextZoom = Math.max(0.5, Math.min(4.0, this.zoom * scaleDelta));
          const effectiveScale = nextZoom / this.zoom;

          const rect = this.viewport.getBoundingClientRect();
          const originX = mid.x - rect.left - rect.width / 2;
          const originY = mid.y - rect.top - rect.height / 2;

          this.panX =
            originX - (originX - this.panX) * effectiveScale + (mid.x - this.lastPinchMid.x);
          this.panY =
            originY - (originY - this.panY) * effectiveScale + (mid.y - this.lastPinchMid.y);
          this.zoom = nextZoom;
          this.applyViewportTransform();
        }

        this.lastPinchDist = dist;
        this.lastPinchMid = mid;
      }
    });

    const removeTouch = (e: PointerEvent) => {
      if (e.pointerType !== 'touch' || !this.activeTouches.has(e.pointerId)) return;

      if (this.imageTransformState && e.pointerId === this.activePointerId) {
        if (!this.didImageTransformMove) {
          this.getCurrentPage().undoStack.pop();
        }
        this.imageTransformState = null;
        this.activePointerId = null;
        this.notifyHistory();
      } else if (
        this.activeTouches.size === 1 &&
        this.palmRejection &&
        !this.touchMoved &&
        this.touchDownPos
      ) {
        const logicalPt = this.toLogicalPoint(e.clientX, e.clientY, 0.5);
        this.handleFingerTap(logicalPt);
      }

      this.activeTouches.delete(e.pointerId);

      if (this.activeTouches.size === 1) {
        this.touchDownPos = null;
        this.touchMoved = true;
      } else if (this.activeTouches.size === 0) {
        this.touchDownPos = null;
        this.touchMoved = false;
        this.lastPinchDist = 0;
      }
    };

    window.addEventListener('pointerup', removeTouch);
    window.addEventListener('pointercancel', removeTouch);

    this.viewport.addEventListener(
      'wheel',
      (e: WheelEvent) => {
        e.preventDefault();
        if (e.ctrlKey) {
          const factor = e.deltaY < 0 ? 1.08 : 0.92;
          this.zoom = Math.max(0.5, Math.min(4.0, this.zoom * factor));
        } else {
          this.panX -= e.deltaX;
          this.panY -= e.deltaY;
        }
        this.applyViewportTransform();
      },
      { passive: false }
    );
  }

  // dibujo, goma, lazo gotero
  private toLogicalPoint(clientX: number, clientY: number, pressure: number): StrokePoint {
    const rect = this.activeCanvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return { x: 0, y: 0, pressure: 0.5 };
    }
    const x = ((clientX - rect.left) / rect.width) * PAGE_WIDTH;
    const y = ((clientY - rect.top) / rect.height) * PAGE_HEIGHT;
    return {
      x: Math.max(0, Math.min(PAGE_WIDTH, x)),
      y: Math.max(0, Math.min(PAGE_HEIGHT, y)),
      pressure: pressure > 0 ? pressure : 0.5,
    };
  }

  private isAllowedPointer(e: PointerEvent): boolean {
    if (this.activeTouches.size >= 2) return false;
    if (!this.palmRejection) return true;
    return e.pointerType === 'pen' || e.pointerType === 'mouse';
  }

  private sampleColorAt(clientX: number, clientY: number): string {
    const rect = this.staticCanvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return '#111827';
    const normX = (clientX - rect.left) / rect.width;
    const normY = (clientY - rect.top) / rect.height;
    const px = Math.floor(normX * this.staticCanvas.width);
    const py = Math.floor(normY * this.staticCanvas.height);
    const safeX = Math.max(0, Math.min(this.staticCanvas.width - 1, px));
    const safeY = Math.max(0, Math.min(this.staticCanvas.height - 1, py));

    const pixel = this.staticCtx.getImageData(safeX, safeY, 1, 1).data;
    const toHex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase();
    return `#${toHex(pixel[0])}${toHex(pixel[1])}${toHex(pixel[2])}`;
  }

  private bindDrawingEvents(): void {
    this.activeCanvas.addEventListener('pointerdown', (e: PointerEvent) => {
      this.callbacks.onCanvasPointerDown?.();

      if (this.eyedropperCallback) {
        const pickedHex = this.sampleColorAt(e.clientX, e.clientY);
        const cb = this.eyedropperCallback;
        this.eyedropperCallback = null;
        this.activeCanvas.style.cursor = 'default';
        cb(pickedHex);
        return;
      }

      if (!this.isAllowedPointer(e) || this.activePointerId !== null) return;

      this.activePointerId = e.pointerId;
      this.activeCanvas.setPointerCapture(e.pointerId);
      const pt = this.toLogicalPoint(e.clientX, e.clientY, e.pressure);

      // si hay una imagen seleccionada comprueba si toca sus esquinas o su cuerpo
      const selImg = this.getSelectedImage();
      if (selImg) {
        const handle = this.hitTestImageHandle(selImg, pt);
        if (handle) {
          this.beginImageTransform(selImg, handle, pt);
          return;
        }
        this.clearImageSelection();
      }

      // en modo lazo también se permite seleccionar una imagen al tocarla
      if (this.currentTool === 'lasso') {
        const hitImg = this.findTopImageAt(pt);
        if (hitImg) {
          this.clearSelection();
          this.selectImage(hitImg.id);
          this.beginImageTransform(hitImg, 'move', pt);
          return;
        }

        if (
          this.selectionBounds &&
          pt.x >= this.selectionBounds.minX &&
          pt.x <= this.selectionBounds.maxX &&
          pt.y >= this.selectionBounds.minY &&
          pt.y <= this.selectionBounds.maxY
        ) {
          this.isDraggingSelection = true;
          this.dragLastLogical = { x: pt.x, y: pt.y };
          this.didDragMove = false;
          this.pushUndoSnapshot();
        } else {
          this.clearSelection();
          this.lassoPoints = [{ x: pt.x, y: pt.y }];
          this.redrawActiveLayer();
        }
        return;
      }

      if (this.selectedStrokeIds.size > 0) {
        this.clearSelection();
      }

      if (this.currentTool === 'eraser') {
        this.pushUndoSnapshot();
        this.eraseAt(pt);
        return;
      }

      this.currentStroke = {
        id: createId(),
        tool: this.currentTool,
        color: this.currentColor,
        size: this.currentTool === 'highlighter' ? this.highlighterSize : this.penSize,
        isStylus: e.pointerType === 'pen',
        points: [pt],
      };

      this.redrawActiveLayer();
    });

    this.activeCanvas.addEventListener('pointermove', (e: PointerEvent) => {
      if (e.pointerId !== this.activePointerId || this.activeTouches.size >= 2) return;

      const coalesced =
        typeof e.getCoalescedEvents === 'function' && e.getCoalescedEvents().length > 0
          ? e.getCoalescedEvents()
          : [e];

      if (this.imageTransformState) {
        const lastEv = coalesced[coalesced.length - 1];
        this.updateImageTransform(
          this.toLogicalPoint(lastEv.clientX, lastEv.clientY, lastEv.pressure)
        );
        return;
      }

      if (this.currentTool === 'lasso') {
        const lastEv = coalesced[coalesced.length - 1];
        const pt = this.toLogicalPoint(lastEv.clientX, lastEv.clientY, lastEv.pressure);

        if (this.isDraggingSelection && this.dragLastLogical && this.selectionBounds) {
          const dx = pt.x - this.dragLastLogical.x;
          const dy = pt.y - this.dragLastLogical.y;
          if (Math.abs(dx) > 0.1 || Math.abs(dy) > 0.1) {
            this.didDragMove = true;
            for (const stroke of this.getCurrentPage().strokes) {
              if (this.selectedStrokeIds.has(stroke.id)) {
                for (const p of stroke.points) {
                  p.x += dx;
                  p.y += dy;
                }
                stroke.bbox = computeStrokeBBox(stroke.points);
              }
            }
            this.selectionBounds.minX += dx;
            this.selectionBounds.maxX += dx;
            this.selectionBounds.minY += dy;
            this.selectionBounds.maxY += dy;
            this.dragLastLogical = { x: pt.x, y: pt.y };
            this.redrawStaticLayer();
            this.redrawActiveLayer();
          }
        } else {
          for (const ev of coalesced) {
            const p = this.toLogicalPoint(ev.clientX, ev.clientY, ev.pressure);
            this.lassoPoints.push({ x: p.x, y: p.y });
          }
          this.redrawActiveLayer();
        }
        return;
      }

      if (this.currentTool === 'eraser') {
        for (const ev of coalesced) {
          this.eraseAt(this.toLogicalPoint(ev.clientX, ev.clientY, ev.pressure));
        }
        return;
      }

      if (!this.currentStroke) return;

      for (const ev of coalesced) {
        this.currentStroke.points.push(
          this.toLogicalPoint(ev.clientX, ev.clientY, ev.pressure)
        );
      }

      this.redrawActiveLayer();
    });

    const finishPointer = (e: PointerEvent) => {
      if (e.pointerId !== this.activePointerId) return;
      this.activePointerId = null;

      if (this.imageTransformState) {
        if (!this.didImageTransformMove) {
          this.getCurrentPage().undoStack.pop();
        }
        this.imageTransformState = null;
        this.notifyHistory();
        return;
      }

      if (this.currentTool === 'lasso') {
        if (this.isDraggingSelection) {
          this.isDraggingSelection = false;
          this.dragLastLogical = null;
          if (!this.didDragMove) {
            this.getCurrentPage().undoStack.pop();
          }
          this.notifyHistory();
        } else if (this.lassoPoints.length > 4) {
          this.selectStrokesInsideLasso();
        }
        this.lassoPoints = [];
        this.redrawActiveLayer();
        return;
      }

      if (this.currentStroke && this.currentStroke.points.length > 0) {
        this.pushUndoSnapshot();
        this.currentStroke.bbox = computeStrokeBBox(this.currentStroke.points);
        this.getCurrentPage().strokes.push(this.currentStroke);
        this.currentStroke = null;
        this.clearCanvas(this.activeCtx);
        this.redrawStaticLayer();
        this.notifyAllState();
      }
    };

    this.activeCanvas.addEventListener('pointerup', finishPointer);
    this.activeCanvas.addEventListener('pointercancel', finishPointer);
  }

  // funcionalidad lazo
  private isPointInPolygon(px: number, py: number, poly: { x: number; y: number }[]): boolean {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].x,
        yi = poly[i].y;
      const xj = poly[j].x,
        yj = poly[j].y;
      const intersect =
        yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-7) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  private selectStrokesInsideLasso(): void {
    this.selectedStrokeIds.clear();
    const page = this.getCurrentPage();
    const lassoBBox = computeStrokeBBox(
      this.lassoPoints.map((p) => ({ x: p.x, y: p.y, pressure: 0.5 })),
      0
    );

    for (const stroke of page.strokes) {
      if (stroke.points.length === 0) continue;
      const sb = stroke.bbox || computeStrokeBBox(stroke.points);
      if (
        sb.maxX < lassoBBox.minX ||
        sb.minX > lassoBBox.maxX ||
        sb.maxY < lassoBBox.minY ||
        sb.minY > lassoBBox.maxY
      ) {
        continue;
      }

      let insideCount = 0;
      for (const pt of stroke.points) {
        if (this.isPointInPolygon(pt.x, pt.y, this.lassoPoints)) {
          insideCount++;
        }
      }
      if (insideCount / stroke.points.length >= 0.45) {
        this.selectedStrokeIds.add(stroke.id);
      }
    }

    this.recomputeSelectionBounds();
    this.callbacks.onSelectionChanged(this.selectedStrokeIds.size > 0);
  }

  private recomputeSelectionBounds(): void {
    if (this.selectedStrokeIds.size === 0) {
      this.selectionBounds = null;
      return;
    }
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const stroke of this.getCurrentPage().strokes) {
      if (!this.selectedStrokeIds.has(stroke.id)) continue;
      for (const p of stroke.points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
    }
    const pad = 16;
    this.selectionBounds = {
      minX: Math.max(0, minX - pad),
      minY: Math.max(0, minY - pad),
      maxX: Math.min(PAGE_WIDTH, maxX + pad),
      maxY: Math.min(PAGE_HEIGHT, maxY + pad),
    };
  }

  public clearSelection(): void {
    this.selectedStrokeIds.clear();
    this.selectionBounds = null;
    this.lassoPoints = [];
    this.redrawActiveLayer();
    this.callbacks.onSelectionChanged(false);
  }

  public deleteSelectedStrokes(): void {
    if (this.selectedStrokeIds.size === 0) return;
    this.pushUndoSnapshot();
    const page = this.getCurrentPage();
    page.strokes = page.strokes.filter((s) => !this.selectedStrokeIds.has(s.id));
    this.clearSelection();
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  // historial goma
  private eraseAt(pt: StrokePoint): void {
    const page = this.getCurrentPage();
    const prevCount = page.strokes.length;
    page.strokes = page.strokes.filter(
      (stroke) =>
        !stroke.points.some((p) => Math.hypot(p.x - pt.x, p.y - pt.y) < this.eraserSize)
    );
    if (page.strokes.length !== prevCount) {
      this.redrawStaticLayer();
      this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
    }
  }

  private capturePageSnapshot(page: PageData): PageSnapshot {
    return {
      strokes: page.strokes.map((s) => ({
        ...s,
        points: s.points.map((p) => ({ ...p })),
      })),
      images: page.images.map((im) => ({
        ...im,
        crop: { ...im.crop },
      })),
      pdfBackground: page.pdfBackground ? { ...page.pdfBackground } : undefined,
    };
  }

  private restorePageSnapshot(page: PageData, snap: PageSnapshot): void {
    page.strokes = snap.strokes;
    page.images = snap.images;
    page.pdfBackground = snap.pdfBackground;
  }

  private pushUndoSnapshot(): void {
    const page = this.getCurrentPage();
    page.undoStack.push(this.capturePageSnapshot(page));
    if (page.undoStack.length > 50) page.undoStack.shift();
    page.redoStack = [];
    this.notifyHistory();
  }

  public undo(): void {
    const page = this.getCurrentPage();
    if (page.undoStack.length === 0) return;
    page.redoStack.push(this.capturePageSnapshot(page));
    this.restorePageSnapshot(page, page.undoStack.pop()!);
    this.clearSelection();
    this.clearImageSelection();
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  public redo(): void {
    const page = this.getCurrentPage();
    if (page.redoStack.length === 0) return;
    page.undoStack.push(this.capturePageSnapshot(page));
    this.restorePageSnapshot(page, page.redoStack.pop()!);
    this.clearSelection();
    this.clearImageSelection();
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  // renderizado de capas
  private clearCanvas(ctx: CanvasRenderingContext2D): void {
    ctx.clearRect(0, 0, this.baseWidth, this.baseHeight);
  }

  private drawPageImages(
    ctx: CanvasRenderingContext2D,
    images: ImageObject[],
    scaleX: number,
    scaleY: number
  ): void {
    for (const img of images) {
      const asset = this.assetManager.getImageAsset(img.assetId);
      if (!asset) continue;

      const cx = (img.x + img.width / 2) * scaleX;
      const cy = (img.y + img.height / 2) * scaleY;
      const w = img.width * scaleX;
      const h = img.height * scaleY;

      const sx = img.crop.sx * asset.naturalWidth;
      const sy = img.crop.sy * asset.naturalHeight;
      const sw = img.crop.sw * asset.naturalWidth;
      const sh = img.crop.sh * asset.naturalHeight;

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(img.rotation);
      ctx.drawImage(asset.bitmap, sx, sy, sw, sh, -w / 2, -h / 2, w, h);
      ctx.restore();
    }
  }

  private drawSelectedImageOverlay(
    ctx: CanvasRenderingContext2D,
    img: ImageObject,
    scaleX: number,
    scaleY: number
  ): void {
    const cx = (img.x + img.width / 2) * scaleX;
    const cy = (img.y + img.height / 2) * scaleY;
    const w = img.width * scaleX;
    const h = img.height * scaleY;
    const accent = this.isCroppingImage ? '#f59e0b' : '#3b82f6';

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(img.rotation);

    ctx.strokeStyle = accent;
    ctx.lineWidth = 2 / this.zoom;
    if (this.isCroppingImage) {
      ctx.setLineDash([6 / this.zoom, 4 / this.zoom]);
    }
    ctx.strokeRect(-w / 2, -h / 2, w, h);
    ctx.setLineDash([]);

    // punto de rotacion (fuera de modo recorte)
    if (!this.isCroppingImage) {
      const stemH = 28 / this.zoom;
      ctx.beginPath();
      ctx.moveTo(0, -h / 2);
      ctx.lineTo(0, -h / 2 - stemH);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(0, -h / 2 - stemH, 6.5 / this.zoom, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.stroke();
    }

    // puntos esquina
    const r = 6.5 / this.zoom;
    const corners = [
      [-w / 2, -h / 2],
      [w / 2, -h / 2],
      [w / 2, h / 2],
      [-w / 2, h / 2],
    ];
    for (const [kx, ky] of corners) {
      ctx.beginPath();
      if (this.isCroppingImage) {
        ctx.rect(kx - r, ky - r, r * 2, r * 2);
      } else {
        ctx.arc(kx, ky, r, 0, Math.PI * 2);
      }
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.stroke();
    }

    ctx.restore();
  }

  private redrawActiveLayer(): void {
    this.clearCanvas(this.activeCtx);
    if (this.baseWidth === 0 || this.baseHeight === 0) return;

    const scaleX = this.baseWidth / PAGE_WIDTH;
    const scaleY = this.baseHeight / PAGE_HEIGHT;

    if (this.currentStroke) {
      renderStrokeToContext(this.activeCtx, this.currentStroke, scaleX, scaleY);
    }

    const selImg = this.getSelectedImage();
    if (selImg) {
      this.drawSelectedImageOverlay(this.activeCtx, selImg, scaleX, scaleY);
    }

    if (this.lassoPoints.length > 1) {
      this.activeCtx.save();
      this.activeCtx.strokeStyle = '#3b82f6';
      this.activeCtx.lineWidth = 2 / this.zoom;
      this.activeCtx.setLineDash([6 / this.zoom, 4 / this.zoom]);
      this.activeCtx.beginPath();
      this.activeCtx.moveTo(this.lassoPoints[0].x * scaleX, this.lassoPoints[0].y * scaleY);
      for (let i = 1; i < this.lassoPoints.length; i++) {
        this.activeCtx.lineTo(this.lassoPoints[i].x * scaleX, this.lassoPoints[i].y * scaleY);
      }
      this.activeCtx.stroke();
      this.activeCtx.restore();
    }

    if (this.selectionBounds) {
      const { minX, minY, maxX, maxY } = this.selectionBounds;
      this.activeCtx.save();
      this.activeCtx.strokeStyle = '#3b82f6';
      this.activeCtx.fillStyle = 'rgba(59, 130, 246, 0.08)';
      this.activeCtx.lineWidth = 2 / this.zoom;
      this.activeCtx.setLineDash([6 / this.zoom, 4 / this.zoom]);
      const bx = minX * scaleX;
      const by = minY * scaleY;
      const bw = (maxX - minX) * scaleX;
      const bh = (maxY - minY) * scaleY;
      this.activeCtx.fillRect(bx, by, bw, bh);
      this.activeCtx.strokeRect(bx, by, bw, bh);
      this.activeCtx.restore();
    }
  }

  public redrawStaticLayer(): void {
    if (this.baseWidth === 0 || this.baseHeight === 0) return;
    const page = this.getCurrentPage();

    // 1. fondo/plantilla
    renderPageBackground(
      this.staticCtx,
      this.baseWidth,
      this.baseHeight,
      page.backgroundColor,
      page.template
    );

    // 2. PDF protegido en fondo (si la página tiene uno)
    if (page.pdfBackground) {
      const bitmap = this.assetManager.requestPdfPageBitmap(
        page.pdfBackground.pdfId,
        page.pdfBackground.pageNumber,
        () => {
          if (this.getCurrentPage().id === page.id) {
            this.redrawStaticLayer();
          }
        }
      );
      if (bitmap) {
        this.staticCtx.drawImage(bitmap, 0, 0, this.baseWidth, this.baseHeight);
      }
    }


    const scaleX = this.baseWidth / PAGE_WIDTH;
    const scaleY = this.baseHeight / PAGE_HEIGHT;

    // 3. capa imagenes manipulables
    this.drawPageImages(this.staticCtx, page.images, scaleX, scaleY);

    // 4. capa superior, trazos vectoriales
    for (const stroke of page.strokes) {
      renderStrokeToContext(this.staticCtx, stroke, scaleX, scaleY);
    }
  }

  public renderPageThumbnail(pageIndex: number): string {
    const page = this.pages[pageIndex];
    const thumbW = 140;
    const thumbH = Math.round(thumbW * (PAGE_HEIGHT / PAGE_WIDTH));
    const off = document.createElement('canvas');
    off.width = thumbW;
    off.height = thumbH;
    const ctx = off.getContext('2d')!;

    renderPageBackground(ctx, thumbW, thumbH, page.backgroundColor, page.template);

      if (page.pdfBackground) {
      const bitmap = this.assetManager.getCachedActiveBitmap(
        page.pdfBackground.pdfId,
        page.pdfBackground.pageNumber
      );
      if (bitmap) {
        ctx.drawImage(bitmap, 0, 0, thumbW, thumbH);
      }
    }


    const sx = thumbW / PAGE_WIDTH;
    const sy = thumbH / PAGE_HEIGHT;
    this.drawPageImages(ctx, page.images, sx, sy);

    for (const stroke of page.strokes) {
      renderStrokeToContext(ctx, stroke, sx, sy);
    }
    return off.toDataURL('image/png');
  }

  private notifyHistory(): void {
    const page = this.getCurrentPage();
    this.callbacks.onHistoryChanged(page.undoStack.length > 0, page.redoStack.length > 0);
    this.callbacks.onStateDirty?.();
  }


  private notifyAllState(): void {
    this.notifyHistory();
    this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
  }
}
