import type { CanvasEngine } from "../canvas/canvas-engine";
import type { GeometricShape, Stroke, StrokePoint } from "../models/stroke";
import type { SessionManager } from "./session-manager";
import type {
  CollabEngineAdapter,
  CollabNotebookSnapshot,
  CollabOp,
  CollabOpKind,
  CollabRole,
  CollabStrokePatchPayload,
  LiveStrokeEvent,
} from "./types";

const LIVE_FLUSH_INTERVAL_MS = 33;
const FORMAT_FLUSH_INTERVAL_MS = 45;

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

function compactPoint(p: StrokePoint): StrokePoint {
  return { x: r1(p.x), y: r1(p.y), pressure: r3(p.pressure) };
}

function compactShape(shape: GeometricShape): GeometricShape {
  if (shape.kind === "line") {
    return {
      kind: "line",
      x1: r1(shape.x1),
      y1: r1(shape.y1),
      x2: r1(shape.x2),
      y2: r1(shape.y2),
    };
  }
  if (shape.kind === "polygon") {
    return {
      kind: "polygon",
      vertices: shape.vertices.map((v) => ({ x: r1(v.x), y: r1(v.y) })),
    };
  }
  return {
    kind: "ellipse",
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

function compactPatch(patch: CollabStrokePatchPayload): CollabStrokePatchPayload {
  return {
    pageId: patch.pageId,
    upsert: patch.upsert.map(compactStroke),
    removeIds: patch.removeIds,
  };
}

function compactOpPayload(kind: CollabOpKind, payload: unknown): unknown {
  if (kind === "stroke:patch" && typeof payload === "object" && payload !== null) {
    return compactPatch(payload as CollabStrokePatchPayload);
  }
  if (kind === "page:add" || kind === "page:reset") {
    const obj = payload as { page?: { strokes?: Stroke[] } };
    if (obj?.page && Array.isArray(obj.page.strokes)) {
      return {
        ...obj,
        page: {
          ...obj.page,
          strokes: obj.page.strokes.map(compactStroke),
        },
      };
    }
  }
  return payload;
}

export interface CollabBridgeOptions {
  engine: CanvasEngine;
  session: SessionManager;
  setLocalSavePaused: (paused: boolean) => void;
  setReadOnlyUI: (readOnly: boolean) => void;
  syncUIAfterCollab: () => void;
  onLog?: (text: string) => void;
}

export class CollabBridge {
  private readonly engine: CanvasEngine;
  private readonly session: SessionManager;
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

  private isGuestSession = false;

  constructor(opts: CollabBridgeOptions) {
    this.opts = opts;
    this.engine = opts.engine;
    this.session = opts.session;
  }

  handleAuthenticated(role: CollabRole): void {
    const isHost = this.session.getIsHost();
    this.isGuestSession = !isHost;

    const adapter: CollabEngineAdapter = {
      onLocalOp: (kind, pageIndex, payload) => {
        this.flushPendingFormat();
        this.session.sendOp(kind, pageIndex, compactOpPayload(kind, payload));
      },
      onLocalFormatPatch: (pageIndex, patch) => {
        this.queueFormatPatch(pageIndex, compactPatch(patch));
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
        pages: snapshot.pages.map((p) => ({
          ...p,
          strokes: p.strokes.map(compactStroke),
        })),
      };
      const ok = this.session.sendSyncState(compactSnap);
      this.opts.onLog?.(
        ok
          ? `Estado inicial enviado (${compactSnap.pages.length} pág.)`
          : "No se pudo enviar el estado inicial"
      );
    } else {
      const readOnly = role !== "editor";
      this.opts.setLocalSavePaused(true);
      this.engine.setReadOnly(readOnly);
      this.opts.setReadOnlyUI(readOnly);
    }
  }

  handleSyncState(snapshot: CollabNotebookSnapshot): void {
    this.engine.applyCollabSnapshot(snapshot);
    this.opts.syncUIAfterCollab();
    this.opts.onLog?.(
      `Cuaderno sincronizado (${snapshot.pages.length} pág. recibidas)`
    );
  }

  handleRemoteLiveStroke(event: LiveStrokeEvent): void {
    this.engine.applyRemoteLiveStroke(event);
  }

  handleRemoteOp(op: CollabOp): void {
    this.engine.applyRemoteOp(op.kind, op.payload);
    this.opts.syncUIAfterCollab();
  }

  detach(): void {
    this.clearTimers();
    this.engine.clearRemoteLiveStrokes();
    this.engine.setCollabAdapter(null);
    this.engine.setReadOnly(false);
    this.opts.setReadOnlyUI(false);
    // Si fue invitado, dejamos pausado el autoguardado para nunca pisar su cuaderno local
    if (!this.isGuestSession) {
      this.opts.setLocalSavePaused(false);
    }
    this.opts.syncUIAfterCollab();
  }

  private handleLocalLiveStroke(event: LiveStrokeEvent): void {
    if (event.phase === "start") {
      this.clearLiveBuffer();
      this.session.sendLiveStroke({
        phase: "start",
        pageId: event.pageId,
        stroke: compactStroke(event.stroke),
      });
      return;
    }

    if (event.phase === "shape") {
      this.clearLiveBuffer();
      this.session.sendLiveStroke({
        phase: "shape",
        pageId: event.pageId,
        strokeId: event.strokeId,
        shape: compactShape(event.shape),
        points: event.points.map(compactPoint),
        isStylus: event.isStylus,
      });
      return;
    }

    if (event.phase === "end") {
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
      phase: "points",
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
    this.session.sendOp("stroke:patch", pageIndex, patch);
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
    this.pendingFormat = null;
  }
}
