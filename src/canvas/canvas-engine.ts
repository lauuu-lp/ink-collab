import { v4 as uuidv4 } from 'uuid';
import  {
  PAGE_HEIGHT,
  PAGE_WIDTH,
  type Stroke,   //si no los pongo type me salta error
  type StrokePoint,
  type ToolType,
} from '../models/stroke';
import { renderStrokeToContext } from './stroke-renderer';

export class CanvasEngine {
  private wrapper: HTMLElement;
  private staticCanvas: HTMLCanvasElement;
  private activeCanvas: HTMLCanvasElement;
  private staticCtx: CanvasRenderingContext2D;
  private activeCtx: CanvasRenderingContext2D;

  private strokes: Stroke[] = [];
  private currentStroke: Stroke | null = null;
  private activePointerId: number | null = null;

  public currentTool: ToolType = 'pen';
  public currentColor = '#111827';
  public currentSize = 4;
  public palmRejection = true; // mantengo un apartado para anualar toques que no sean con lapiz o mouse

  constructor(
    wrapper: HTMLElement,
    staticCanvas: HTMLCanvasElement,
    activeCanvas: HTMLCanvasElement
  ) {
    this.wrapper = wrapper;
    this.staticCanvas = staticCanvas;
    this.activeCanvas = activeCanvas;

    const sCtx = staticCanvas.getContext('2d');
    const aCtx = activeCanvas.getContext('2d');
    if (!sCtx || !aCtx) {
      throw new Error('No se pudo inicializar el contexto 2D del lienzo');
    }
    this.staticCtx = sCtx;
    this.activeCtx = aCtx;

    this.resize();
    window.addEventListener('resize', () => this.resize());
    this.bindPointerEvents();
  }

  public resize(): void {
    const padding = 88;
    const availW = window.innerWidth - 32;
    const availH = window.innerHeight - padding;

    const ratio = PAGE_WIDTH / PAGE_HEIGHT;
    let width = availW;
    let height = width / ratio;

    if (height > availH) {
      height = availH;
      width = height * ratio;
    }

    this.wrapper.style.width = `${Math.floor(width)}px`;
    this.wrapper.style.height = `${Math.floor(height)}px`;

    const dpr = window.devicePixelRatio || 1;
    for (const canvas of [this.staticCanvas, this.activeCanvas]) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      const ctx = canvas.getContext('2d')!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    this.redrawStaticLayer();
  }

  private toLogicalPoint(clientX: number, clientY: number, pressure: number): StrokePoint {
    const rect = this.activeCanvas.getBoundingClientRect();
    const x = ((clientX - rect.left) / rect.width) * PAGE_WIDTH;
    const y = ((clientY - rect.top) / rect.height) * PAGE_HEIGHT;
    return {
      x: Math.max(0, Math.min(PAGE_WIDTH, x)),
      y: Math.max(0, Math.min(PAGE_HEIGHT, y)),
      pressure: pressure > 0 ? pressure : 0.5,
    };
  }

  private isAllowedPointer(e: PointerEvent): boolean {
    if (!this.palmRejection) return true;
    // se permite lapiz o mouse
    return e.pointerType === 'pen' || e.pointerType === 'mouse';
  }

  private bindPointerEvents(): void {
    this.activeCanvas.addEventListener('pointerdown', (e: PointerEvent) => {
      if (!this.isAllowedPointer(e) || this.activePointerId !== null) return;

      this.activePointerId = e.pointerId;
      this.activeCanvas.setPointerCapture(e.pointerId);

      const pt = this.toLogicalPoint(e.clientX, e.clientY, e.pressure);

      if (this.currentTool === 'eraser') {
        this.eraseAt(pt);
        return;
      }

      this.currentStroke = {
        id: uuidv4(),
        tool: this.currentTool,
        color: this.currentColor,
        size: this.currentTool === 'highlighter' ? 22 : this.currentSize,
        isStylus: e.pointerType === 'pen',
        points: [pt],
      };

      this.redrawActiveLayer();
    });

    this.activeCanvas.addEventListener('pointermove', (e: PointerEvent) => {
      if (e.pointerId !== this.activePointerId) return;

      // se queda con todos los puntos intermedios que el hardware del lápiz capturó entre los fotogramas
      const coalesced =
        typeof e.getCoalescedEvents === 'function' && e.getCoalescedEvents().length > 0
          ? e.getCoalescedEvents()
          : [e];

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

    const finishStroke = (e: PointerEvent) => {
      if (e.pointerId !== this.activePointerId) return;
      this.activePointerId = null;

      if (this.currentStroke && this.currentStroke.points.length > 0) {
        this.strokes.push(this.currentStroke);
        this.currentStroke = null;
        this.clearCanvas(this.activeCtx, this.activeCanvas);
        this.redrawStaticLayer();
      }
    };

    this.activeCanvas.addEventListener('pointerup', finishStroke);
    this.activeCanvas.addEventListener('pointercancel', finishStroke);
  }

  private eraseAt(pt: StrokePoint): void {
    const radius = 24;
    const prevCount = this.strokes.length;
    this.strokes = this.strokes.filter(
      (stroke) =>
        !stroke.points.some((p) => Math.hypot(p.x - pt.x, p.y - pt.y) < radius)
    );
    if (this.strokes.length !== prevCount) {
      this.redrawStaticLayer();
    }
  }

  private clearCanvas(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement): void {
    const rect = canvas.getBoundingClientRect();
    ctx.clearRect(0, 0, rect.width, rect.height);
  }

  private redrawActiveLayer(): void {
    this.clearCanvas(this.activeCtx, this.activeCanvas);
    if (!this.currentStroke) return;

    const rect = this.activeCanvas.getBoundingClientRect();
    renderStrokeToContext(
      this.activeCtx,
      this.currentStroke,
      rect.width / PAGE_WIDTH,
      rect.height / PAGE_HEIGHT
    );
  }

  public redrawStaticLayer(): void {
    this.clearCanvas(this.staticCtx, this.staticCanvas);
    const rect = this.staticCanvas.getBoundingClientRect();
    const scaleX = rect.width / PAGE_WIDTH;
    const scaleY = rect.height / PAGE_HEIGHT;

    for (const stroke of this.strokes) {
      renderStrokeToContext(this.staticCtx, stroke, scaleX, scaleY);
    }
  }

  public undo(): void {
    if (this.strokes.length === 0) return;
    this.strokes.pop();
    this.redrawStaticLayer();
  }

  public clearAll(): void {
    this.strokes = [];
    this.redrawStaticLayer();
  }
}
