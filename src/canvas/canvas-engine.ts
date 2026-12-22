import {
  PAGE_HEIGHT,
  PAGE_WIDTH,
  type BoundingBox,
  type EraserMode,
  type GeometricShape,
  type ImageObject,
  type PageData,
  type PageSnapshot,
  type PageTemplate,
  type PdfBackgroundRef,
  type SavedNotebookState,
  type SerializedPageData,
  type Stroke,
  type StrokePoint,
  type ToolType,
} from '../models/stroke';
import type {
  CollabEngineAdapter,
  CollabImagePatchPayload,
  CollabNotebookSnapshot,
  CollabOpKind,
  CollabPageAddPayload,
  CollabPageClearPayload,
  CollabPageDeletePayload,
  CollabPageMovePayload,
  CollabPagePdfPayload,
  CollabPageResetPayload,
  CollabPageStylePayload,
  CollabStrokePatchPayload,
  LiveStrokeEvent,
} from '../collab/types';
import type { AssetManager } from '../pdf/asset-manager';
import { renderPageBackground } from './page-background';
import {
  getShapeControlPoints,
  recognizeGeometricShape,
  snapLineEndpoint,
  type RecognizedShapeKind,
} from './shape-recognizer';
import { renderStrokeToContext } from './stroke-renderer';

function createId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}

function cloneShape(shape?: GeometricShape): GeometricShape | undefined {
  if (!shape) return undefined;
  if (shape.kind === 'line') return { ...shape };
  if (shape.kind === 'polygon') {
    return {
      kind: 'polygon',
      vertices: shape.vertices.map((v) => ({ x: v.x, y: v.y })),
    };
  }
  return { ...shape };
}

function cloneStroke(s: Stroke): Stroke {
  return {
    ...s,
    bbox: s.bbox ? { ...s.bbox } : undefined,
    shape: cloneShape(s.shape),
    points: s.points.map((p) => ({ ...p })),
  };
}

function cloneImage(im: ImageObject): ImageObject {
  return {
    ...im,
    crop: { ...im.crop },
  };
}

interface CollabHistoryEntry {
  strokeForward?: CollabStrokePatchPayload;
  strokeInverse?: CollabStrokePatchPayload;
  imageForward?: CollabImagePatchPayload;
  imageInverse?: CollabImagePatchPayload;
  pdfForward?: CollabPagePdfPayload;
  pdfInverse?: CollabPagePdfPayload;
}

function computeShapeBBox(shape: GeometricShape, padding: number): BoundingBox {
  if (shape.kind === 'line') {
    return {
      minX: Math.min(shape.x1, shape.x2) - padding,
      minY: Math.min(shape.y1, shape.y2) - padding,
      maxX: Math.max(shape.x1, shape.x2) + padding,
      maxY: Math.max(shape.y1, shape.y2) + padding,
    };
  }
  if (shape.kind === 'polygon') {
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const v of shape.vertices) {
      if (v.x < minX) minX = v.x;
      if (v.y < minY) minY = v.y;
      if (v.x > maxX) maxX = v.x;
      if (v.y > maxY) maxY = v.y;
    }
    return {
      minX: minX - padding,
      minY: minY - padding,
      maxX: maxX + padding,
      maxY: maxY + padding,
    };
  }
  const cos = Math.cos(shape.rotation);
  const sin = Math.sin(shape.rotation);
  const wx = Math.hypot(shape.rx * cos, shape.ry * sin);
  const hy = Math.hypot(shape.rx * sin, shape.ry * cos);
  return {
    minX: shape.cx - wx - padding,
    minY: shape.cy - hy - padding,
    maxX: shape.cx + wx + padding,
    maxY: shape.cy + hy + padding,
  };
}

function computeStrokeBBox(
  points: StrokePoint[],
  padding = 8,
  shape?: GeometricShape
): BoundingBox {
  if (shape) {
    return computeShapeBBox(shape, padding);
  }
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

function rotatePoint(
  px: number,
  py: number,
  cx: number,
  cy: number,
  angle: number
): { x: number; y: number } {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const dx = px - cx;
  const dy = py - cy;
  return {
    x: cx + dx * cos - dy * sin,
    y: cy + dx * sin + dy * cos,
  };
}

function distToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function isPointNearShape(
  shape: GeometricShape,
  pt: { x: number; y: number },
  tol: number
): boolean {
  if (shape.kind === 'line') {
    return distToSegment(pt.x, pt.y, shape.x1, shape.y1, shape.x2, shape.y2) <= tol;
  }
  if (shape.kind === 'polygon') {
    const verts = shape.vertices;
    for (let i = 0; i < verts.length; i++) {
      const a = verts[i];
      const b = verts[(i + 1) % verts.length];
      if (distToSegment(pt.x, pt.y, a.x, a.y, b.x, b.y) <= tol) return true;
    }
    return false;
  }

  const dx = pt.x - shape.cx;
  const dy = pt.y - shape.cy;
  const cos = Math.cos(-shape.rotation);
  const sin = Math.sin(-shape.rotation);
  const lx = dx * cos - dy * sin;
  const ly = dx * sin + dy * cos;

  const outerRx = shape.rx + tol;
  const outerRy = shape.ry + tol;
  const outerNorm = (lx * lx) / (outerRx * outerRx) + (ly * ly) / (outerRy * outerRy);
  if (outerNorm > 1) return false;

  const innerRx = shape.rx - tol;
  const innerRy = shape.ry - tol;
  if (innerRx <= 0 || innerRy <= 0) return true;

  const innerNorm = (lx * lx) / (innerRx * innerRx) + (ly * ly) / (innerRy * innerRy);
  return innerNorm >= 1;
}

function sampleShapeToPoints(shape: GeometricShape): StrokePoint[] {
  const step = 4;
  const pts: StrokePoint[] = [];

  const pushSegment = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    includeFirst: boolean
  ) => {
    const dist = Math.hypot(x2 - x1, y2 - y1);
    const steps = Math.max(1, Math.ceil(dist / step));
    const startIdx = includeFirst ? 0 : 1;
    for (let i = startIdx; i <= steps; i++) {
      const t = i / steps;
      pts.push({
        x: x1 + (x2 - x1) * t,
        y: y1 + (y2 - y1) * t,
        pressure: 0.5,
      });
    }
  };

  if (shape.kind === 'line') {
    pushSegment(shape.x1, shape.y1, shape.x2, shape.y2, true);
    return pts;
  }

  if (shape.kind === 'polygon') {
    const verts = shape.vertices;
    for (let i = 0; i < verts.length; i++) {
      const a = verts[i];
      const b = verts[(i + 1) % verts.length];
      pushSegment(a.x, a.y, b.x, b.y, i === 0);
    }
    return pts;
  }

  const approxPerim =
    Math.PI *
    (3 * (shape.rx + shape.ry) -
      Math.sqrt((3 * shape.rx + shape.ry) * (shape.rx + 3 * shape.ry)));
  const count = Math.max(24, Math.ceil(approxPerim / step));
  const cosR = Math.cos(shape.rotation);
  const sinR = Math.sin(shape.rotation);

  for (let i = 0; i <= count; i++) {
    const theta = (i / count) * Math.PI * 2;
    const lx = shape.rx * Math.cos(theta);
    const ly = shape.ry * Math.sin(theta);
    pts.push({
      x: shape.cx + lx * cosR - ly * sinR,
      y: shape.cy + lx * sinR + ly * cosR,
      pressure: 0.5,
    });
  }
  return pts;
}

function lerpStrokePoint(a: StrokePoint, b: StrokePoint, t: number): StrokePoint {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    pressure: a.pressure + (b.pressure - a.pressure) * t,
  };
}

