import { PAGE_HEIGHT, PAGE_WIDTH, type PageTemplate } from '../models/stroke';

export function renderPageBackground(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  backgroundColor: string,
  template: PageTemplate
): void {
  ctx.save();
  ctx.fillStyle = backgroundColor;
  ctx.fillRect(0, 0, width, height);

  if (template === 'blank') {
    ctx.restore();
    return;
  }

  const isDark = backgroundColor.toUpperCase() === '#000000';
  const lineColor = isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.12)';
  const scaleX = width / PAGE_WIDTH;
  const scaleY = height / PAGE_HEIGHT;

  if (template === 'lined') {
    const spacing = 48 * scaleY;
    const topMargin = 110 * scaleY;
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let y = topMargin; y < height - 40 * scaleY; y += spacing) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.stroke();
  } else if (template === 'grid') {
    const stepX = 40 * scaleX;
    const stepY = 40 * scaleY;
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = stepX; x < width; x += stepX) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
    }
    for (let y = stepY; y < height; y += stepY) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.stroke();
  } else if (template === 'dots') {
    const stepX = 40 * scaleX;
    const stepY = 40 * scaleY;
    const radius = Math.max(1.1, 1.5 * scaleX);
    ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(15, 23, 42, 0.24)';
    ctx.beginPath();
    for (let x = stepX; x < width; x += stepX) {
      for (let y = stepY; y < height; y += stepY) {
        ctx.moveTo(x + radius, y);
        ctx.arc(x, y, radius, 0, Math.PI * 2);
      }
    }
    ctx.fill();
  }

  ctx.restore();
}
