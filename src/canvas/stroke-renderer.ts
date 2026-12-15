import { getStroke } from 'perfect-freehand';
import type { Stroke } from '../models/stroke';

function renderGeometricShape(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  scaleX: number,
  scaleY: number
): void {
  const shape = stroke.shape!;
  const avgScale = (scaleX + scaleY) / 2;

  ctx.save();
  ctx.globalAlpha = stroke.tool === 'highlighter' ? 0.36 : 1;
  ctx.strokeStyle = stroke.color;
  ctx.lineWidth = Math.max(1, stroke.size * avgScale);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();

  if (shape.kind === 'line') {
    ctx.moveTo(shape.x1 * scaleX, shape.y1 * scaleY);
    ctx.lineTo(shape.x2 * scaleX, shape.y2 * scaleY);
  } else if (shape.kind === 'polygon') {
    const verts = shape.vertices;
    if (verts.length > 0) {
      ctx.moveTo(verts[0].x * scaleX, verts[0].y * scaleY);
      for (let i = 1; i < verts.length; i++) {
        ctx.lineTo(verts[i].x * scaleX, verts[i].y * scaleY);
      }
      ctx.closePath();
    }
  } else if (shape.kind === 'ellipse') {
    ctx.ellipse(
      shape.cx * scaleX,
      shape.cy * scaleY,
      Math.max(0.5, shape.rx * scaleX),
      Math.max(0.5, shape.ry * scaleY),
      shape.rotation,
      0,
      Math.PI * 2
    );
  }

  ctx.stroke();
  ctx.restore();
}

export function renderStrokeToContext(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  scaleX: number,
  scaleY: number
): void {
  if (stroke.shape) {
    renderGeometricShape(ctx, stroke, scaleX, scaleY);
    return;
  }

  if (stroke.points.length === 0) return;

  const avgScale = (scaleX + scaleY) / 2;
  const scaledPoints = stroke.points.map((p) => [p.x * scaleX, p.y * scaleY, p.pressure]);

  const outline = getStroke(scaledPoints, {
    size: stroke.size * avgScale,
    thinning: stroke.tool === 'highlighter' ? 0 : stroke.isStylus ? 0.55 : 0.35,
    smoothing: 0.5,
    streamline: 0.45,
    simulatePressure: !stroke.isStylus,
  });

  if (outline.length === 0) return;

  ctx.save();
  ctx.globalAlpha = stroke.tool === 'highlighter' ? 0.36 : 1;
  ctx.fillStyle = stroke.color;

  ctx.beginPath();
  ctx.moveTo(outline[0][0], outline[0][1]);
  for (let i = 1; i < outline.length; i++) {
    ctx.lineTo(outline[i][0], outline[i][1]);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}