function findCircleBoundaryT(
  a: StrokePoint,
  b: StrokePoint,
  center: { x: number; y: number },
  radius: number,
  tStart: number,
  tEnd: number
): number {
  let lo = tStart;
  let hi = tEnd;
  const loOutside =
    Math.hypot(a.x + (b.x - a.x) * lo - center.x, a.y + (b.y - a.y) * lo - center.y) > radius;

  for (let iter = 0; iter < 8; iter++) {
    const mid = (lo + hi) * 0.5;
    const d = Math.hypot(
      a.x + (b.x - a.x) * mid - center.x,
      a.y + (b.y - a.y) * mid - center.y
    );
    const midOutside = d > radius;
    if (midOutside === loOutside) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return (lo + hi) * 0.5;
}

function splitPointsByEraserCircle(
  points: StrokePoint[],
  center: { x: number; y: number },
  radius: number
): StrokePoint[][] {
  if (points.length === 0) return [];
  if (points.length === 1) {
    const d = Math.hypot(points[0].x - center.x, points[0].y - center.y);
    return d > radius ? [[{ ...points[0] }]] : [];
  }

  const runs: StrokePoint[][] = [];
  let currentRun: StrokePoint[] = [];

  const firstOutside = Math.hypot(points[0].x - center.x, points[0].y - center.y) > radius;
  if (firstOutside) {
    currentRun.push({ ...points[0] });
  }

  for (let i = 0; i < points.length - 1; i++) {
    const p1 = points[i];
    const p2 = points[i + 1];
    const d1 = Math.hypot(p1.x - center.x, p1.y - center.y);
    const d2 = Math.hypot(p2.x - center.x, p2.y - center.y);
    const out1 = d1 > radius;
    const out2 = d2 > radius;

    if (out1 && out2) {
      const segDist = distToSegment(center.x, center.y, p1.x, p1.y, p2.x, p2.y);
      if (segDist <= radius) {
        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        const lenSq = dx * dx + dy * dy;
        const tMid =
          lenSq > 0
            ? Math.max(0, Math.min(1, ((center.x - p1.x) * dx + (center.y - p1.y) * dy) / lenSq))
            : 0.5;
        const tEnter = findCircleBoundaryT(p1, p2, center, radius, 0, tMid);
        const tExit = findCircleBoundaryT(p1, p2, center, radius, tMid, 1);

        currentRun.push(lerpStrokePoint(p1, p2, tEnter));
        if (currentRun.length >= 2) runs.push(currentRun);

        currentRun = [lerpStrokePoint(p1, p2, tExit), { ...p2 }];
      } else {
        currentRun.push({ ...p2 });
      }
    } else if (out1 && !out2) {
      const tEnter = findCircleBoundaryT(p1, p2, center, radius, 0, 1);
      currentRun.push(lerpStrokePoint(p1, p2, tEnter));
      if (currentRun.length >= 2) runs.push(currentRun);
      currentRun = [];
    } else if (!out1 && out2) {
      const tExit = findCircleBoundaryT(p1, p2, center, radius, 0, 1);
      currentRun = [lerpStrokePoint(p1, p2, tExit), { ...p2 }];
    }
  }

  if (currentRun.length >= 2) {
    runs.push(currentRun);
  }

  return runs;
}

export interface SelectionSummary {
  hasSelection: boolean;
  strokeCount: number;
  imageCount: number;
  isSingleImage: boolean;
  isCropping: boolean;
  lockAspectRatio: boolean;
  canGroup: boolean;
  canUngroup: boolean;
  sampleStrokeColor: string;
  sampleStrokeSize: number;
}

export interface EngineCallbacks {
  onPageChanged: (currentIndex: number, totalPages: number) => void;
  onHistoryChanged: (canUndo: boolean, canRedo: boolean) => void;
  onSelectionStateChanged: (state: SelectionSummary) => void;
  onClipboardChanged: (hasInternalClipboard: boolean) => void;
  onLongPressContextMenu: (
    clientX: number,
    clientY: number,
    logicalPt: { x: number; y: number }
  ) => void;
  onShapeSnapped?: (shapeLabel: string) => void;
  onZoomChanged: (zoom: number) => void;
  onCanvasPointerDown?: () => void;
  onStateDirty?: () => void;
}

interface SelectionBox {
  cx: number;
  cy: number;
  width: number;
  height: number;
  rotation: number;
}

type HandleType = 'move' | 'rotate' | 'tl' | 'tr' | 'br' | 'bl';

interface TransformSession {
  handle: HandleType;
  startPointer: { x: number; y: number };
  initialBox: SelectionBox;
  fixedWorldCorner: { x: number; y: number };
  initialStrokes: Map<
    string,
    { points: StrokePoint[]; size: number; shape?: GeometricShape }
  >;
  initialImages: Map<string, ImageObject>;
}

interface ClipboardPayload {
  strokes: Stroke[];
  images: ImageObject[];
  bounds: BoundingBox;
  pasteCount: number;
}

interface SnappedShapeSession {
  kind: RecognizedShapeKind;
  label: string;
  preSnapPoints: StrokePoint[];
  preSnapIsStylus: boolean;
  baseShape: GeometricShape;
  anchorOrigin: { x: number; y: number };
  anchorCenter: { x: number; y: number };
  initialRadius: number;
}

const HOLD_SNAP_DELAY_MS = 400;
const HOLD_SNAP_MOVE_TOLERANCE = 7;
const VIEWPORT_OVERSCAN_PX = 320;
const MAX_CANVAS_DIM = 4096;
const MAX_CANVAS_AREA = 14_500_000;
const TWO_FINGER_TAP_MAX_MS = 280;
const TWO_FINGER_TAP_MAX_MOVE = 16;
const TWO_FINGER_DOUBLE_TAP_WINDOW_MS = 360;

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
  private visX = 0;
  private visY = 0;
  private visW = 0;
  private visH = 0;
  private renderDpr = 1;
  private lastBakePanX = 0;
  private lastBakePanY = 0;
  private lastBakeZoom = 1;
  private lastOverscanBakeTime = 0;
  private resolutionTimer: number | null = null;
  private viewportRafId: number | null = null;

  private currentStroke: Stroke | null = null;
  private activePointerId: number | null = null;

  public currentTool: ToolType = 'pen';
  public currentColor = '#111827';
  public penSize = 4;
  public highlighterSize = 24;
  public eraserSize = 26;
  public eraserMode: EraserMode = 'stroke';
  public palmRejection = true;
  public autoShapes = true;

  private eraserCursorPt: { x: number; y: number } | null = null;
  private didEraseInGesture = false;

  private holdSnapTimer: number | null = null;
  private holdAnchorPoint: { x: number; y: number } | null = null;
  private snappedShapeSession: SnappedShapeSession | null = null;

  private lassoPoints: { x: number; y: number }[] = [];
  private selectedStrokeIds = new Set<string>();
  private selectionBox: SelectionBox | null = null;
  private transformSession: TransformSession | null = null;
  private transformRafId: number | null = null;
  private pendingTransformPt: { x: number; y: number } | null = null;
  private didTransformMove = false;
  private batchFormatSnapTaken = false;

  private selectedImageIds = new Set<string>();
  private isCroppingImage = false;
  public lockImageAspectRatio = false;

  private clipboard: ClipboardPayload | null = null;
  private eyedropperCallback: ((hex: string) => void) | null = null;
  private readOnly = false;
  private collabAdapter: CollabEngineAdapter | null = null;
  private collabHistory = new Map<
    string,
    { undo: CollabHistoryEntry[]; redo: CollabHistoryEntry[] }
  >();
  private remoteLiveStrokes = new Map<string, { pageId: string; stroke: Stroke }>();
  private gestureRemovedStrokes = new Map<string, Stroke>();
  private gestureAddedStrokes = new Map<string, Stroke>();
  private collabTransformBeforeStrokes: Stroke[] = [];
  private collabTransformBeforeImages: ImageObject[] = [];
  private activeFormatUndoEntry: CollabHistoryEntry | null = null;
  private activeFormatPageId: string | null = null;
  private activeFormatBeforeStrokes: Stroke[] = [];

  private activeTouches = new Map<number, { x: number; y: number }>();
  private touchDownPos: { x: number; y: number } | null = null;
  private touchMoved = false;
  private longPressTimer: number | null = null;
  private longPressTriggered = false;
  private twoFingerTapCandidate = false;
  private twoFingerDownTime = 0;
  private twoFingerStartPositions = new Map<number, { x: number; y: number }>();
  private lastTwoFingerTapTime = 0;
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

  public hasInternalClipboard(): boolean {
    return this.clipboard !== null;
  }

  public hasAnyContent(): boolean {
    if (this.pages.length > 1) return true;
    const p = this.pages[0];
    if (!p) return false;
    return p.strokes.length > 0 || p.images.length > 0 || Boolean(p.pdfBackground);
  }

  public setCollabAdapter(adapter: CollabEngineAdapter | null): void {
    this.collabAdapter = adapter;
    this.collabHistory.clear();
    this.gestureRemovedStrokes.clear();
    this.gestureAddedStrokes.clear();
    this.collabTransformBeforeStrokes = [];
    this.collabTransformBeforeImages = [];
    this.activeFormatUndoEntry = null;
    this.activeFormatPageId = null;
    this.activeFormatBeforeStrokes = [];
    if (!adapter) {
      this.remoteLiveStrokes.clear();
      this.redrawActiveLayer();
    }
    this.notifyHistory();
  }

  public setReadOnly(readOnly: boolean): void {
    this.readOnly = readOnly;
    if (readOnly) {
      this.cancelHoldSnapTimer();
      this.cancelPendingTransformFrame();
      this.snappedShapeSession = null;
      this.holdAnchorPoint = null;
      this.currentStroke = null;
      this.eraserCursorPt = null;
      this.activePointerId = null;
      this.transformSession = null;
      this.collabTransformBeforeStrokes = [];
      this.collabTransformBeforeImages = [];
      this.clearSelection();
      this.redrawStaticLayer();
      this.redrawActiveLayer();
    }
    this.notifyHistory();
  }

  public isReadOnly(): boolean {
    return this.readOnly;
  }

  public refreshAssets(): void {
    this.redrawStaticLayer();
    this.redrawActiveLayer();
    this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
  }

  private serializePageForCollab(page: PageData): SerializedPageData {
    return {
      id: page.id,
      template: page.template,
      backgroundColor: page.backgroundColor,
      pdfBackground: page.pdfBackground ? { ...page.pdfBackground } : undefined,
      images: page.images.map(cloneImage),
      strokes: page.strokes.map(cloneStroke),
    };
  }

  public exportCollabSnapshot(): CollabNotebookSnapshot {
    return {
      pages: this.pages.map((p) => this.serializePageForCollab(p)),
      currentPageIndex: this.currentPageIndex,
    };
  }

  public applyCollabSnapshot(snapshot: CollabNotebookSnapshot): void {
    if (!snapshot.pages || snapshot.pages.length === 0) return;
    this.pages = this.deserializePages(snapshot.pages, false);
    this.currentPageIndex = Math.max(
      0,
      Math.min(snapshot.currentPageIndex ?? 0, this.pages.length - 1)
    );
    this.collabHistory.clear();
    this.remoteLiveStrokes.clear();
    this.clearSelection();
    this.redrawStaticLayer();
    this.redrawActiveLayer();
    this.notifyAllState();
  }

  public clearRemoteLiveStrokes(): void {
    if (this.remoteLiveStrokes.size === 0) return;
    this.remoteLiveStrokes.clear();
    this.redrawActiveLayer();
  }

  public applyRemoteLiveStroke(event: LiveStrokeEvent): void {
    if (event.phase === 'start') {
      this.remoteLiveStrokes.set(event.stroke.id, {
        pageId: event.pageId,
        stroke: cloneStroke(event.stroke),
      });
    } else if (event.phase === 'points') {
      const entry = this.remoteLiveStrokes.get(event.strokeId);
      if (entry && entry.pageId === event.pageId) {
        entry.stroke.points.push(...event.points.map((p) => ({ ...p })));
      }
    } else if (event.phase === 'shape') {
      const entry = this.remoteLiveStrokes.get(event.strokeId);
      if (entry && entry.pageId === event.pageId) {
        entry.stroke.shape = cloneShape(event.shape);
        entry.stroke.points = event.points.map((p) => ({ ...p }));
        entry.stroke.isStylus = event.isStylus;
      }
    } else if (event.phase === 'end') {
      this.remoteLiveStrokes.delete(event.strokeId);
    }

    if (event.pageId === this.getCurrentPage().id) {
      this.redrawActiveLayer();
    }
  }

  public applyRemoteOp(kind: CollabOpKind, payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;

    switch (kind) {
      case 'stroke:patch':
        this.applyStrokePatchLocal(payload as CollabStrokePatchPayload);
        return;

      case 'image:patch':
        this.applyImagePatchLocal(payload as CollabImagePatchPayload);
        return;

      case 'page:pdf':
        this.applyPagePdfLocal(payload as CollabPagePdfPayload);
        return;

      case 'stroke:add': {
        const p = payload as { pageId?: string; stroke?: Stroke };
        if (p.pageId && p.stroke) {
          this.applyStrokePatchLocal({
            pageId: p.pageId,
            upsert: [p.stroke],
            removeIds: [],
          });
        }
        return;
      }

      case 'stroke:delete': {
        const p = payload as { pageId?: string; strokeIds?: string[] };
        if (p.pageId && Array.isArray(p.strokeIds)) {
          this.applyStrokePatchLocal({
            pageId: p.pageId,
            upsert: [],
            removeIds: p.strokeIds,
          });
        }
        return;
      }

      case 'stroke:update': {
        const p = payload as { pageId?: string; strokes?: Stroke[] };
        if (p.pageId && Array.isArray(p.strokes)) {
          this.applyStrokePatchLocal({
            pageId: p.pageId,
            upsert: p.strokes,
            removeIds: [],
          });
        }
        return;
      }

      case 'page:add': {
        const data = payload as CollabPageAddPayload;
        if (!data.page || this.pages.some((pg) => pg.id === data.page.id)) return;
        const activeId = this.getCurrentPage().id;
        const newPage = this.deserializePages([data.page], false)[0];
        const idx = Math.max(0, Math.min(this.pages.length, data.insertIndex));
        this.pages.splice(idx, 0, newPage);
        this.currentPageIndex = Math.max(
          0,
          this.pages.findIndex((pg) => pg.id === activeId)
        );
        this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
        this.callbacks.onStateDirty?.();
        return;
      }

      case 'page:delete': {
        const data = payload as CollabPageDeletePayload;
        const idx = this.pages.findIndex((pg) => pg.id === data.pageId);
        if (idx === -1) return;
        const activeId = this.getCurrentPage().id;
        this.collabHistory.delete(data.pageId);
        if (this.pages.length <= 1) {
          this.pages[0].strokes = [];
          this.pages[0].images = [];
          this.pages[0].pdfBackground = undefined;
          this.clearSelection();
          this.redrawStaticLayer();
          this.redrawActiveLayer();
        } else {
          this.pages.splice(idx, 1);
          if (data.pageId === activeId) {
            this.currentPageIndex = Math.min(idx, this.pages.length - 1);
            this.clearSelection();
            this.redrawStaticLayer();
            this.redrawActiveLayer();
          } else {
            this.currentPageIndex = Math.max(
              0,
              this.pages.findIndex((pg) => pg.id === activeId)
            );
          }
        }
        this.notifyAllState();
        return;
      }

      case 'page:move': {
        const data = payload as CollabPageMovePayload;
        const fromIdx = this.pages.findIndex((pg) => pg.id === data.pageId);
        if (fromIdx === -1) return;
        const toIdx = Math.max(0, Math.min(this.pages.length - 1, data.toIndex));
        if (fromIdx === toIdx) return;
        const activeId = this.getCurrentPage().id;
        const [moved] = this.pages.splice(fromIdx, 1);
        this.pages.splice(toIdx, 0, moved);
        this.currentPageIndex = Math.max(
          0,
          this.pages.findIndex((pg) => pg.id === activeId)
        );
        this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
        this.callbacks.onStateDirty?.();
        return;
      }

      case 'page:style': {
        const data = payload as CollabPageStylePayload;
        const page = this.pages.find((pg) => pg.id === data.pageId);
        if (!page) return;
        page.template = data.template;
        page.backgroundColor = data.backgroundColor;
        if (page.id === this.getCurrentPage().id) {
          this.redrawStaticLayer();
        }
        this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
        this.callbacks.onStateDirty?.();
        return;
      }

      case 'page:clear': {
        const data = payload as CollabPageClearPayload;
        const page = this.pages.find((pg) => pg.id === data.pageId);
        if (!page) return;
        page.strokes = [];
        page.images = [];
        page.pdfBackground = undefined;
        this.collabHistory.delete(data.pageId);
        if (page.id === this.getCurrentPage().id) {
          this.clearSelection();
          this.redrawStaticLayer();
          this.redrawActiveLayer();
        }
        this.notifyAllState();
        return;
      }

      case 'page:reset': {
        const data = payload as CollabPageResetPayload;
        if (!data.page) return;
        this.pages = [this.deserializePages([data.page], false)[0]];
        this.currentPageIndex = 0;
        this.collabHistory.clear();
        this.remoteLiveStrokes.clear();
        this.clearSelection();
        this.redrawStaticLayer();
        this.redrawActiveLayer();
        this.notifyAllState();
        return;
      }
    }
  }

  private getPageCollabHistory(pageId: string): {
    undo: CollabHistoryEntry[];
    redo: CollabHistoryEntry[];
  } {
    let hist = this.collabHistory.get(pageId);
    if (!hist) {
      hist = { undo: [], redo: [] };
      this.collabHistory.set(pageId, hist);
    }
    return hist;
  }

  private pushCollabUndo(pageId: string, entry: CollabHistoryEntry): void {
    const hist = this.getPageCollabHistory(pageId);
    hist.undo.push(entry);
    if (hist.undo.length > 80) hist.undo.shift();
    hist.redo = [];
    this.notifyHistory();
  }

  private emitCollabOp(
    kind: CollabOpKind,
    pageIndex: number,
    payload: unknown
  ): void {
    this.collabAdapter?.onLocalOp(kind, pageIndex, payload);
  }

  private emitCollabImagePatch(
    pageIndex: number,
    patch: CollabImagePatchPayload
  ): void {
    if (this.collabAdapter?.onLocalImagePatch) {
      this.collabAdapter.onLocalImagePatch(pageIndex, patch);
    } else {
      this.emitCollabOp('image:patch', pageIndex, patch);
    }
  }

  private cloneSelectedStrokes(page: PageData): Stroke[] {
    return page.strokes
      .filter((s) => this.selectedStrokeIds.has(s.id))
      .map(cloneStroke);
  }

  private cloneSelectedImages(page: PageData): ImageObject[] {
    return page.images
      .filter((im) => this.selectedImageIds.has(im.id))
      .map(cloneImage);
  }

  private applyImagePatchLocal(patch: CollabImagePatchPayload): void {
    const page = this.pages.find((p) => p.id === patch.pageId);
    if (!page) return;

    const removeSet = new Set(patch.removeIds ?? []);
    if (removeSet.size > 0) {
      page.images = page.images.filter((im) => !removeSet.has(im.id));
    }

    for (const rawImg of patch.upsert ?? []) {
      const cloned: ImageObject = {
        ...rawImg,
        crop: rawImg.crop
          ? { ...rawImg.crop }
          : { sx: 0, sy: 0, sw: 1, sh: 1 },
      };
      const existingIdx = page.images.findIndex((im) => im.id === cloned.id);
      if (existingIdx >= 0) {
        page.images[existingIdx] = cloned;
      } else {
        page.images.push(cloned);
      }
    }

    if (page.id === this.getCurrentPage().id) {
      let selectionAffected = false;
      for (const rid of removeSet) {
        if (this.selectedImageIds.delete(rid)) {
          selectionAffected = true;
        }
      }
      if (
        !selectionAffected &&
        (patch.upsert ?? []).some((im) => this.selectedImageIds.has(im.id))
      ) {
        selectionAffected = true;
      }
      if (selectionAffected) {
        if (this.selectedStrokeIds.size === 0 && this.selectedImageIds.size === 0) {
          this.selectionBox = null;
          this.isCroppingImage = false;
        } else {
          this.recomputeSelectionBox();
        }
        this.notifySelectionState();
      }
      this.redrawStaticLayer();
      this.redrawActiveLayer();
    }

    this.callbacks.onStateDirty?.();
  }

  private applyPagePdfLocal(payload: CollabPagePdfPayload): void {
    const page = this.pages.find((p) => p.id === payload.pageId);
    if (!page) return;
    page.pdfBackground = payload.pdfBackground
      ? { ...payload.pdfBackground }
      : undefined;
    if (page.id === this.getCurrentPage().id) {
      this.redrawStaticLayer();
    }
    this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
    this.callbacks.onStateDirty?.();
  }

  private applyCollabHistoryStep(
    entry: CollabHistoryEntry,
    direction: 'undo' | 'redo'
  ): void {
    const strokePatch =
      direction === 'undo' ? entry.strokeInverse : entry.strokeForward;
    const imagePatch =
      direction === 'undo' ? entry.imageInverse : entry.imageForward;
    const pdfPatch =
      direction === 'undo' ? entry.pdfInverse : entry.pdfForward;

    if (strokePatch) {
      this.applyStrokePatchLocal(strokePatch);
      this.emitCollabOp('stroke:patch', this.currentPageIndex, strokePatch);
    }
    if (imagePatch) {
      this.applyImagePatchLocal(imagePatch);
      this.emitCollabImagePatch(this.currentPageIndex, imagePatch);
    }
    if (pdfPatch) {
      this.applyPagePdfLocal(pdfPatch);
      this.emitCollabOp('page:pdf', this.currentPageIndex, pdfPatch);
    }
  }

  private recordErasedStroke(stroke: Stroke): void {
    if (this.gestureAddedStrokes.has(stroke.id)) {
      this.gestureAddedStrokes.delete(stroke.id);
    } else if (!this.gestureRemovedStrokes.has(stroke.id)) {
      this.gestureRemovedStrokes.set(stroke.id, cloneStroke(stroke));
    }
  }

  private applyStrokePatchLocal(patch: CollabStrokePatchPayload): void {
    const page = this.pages.find((p) => p.id === patch.pageId);
    if (!page) return;

    const removeSet = new Set(patch.removeIds ?? []);
    if (removeSet.size > 0) {
      page.strokes = page.strokes.filter((s) => !removeSet.has(s.id));
      for (const rid of removeSet) {
        this.remoteLiveStrokes.delete(rid);
      }
    }

    for (const rawStroke of patch.upsert ?? []) {
      const cloned = cloneStroke(rawStroke);
      if (!cloned.bbox) {
        cloned.bbox = computeStrokeBBox(
          cloned.points,
          Math.max(8, cloned.size / 2),
          cloned.shape
        );
      }
      this.remoteLiveStrokes.delete(cloned.id);
      const existingIdx = page.strokes.findIndex((s) => s.id === cloned.id);
      if (existingIdx >= 0) {
        page.strokes[existingIdx] = cloned;
      } else {
        page.strokes.push(cloned);
      }
    }

    if (page.id === this.getCurrentPage().id) {
      let selectionAffected = false;
      for (const rid of removeSet) {
        if (this.selectedStrokeIds.delete(rid)) {
          selectionAffected = true;
        }
      }
      if (selectionAffected) {
        if (this.selectedStrokeIds.size === 0 && this.selectedImageIds.size === 0) {
          this.selectionBox = null;
          this.isCroppingImage = false;
        } else {
          this.recomputeSelectionBox();
        }
        this.notifySelectionState();
      }
      this.redrawStaticLayer();
      this.redrawActiveLayer();
    }

    this.callbacks.onStateDirty?.();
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
          shape: cloneShape(s.shape),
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
        eraserMode: this.eraserMode,
        palmRejection: this.palmRejection,
        lockImageAspectRatio: this.lockImageAspectRatio,
      },
      updatedAt: Date.now(),
    };
  }

  private deserializePages(savedPages: SavedNotebookState['pages'], regenIds = false): PageData[] {
    return savedPages.map((p) => {
      const groupRemap = new Map<string, string>();
      const mapGroup = (oldGid?: string): string | undefined => {
        if (!oldGid) return undefined;
        if (!regenIds) return oldGid;
        if (!groupRemap.has(oldGid)) groupRemap.set(oldGid, createId());
        return groupRemap.get(oldGid);
      };

      return {
        id: regenIds ? createId() : p.id || createId(),
        template: p.template || 'blank',
        backgroundColor: p.backgroundColor || '#FFFFFF',
        pdfBackground: p.pdfBackground ? { ...p.pdfBackground } : undefined,
        images: (p.images || []).map((im) => ({
          ...im,
          id: regenIds ? createId() : im.id,
          groupId: mapGroup(im.groupId),
          crop: im.crop ? { ...im.crop } : { sx: 0, sy: 0, sw: 1, sh: 1 },
        })),
        strokes: (p.strokes || []).map((s) => {
          const shape = cloneShape(s.shape);
          const points =
            s.points && s.points.length > 0
              ? s.points.map((pt) => ({ ...pt }))
              : shape
                ? getShapeControlPoints(shape)
                : [];
          return {
            ...s,
            id: regenIds ? createId() : s.id,
            groupId: mapGroup(s.groupId),
            shape,
            points,
            bbox: s.bbox
              ? { ...s.bbox }
              : computeStrokeBBox(points, Math.max(8, (s.size || 4) / 2), shape),
          };
        }),
        undoStack: [],
        redoStack: [],
      };
    });
  }

  public importNotebookState(saved: SavedNotebookState): void {
    if (this.readOnly) return;
    if (!saved.pages || saved.pages.length === 0) return;

    this.pages = this.deserializePages(saved.pages, false);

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
      this.eraserMode = saved.toolState.eraserMode ?? 'stroke';
      this.palmRejection = saved.toolState.palmRejection ?? true;
      this.lockImageAspectRatio = saved.toolState.lockImageAspectRatio ?? false;
    }

    this.clearSelection();
    this.redrawStaticLayer();
    this.redrawActiveLayer();
    this.notifyAllState();
  }

  public appendNotebookState(saved: SavedNotebookState): void {
    if (this.readOnly) return;
    if (!saved.pages || saved.pages.length === 0) return;
    const appendedPages = this.deserializePages(saved.pages, true);
    const firstNewIdx = this.pages.length;
    this.pages.push(...appendedPages);
    this.goToPage(firstNewIdx);
  }

  public addPage(pdfBackground?: PdfBackgroundRef): void {
    if (this.readOnly) return;
    const current = this.getCurrentPage();
    const newPage = this.createEmptyPage(
      pdfBackground ? 'blank' : current.template,
      pdfBackground ? '#FFFFFF' : current.backgroundColor,
      pdfBackground
    );
    const insertIndex = this.currentPageIndex + 1;
    this.pages.splice(insertIndex, 0, newPage);
    this.emitCollabOp('page:add', insertIndex, {
      page: this.serializePageForCollab(newPage),
      insertIndex,
    });
    this.goToPage(insertIndex);
  }

  public duplicatePage(index: number): void {
    if (this.readOnly) return;
    if (index < 0 || index >= this.pages.length) return;
    const source = this.pages[index];
    const cloned = this.deserializePages(
      [
        {
          id: source.id,
          template: source.template,
          backgroundColor: source.backgroundColor,
          pdfBackground: source.pdfBackground,
          images: source.images,
          strokes: source.strokes,
        },
      ],
      true
    )[0];

    this.pages.splice(index + 1, 0, cloned);
    this.emitCollabOp('page:add', index + 1, {
      page: this.serializePageForCollab(cloned),
      insertIndex: index + 1,
    });
    this.goToPage(index + 1);
  }

  public movePage(fromIndex: number, toIndex: number): void {
    if (this.readOnly) return;
    if (
      fromIndex < 0 ||
      fromIndex >= this.pages.length ||
      toIndex < 0 ||
      toIndex >= this.pages.length ||
      fromIndex === toIndex
    ) {
      return;
    }

    const activePageId = this.getCurrentPage().id;
    const [moved] = this.pages.splice(fromIndex, 1);
    this.pages.splice(toIndex, 0, moved);
    const nextActiveIdx = this.pages.findIndex((p) => p.id === activePageId);
    this.currentPageIndex = nextActiveIdx >= 0 ? nextActiveIdx : 0;

    this.emitCollabOp('page:move', toIndex, { pageId: moved.id, toIndex });

    this.redrawStaticLayer();
    this.redrawActiveLayer();
    this.notifyAllState();
  }

  public goToPage(index: number): void {
    if (index < 0 || index >= this.pages.length) return;
    this.clearSelection();
    this.currentPageIndex = index;
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  public resetToSingleBlankPage(): void {
    if (this.readOnly) return;
    if (!this.collabAdapter) this.pushUndoSnapshot();
    this.clearSelection();
    const blankPage = this.createEmptyPage('blank', '#FFFFFF');
    this.pages = [blankPage];
    this.currentPageIndex = 0;
    this.collabHistory.clear();
    this.emitCollabOp('page:reset', 0, {
      page: this.serializePageForCollab(blankPage),
    });
    this.redrawStaticLayer();
    this.callbacks.onPageChanged(0, 1);
    this.notifyHistory();
  }

  
  public deletePage(index: number): void {
    if (this.readOnly) return;
    if (this.pages.length <= 1) {
      const page = this.getCurrentPage();
      if (!this.collabAdapter) this.pushUndoSnapshot();
      page.strokes = [];
      page.images = [];
      page.pdfBackground = undefined;
      this.collabHistory.delete(page.id);
      this.emitCollabOp('page:clear', this.currentPageIndex, { pageId: page.id });
      this.clearSelection();
      this.redrawStaticLayer();
      this.notifyAllState();
      return;
    }
    const removedId = this.pages[index].id;
    this.collabHistory.delete(removedId);
    this.pages.splice(index, 1);
    if (this.currentPageIndex >= this.pages.length) {
      this.currentPageIndex = this.pages.length - 1;
    }
    this.emitCollabOp('page:delete', index, { pageId: removedId });
    this.clearSelection();
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  public setPageStyle(template: PageTemplate, backgroundColor: string): void {
    if (this.readOnly) return;
    const page = this.getCurrentPage();
    page.template = template;
    page.backgroundColor = backgroundColor;
    this.emitCollabOp('page:style', this.currentPageIndex, {
      pageId: page.id,
      template,
      backgroundColor,
    });
    this.redrawStaticLayer();
    this.callbacks.onStateDirty?.();
    this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
  }

  public insertImageAsset(assetId: string, centerPt?: { x: number; y: number }): void {
    if (this.readOnly) return;
    const asset = this.assetManager.getImageAsset(assetId);
    if (!asset) return;

    if (!this.collabAdapter) this.pushUndoSnapshot();
    const aspect = asset.naturalWidth / Math.max(1, asset.naturalHeight);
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

    const cx = centerPt ? centerPt.x : PAGE_WIDTH / 2;
    const cy = centerPt ? centerPt.y : PAGE_HEIGHT / 2;
    const x = Math.max(0, Math.min(PAGE_WIDTH - width, Math.round(cx - width / 2)));
    const y = Math.max(0, Math.min(PAGE_HEIGHT - height, Math.round(cy - height / 2)));

    const newImg: ImageObject = {
      id: createId(),
      assetId,
      x,
      y,
      width: Math.round(width),
      height: Math.round(height),
      rotation: 0,
      crop: { sx: 0, sy: 0, sw: 1, sh: 1 },
    };

    const page = this.getCurrentPage();
    page.images.push(newImg);
    if (this.collabAdapter) {
      const forward: CollabImagePatchPayload = {
        pageId: page.id,
        upsert: [cloneImage(newImg)],
        removeIds: [],
      };
      this.pushCollabUndo(page.id, {
        imageForward: forward,
        imageInverse: { pageId: page.id, upsert: [], removeIds: [newImg.id] },
      });
      this.emitCollabImagePatch(this.currentPageIndex, forward);
    }
    this.setSelection([], [newImg.id]);
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  public async applyPdfPageToCurrent(pdfId: string, pageNumber: number): Promise<void> {
    if (this.readOnly) return;
    await this.assetManager.bakePdfPages(pdfId, [pageNumber]);
    if (this.readOnly) return;
    const page = this.getCurrentPage();
    const prevPdfBg = page.pdfBackground ? { ...page.pdfBackground } : undefined;
    if (!this.collabAdapter) this.pushUndoSnapshot();
    page.pdfBackground = { pdfId, pageNumber };
    if (this.collabAdapter) {
      const forward: CollabPagePdfPayload = {
        pageId: page.id,
        pdfBackground: { pdfId, pageNumber },
      };
      this.pushCollabUndo(page.id, {
        pdfForward: forward,
        pdfInverse: { pageId: page.id, pdfBackground: prevPdfBg },
      });
      this.emitCollabOp('page:pdf', this.currentPageIndex, forward);
    }
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  public async insertPdfPages(
    pdfId: string,
    pageNumbers: number[],
    mode: 'overwrite' | 'append',
    onProgress?: (done: number, total: number) => void
  ): Promise<void> {
    if (this.readOnly) return;
    if (pageNumbers.length === 0) return;

    await this.assetManager.bakePdfPages(pdfId, pageNumbers, onProgress);
    if (this.readOnly) return;

    if (mode === 'overwrite') {
      let targetIdx = this.currentPageIndex;
      for (let i = 0; i < pageNumbers.length; i++) {
        const ref: PdfBackgroundRef = { pdfId, pageNumber: pageNumbers[i] };
        if (targetIdx < this.pages.length) {
          const targetPage = this.pages[targetIdx];
          const prevPdfBg = targetPage.pdfBackground
            ? { ...targetPage.pdfBackground }
            : undefined;
          if (!this.collabAdapter && targetIdx === this.currentPageIndex) {
            this.pushUndoSnapshot();
          }
          targetPage.pdfBackground = ref;
          if (this.collabAdapter) {
            const pdfForward: CollabPagePdfPayload = {
              pageId: targetPage.id,
              pdfBackground: { ...ref },
            };
            if (targetIdx === this.currentPageIndex) {
              this.pushCollabUndo(targetPage.id, {
                pdfForward,
                pdfInverse: { pageId: targetPage.id, pdfBackground: prevPdfBg },
              });
            }
            this.emitCollabOp('page:pdf', targetIdx, pdfForward);
          }
        } else {
          const newPage = this.createEmptyPage('blank', '#FFFFFF', ref);
          this.pages.push(newPage);
          this.emitCollabOp('page:add', targetIdx, {
            page: this.serializePageForCollab(newPage),
            insertIndex: targetIdx,
          });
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
      for (let i = 0; i < newPages.length; i++) {
        this.emitCollabOp('page:add', insertAt + i, {
          page: this.serializePageForCollab(newPages[i]),
          insertIndex: insertAt + i,
        });
      }
      this.goToPage(insertAt);
    }
  }

  private getSingleSelectedImage(): ImageObject | null {
    if (this.selectedStrokeIds.size > 0 || this.selectedImageIds.size !== 1) return null;
    const onlyId = Array.from(this.selectedImageIds)[0];
    return this.getCurrentPage().images.find((im) => im.id === onlyId) || null;
  }

  private getImageNaturalAspect(img: ImageObject): number {
    const asset = this.assetManager.getImageAsset(img.assetId);
    if (!asset || asset.naturalHeight === 0 || img.crop.sh === 0) {
      return img.width / Math.max(1, img.height);
    }
    return (asset.naturalWidth * img.crop.sw) / (asset.naturalHeight * img.crop.sh);
  }

  private setSelection(strokeIds: Iterable<string>, imageIds: Iterable<string>): void {
    const page = this.getCurrentPage();
    const sSet = new Set<string>(strokeIds);
    const iSet = new Set<string>(imageIds);

    const groupIds = new Set<string>();
    for (const s of page.strokes) {
      if (sSet.has(s.id) && s.groupId) groupIds.add(s.groupId);
    }
    for (const im of page.images) {
      if (iSet.has(im.id) && im.groupId) groupIds.add(im.groupId);
    }

    if (groupIds.size > 0) {
      for (const s of page.strokes) {
        if (s.groupId && groupIds.has(s.groupId)) sSet.add(s.id);
      }
      for (const im of page.images) {
        if (im.groupId && groupIds.has(im.groupId)) iSet.add(im.id);
      }
    }

    this.selectedStrokeIds = sSet;
    this.selectedImageIds = iSet;
    this.isCroppingImage = false;
    this.batchFormatSnapTaken = false;
    this.activeFormatUndoEntry = null;
    this.activeFormatPageId = null;
    this.activeFormatBeforeStrokes = [];
    this.recomputeSelectionBox();
    this.redrawActiveLayer();
    this.notifySelectionState();
  }

  private cancelPendingTransformFrame(): void {
    if (this.transformRafId !== null) {
      window.cancelAnimationFrame(this.transformRafId);
      this.transformRafId = null;
    }
    this.pendingTransformPt = null;
  }

  public clearSelection(): void {
    const hadAny =
      this.selectedStrokeIds.size > 0 ||
      this.selectedImageIds.size > 0 ||
      this.lassoPoints.length > 0;
    const wasTransforming = this.transformSession !== null;
    this.cancelPendingTransformFrame();
    this.selectedStrokeIds.clear();
    this.selectedImageIds.clear();
    this.selectionBox = null;
    this.lassoPoints = [];
    this.isCroppingImage = false;
    this.transformSession = null;
    this.batchFormatSnapTaken = false;
    this.activeFormatUndoEntry = null;
    this.activeFormatPageId = null;
    this.activeFormatBeforeStrokes = [];
    if (wasTransforming) {
      this.redrawStaticLayer();
    }
    if (hadAny) {
      this.redrawActiveLayer();
    }
    this.notifySelectionState();
  }

  private recomputeSelectionBox(): void {
    const page = this.getCurrentPage();
    if (this.selectedStrokeIds.size === 0 && this.selectedImageIds.size === 0) {
      this.selectionBox = null;
      return;
    }

    const singleImg = this.getSingleSelectedImage();
    if (singleImg) {
      this.selectionBox = {
        cx: singleImg.x + singleImg.width / 2,
        cy: singleImg.y + singleImg.height / 2,
        width: singleImg.width,
        height: singleImg.height,
        rotation: singleImg.rotation,
      };
      return;
    }

    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;

    for (const s of page.strokes) {
      if (!this.selectedStrokeIds.has(s.id)) continue;
      const sb = computeStrokeBBox(s.points, s.size / 2, s.shape);
      if (sb.minX < minX) minX = sb.minX;
      if (sb.minY < minY) minY = sb.minY;
      if (sb.maxX > maxX) maxX = sb.maxX;
      if (sb.maxY > maxY) maxY = sb.maxY;
    }

    for (const im of page.images) {
      if (!this.selectedImageIds.has(im.id)) continue;
      const cx = im.x + im.width / 2;
      const cy = im.y + im.height / 2;
      const hw = im.width / 2;
      const hh = im.height / 2;
      const corners = [
        rotatePoint(cx - hw, cy - hh, cx, cy, im.rotation),
        rotatePoint(cx + hw, cy - hh, cx, cy, im.rotation),
        rotatePoint(cx + hw, cy + hh, cx, cy, im.rotation),
        rotatePoint(cx - hw, cy + hh, cx, cy, im.rotation),
      ];
      for (const c of corners) {
        if (c.x < minX) minX = c.x;
        if (c.y < minY) minY = c.y;
        if (c.x > maxX) maxX = c.x;
        if (c.y > maxY) maxY = c.y;
      }
    }

    const pad = 14;
    const bx1 = Math.max(0, minX - pad);
    const by1 = Math.max(0, minY - pad);
    const bx2 = Math.min(PAGE_WIDTH, maxX + pad);
    const by2 = Math.min(PAGE_HEIGHT, maxY + pad);

    this.selectionBox = {
      cx: (bx1 + bx2) / 2,
      cy: (by1 + by2) / 2,
      width: Math.max(32, bx2 - bx1),
      height: Math.max(32, by2 - by1),
      rotation: 0,
    };
  }

  private notifySelectionState(): void {
    const page = this.getCurrentPage();
    const strokeCount = this.selectedStrokeIds.size;
    const imageCount = this.selectedImageIds.size;
    const total = strokeCount + imageCount;

    const distinctGroups = new Set<string>();
    let ungroupedCount = 0;
    let sampleColor = this.currentColor;
    let sampleSize = this.penSize;
    let gotSampleStroke = false;

    for (const s of page.strokes) {
      if (!this.selectedStrokeIds.has(s.id)) continue;
      if (s.groupId) distinctGroups.add(s.groupId);
      else ungroupedCount++;
      if (!gotSampleStroke) {
        sampleColor = s.color;
        sampleSize = Math.round(s.size);
        gotSampleStroke = true;
      }
    }

    for (const im of page.images) {
      if (!this.selectedImageIds.has(im.id)) continue;
      if (im.groupId) distinctGroups.add(im.groupId);
      else ungroupedCount++;
    }

    const canGroup =
      total >= 2 && !(distinctGroups.size === 1 && ungroupedCount === 0);
    const canUngroup = distinctGroups.size > 0;

    this.callbacks.onSelectionStateChanged({
      hasSelection: total > 0,
      strokeCount,
      imageCount,
      isSingleImage: strokeCount === 0 && imageCount === 1,
      isCropping: this.isCroppingImage,
      lockAspectRatio: this.lockImageAspectRatio,
      canGroup,
      canUngroup,
      sampleStrokeColor: sampleColor,
      sampleStrokeSize: sampleSize,
    });
  }

  public toggleImageCropMode(): void {
    if (this.readOnly) return;
    if (!this.getSingleSelectedImage()) return;
    this.isCroppingImage = !this.isCroppingImage;
    this.redrawActiveLayer();
    this.notifySelectionState();
  }

  public toggleImageAspectLock(): void {
    if (this.readOnly) return;
    this.lockImageAspectRatio = !this.lockImageAspectRatio;
    const img = this.getSingleSelectedImage();

    if (this.lockImageAspectRatio && img && !this.isCroppingImage) {
      const trueAspect = this.getImageNaturalAspect(img);
      const currentAspect = img.width / Math.max(1, img.height);
      if (Math.abs(currentAspect - trueAspect) > 0.005) {
        const page = this.getCurrentPage();
        const beforeImg = this.collabAdapter ? cloneImage(img) : null;
        if (!this.collabAdapter) this.pushUndoSnapshot();
        const cx = img.x + img.width / 2;
        const cy = img.y + img.height / 2;
        img.height = img.width / trueAspect;
        img.x = cx - img.width / 2;
        img.y = cy - img.height / 2;
        if (this.collabAdapter && beforeImg) {
          const forward: CollabImagePatchPayload = {
            pageId: page.id,
            upsert: [cloneImage(img)],
            removeIds: [],
          };
          this.pushCollabUndo(page.id, {
            imageForward: forward,
            imageInverse: { pageId: page.id, upsert: [beforeImg], removeIds: [] },
          });
          this.emitCollabImagePatch(this.currentPageIndex, forward);
        }
        this.recomputeSelectionBox();
        this.redrawStaticLayer();
        this.redrawActiveLayer();
        this.notifyAllState();
      }
    }

    this.notifySelectionState();
  }

  public updateSelectedStrokesFormat(opts: { color?: string; size?: number }): void {
    if (this.readOnly || this.selectedStrokeIds.size === 0) return;
    const page = this.getCurrentPage();

    if (!this.batchFormatSnapTaken) {
      if (this.collabAdapter) {
        this.activeFormatPageId = page.id;
        this.activeFormatBeforeStrokes = this.cloneSelectedStrokes(page);
      } else {
        this.pushUndoSnapshot();
      }
      this.batchFormatSnapTaken = true;
    }

    for (const s of page.strokes) {
      if (!this.selectedStrokeIds.has(s.id)) continue;
      if (opts.color !== undefined) s.color = opts.color;
      if (opts.size !== undefined) {
        s.size = opts.size;
        s.bbox = computeStrokeBBox(s.points, Math.max(8, s.size / 2), s.shape);
      }
    }

    if (this.collabAdapter) {
      const targetPageId = this.activeFormatPageId ?? page.id;
      const forward: CollabStrokePatchPayload = {
        pageId: targetPageId,
        upsert: this.cloneSelectedStrokes(page),
        removeIds: [],
      };
      if (!this.activeFormatUndoEntry) {
        const entry: CollabHistoryEntry = {
          strokeForward: forward,
          strokeInverse: {
            pageId: targetPageId,
            upsert: this.activeFormatBeforeStrokes,
            removeIds: [],
          },
        };
        this.activeFormatUndoEntry = entry;
        this.pushCollabUndo(targetPageId, entry);
      } else {
        this.activeFormatUndoEntry.strokeForward = forward;
      }
      this.collabAdapter.onLocalFormatPatch(this.currentPageIndex, forward);
    }

    this.recomputeSelectionBox();
    this.redrawStaticLayer();
    this.redrawActiveLayer();
    this.notifySelectionState();
    this.callbacks.onStateDirty?.();
  }

  public groupSelection(): void {
    if (this.readOnly) return;
    const total = this.selectedStrokeIds.size + this.selectedImageIds.size;
    if (total < 2) return;

    const page = this.getCurrentPage();
    const beforeStrokes = this.collabAdapter ? this.cloneSelectedStrokes(page) : [];
    const beforeImages = this.collabAdapter ? this.cloneSelectedImages(page) : [];
    if (!this.collabAdapter) this.pushUndoSnapshot();
    const newGroupId = createId();

    for (const s of page.strokes) {
      if (this.selectedStrokeIds.has(s.id)) s.groupId = newGroupId;
    }
    for (const im of page.images) {
      if (this.selectedImageIds.has(im.id)) im.groupId = newGroupId;
    }

    if (this.collabAdapter && (beforeStrokes.length > 0 || beforeImages.length > 0)) {
      const entry: CollabHistoryEntry = {};
      if (beforeStrokes.length > 0) {
        const strokeForward: CollabStrokePatchPayload = {
          pageId: page.id,
          upsert: this.cloneSelectedStrokes(page),
          removeIds: [],
        };
        entry.strokeForward = strokeForward;
        entry.strokeInverse = { pageId: page.id, upsert: beforeStrokes, removeIds: [] };
        this.emitCollabOp('stroke:patch', this.currentPageIndex, strokeForward);
      }
      if (beforeImages.length > 0) {
        const imageForward: CollabImagePatchPayload = {
          pageId: page.id,
          upsert: this.cloneSelectedImages(page),
          removeIds: [],
        };
        entry.imageForward = imageForward;
        entry.imageInverse = { pageId: page.id, upsert: beforeImages, removeIds: [] };
        this.emitCollabImagePatch(this.currentPageIndex, imageForward);
      }
      this.pushCollabUndo(page.id, entry);
    }

    this.notifySelectionState();
    this.notifyHistory();
  }

  public ungroupSelection(): void {
    if (this.readOnly) return;
    if (this.selectedStrokeIds.size + this.selectedImageIds.size === 0) return;

    const page = this.getCurrentPage();
    const beforeStrokes = this.collabAdapter ? this.cloneSelectedStrokes(page) : [];
    const beforeImages = this.collabAdapter ? this.cloneSelectedImages(page) : [];
    if (!this.collabAdapter) this.pushUndoSnapshot();

    for (const s of page.strokes) {
      if (this.selectedStrokeIds.has(s.id)) s.groupId = undefined;
    }
    for (const im of page.images) {
      if (this.selectedImageIds.has(im.id)) im.groupId = undefined;
    }

    if (this.collabAdapter && (beforeStrokes.length > 0 || beforeImages.length > 0)) {
      const entry: CollabHistoryEntry = {};
      if (beforeStrokes.length > 0) {
        const strokeForward: CollabStrokePatchPayload = {
          pageId: page.id,
          upsert: this.cloneSelectedStrokes(page),
          removeIds: [],
        };
        entry.strokeForward = strokeForward;
        entry.strokeInverse = { pageId: page.id, upsert: beforeStrokes, removeIds: [] };
        this.emitCollabOp('stroke:patch', this.currentPageIndex, strokeForward);
      }
      if (beforeImages.length > 0) {
        const imageForward: CollabImagePatchPayload = {
          pageId: page.id,
          upsert: this.cloneSelectedImages(page),
          removeIds: [],
        };
        entry.imageForward = imageForward;
        entry.imageInverse = { pageId: page.id, upsert: beforeImages, removeIds: [] };
        this.emitCollabImagePatch(this.currentPageIndex, imageForward);
      }
      this.pushCollabUndo(page.id, entry);
    }

    this.notifySelectionState();
    this.notifyHistory();
  }

  public deleteSelection(): void {
    if (this.readOnly) return;
    if (this.selectedStrokeIds.size === 0 && this.selectedImageIds.size === 0) return;
    const page = this.getCurrentPage();
    const deletedStrokes = this.cloneSelectedStrokes(page);
    const deletedImages = this.cloneSelectedImages(page);
    if (!this.collabAdapter) this.pushUndoSnapshot();
    page.strokes = page.strokes.filter((s) => !this.selectedStrokeIds.has(s.id));
    page.images = page.images.filter((im) => !this.selectedImageIds.has(im.id));
    if (this.collabAdapter && (deletedStrokes.length > 0 || deletedImages.length > 0)) {
      const entry: CollabHistoryEntry = {};
      if (deletedStrokes.length > 0) {
        const strokeForward: CollabStrokePatchPayload = {
          pageId: page.id,
          upsert: [],
          removeIds: deletedStrokes.map((s) => s.id),
        };
        entry.strokeForward = strokeForward;
        entry.strokeInverse = { pageId: page.id, upsert: deletedStrokes, removeIds: [] };
        this.emitCollabOp('stroke:patch', this.currentPageIndex, strokeForward);
      }
      if (deletedImages.length > 0) {
        const imageForward: CollabImagePatchPayload = {
          pageId: page.id,
          upsert: [],
          removeIds: deletedImages.map((im) => im.id),
        };
        entry.imageForward = imageForward;
        entry.imageInverse = { pageId: page.id, upsert: deletedImages, removeIds: [] };
        this.emitCollabImagePatch(this.currentPageIndex, imageForward);
      }
      this.pushCollabUndo(page.id, entry);
    }
    this.clearSelection();
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  public copySelection(): boolean {
    if (this.selectedStrokeIds.size === 0 && this.selectedImageIds.size === 0) return false;
    const page = this.getCurrentPage();

    const copiedStrokes = page.strokes
      .filter((s) => this.selectedStrokeIds.has(s.id))
      .map((s) => ({
        ...s,
        bbox: s.bbox ? { ...s.bbox } : undefined,
        shape: cloneShape(s.shape),
        points: s.points.map((p) => ({ ...p })),
      }));

    const copiedImages = page.images
      .filter((im) => this.selectedImageIds.has(im.id))
      .map((im) => ({
        ...im,
        crop: { ...im.crop },
      }));

    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;

    for (const s of copiedStrokes) {
      const sb = computeStrokeBBox(s.points, 0, s.shape);
      if (sb.minX < minX) minX = sb.minX;
      if (sb.minY < minY) minY = sb.minY;
      if (sb.maxX > maxX) maxX = sb.maxX;
      if (sb.maxY > maxY) maxY = sb.maxY;
    }
    for (const im of copiedImages) {
      const cx = im.x + im.width / 2;
      const cy = im.y + im.height / 2;
      const corners = [
        rotatePoint(im.x, im.y, cx, cy, im.rotation),
        rotatePoint(im.x + im.width, im.y, cx, cy, im.rotation),
        rotatePoint(im.x + im.width, im.y + im.height, cx, cy, im.rotation),
        rotatePoint(im.x, im.y + im.height, cx, cy, im.rotation),
      ];
      for (const c of corners) {
        if (c.x < minX) minX = c.x;
        if (c.y < minY) minY = c.y;
        if (c.x > maxX) maxX = c.x;
        if (c.y > maxY) maxY = c.y;
      }
    }

    this.clipboard = {
      strokes: copiedStrokes,
      images: copiedImages,
      bounds: { minX, minY, maxX, maxY },
      pasteCount: 0,
    };

    this.callbacks.onClipboardChanged(true);
    return true;
  }

  public cutSelection(): boolean {
    if (this.readOnly) return false;
    if (!this.copySelection()) return false;
    this.deleteSelection();
    return true;
  }

  public getVisibleViewportCenterLogical(): { x: number; y: number } {
    const vpRect = this.viewport.getBoundingClientRect();
    const clientX = vpRect.left + vpRect.width / 2;
    const clientY = vpRect.top + vpRect.height / 2;
    const pt = this.toLogicalPoint(clientX, clientY, 0.5);
    return { x: pt.x, y: pt.y };
  }

  private translateShape(shape: GeometricShape, dx: number, dy: number): GeometricShape {
    if (shape.kind === 'line') {
      return {
        kind: 'line',
        x1: shape.x1 + dx,
        y1: shape.y1 + dy,
        x2: shape.x2 + dx,
        y2: shape.y2 + dy,
      };
    }
    if (shape.kind === 'polygon') {
      return {
        kind: 'polygon',
        vertices: shape.vertices.map((v) => ({ x: v.x + dx, y: v.y + dy })),
      };
    }
    return {
      ...shape,
      cx: shape.cx + dx,
      cy: shape.cy + dy,
    };
  }

  public pasteInternalClipboard(targetLogical?: { x: number; y: number }): boolean {
    if (this.readOnly) return false;
    if (!this.clipboard) return false;

    if (!this.collabAdapter) this.pushUndoSnapshot();
    const page = this.getCurrentPage();
    const { bounds } = this.clipboard;
    const srcCx = (bounds.minX + bounds.maxX) / 2;
    const srcCy = (bounds.minY + bounds.maxY) / 2;
    const bw = bounds.maxX - bounds.minX;
    const bh = bounds.maxY - bounds.minY;

    let destCx: number;
    let destCy: number;

    if (targetLogical) {
      destCx = targetLogical.x;
      destCy = targetLogical.y;
    } else {
      const vpCenter = this.getVisibleViewportCenterLogical();
      this.clipboard.pasteCount++;
      const cascade = (this.clipboard.pasteCount - 1) * 26;
      destCx = vpCenter.x + cascade;
      destCy = vpCenter.y + cascade;
    }

    const halfW = bw / 2;
    const halfH = bh / 2;
    destCx = Math.max(halfW, Math.min(PAGE_WIDTH - halfW, destCx));
    destCy = Math.max(halfH, Math.min(PAGE_HEIGHT - halfH, destCy));

    const dx = destCx - srcCx;
    const dy = destCy - srcCy;

    const groupRemap = new Map<string, string>();
    const mapGroup = (oldGid?: string): string | undefined => {
      if (!oldGid) return undefined;
      if (!groupRemap.has(oldGid)) groupRemap.set(oldGid, createId());
      return groupRemap.get(oldGid);
    };

    const newStrokeIds: string[] = [];
    const addedStrokes: Stroke[] = [];
    for (const s of this.clipboard.strokes) {
      const nid = createId();
      const shiftedShape = s.shape ? this.translateShape(s.shape, dx, dy) : undefined;
      const shiftedPts = shiftedShape
        ? getShapeControlPoints(shiftedShape)
        : s.points.map((p) => ({
            x: p.x + dx,
            y: p.y + dy,
            pressure: p.pressure,
          }));
      const newStroke: Stroke = {
        ...s,
        id: nid,
        groupId: mapGroup(s.groupId),
        shape: shiftedShape,
        points: shiftedPts,
        bbox: computeStrokeBBox(shiftedPts, Math.max(8, s.size / 2), shiftedShape),
      };
      page.strokes.push(newStroke);
      addedStrokes.push(cloneStroke(newStroke));
      newStrokeIds.push(nid);
    }

    const newImageIds: string[] = [];
    const addedImages: ImageObject[] = [];
    for (const im of this.clipboard.images) {
      const nid = createId();
      const newIm: ImageObject = {
        ...im,
        id: nid,
        groupId: mapGroup(im.groupId),
        x: im.x + dx,
        y: im.y + dy,
        crop: { ...im.crop },
      };
      page.images.push(newIm);
      addedImages.push(cloneImage(newIm));
      newImageIds.push(nid);
    }

    if (this.collabAdapter && (addedStrokes.length > 0 || addedImages.length > 0)) {
      const entry: CollabHistoryEntry = {};
      if (addedStrokes.length > 0) {
        const strokeForward: CollabStrokePatchPayload = {
          pageId: page.id,
          upsert: addedStrokes,
          removeIds: [],
        };
        entry.strokeForward = strokeForward;
        entry.strokeInverse = {
          pageId: page.id,
          upsert: [],
          removeIds: addedStrokes.map((s) => s.id),
        };
        this.emitCollabOp('stroke:patch', this.currentPageIndex, strokeForward);
      }
      if (addedImages.length > 0) {
        const imageForward: CollabImagePatchPayload = {
          pageId: page.id,
          upsert: addedImages,
          removeIds: [],
        };
        entry.imageForward = imageForward;
        entry.imageInverse = {
          pageId: page.id,
          upsert: [],
          removeIds: addedImages.map((im) => im.id),
        };
        this.emitCollabImagePatch(this.currentPageIndex, imageForward);
      }
      this.pushCollabUndo(page.id, entry);
    }

    this.setSelection(newStrokeIds, newImageIds);
    this.redrawStaticLayer();
    this.notifyAllState();
    return true;
  }

  public async pasteExternalImageBlob(
    blob: Blob,
    targetLogical?: { x: number; y: number }
  ): Promise<boolean> {
    if (this.readOnly) return false;
    try {
      const asset = await this.assetManager.addImageBlob(blob, 'Imagen pegada');
      if (this.readOnly) return false;
      if (!this.collabAdapter) this.pushUndoSnapshot();

      const vpRect = this.viewport.getBoundingClientRect();
      const wrapRect = this.wrapper.getBoundingClientRect();
      const visibleLogicalW =
        wrapRect.width > 0
          ? Math.min(PAGE_WIDTH, (vpRect.width / wrapRect.width) * PAGE_WIDTH)
          : PAGE_WIDTH;
      const visibleLogicalH =
        wrapRect.height > 0
          ? Math.min(PAGE_HEIGHT, (vpRect.height / wrapRect.height) * PAGE_HEIGHT)
          : PAGE_HEIGHT;

      const maxW = Math.max(90, Math.min(500, visibleLogicalW * 0.56));
      const maxH = Math.max(90, Math.min(620, visibleLogicalH * 0.56));

      const aspect = asset.naturalWidth / Math.max(1, asset.naturalHeight);
      const scale = Math.min(maxW / asset.naturalWidth, maxH / asset.naturalHeight, 1);
      let width = asset.naturalWidth * scale;
      let height = asset.naturalHeight * scale;

      if (width < 72) {
        width = 72;
        height = width / aspect;
      }
      if (height < 72) {
        height = 72;
        width = height * aspect;
      }

      const center = targetLogical ?? this.getVisibleViewportCenterLogical();
      const x = Math.max(0, Math.min(PAGE_WIDTH - width, Math.round(center.x - width / 2)));
      const y = Math.max(0, Math.min(PAGE_HEIGHT - height, Math.round(center.y - height / 2)));

      const newImg: ImageObject = {
        id: createId(),
        assetId: asset.id,
        x,
        y,
        width: Math.round(width),
        height: Math.round(height),
        rotation: 0,
        crop: { sx: 0, sy: 0, sw: 1, sh: 1 },
      };

      const page = this.getCurrentPage();
      page.images.push(newImg);
      if (this.collabAdapter) {
        const forward: CollabImagePatchPayload = {
          pageId: page.id,
          upsert: [cloneImage(newImg)],
          removeIds: [],
        };
        this.pushCollabUndo(page.id, {
          imageForward: forward,
          imageInverse: { pageId: page.id, upsert: [], removeIds: [newImg.id] },
        });
        this.emitCollabImagePatch(this.currentPageIndex, forward);
      }
      this.setSelection([], [newImg.id]);
      this.redrawStaticLayer();
      this.notifyAllState();
      return true;
    } catch (err) {
      console.error('Error pegando imagen externa:', err);
      return false;
    }
  }

  private getBoxLocalPoint(
    box: SelectionBox,
    pt: { x: number; y: number }
  ): { lx: number; ly: number } {
    const dx = pt.x - box.cx;
    const dy = pt.y - box.cy;
    const cos = Math.cos(-box.rotation);
    const sin = Math.sin(-box.rotation);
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

  private hitTestSelectionHandle(pt: { x: number; y: number }): HandleType | null {
    const box = this.selectionBox;
    if (!box) return null;

    const { lx, ly } = this.getBoxLocalPoint(box, pt);
    const hw = box.width / 2;
    const hh = box.height / 2;
    const hitR = 26 / this.zoom;

    if (!this.isCroppingImage) {
      const rotY = -hh - 36 / this.zoom;
      if (Math.hypot(lx, ly - rotY) <= hitR) return 'rotate';
    }

    if (Math.hypot(lx - -hw, ly - -hh) <= hitR) return 'tl';
    if (Math.hypot(lx - hw, ly - -hh) <= hitR) return 'tr';
    if (Math.hypot(lx - hw, ly - hh) <= hitR) return 'br';
    if (Math.hypot(lx - -hw, ly - hh) <= hitR) return 'bl';

    if (Math.abs(lx) <= hw && Math.abs(ly) <= hh) return 'move';

    return null;
  }

  private findTopImageAt(pt: { x: number; y: number }): ImageObject | null {
    const images = this.getCurrentPage().images;
    for (let i = images.length - 1; i >= 0; i--) {
      const img = images[i];
      const cx = img.x + img.width / 2;
      const cy = img.y + img.height / 2;
      const dx = pt.x - cx;
      const dy = pt.y - cy;
      const cos = Math.cos(-img.rotation);
      const sin = Math.sin(-img.rotation);
      const lx = dx * cos - dy * sin;
      const ly = dx * sin + dy * cos;
      if (Math.abs(lx) <= img.width / 2 && Math.abs(ly) <= img.height / 2) {
        return img;
      }
    }
    return null;
  }

  private isPointNearStroke(
    stroke: Stroke,
    pt: { x: number; y: number },
    tol: number
  ): boolean {
    if (stroke.shape) {
      return isPointNearShape(stroke.shape, pt, tol);
    }
    if (stroke.points.length === 0) return false;
    if (stroke.points.length === 1) {
      return Math.hypot(pt.x - stroke.points[0].x, pt.y - stroke.points[0].y) <= tol;
    }
    for (let k = 0; k < stroke.points.length - 1; k++) {
      const p1 = stroke.points[k];
      const p2 = stroke.points[k + 1];
      if (distToSegment(pt.x, pt.y, p1.x, p1.y, p2.x, p2.y) <= tol) {
        return true;
      }
    }
    return false;
  }

  private findTopStrokeAt(pt: { x: number; y: number }): Stroke | null {
    const strokes = this.getCurrentPage().strokes;
    for (let i = strokes.length - 1; i >= 0; i--) {
      const s = strokes[i];
      const tol = Math.max(14, s.size * 0.75);
      const bb = s.bbox || computeStrokeBBox(s.points, tol, s.shape);
      if (
        pt.x < bb.minX - tol ||
        pt.x > bb.maxX + tol ||
        pt.y < bb.minY - tol ||
        pt.y > bb.maxY + tol
      ) {
        continue;
      }
      if (this.isPointNearStroke(s, pt, tol)) {
        return s;
      }
    }
    return null;
  }

  private beginTransform(handle: HandleType, pt: { x: number; y: number }): void {
    if (this.readOnly) return;
    const box = this.selectionBox;
    if (!box) return;

    const hw = box.width / 2;
    const hh = box.height / 2;

    let oppLocal = { x: 0, y: 0 };
    if (handle === 'tl') oppLocal = { x: hw, y: hh };
    else if (handle === 'tr') oppLocal = { x: -hw, y: hh };
    else if (handle === 'br') oppLocal = { x: -hw, y: -hh };
    else if (handle === 'bl') oppLocal = { x: hw, y: -hh };

    const page = this.getCurrentPage();
    const initialStrokes = new Map<
      string,
      { points: StrokePoint[]; size: number; shape?: GeometricShape }
    >();
    for (const s of page.strokes) {
      if (this.selectedStrokeIds.has(s.id)) {
        initialStrokes.set(s.id, {
          points: s.points.map((p) => ({ ...p })),
          size: s.size,
          shape: cloneShape(s.shape),
        });
      }
    }

    const initialImages = new Map<string, ImageObject>();
    for (const im of page.images) {
      if (this.selectedImageIds.has(im.id)) {
        initialImages.set(im.id, { ...im, crop: { ...im.crop } });
      }
    }

    if (this.collabAdapter) {
      this.collabTransformBeforeStrokes = this.cloneSelectedStrokes(page);
      this.collabTransformBeforeImages = this.cloneSelectedImages(page);
    } else {
      this.pushUndoSnapshot();
    }
    this.didTransformMove = false;
    this.cancelPendingTransformFrame();
    this.transformSession = {
      handle,
      startPointer: { x: pt.x, y: pt.y },
      initialBox: { ...box },
      fixedWorldCorner: this.localToWorld(
        box.cx,
        box.cy,
        box.rotation,
        oppLocal.x,
        oppLocal.y
      ),
      initialStrokes,
      initialImages,
    };

    this.redrawStaticLayer();
    this.redrawActiveLayer();
  }

  private scheduleTransformFrame(pt: { x: number; y: number }): void {
    this.pendingTransformPt = pt;
    if (this.transformRafId !== null) return;
    this.transformRafId = window.requestAnimationFrame(() => {
      this.transformRafId = null;
      const nextPt = this.pendingTransformPt;
      this.pendingTransformPt = null;
      if (nextPt && this.transformSession) {
        this.applyTransformStep(nextPt);
      }
    });
  }

  private finishTransformSession(): void {
    const finalPt = this.pendingTransformPt;
    this.cancelPendingTransformFrame();
    if (finalPt && this.transformSession) {
      this.applyTransformStep(finalPt);
    }
    if (!this.didTransformMove) {
      if (!this.collabAdapter) this.getCurrentPage().undoStack.pop();
    } else if (
      this.collabAdapter &&
      (this.collabTransformBeforeStrokes.length > 0 ||
        this.collabTransformBeforeImages.length > 0)
    ) {
      const page = this.getCurrentPage();
      const beforeStrokeMap = new Map(
        this.collabTransformBeforeStrokes.map((s) => [s.id, s])
      );
      const afterStrokes: Stroke[] = [];
      const beforeStrokes: Stroke[] = [];
      for (const s of page.strokes) {
        const b = beforeStrokeMap.get(s.id);
        if (b) {
          beforeStrokes.push(b);
          afterStrokes.push(cloneStroke(s));
        }
      }

      const beforeImageMap = new Map(
        this.collabTransformBeforeImages.map((im) => [im.id, im])
      );
      const afterImages: ImageObject[] = [];
      const beforeImages: ImageObject[] = [];
      for (const im of page.images) {
        const b = beforeImageMap.get(im.id);
        if (b) {
          beforeImages.push(b);
          afterImages.push(cloneImage(im));
        }
      }

      if (afterStrokes.length > 0 || afterImages.length > 0) {
        const entry: CollabHistoryEntry = {};
        if (afterStrokes.length > 0) {
          const strokeForward: CollabStrokePatchPayload = {
            pageId: page.id,
            upsert: afterStrokes,
            removeIds: [],
          };
          entry.strokeForward = strokeForward;
          entry.strokeInverse = {
            pageId: page.id,
            upsert: beforeStrokes,
            removeIds: [],
          };
          this.emitCollabOp('stroke:patch', this.currentPageIndex, strokeForward);
        }
        if (afterImages.length > 0) {
          const imageForward: CollabImagePatchPayload = {
            pageId: page.id,
            upsert: afterImages,
            removeIds: [],
          };
          entry.imageForward = imageForward;
          entry.imageInverse = {
            pageId: page.id,
            upsert: beforeImages,
            removeIds: [],
          };
          this.emitCollabImagePatch(this.currentPageIndex, imageForward);
        }
        this.pushCollabUndo(page.id, entry);
      }
    }
    this.collabTransformBeforeStrokes = [];
    this.collabTransformBeforeImages = [];
    this.transformSession = null;
    this.redrawStaticLayer();
    this.redrawActiveLayer();
    this.notifyHistory();
  }

  private applyTransformStep(pt: { x: number; y: number }): void {
    const st = this.transformSession;
    if (!st || !this.selectionBox) return;

    const initBox = st.initialBox;
    const page = this.getCurrentPage();
    this.didTransformMove = true;

    if (st.handle === 'move') {
      const dx = pt.x - st.startPointer.x;
      const dy = pt.y - st.startPointer.y;

      this.selectionBox.cx = initBox.cx + dx;
      this.selectionBox.cy = initBox.cy + dy;

      for (const s of page.strokes) {
        const initS = st.initialStrokes.get(s.id);
        if (!initS) continue;
        if (initS.shape) {
          s.shape = this.translateShape(initS.shape, dx, dy);
          s.points = getShapeControlPoints(s.shape);
        } else {
          for (let i = 0; i < s.points.length; i++) {
            s.points[i].x = initS.points[i].x + dx;
            s.points[i].y = initS.points[i].y + dy;
          }
        }
        s.bbox = computeStrokeBBox(s.points, Math.max(8, s.size / 2), s.shape);
      }

      for (const im of page.images) {
        const initIm = st.initialImages.get(im.id);
        if (!initIm) continue;
        im.x = initIm.x + dx;
        im.y = initIm.y + dy;
      }
    } else if (st.handle === 'rotate') {
      const startAngle = Math.atan2(
        st.startPointer.y - initBox.cy,
        st.startPointer.x - initBox.cx
      );
      const curAngle = Math.atan2(pt.y - initBox.cy, pt.x - initBox.cx);
      const deltaAngle = curAngle - startAngle;

      this.selectionBox.rotation = initBox.rotation + deltaAngle;

      for (const s of page.strokes) {
        const initS = st.initialStrokes.get(s.id);
        if (!initS) continue;
        if (initS.shape) {
          if (initS.shape.kind === 'line') {
            const p1 = rotatePoint(
              initS.shape.x1,
              initS.shape.y1,
              initBox.cx,
              initBox.cy,
              deltaAngle
            );
            const p2 = rotatePoint(
              initS.shape.x2,
              initS.shape.y2,
              initBox.cx,
              initBox.cy,
              deltaAngle
            );
            s.shape = { kind: 'line', x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
          } else if (initS.shape.kind === 'polygon') {
            s.shape = {
              kind: 'polygon',
              vertices: initS.shape.vertices.map((v) =>
                rotatePoint(v.x, v.y, initBox.cx, initBox.cy, deltaAngle)
              ),
            };
          } else {
            const nc = rotatePoint(
              initS.shape.cx,
              initS.shape.cy,
              initBox.cx,
              initBox.cy,
              deltaAngle
            );
            s.shape = {
              ...initS.shape,
              cx: nc.x,
              cy: nc.y,
              rotation: initS.shape.rotation + deltaAngle,
            };
          }
          s.points = getShapeControlPoints(s.shape);
        } else {
          for (let i = 0; i < s.points.length; i++) {
            const rp = rotatePoint(
              initS.points[i].x,
              initS.points[i].y,
              initBox.cx,
              initBox.cy,
              deltaAngle
            );
            s.points[i].x = rp.x;
            s.points[i].y = rp.y;
          }
        }
        s.bbox = computeStrokeBBox(s.points, Math.max(8, s.size / 2), s.shape);
      }

      for (const im of page.images) {
        const initIm = st.initialImages.get(im.id);
        if (!initIm) continue;
        const icx = initIm.x + initIm.width / 2;
        const icy = initIm.y + initIm.height / 2;
        const rCenter = rotatePoint(icx, icy, initBox.cx, initBox.cy, deltaAngle);
        im.x = rCenter.x - initIm.width / 2;
        im.y = rCenter.y - initIm.height / 2;
        im.rotation = initIm.rotation + deltaAngle;
      }
    } else {
      const fx = st.fixedWorldCorner.x;
      const fy = st.fixedWorldCorner.y;
      const dx = pt.x - fx;
      const dy = pt.y - fy;
      const cosNeg = Math.cos(-initBox.rotation);
      const sinNeg = Math.sin(-initBox.rotation);
      const cosPos = Math.cos(initBox.rotation);
      const sinPos = Math.sin(initBox.rotation);
      const localX = dx * cosNeg - dy * sinNeg;
      const localY = dx * sinNeg + dy * cosNeg;

      const minDim = 36;
      let newW = Math.max(minDim, Math.abs(localX));
      let newH = Math.max(minDim, Math.abs(localY));

      const singleImg = this.getSingleSelectedImage();
      if (singleImg && !this.isCroppingImage && this.lockImageAspectRatio) {
        const aspect = this.getImageNaturalAspect(singleImg);
        if (newW / aspect >= newH) {
          newW = Math.max(minDim, minDim * aspect, newW);
          newH = newW / aspect;
        } else {
          newH = Math.max(minDim, minDim / aspect, newH);
          newW = newH * aspect;
        }
      }

      const scaleX = newW / Math.max(1, initBox.width);
      const scaleY = newH / Math.max(1, initBox.height);

      const signX = st.handle === 'tr' || st.handle === 'br' ? 1 : -1;
      const signY = st.handle === 'bl' || st.handle === 'br' ? 1 : -1;

      const newCxWorld = this.localToWorld(
        fx,
        fy,
        initBox.rotation,
        (signX * newW) / 2,
        (signY * newH) / 2
      );

      this.selectionBox.cx = newCxWorld.x;
      this.selectionBox.cy = newCxWorld.y;
      this.selectionBox.width = newW;
      this.selectionBox.height = newH;

      const mapScaledPt = (px: number, py: number): { x: number; y: number } => {
        const ux = (px - fx) * cosNeg - (py - fy) * sinNeg;
        const uy = (px - fx) * sinNeg + (py - fy) * cosNeg;
        const sux = ux * scaleX;
        const suy = uy * scaleY;
        return {
          x: fx + sux * cosPos - suy * sinPos,
          y: fy + sux * sinPos + suy * cosPos,
        };
      };

      const sizeScale = Math.sqrt(scaleX * scaleY);
      for (const s of page.strokes) {
        const initS = st.initialStrokes.get(s.id);
        if (!initS) continue;

        if (initS.shape) {
          if (initS.shape.kind === 'line') {
            const p1 = mapScaledPt(initS.shape.x1, initS.shape.y1);
            const p2 = mapScaledPt(initS.shape.x2, initS.shape.y2);
            s.shape = { kind: 'line', x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
          } else if (initS.shape.kind === 'polygon') {
            s.shape = {
              kind: 'polygon',
              vertices: initS.shape.vertices.map((v) => mapScaledPt(v.x, v.y)),
            };
          } else {
            const nc = mapScaledPt(initS.shape.cx, initS.shape.cy);
            const relRot = initS.shape.rotation - initBox.rotation;
            const cR = Math.cos(relRot);
            const sR = Math.sin(relRot);
            const a11 = scaleX * initS.shape.rx * cR;
            const a12 = -scaleX * initS.shape.ry * sR;
            const a21 = scaleY * initS.shape.rx * sR;
            const a22 = scaleY * initS.shape.ry * cR;
            const b11 = a11 * a11 + a12 * a12;
            const b22 = a21 * a21 + a22 * a22;
            const b12 = a11 * a21 + a12 * a22;
            const trace = b11 + b22;
            const disc = Math.hypot(b11 - b22, 2 * b12);
            s.shape = {
              kind: 'ellipse',
              cx: nc.x,
              cy: nc.y,
              rx: Math.sqrt((trace + disc) / 2),
              ry: Math.sqrt(Math.max(1, (trace - disc) / 2)),
              rotation: initBox.rotation + 0.5 * Math.atan2(2 * b12, b11 - b22),
            };
          }
          s.points = getShapeControlPoints(s.shape);
        } else {
          for (let i = 0; i < s.points.length; i++) {
            const sp = mapScaledPt(initS.points[i].x, initS.points[i].y);
            s.points[i].x = sp.x;
            s.points[i].y = sp.y;
          }
        }

        s.size = Math.max(1, Math.min(80, initS.size * sizeScale));
        s.bbox = computeStrokeBBox(s.points, Math.max(8, s.size / 2), s.shape);
      }

      for (const im of page.images) {
        const initIm = st.initialImages.get(im.id);
        if (!initIm) continue;

        if (singleImg && im.id === singleImg.id && this.isCroppingImage) {
          im.width = newW;
          im.height = newH;
          im.x = newCxWorld.x - newW / 2;
          im.y = newCxWorld.y - newH / 2;

          const ratioW = Math.min(1, newW / initIm.width);
          const ratioH = Math.min(1, newH / initIm.height);
          const nextSw = Math.max(0.08, Math.min(1, initIm.crop.sw * ratioW));
          const nextSh = Math.max(0.08, Math.min(1, initIm.crop.sh * ratioH));

          if (st.handle === 'tl' || st.handle === 'bl') {
            im.crop.sx = Math.max(0, initIm.crop.sx + (initIm.crop.sw - nextSw));
          } else {
            im.crop.sx = initIm.crop.sx;
          }

          if (st.handle === 'tl' || st.handle === 'tr') {
            im.crop.sy = Math.max(0, initIm.crop.sy + (initIm.crop.sh - nextSh));
          } else {
            im.crop.sy = initIm.crop.sy;
          }

          im.crop.sw = Math.min(1 - im.crop.sx, nextSw);
          im.crop.sh = Math.min(1 - im.crop.sy, nextSh);
        } else {
          const icx1 = mapScaledPt(initIm.x + initIm.width / 2, initIm.y + initIm.height / 2);
          im.width = Math.max(20, initIm.width * scaleX);
          im.height = Math.max(20, initIm.height * scaleY);
          im.x = icx1.x - im.width / 2;
          im.y = icx1.y - im.height / 2;
        }
      }
    }

    this.redrawActiveLayer();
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
    const isCompactMobile = this.viewport.clientWidth < 600;
    const isShortLandscape = this.viewport.clientHeight < 520;
    const padX = isCompactMobile ? 16 : 36;
    const padY = isShortLandscape ? 78 : isCompactMobile ? 104 : 135;

    const availW = this.viewport.clientWidth - padX;
    const availH = this.viewport.clientHeight - padY;

    const ratio = PAGE_WIDTH / PAGE_HEIGHT;
    let width = Math.max(220, availW);
    let height = width / ratio;

    if (height > Math.max(260, availH)) {
      height = Math.max(260, availH);
      width = height * ratio;
    }

    this.baseWidth = Math.floor(width);
    this.baseHeight = Math.floor(height);

    this.updateCanvasBackingStore();
  }

  private computeVisibleZoomedRect(
    zoomedW: number,
    zoomedH: number
  ): { visX: number; visY: number; visW: number; visH: number } {
    const vpW = this.viewport.clientWidth;
    const vpH = this.viewport.clientHeight;
    if (vpW <= 0 || vpH <= 0) {
      return { visX: 0, visY: 0, visW: zoomedW, visH: zoomedH };
    }

    const wrapLeft = vpW / 2 + this.panX - zoomedW / 2;
    const wrapTop = vpH / 2 + this.panY - zoomedH / 2;

    const rawLeft = -wrapLeft - VIEWPORT_OVERSCAN_PX;
    const rawTop = -wrapTop - VIEWPORT_OVERSCAN_PX;
    const rawRight = vpW - wrapLeft + VIEWPORT_OVERSCAN_PX;
    const rawBottom = vpH - wrapTop + VIEWPORT_OVERSCAN_PX;

    const visX = Math.max(0, Math.min(zoomedW - 1, Math.floor(rawLeft)));
    const visY = Math.max(0, Math.min(zoomedH - 1, Math.floor(rawTop)));
    const visRight = Math.max(visX + 1, Math.min(zoomedW, Math.ceil(rawRight)));
    const visBottom = Math.max(visY + 1, Math.min(zoomedH, Math.ceil(rawBottom)));

    return {
      visX,
      visY,
      visW: visRight - visX,
      visH: visBottom - visY,
    };
  }

  private updateCanvasBackingStore(): void {
    if (this.baseWidth === 0 || this.baseHeight === 0) return;

    this.clampPan();

    const zoomedW = Math.max(1, Math.round(this.baseWidth * this.zoom));
    const zoomedH = Math.max(1, Math.round(this.baseHeight * this.zoom));

    this.wrapper.style.width = `${zoomedW}px`;
    this.wrapper.style.height = `${zoomedH}px`;
    this.zoomStage.style.transform = `translate3d(${this.panX}px, ${this.panY}px, 0)`;

    const { visX, visY, visW, visH } = this.computeVisibleZoomedRect(zoomedW, zoomedH);
    this.visX = visX;
    this.visY = visY;
    this.visW = visW;
    this.visH = visH;

    const deviceDpr = window.devicePixelRatio || 1;
    const maxDimDpr = Math.min(MAX_CANVAS_DIM / visW, MAX_CANVAS_DIM / visH);
    const maxAreaDpr = Math.sqrt(MAX_CANVAS_AREA / (visW * visH));
    this.renderDpr = Math.min(deviceDpr, maxDimDpr, maxAreaDpr);

    const backingW = Math.max(1, Math.round(visW * this.renderDpr));
    const backingH = Math.max(1, Math.round(visH * this.renderDpr));

    for (const [canvas, ctx] of [
      [this.staticCanvas, this.staticCtx],
      [this.activeCanvas, this.activeCtx],
    ] as const) {
      canvas.style.left = `${visX}px`;
      canvas.style.top = `${visY}px`;
      canvas.style.width = `${visW}px`;
      canvas.style.height = `${visH}px`;

      if (canvas.width !== backingW || canvas.height !== backingH) {
        canvas.width = backingW;
        canvas.height = backingH;
      }

      ctx.setTransform(
        this.renderDpr,
        0,
        0,
        this.renderDpr,
        -visX * this.renderDpr,
        -visY * this.renderDpr
      );
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
    }

    this.lastBakePanX = this.panX;
    this.lastBakePanY = this.panY;
    this.lastBakeZoom = this.zoom;
    this.lastOverscanBakeTime = performance.now();

    this.redrawStaticLayer();
    this.redrawActiveLayer();
  }

  private scheduleSharpRedraw(delayMs = 90): void {
    if (this.resolutionTimer !== null) {
      window.clearTimeout(this.resolutionTimer);
    }
    this.resolutionTimer = window.setTimeout(() => {
      this.resolutionTimer = null;
      this.updateCanvasBackingStore();
    }, delayMs);
  }

  private cancelLongPressTimer(): void {
    if (this.longPressTimer !== null) {
      window.clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
  }

  private cancelHoldSnapTimer(): void {
    if (this.holdSnapTimer !== null) {
      window.clearTimeout(this.holdSnapTimer);
      this.holdSnapTimer = null;
    }
  }

  private scheduleHoldSnap(): void {
    this.cancelHoldSnapTimer();
    if (!this.autoShapes || !this.currentStroke) return;
    if (this.currentTool !== 'pen' && this.currentTool !== 'highlighter') return;

    this.holdSnapTimer = window.setTimeout(() => {
      this.holdSnapTimer = null;
      this.triggerHoldSnap();
    }, HOLD_SNAP_DELAY_MS);
  }

  private triggerHoldSnap(): void {
    if (!this.autoShapes || !this.currentStroke || this.snappedShapeSession) return;
    if (this.currentTool !== 'pen' && this.currentTool !== 'highlighter') return;

    const recognized = recognizeGeometricShape(this.currentStroke.points);
    if (!recognized) return;

    const preSnapPoints = this.currentStroke.points.map((p) => ({ ...p }));
    const preSnapIsStylus = this.currentStroke.isStylus;

    this.currentStroke.shape = recognized.shape;
    this.currentStroke.points = recognized.controlPoints;
    this.currentStroke.isStylus = false;

    const bb = computeShapeBBox(recognized.shape, 0);
    const center = { x: (bb.minX + bb.maxX) / 2, y: (bb.minY + bb.maxY) / 2 };
    const anchorPt =
      this.holdAnchorPoint ??
      recognized.controlPoints[recognized.controlPoints.length - 1] ??
      center;
    const initialRadius = Math.max(12, Math.hypot(anchorPt.x - center.x, anchorPt.y - center.y));
    const anchorOrigin =
      recognized.shape.kind === 'line'
        ? { x: recognized.shape.x1, y: recognized.shape.y1 }
        : center;

    this.snappedShapeSession = {
      kind: recognized.kind,
      label: recognized.label,
      preSnapPoints,
      preSnapIsStylus,
      baseShape: cloneShape(recognized.shape)!,
      anchorOrigin,
      anchorCenter: center,
      initialRadius,
    };

    this.redrawActiveLayer();
    if (this.collabAdapter && this.currentStroke.shape) {
      this.collabAdapter.onLocalLiveStroke({
        phase: 'shape',
        pageId: this.getCurrentPage().id,
        strokeId: this.currentStroke.id,
        shape: cloneShape(this.currentStroke.shape)!,
        points: this.currentStroke.points.map((p) => ({ ...p })),
        isStylus: false,
      });
    }
    this.callbacks.onShapeSnapped?.(recognized.label);
  }

  private updateSnappedShapeDrag(pt: StrokePoint): void {
    const snap = this.snappedShapeSession;
    if (!snap || !this.currentStroke) return;

    let nextShape: GeometricShape;
    if (snap.baseShape.kind === 'line') {
      const nextEnd = snapLineEndpoint(snap.anchorOrigin, pt);
      nextShape = {
        kind: 'line',
        x1: snap.anchorOrigin.x,
        y1: snap.anchorOrigin.y,
        x2: nextEnd.x,
        y2: nextEnd.y,
      };
    } else {
      const curRadius = Math.hypot(pt.x - snap.anchorCenter.x, pt.y - snap.anchorCenter.y);
      const scale = Math.max(0.25, Math.min(4.0, curRadius / snap.initialRadius));
      if (snap.baseShape.kind === 'polygon') {
        nextShape = {
          kind: 'polygon',
          vertices: snap.baseShape.vertices.map((v) => ({
            x: snap.anchorCenter.x + (v.x - snap.anchorCenter.x) * scale,
            y: snap.anchorCenter.y + (v.y - snap.anchorCenter.y) * scale,
          })),
        };
      } else {
        nextShape = {
          ...snap.baseShape,
          rx: snap.baseShape.rx * scale,
          ry: snap.baseShape.ry * scale,
        };
      }
    }

    this.currentStroke.shape = nextShape;
    this.currentStroke.points = getShapeControlPoints(nextShape);
    this.redrawActiveLayer();
    if (this.collabAdapter && this.currentStroke.shape) {
      this.collabAdapter.onLocalLiveStroke({
        phase: 'shape',
        pageId: this.getCurrentPage().id,
        strokeId: this.currentStroke.id,
        shape: cloneShape(this.currentStroke.shape)!,
        points: this.currentStroke.points.map((p) => ({ ...p })),
        isStylus: false,
      });
    }
  }

  private clampPan(): void {
    const maxPanX = this.baseWidth * this.zoom * 0.75;
    const maxPanY = this.baseHeight * this.zoom * 0.75;
    this.panX = Math.max(-maxPanX, Math.min(maxPanX, this.panX));
    this.panY = Math.max(-maxPanY, Math.min(maxPanY, this.panY));
  }

  private flushViewportTransform(): void {
    this.clampPan();
    const liveScale = this.zoom / Math.max(0.01, this.lastBakeZoom);
    if (Math.abs(liveScale - 1) < 0.0005) {
      this.zoomStage.style.transform = `translate3d(${this.panX}px, ${this.panY}px, 0)`;
    } else {
      this.zoomStage.style.transform = `translate3d(${this.panX}px, ${this.panY}px, 0) scale(${liveScale})`;
    }
    this.callbacks.onZoomChanged(this.zoom);

    const isActivelyPinching = this.activeTouches.size >= 2;
    const isSameZoom = Math.abs(this.zoom - this.lastBakeZoom) < 0.001;
    const exceededOverscan =
      Math.abs(this.panX - this.lastBakePanX) > VIEWPORT_OVERSCAN_PX * 0.82 ||
      Math.abs(this.panY - this.lastBakePanY) > VIEWPORT_OVERSCAN_PX * 0.82;

    if (!isActivelyPinching && isSameZoom && exceededOverscan) {
      const now = performance.now();
      if (now - this.lastOverscanBakeTime >= 150) {
        if (this.resolutionTimer !== null) {
          window.clearTimeout(this.resolutionTimer);
          this.resolutionTimer = null;
        }
        this.updateCanvasBackingStore();
        return;
      }
    }

    if (!isActivelyPinching) {
      this.scheduleSharpRedraw(90);
    }
  }

  private applyViewportTransform(): void {
    if (this.viewportRafId !== null) return;
    this.viewportRafId = window.requestAnimationFrame(() => {
      this.viewportRafId = null;
      this.flushViewportTransform();
    });
  }

  public resetZoom(): void {
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    if (this.viewportRafId !== null) {
      window.cancelAnimationFrame(this.viewportRafId);
      this.viewportRafId = null;
    }
    if (this.resolutionTimer !== null) {
      window.clearTimeout(this.resolutionTimer);
      this.resolutionTimer = null;
    }
    this.updateCanvasBackingStore();
    this.callbacks.onZoomChanged(this.zoom);
  }

  private handleFingerTap(logicalPt: StrokePoint): void {
    if (this.selectionBox && this.hitTestSelectionHandle(logicalPt)) {
      return;
    }
    const hit = this.findTopImageAt(logicalPt);
    if (hit) {
      this.setSelection([], [hit.id]);
    } else if (this.selectionBox) {
      this.clearSelection();
    }
  }

  private bindGestureEvents(): void {
    this.viewport.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;

      this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this.activeTouches.size === 1) {
        this.touchDownPos = { x: e.clientX, y: e.clientY };
        this.touchMoved = false;
        this.longPressTriggered = false;
        this.twoFingerTapCandidate = false;
        this.cancelLongPressTimer();

        if (this.palmRejection) {
          const pt = this.toLogicalPoint(e.clientX, e.clientY, 0.5);
          if (this.selectionBox) {
            const handle = this.hitTestSelectionHandle(pt);
            if (handle) {
              this.activePointerId = e.pointerId;
              this.beginTransform(handle, pt);
              return;
            }
          }

          const startX = e.clientX;
          const startY = e.clientY;
          this.longPressTimer = window.setTimeout(() => {
            this.longPressTimer = null;
            if (this.activeTouches.size === 1 && !this.touchMoved && !this.transformSession) {
              this.longPressTriggered = true;
              const logical = this.toLogicalPoint(startX, startY, 0.5);
              this.callbacks.onLongPressContextMenu(startX, startY, {
                x: logical.x,
                y: logical.y,
              });
            }
          }, 460);
        }
      } else if (this.activeTouches.size === 2) {
        const wasTransforming = this.transformSession !== null;
        this.cancelLongPressTimer();
        this.cancelHoldSnapTimer();
        this.cancelPendingTransformFrame();
        if (this.currentStroke && this.collabAdapter) {
          this.collabAdapter.onLocalLiveStroke({
            phase: 'end',
            pageId: this.getCurrentPage().id,
            strokeId: this.currentStroke.id,
          });
        }
        this.snappedShapeSession = null;
        this.holdAnchorPoint = null;
        this.eraserCursorPt = null;
        this.currentStroke = null;
        this.activePointerId = null;
        this.transformSession = null;
        this.collabTransformBeforeStrokes = [];
        this.collabTransformBeforeImages = [];
        this.touchDownPos = null;
        this.touchMoved = true;
        if (wasTransforming) {
          this.redrawStaticLayer();
        }
        this.redrawActiveLayer();

        this.twoFingerTapCandidate = true;
        this.twoFingerDownTime = performance.now();
        this.twoFingerStartPositions.clear();
        for (const [id, pos] of this.activeTouches.entries()) {
          this.twoFingerStartPositions.set(id, { x: pos.x, y: pos.y });
        }

        const pts = Array.from(this.activeTouches.values());
        this.lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        this.lastPinchMid = {
          x: (pts[0].x + pts[1].x) / 2,
          y: (pts[0].y + pts[1].y) / 2,
        };
      } else if (this.activeTouches.size > 2) {
        this.twoFingerTapCandidate = false;
      }
    });

    window.addEventListener('pointermove', (e: PointerEvent) => {
      if (e.pointerType !== 'touch' || !this.activeTouches.has(e.pointerId)) return;

      const prev = this.activeTouches.get(e.pointerId)!;
      this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (
        this.activeTouches.size === 1 &&
        this.transformSession &&
        e.pointerId === this.activePointerId
      ) {
        this.touchMoved = true;
        this.scheduleTransformFrame(this.toLogicalPoint(e.clientX, e.clientY, 0.5));
        return;
      }

      if (this.activeTouches.size === 1 && this.palmRejection) {
        if (this.longPressTriggered) return;

        if (
          !this.touchMoved &&
          this.touchDownPos &&
          Math.hypot(e.clientX - this.touchDownPos.x, e.clientY - this.touchDownPos.y) > 8
        ) {
          this.touchMoved = true;
          this.cancelLongPressTimer();
        }

        if (this.touchMoved) {
          this.panX += e.clientX - prev.x;
          this.panY += e.clientY - prev.y;
          this.applyViewportTransform();
        }
        return;
      }

      if (this.activeTouches.size === 2) {
        if (this.twoFingerTapCandidate) {
          const startPos = this.twoFingerStartPositions.get(e.pointerId);
          if (
            startPos &&
            Math.hypot(e.clientX - startPos.x, e.clientY - startPos.y) > TWO_FINGER_TAP_MAX_MOVE
          ) {
            this.twoFingerTapCandidate = false;
          }
        }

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

      this.cancelLongPressTimer();

      if (this.transformSession && e.pointerId === this.activePointerId) {
        this.activePointerId = null;
        this.finishTransformSession();
      } else if (
        this.activeTouches.size === 1 &&
        this.palmRejection &&
        !this.touchMoved &&
        !this.longPressTriggered &&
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
        if (this.twoFingerTapCandidate) {
          const now = performance.now();
          if (now - this.twoFingerDownTime <= TWO_FINGER_TAP_MAX_MS) {
            if (now - this.lastTwoFingerTapTime <= TWO_FINGER_DOUBLE_TAP_WINDOW_MS) {
              this.lastTwoFingerTapTime = 0;
              this.undo();
            } else {
              this.lastTwoFingerTapTime = now;
            }
          } else {
            this.lastTwoFingerTapTime = 0;
          }
          this.twoFingerTapCandidate = false;
        }

        this.touchDownPos = null;
        this.touchMoved = false;
        this.longPressTriggered = false;
        this.lastPinchDist = 0;
        this.scheduleSharpRedraw(16);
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
          const nextZoom = Math.max(0.5, Math.min(4.0, this.zoom * factor));
          const effectiveScale = nextZoom / this.zoom;

          const rect = this.viewport.getBoundingClientRect();
          const originX = e.clientX - rect.left - rect.width / 2;
          const originY = e.clientY - rect.top - rect.height / 2;

          this.panX = originX - (originX - this.panX) * effectiveScale;
          this.panY = originY - (originY - this.panY) * effectiveScale;
          this.zoom = nextZoom;
        } else {
          this.panX -= e.deltaX;
          this.panY -= e.deltaY;
        }
        this.applyViewportTransform();
      },
      { passive: false }
    );
  }

  private toLogicalPoint(clientX: number, clientY: number, pressure: number): StrokePoint {
    const rect = this.wrapper.getBoundingClientRect();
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
    return e.pointerType === 'pen' || e.pointerType === 'eraser' || e.pointerType === 'mouse';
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
      if (this.readOnly) return;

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

      if (this.selectionBox) {
        const handle = this.hitTestSelectionHandle(pt);
        if (handle) {
          this.beginTransform(handle, pt);
          return;
        }
        this.clearSelection();
      }

      if (this.currentTool === 'lasso') {
        const hitImg = this.findTopImageAt(pt);
        if (hitImg) {
          this.setSelection([], [hitImg.id]);
          this.beginTransform('move', pt);
          return;
        }

        const hitStroke = this.findTopStrokeAt(pt);
        if (hitStroke) {
          this.setSelection([hitStroke.id], []);
          this.beginTransform('move', pt);
          return;
        }

        this.lassoPoints = [{ x: pt.x, y: pt.y }];
        this.redrawActiveLayer();
        return;
      }

      if (this.currentTool === 'eraser') {
        if (!this.collabAdapter) this.pushUndoSnapshot();
        this.gestureRemovedStrokes.clear();
        this.gestureAddedStrokes.clear();
        this.didEraseInGesture = false;
        this.eraserCursorPt = { x: pt.x, y: pt.y };
        this.eraseAt(pt);
        this.redrawActiveLayer();
        return;
      }

      this.cancelHoldSnapTimer();
      this.snappedShapeSession = null;
      this.holdAnchorPoint = { x: pt.x, y: pt.y };

      this.currentStroke = {
        id: createId(),
        tool: this.currentTool,
        color: this.currentColor,
        size: this.currentTool === 'highlighter' ? this.highlighterSize : this.penSize,
        isStylus: e.pointerType === 'pen',
        points: [pt],
      };

      this.collabAdapter?.onLocalLiveStroke({
        phase: 'start',
        pageId: this.getCurrentPage().id,
        stroke: cloneStroke(this.currentStroke),
      });

      this.scheduleHoldSnap();
      this.redrawActiveLayer();
    });

    this.activeCanvas.addEventListener('pointermove', (e: PointerEvent) => {
      if (e.pointerId !== this.activePointerId || this.activeTouches.size >= 2) return;

      const coalesced =
        typeof e.getCoalescedEvents === 'function' && e.getCoalescedEvents().length > 0
          ? e.getCoalescedEvents()
          : [e];

      if (this.transformSession) {
        const lastEv = coalesced[coalesced.length - 1];
        this.scheduleTransformFrame(
          this.toLogicalPoint(lastEv.clientX, lastEv.clientY, lastEv.pressure)
        );
        return;
      }

      if (this.currentTool === 'lasso') {
        for (const ev of coalesced) {
          const p = this.toLogicalPoint(ev.clientX, ev.clientY, ev.pressure);
          this.lassoPoints.push({ x: p.x, y: p.y });
        }
        this.redrawActiveLayer();
        return;
      }

      if (this.currentTool === 'eraser') {
        let lastPt: StrokePoint | null = null;
        for (const ev of coalesced) {
          lastPt = this.toLogicalPoint(ev.clientX, ev.clientY, ev.pressure);
          this.eraseAt(lastPt);
        }
        if (lastPt) {
          this.eraserCursorPt = { x: lastPt.x, y: lastPt.y };
          this.redrawActiveLayer();
        }
        return;
      }

      if (!this.currentStroke) return;

      if (this.snappedShapeSession) {
        const lastEv = coalesced[coalesced.length - 1];
        const lastPt = this.toLogicalPoint(lastEv.clientX, lastEv.clientY, lastEv.pressure);
        this.updateSnappedShapeDrag(lastPt);
        return;
      }

      const addedPts: StrokePoint[] = [];
      for (const ev of coalesced) {
        const nextPt = this.toLogicalPoint(ev.clientX, ev.clientY, ev.pressure);
        this.currentStroke.points.push(nextPt);
        addedPts.push(nextPt);
      }
      if (this.collabAdapter && addedPts.length > 0) {
        this.collabAdapter.onLocalLiveStroke({
          phase: 'points',
          pageId: this.getCurrentPage().id,
          strokeId: this.currentStroke.id,
          points: addedPts,
        });
      }

      const latestPt = this.currentStroke.points[this.currentStroke.points.length - 1];
      if (
        !this.holdAnchorPoint ||
        Math.hypot(latestPt.x - this.holdAnchorPoint.x, latestPt.y - this.holdAnchorPoint.y) >
          HOLD_SNAP_MOVE_TOLERANCE
      ) {
        this.holdAnchorPoint = { x: latestPt.x, y: latestPt.y };
        this.scheduleHoldSnap();
      }

      this.redrawActiveLayer();
    });

    const finishPointer = (e: PointerEvent) => {
      if (e.pointerId !== this.activePointerId) return;
      this.activePointerId = null;
      this.cancelHoldSnapTimer();

      if (this.transformSession) {
        this.finishTransformSession();
        return;
      }

      if (this.currentTool === 'eraser') {
        this.eraserCursorPt = null;
        this.redrawActiveLayer();
        if (!this.didEraseInGesture) {
          if (!this.collabAdapter) this.getCurrentPage().undoStack.pop();
        } else if (this.collabAdapter) {
          const page = this.getCurrentPage();
          const removed = Array.from(this.gestureRemovedStrokes.values());
          const added = Array.from(this.gestureAddedStrokes.values()).map(cloneStroke);
          if (removed.length > 0 || added.length > 0) {
            const forward: CollabStrokePatchPayload = {
              pageId: page.id,
              upsert: added,
              removeIds: removed.map((s) => s.id),
            };
            const inverse: CollabStrokePatchPayload = {
              pageId: page.id,
              upsert: removed,
              removeIds: added.map((s) => s.id),
            };
            this.pushCollabUndo(page.id, {
              strokeForward: forward,
              strokeInverse: inverse,
            });
            this.emitCollabOp('stroke:patch', this.currentPageIndex, forward);
          }
        }
        this.gestureRemovedStrokes.clear();
        this.gestureAddedStrokes.clear();
        this.notifyHistory();
        return;
      }

      if (this.currentTool === 'lasso') {
        if (this.lassoPoints.length > 4) {
          this.selectElementsInsideLasso();
        }
        this.lassoPoints = [];
        this.redrawActiveLayer();
        return;
      }

      if (this.currentStroke && this.currentStroke.points.length > 0) {
        const snapInfo = this.snappedShapeSession;
        const committedStroke = this.currentStroke;
        this.snappedShapeSession = null;
        this.holdAnchorPoint = null;

        committedStroke.bbox = computeStrokeBBox(
          committedStroke.points,
          Math.max(8, committedStroke.size / 2),
          committedStroke.shape
        );

        const page = this.getCurrentPage();
        if (this.collabAdapter) {
          this.collabAdapter.onLocalLiveStroke({
            phase: 'end',
            pageId: page.id,
            strokeId: committedStroke.id,
          });
          page.strokes.push(committedStroke);
          if (snapInfo) {
            const freehandStroke: Stroke = {
              ...committedStroke,
              shape: undefined,
              isStylus: snapInfo.preSnapIsStylus,
              points: snapInfo.preSnapPoints,
              bbox: computeStrokeBBox(
                snapInfo.preSnapPoints,
                Math.max(8, committedStroke.size / 2)
              ),
            };
            this.pushCollabUndo(page.id, {
              strokeForward: { pageId: page.id, upsert: [cloneStroke(freehandStroke)], removeIds: [] },
              strokeInverse: { pageId: page.id, upsert: [], removeIds: [committedStroke.id] },
            });
            this.pushCollabUndo(page.id, {
              strokeForward: { pageId: page.id, upsert: [cloneStroke(committedStroke)], removeIds: [] },
              strokeInverse: { pageId: page.id, upsert: [cloneStroke(freehandStroke)], removeIds: [] },
            });
          } else {
            this.pushCollabUndo(page.id, {
              strokeForward: { pageId: page.id, upsert: [cloneStroke(committedStroke)], removeIds: [] },
              strokeInverse: { pageId: page.id, upsert: [], removeIds: [committedStroke.id] },
            });
          }
          this.emitCollabOp('stroke:patch', this.currentPageIndex, {
            pageId: page.id,
            upsert: [cloneStroke(committedStroke)],
            removeIds: [],
          });
        } else if (snapInfo) {
          this.pushUndoSnapshot();
          const freehandStroke: Stroke = {
            ...committedStroke,
            shape: undefined,
            isStylus: snapInfo.preSnapIsStylus,
            points: snapInfo.preSnapPoints,
            bbox: computeStrokeBBox(
              snapInfo.preSnapPoints,
              Math.max(8, committedStroke.size / 2)
            ),
          };
          page.strokes.push(freehandStroke);
          this.pushUndoSnapshot();
          page.strokes[page.strokes.length - 1] = committedStroke;
        } else {
          this.pushUndoSnapshot();
          page.strokes.push(committedStroke);
        }

        this.currentStroke = null;
        this.redrawStaticLayer();
        this.redrawActiveLayer();
        this.notifyAllState();
      }
    };

    this.activeCanvas.addEventListener('pointerup', finishPointer);
    this.activeCanvas.addEventListener('pointercancel', finishPointer);
  }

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

  private selectElementsInsideLasso(): void {
    const page = this.getCurrentPage();
    const lassoBBox = computeStrokeBBox(
      this.lassoPoints.map((p) => ({ x: p.x, y: p.y, pressure: 0.5 })),
      0
    );

    const matchedStrokes: string[] = [];
    for (const stroke of page.strokes) {
      if (stroke.points.length === 0) continue;
      const sb = stroke.bbox || computeStrokeBBox(stroke.points, 8, stroke.shape);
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
        matchedStrokes.push(stroke.id);
      }
    }

    const matchedImages: string[] = [];
    for (const im of page.images) {
      const cx = im.x + im.width / 2;
      const cy = im.y + im.height / 2;
      if (this.isPointInPolygon(cx, cy, this.lassoPoints)) {
        matchedImages.push(im.id);
      }
    }

    this.setSelection(matchedStrokes, matchedImages);
  }

  private eraseAt(pt: StrokePoint): void {
    const page = this.getCurrentPage();
    const radius = this.eraserSize;
    let changed = false;

    if (this.eraserMode === 'stroke' || this.eraserMode === 'highlighter') {
      const nextStrokes: Stroke[] = [];
      for (const stroke of page.strokes) {
        const matchTool =
          this.eraserMode === 'stroke' || stroke.tool === 'highlighter';
        if (matchTool && this.isPointNearStroke(stroke, pt, radius)) {
          if (this.collabAdapter) this.recordErasedStroke(stroke);
          changed = true;
        } else {
          nextStrokes.push(stroke);
        }
      }
      if (changed) {
        page.strokes = nextStrokes;
      }
    } else {
      const rebuilt: Stroke[] = [];
      for (const stroke of page.strokes) {
        const bb =
          stroke.bbox ||
          computeStrokeBBox(stroke.points, Math.max(8, stroke.size / 2), stroke.shape);
        if (
          pt.x < bb.minX - radius ||
          pt.x > bb.maxX + radius ||
          pt.y < bb.minY - radius ||
          pt.y > bb.maxY + radius
        ) {
          rebuilt.push(stroke);
          continue;
        }

        if (!this.isPointNearStroke(stroke, pt, radius)) {
          rebuilt.push(stroke);
          continue;
        }

        if (this.collabAdapter) this.recordErasedStroke(stroke);
        changed = true;
        const sourcePoints = stroke.shape
          ? sampleShapeToPoints(stroke.shape)
          : stroke.points;
        const fragments = splitPointsByEraserCircle(sourcePoints, pt, radius);

        for (const frag of fragments) {
          const fragStroke: Stroke = {
            ...stroke,
            id: createId(),
            shape: undefined,
            points: frag,
            bbox: computeStrokeBBox(frag, Math.max(8, stroke.size / 2)),
          };
          if (this.collabAdapter) this.gestureAddedStrokes.set(fragStroke.id, fragStroke);
          rebuilt.push(fragStroke);
        }
      }

      if (changed) {
        page.strokes = rebuilt;
      }
    }

    if (changed) {
      this.didEraseInGesture = true;
      this.redrawStaticLayer();
      this.callbacks.onStateDirty?.();
      this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
    }
  }

  private capturePageSnapshot(page: PageData): PageSnapshot {
    return {
      strokes: page.strokes.map((s) => ({
        ...s,
        bbox: s.bbox ? { ...s.bbox } : undefined,
        shape: cloneShape(s.shape),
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
    if (this.readOnly) return;
    const page = this.getCurrentPage();
    if (this.collabAdapter) {
      const hist = this.getPageCollabHistory(page.id);
      const entry = hist.undo.pop();
      if (!entry) return;
      hist.redo.push(entry);
      this.clearSelection();
      this.applyCollabHistoryStep(entry, 'undo');
      this.notifyAllState();
      return;
    }
    if (page.undoStack.length === 0) return;
    page.redoStack.push(this.capturePageSnapshot(page));
    this.restorePageSnapshot(page, page.undoStack.pop()!);
    this.clearSelection();
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  public redo(): void {
    if (this.readOnly) return;
    const page = this.getCurrentPage();
    if (this.collabAdapter) {
      const hist = this.getPageCollabHistory(page.id);
      const entry = hist.redo.pop();
      if (!entry) return;
      hist.undo.push(entry);
      this.clearSelection();
      this.applyCollabHistoryStep(entry, 'redo');
      this.notifyAllState();
      return;
    }
    if (page.redoStack.length === 0) return;
    page.undoStack.push(this.capturePageSnapshot(page));
    this.restorePageSnapshot(page, page.redoStack.pop()!);
    this.clearSelection();
    this.redrawStaticLayer();
    this.notifyAllState();
  }

  private getZoomedPageDims(): { zoomedW: number; zoomedH: number } {
    return {
      zoomedW: Math.max(1, Math.round(this.baseWidth * this.lastBakeZoom)),
      zoomedH: Math.max(1, Math.round(this.baseHeight * this.lastBakeZoom)),
    };
  }

  private clearCanvas(ctx: CanvasRenderingContext2D): void {
    const { zoomedW, zoomedH } = this.getZoomedPageDims();
    const w = this.visW > 0 ? this.visW : zoomedW;
    const h = this.visH > 0 ? this.visH : zoomedH;
    ctx.clearRect(this.visX, this.visY, w, h);
  }

  private drawPageImages(
    ctx: CanvasRenderingContext2D,
    images: ImageObject[],
    scaleX: number,
    scaleY: number,
    cullBounds?: BoundingBox
  ): void {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    for (const img of images) {
      if (cullBounds) {
        const icx = img.x + img.width / 2;
        const icy = img.y + img.height / 2;
        const halfDiag = Math.hypot(img.width, img.height) / 2;
        if (
          icx + halfDiag < cullBounds.minX ||
          icx - halfDiag > cullBounds.maxX ||
          icy + halfDiag < cullBounds.minY ||
          icy - halfDiag > cullBounds.maxY
        ) {
          continue;
        }
      }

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

  private drawSelectionBoxOverlay(
    ctx: CanvasRenderingContext2D,
    box: SelectionBox,
    scaleX: number,
    scaleY: number
  ): void {
    const cx = box.cx * scaleX;
    const cy = box.cy * scaleY;
    const w = box.width * scaleX;
    const h = box.height * scaleY;
    const accent = this.isCroppingImage ? '#f59e0b' : '#3b82f6';
    const liveScale = Math.max(0.25, this.zoom / Math.max(0.01, this.lastBakeZoom));

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(box.rotation);

    ctx.strokeStyle = accent;
    ctx.fillStyle = 'rgba(59, 130, 246, 0.05)';
    ctx.lineWidth = 2 / liveScale;
    if (this.isCroppingImage || this.selectedStrokeIds.size > 0) {
      ctx.setLineDash([6 / liveScale, 4 / liveScale]);
    }
    if (!this.getSingleSelectedImage()) {
      ctx.fillRect(-w / 2, -h / 2, w, h);
    }
    ctx.strokeRect(-w / 2, -h / 2, w, h);
    ctx.setLineDash([]);

    if (!this.isCroppingImage) {
      const stemH = 28 / liveScale;
      ctx.beginPath();
      ctx.moveTo(0, -h / 2);
      ctx.lineTo(0, -h / 2 - stemH);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(0, -h / 2 - stemH, 6.5 / liveScale, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.stroke();
    }

    const r = 6.5 / liveScale;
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

    const { zoomedW, zoomedH } = this.getZoomedPageDims();
    const scaleX = zoomedW / PAGE_WIDTH;
    const scaleY = zoomedH / PAGE_HEIGHT;

    if (this.transformSession !== null) {
      const page = this.getCurrentPage();
      const movingImages = page.images.filter((im) => this.selectedImageIds.has(im.id));
      this.drawPageImages(this.activeCtx, movingImages, scaleX, scaleY);

      for (const stroke of page.strokes) {
        if (this.selectedStrokeIds.has(stroke.id)) {
          renderStrokeToContext(this.activeCtx, stroke, scaleX, scaleY);
        }
      }
    }

    if (this.currentStroke) {
      renderStrokeToContext(this.activeCtx, this.currentStroke, scaleX, scaleY);
    }

    const activePageId = this.getCurrentPage().id;
    for (const remote of this.remoteLiveStrokes.values()) {
      if (remote.pageId === activePageId) {
        renderStrokeToContext(this.activeCtx, remote.stroke, scaleX, scaleY);
      }
    }

    if (this.selectionBox) {
      this.drawSelectionBoxOverlay(this.activeCtx, this.selectionBox, scaleX, scaleY);
    }

    if (this.eraserCursorPt && this.currentTool === 'eraser') {
      const liveScale = Math.max(0.25, this.zoom / Math.max(0.01, this.lastBakeZoom));
      this.activeCtx.save();
      this.activeCtx.beginPath();
      this.activeCtx.arc(
        this.eraserCursorPt.x * scaleX,
        this.eraserCursorPt.y * scaleY,
        this.eraserSize * scaleX,
        0,
        Math.PI * 2
      );
      this.activeCtx.fillStyle =
        this.eraserMode === 'highlighter'
          ? 'rgba(250, 204, 21, 0.14)'
          : 'rgba(148, 163, 184, 0.16)';
      this.activeCtx.fill();
      this.activeCtx.strokeStyle =
        this.eraserMode === 'highlighter' ? '#eab308' : '#64748b';
      this.activeCtx.lineWidth = 1.6 / liveScale;
      this.activeCtx.setLineDash([4 / liveScale, 3 / liveScale]);
      this.activeCtx.stroke();
      this.activeCtx.restore();
    }

    if (this.lassoPoints.length > 1) {
      const liveScale = Math.max(0.25, this.zoom / Math.max(0.01, this.lastBakeZoom));
      this.activeCtx.save();
      this.activeCtx.strokeStyle = '#3b82f6';
      this.activeCtx.lineWidth = 2 / liveScale;
      this.activeCtx.setLineDash([6 / liveScale, 4 / liveScale]);
      this.activeCtx.beginPath();
      this.activeCtx.moveTo(this.lassoPoints[0].x * scaleX, this.lassoPoints[0].y * scaleY);
      for (let i = 1; i < this.lassoPoints.length; i++) {
        this.activeCtx.lineTo(this.lassoPoints[i].x * scaleX, this.lassoPoints[i].y * scaleY);
      }
      this.activeCtx.stroke();
      this.activeCtx.restore();
    }
  }

  public redrawStaticLayer(): void {
    if (this.baseWidth === 0 || this.baseHeight === 0) return;
    const page = this.getCurrentPage();
    const isTransforming = this.transformSession !== null;
    const { zoomedW, zoomedH } = this.getZoomedPageDims();

    const visW = this.visW > 0 ? this.visW : zoomedW;
    const visH = this.visH > 0 ? this.visH : zoomedH;
    const cullBounds: BoundingBox = {
      minX: (this.visX / zoomedW) * PAGE_WIDTH,
      minY: (this.visY / zoomedH) * PAGE_HEIGHT,
      maxX: ((this.visX + visW) / zoomedW) * PAGE_WIDTH,
      maxY: ((this.visY + visH) / zoomedH) * PAGE_HEIGHT,
    };

    renderPageBackground(
      this.staticCtx,
      zoomedW,
      zoomedH,
      page.backgroundColor,
      page.template
    );

    if (page.pdfBackground) {
      const desiredPdfWidth = Math.round(zoomedW * this.renderDpr);
      const bitmap = this.assetManager.requestPdfPageBitmap(
        page.pdfBackground.pdfId,
        page.pdfBackground.pageNumber,
        () => {
          if (this.getCurrentPage().id === page.id) {
            this.redrawStaticLayer();
          }
        },
        desiredPdfWidth
      );
      if (bitmap) {
        this.staticCtx.imageSmoothingEnabled = true;
        this.staticCtx.imageSmoothingQuality = 'high';
        this.staticCtx.drawImage(bitmap, 0, 0, zoomedW, zoomedH);
      }
    }

    const scaleX = zoomedW / PAGE_WIDTH;
    const scaleY = zoomedH / PAGE_HEIGHT;

    const staticImages = isTransforming
      ? page.images.filter((im) => !this.selectedImageIds.has(im.id))
      : page.images;
    this.drawPageImages(this.staticCtx, staticImages, scaleX, scaleY, cullBounds);

    for (const stroke of page.strokes) {
      if (isTransforming && this.selectedStrokeIds.has(stroke.id)) continue;
      const bb =
        stroke.bbox || computeStrokeBBox(stroke.points, Math.max(8, stroke.size / 2), stroke.shape);
      if (
        bb.maxX < cullBounds.minX ||
        bb.minX > cullBounds.maxX ||
        bb.maxY < cullBounds.minY ||
        bb.minY > cullBounds.maxY
      ) {
        continue;
      }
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

  public async renderPageToCanvas(
    pageIndex: number,
    scale = 2.0
  ): Promise<HTMLCanvasElement> {
    const page = this.pages[pageIndex];
    const outW = Math.round(PAGE_WIDTH * scale);
    const outH = Math.round(PAGE_HEIGHT * scale);

    const off = document.createElement('canvas');
    off.width = outW;
    off.height = outH;
    const ctx = off.getContext('2d')!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    renderPageBackground(ctx, outW, outH, page.backgroundColor, page.template);

    if (page.pdfBackground) {
      await this.assetManager.bakePdfPages(page.pdfBackground.pdfId, [
        page.pdfBackground.pageNumber,
      ]);
      const bitmap =
        this.assetManager.requestPdfPageBitmap(
          page.pdfBackground.pdfId,
          page.pdfBackground.pageNumber,
          () => {},
          outW
        ) ||
        this.assetManager.getCachedActiveBitmap(
          page.pdfBackground.pdfId,
          page.pdfBackground.pageNumber
        );
      if (bitmap) {
        ctx.drawImage(bitmap, 0, 0, outW, outH);
      }
    }

    this.drawPageImages(ctx, page.images, scale, scale);

    for (const stroke of page.strokes) {
      renderStrokeToContext(ctx, stroke, scale, scale);
    }

    return off;
  }

  private notifyHistory(): void {
    const page = this.getCurrentPage();
    if (this.readOnly) {
      this.callbacks.onHistoryChanged(false, false);
    } else if (this.collabAdapter) {
      const hist = this.getPageCollabHistory(page.id);
      this.callbacks.onHistoryChanged(hist.undo.length > 0, hist.redo.length > 0);
    } else {
      this.callbacks.onHistoryChanged(page.undoStack.length > 0, page.redoStack.length > 0);
    }
    this.callbacks.onStateDirty?.();
  }

  private notifyAllState(): void {
    this.notifyHistory();
    this.callbacks.onPageChanged(this.currentPageIndex, this.pages.length);
  }
}

/*los cambios del paso 4 son: "Realiza estos cambios en los codigos de mi respositorio:Auth: el invitado envía auth:hello; el Host valida el token y responde auth:ok.

Snapshot inicial + manifiesto: el Host exporta engine.exportNotebookState() y assetManager.exportReferencedAssets(notebook), calcula tamaño y SHA-256 (cuando crypto.subtle está disponible) y envía sync:state (directo si ocupa <= 12 KB, o fragmentado en binario con frameKind = 0x02 si supera ese tamaño) junto con assetsManifest.

Primer pintado inmediato: el invitado ejecuta engine.importNotebookState(notebook, { force: true, applyToolState: false }) para ver páginas y trazos al instante sin pisar sus ajustes locales de lápiz ni palma.

Negociación y caché en IndexedDB: el invitado consulta su almacén pizarra-collab-assets (separado del activePdf personal para no pisar tu cuaderno local ni en pruebas con dos pestañas). Solo pide por assets:request los IDs que faltan o no coinciden en tamaño/hash.

Transferencia fragmentada secuencial: el Host (o un Editor cuando sube un activo nuevo) envía asset:start → chunks binarios <= 16 KB controlados por bufferedAmount / bufferedAmountLowThreshold → asset:end.

Persistencia y render: el invitado valida tamaño y SHA-256, guarda el Blob en IndexedDB, lo hidrata en AssetManager (sin pisar el almacenamiento primario), precarga la página PDF visible (bakePdfPages), llama engine.redrawStaticLayer(), refresca assetDrawer y responde asset:ack." solo faltan los cambios del canvas-engine y el main, busca una forma de hacerlo, aunque sea pasandome completo solo el canvas-engine y en el siguiente mensaje el main, o me pasas en este mensage un cuarto del canvas engine, en el siguiente otro cuarto y asi sucesivamente, pero que pueda completarlo sin tener que fijarme en que parte sacar cada cosa o pegar otra con tus instrucciones que son muy enredadas */