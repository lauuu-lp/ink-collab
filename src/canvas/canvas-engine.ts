import {
  PAGE_HEIGHT,
  PAGE_WIDTH,
  type PageData,
  type PageTemplate,
  type Stroke,
  type StrokePoint,
  type ToolType,
} from '../models/stroke';
import { renderPageBackground } from './page-background';
import { renderStrokeToContext } from './stroke-renderer';

function createId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}

export interface EngineCallbacks {
  onPageChanged: (currentIndex: number, totalPages: number) => void;
  onHistoryChanged: (canUndo: boolean, canRedo: boolean) => void;
  onSelectionChanged: (hasSelection: boolean) => void;
  onZoomChanged: (zoom: number) => void;
  onCanvasPointerDown?: () => void;
}

interface SelectionBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export class CanvasEngine {
  private viewport: HTMLElement;
  private zoomStage: HTMLElement;
  private wrapper: HTMLElement;
  private staticCanvas: HTMLCanvasElement;
  private activeCanvas: HTMLCanvasElement;
  private staticCtx: CanvasRenderingContext2D;
  private activeCtx: CanvasRenderingContext2D;
  private callbacks: EngineCallbacks;

  private pages: PageData[] = [];
  private currentPageIndex = 0;

  // independizo dimensiones logicas del lienzo del zoom, arregla error de escribir y seleccionar en cualaquier lado
  private baseWidth = 0;
  private baseHeight = 0;
  private renderDpr = 1;
  private resolutionTimer: number | null = null;

  private currentStroke: Stroke | null = null;
  private activePointerId: number | null = null;

  // grosores por herramienta
  public currentTool: ToolType = 'pen';
  public currentColor = '#111827';
  public penSize = 4;
  public highlighterSize = 24;
  public eraserSize = 26;
  public palmRejection = true;

  // estado lazo
  private lassoPoints: { x: number; y: number }[] = [];
  private selectedStrokeIds = new Set<string>();
  private selectionBounds: SelectionBounds | null = null;
  private isDraggingSelection = false;
  private dragLastLogical: { x: number; y: number } | null = null;
  private didDragMove = false;

  // estado gotero
  private eyedropperCallback: ((hex: string) => void) | null = null;

