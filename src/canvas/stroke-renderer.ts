import { getStroke } from 'perfect-freehand';
import type { Stroke } from '../models/stroke';

function getSvgPathFromStroke(stroke: number[][]): string {
  if (!stroke.length) return '';

  const d = stroke.reduce(
    (acc, [x0, y0], i, arr) => {
      const [x1, y1] = arr[(i + 1) % arr.length];
      acc.push(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
      return acc;
    },
    ['M', ...stroke[0], 'Q'] as (string | number)[]
  );

  d.push('Z');
  return d.join(' ');
}

export function renderStrokeToContext(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  scaleX: number,
  scaleY: number
): void {
  if (stroke.points.length === 0) return;

  const isHighlighter = stroke.tool === 'highlighter';
  const scaledPoints = stroke.points.map((p) => [
    p.x * scaleX,
    p.y * scaleY,
    p.pressure,
  ]);

  const outlinePoints = getStroke(scaledPoints, {
    size: stroke.size * scaleX,
    thinning: isHighlighter ? 0.1 : 0.55,
    smoothing: 0.5,
    streamline: 0.45,
    simulatePressure: !stroke.isStylus, // usa la presion cuando viene de un s-pen o apple pencil
  });

  const pathData = getSvgPathFromStroke(outlinePoints);
  if (!pathData) return;

  const path = new Path2D(pathData);
  ctx.save();
  ctx.fillStyle = stroke.color;
  ctx.globalAlpha = isHighlighter ? 0.35 : 1.0;
  ctx.fill(path);
  ctx.restore();
}