  // estado zoom y mapeo (2 dedos)
  private activeTouches = new Map<number, { x: number; y: number }>();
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
    callbacks: EngineCallbacks
  ) {
    this.viewport = viewport;
    this.zoomStage = zoomStage;
    this.wrapper = wrapper;
    this.staticCanvas = staticCanvas;
    this.activeCanvas = activeCanvas;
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

  private createEmptyPage(template: PageTemplate, backgroundColor: string): PageData {
    return {
      id: createId(),
      template,
      backgroundColor,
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

  public addPage(): void {
    const current = this.getCurrentPage();
    const newPage = this.createEmptyPage(current.template, current.backgroundColor);
    this.pages.splice(this.currentPageIndex + 1, 0, newPage);
    this.goToPage(this.currentPageIndex + 1);
  }

  public goToPage(index: number): void {
    if (index < 0 || index >= this.pages.length) return;
    this.clearSelection();
    this.currentPageIndex = index;
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  public deletePage(index: number): void {
    if (this.pages.length <= 1) {
      const page = this.getCurrentPage();
      this.pushUndoSnapshot();
      page.strokes = [];
      this.clearSelection();
      this.redrawStaticLayer();
      this.notifyAllState();
      return;
    }
    this.pages.splice(index, 1);
    if (this.currentPageIndex >= this.pages.length) {
      this.currentPageIndex = this.pages.length - 1;
    }
    this.clearSelection();
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  public setPageStyle(template: PageTemplate, backgroundColor: string): void {
    const page = this.getCurrentPage();
    page.template = template;
    page.backgroundColor = backgroundColor;
    this.redrawStaticLayer();
    this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
  }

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

  // zoom y mapeo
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

  private touchDownPos: { x: number; y: number } | null = null;
  private touchMoved = false;

  private handleFingerTap(logicalPt: StrokePoint): void {
    // dejo reselvado para seleccionar imagenes con un toque
    void logicalPt;
  }

  private bindGestureEvents(): void {
    this.viewport.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;

      this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this.activeTouches.size === 1) {
        this.touchDownPos = { x: e.clientX, y: e.clientY };
        this.touchMoved = false;
      } else if (this.activeTouches.size === 2) {
        // cancelo trazo en curso al segundo dedo apoyado
        this.currentStroke = null;
        this.activePointerId = null;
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

      // cuando solo lapiz/mouse activo 1 dedo mueve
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

      // 2 dedos para zoom y desplazamiento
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

      // dejo el toque de un dedo para seleccionar imagenes
      if (this.activeTouches.size === 1 && this.palmRejection && !this.touchMoved && this.touchDownPos) {
        const logicalPt = this.toLogicalPoint(e.clientX, e.clientY, 0.5);
        this.handleFingerTap(logicalPt);
      }

      this.activeTouches.delete(e.pointerId);

      if (this.activeTouches.size === 1) {
        // arreglo tema de saltos con el zoom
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

  // tema dibujo, goma. gotero, lazo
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

      if (this.currentTool === 'lasso') {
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

  // funcionalidad del lazo
  private isPointInPolygon(px: number, py: number, poly: { x: number; y: number }[]): boolean {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].x, yi = poly[i].y;
      const xj = poly[j].x, yj = poly[j].y;
      const intersect =
        yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-7) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  private selectStrokesInsideLasso(): void {
    this.selectedStrokeIds.clear();
    const page = this.getCurrentPage();

    for (const stroke of page.strokes) {
      if (stroke.points.length === 0) continue;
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
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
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

  // historial gomaa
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

  private cloneStrokes(strokes: Stroke[]): Stroke[] {
    return strokes.map((s) => ({
      ...s,
      points: s.points.map((p) => ({ ...p })),
    }));
  }

  private pushUndoSnapshot(): void {
    const page = this.getCurrentPage();
    page.undoStack.push(this.cloneStrokes(page.strokes));
    if (page.undoStack.length > 50) page.undoStack.shift();
    page.redoStack = [];
    this.notifyHistory();
  }

  public undo(): void {
    const page = this.getCurrentPage();
    if (page.undoStack.length === 0) return;
    page.redoStack.push(this.cloneStrokes(page.strokes));
    page.strokes = page.undoStack.pop()!;
    this.clearSelection();
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  public redo(): void {
    const page = this.getCurrentPage();
    if (page.redoStack.length === 0) return;
    page.undoStack.push(this.cloneStrokes(page.strokes));
    page.strokes = page.redoStack.pop()!;
    this.clearSelection();
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  // el render de las capas (BASEWIDTH / BASEHEIGHT)
  private clearCanvas(ctx: CanvasRenderingContext2D): void {
    ctx.clearRect(0, 0, this.baseWidth, this.baseHeight);
  }

  private redrawActiveLayer(): void {
    this.clearCanvas(this.activeCtx);
    if (this.baseWidth === 0 || this.baseHeight === 0) return;

    const scaleX = this.baseWidth / PAGE_WIDTH;
    const scaleY = this.baseHeight / PAGE_HEIGHT;

    if (this.currentStroke) {
      renderStrokeToContext(this.activeCtx, this.currentStroke, scaleX, scaleY);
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

    renderPageBackground(
      this.staticCtx,
      this.baseWidth,
      this.baseHeight,
      page.backgroundColor,
      page.template
    );

    const scaleX = this.baseWidth / PAGE_WIDTH;
    const scaleY = this.baseHeight / PAGE_HEIGHT;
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
    const sx = thumbW / PAGE_WIDTH;
    const sy = thumbH / PAGE_HEIGHT;
    for (const stroke of page.strokes) {
      renderStrokeToContext(ctx, stroke, sx, sy);
    }
    return off.toDataURL('image/png');
  }

  private notifyHistory(): void {
    const page = this.getCurrentPage();
    this.callbacks.onHistoryChanged(page.undoStack.length > 0, page.redoStack.length > 0);
  }

  private notifyAllState(): void {
    this.notifyHistory();
    this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
  }
}
