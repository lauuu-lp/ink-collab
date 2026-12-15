import type { GeometricShape, StrokePoint } from '../models/stroke';

export type RecognizedShapeKind =
  | 'line'
  | 'circle'
  | 'oval'
  | 'square'
  | 'rectangle'
  | 'triangle';

export interface RecognizedShapeResult {
  kind: RecognizedShapeKind;
  label: string;
  shape: GeometricShape;
  controlPoints: StrokePoint[];
}

interface Pt2D {
  x: number;
  y: number;
}

function dist(a: Pt2D, b: Pt2D): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function polylineLength(pts: Pt2D[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    len += dist(pts[i - 1], pts[i]);
  }
  return len;
}

function perpendicularDistance(pt: Pt2D, a: Pt2D, b: Pt2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return dist(pt, a);
  const t = Math.max(0, Math.min(1, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / lenSq));
  return Math.hypot(pt.x - (a.x + t * dx), pt.y - (a.y + t * dy));
}

function rdpSimplify(pts: Pt2D[], epsilon: number): Pt2D[] {
  if (pts.length <= 2) return pts.slice();
  let maxDist = 0;
  let maxIdx = 0;
  const first = pts[0];
  const last = pts[pts.length - 1];

  for (let i = 1; i < pts.length - 1; i++) {
    const d = perpendicularDistance(pts[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }

  if (maxDist > epsilon) {
    const left = rdpSimplify(pts.slice(0, maxIdx + 1), epsilon);
    const right = rdpSimplify(pts.slice(maxIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

function resampleClosedLoop(pts: Pt2D[], targetCount: number): Pt2D[] {
  const closed = [...pts, pts[0]];
  const totalLen = polylineLength(closed);
  if (totalLen === 0) return pts.slice();

  const step = totalLen / targetCount;
  const resampled: Pt2D[] = [{ x: closed[0].x, y: closed[0].y }];
  let accumulated = 0;
  let segIdx = 0;

  while (resampled.length < targetCount && segIdx < closed.length - 1) {
    const p1 = closed[segIdx];
    const p2 = closed[segIdx + 1];
    const segLen = dist(p1, p2);
    if (segLen === 0) {
      segIdx++;
      continue;
    }
    if (accumulated + segLen >= step) {
      const ratio = (step - accumulated) / segLen;
      const nx = p1.x + ratio * (p2.x - p1.x);
      const ny = p1.y + ratio * (p2.y - p1.y);
      resampled.push({ x: nx, y: ny });
      closed[segIdx] = { x: nx, y: ny };
      accumulated = 0;
    } else {
      accumulated += segLen;
      segIdx++;
    }
  }

  return resampled;
}

function polygonArea(pts: Pt2D[]): number {
  let sum = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    sum += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
  }
  return Math.abs(sum) / 2;
}

function rotateVec(x: number, y: number, angle: number): Pt2D {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return {
    x: x * c - y * s,
    y: x * s + y * c,
  };
}

function convexHull(points: Pt2D[]): Pt2D[] {
  const pts = points
    .slice()
    .sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  if (pts.length <= 3) return pts;

  const cross = (o: Pt2D, a: Pt2D, b: Pt2D) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower: Pt2D[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: Pt2D[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

interface OrientedBBox {
  cx: number;
  cy: number;
  width: number;
  height: number;
  angle: number;
}

function computeMinimumAreaOBB(loop: Pt2D[]): OrientedBBox {
  const hull = convexHull(loop);
  const candidateAngles: number[] = [0];
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const edgeAngle = Math.atan2(b.y - a.y, b.x - a.x);
    candidateAngles.push(edgeAngle);
  }

  let bestArea = Infinity;
  let bestAngle = 0;
  let bestMinX = 0;
  let bestMaxX = 0;
  let bestMinY = 0;
  let bestMaxY = 0;

  for (const rawAngle of candidateAngles) {
    const cos = Math.cos(-rawAngle);
    const sin = Math.sin(-rawAngle);
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;

    for (const p of hull) {
      const rx = p.x * cos - p.y * sin;
      const ry = p.x * sin + p.y * cos;
      if (rx < minX) minX = rx;
      if (rx > maxX) maxX = rx;
      if (ry < minY) minY = ry;
      if (ry > maxY) maxY = ry;
    }

    const w = maxX - minX;
    const h = maxY - minY;
    const area = w * h;
    if (area < bestArea) {
      bestArea = area;
      bestAngle = rawAngle;
      bestMinX = minX;
      bestMaxX = maxX;
      bestMinY = minY;
      bestMaxY = maxY;
    }
  }

  // Nivelación magnética si la figura está dentro de +-8.5 grados de la horizontal/vertical  (diabolico)
  const levelTol = (8.5 * Math.PI) / 180;
  const nearestQuarter = Math.round(bestAngle / (Math.PI / 2)) * (Math.PI / 2);
  if (Math.abs(bestAngle - nearestQuarter) <= levelTol) {
    bestAngle = nearestQuarter;
    const cos = Math.cos(-bestAngle);
    const sin = Math.sin(-bestAngle);
    bestMinX = Infinity;
    bestMinY = Infinity;
    bestMaxX = -Infinity;
    bestMaxY = -Infinity;
    for (const p of loop) {
      const rx = p.x * cos - p.y * sin;
      const ry = p.x * sin + p.y * cos;
      if (rx < bestMinX) bestMinX = rx;
      if (rx > bestMaxX) bestMaxX = rx;
      if (ry < bestMinY) bestMinY = ry;
      if (ry > bestMaxY) bestMaxY = ry;
    }
  }

  const localCx = (bestMinX + bestMaxX) / 2;
  const localCy = (bestMinY + bestMaxY) / 2;
  const worldCenter = rotateVec(localCx, localCy, bestAngle);

  return {
    cx: worldCenter.x,
    cy: worldCenter.y,
    width: bestMaxX - bestMinX,
    height: bestMaxY - bestMinY,
    angle: bestAngle,
  };
}

export function snapLineEndpoint(start: Pt2D, rawEnd: Pt2D): Pt2D {
  const dx = rawEnd.x - start.x;
  const dy = rawEnd.y - start.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return { x: rawEnd.x, y: rawEnd.y };
  let angle = Math.atan2(dy, dx);
  const snapStep = Math.PI / 4; // una fumada los 45 grados
  const snapTolerance = (6.5 * Math.PI) / 180;
  const nearestMultiple = Math.round(angle / snapStep) * snapStep;

  if (Math.abs(angle - nearestMultiple) <= snapTolerance) {
    angle = nearestMultiple;
  }

  return {
    x: start.x + Math.cos(angle) * len,
    y: start.y + Math.sin(angle) * len,
  };
}

export function getShapeControlPoints(shape: GeometricShape): StrokePoint[] {
  if (shape.kind === 'line') {
    const steps = 12;
    const pts: StrokePoint[] = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      pts.push({
        x: shape.x1 + (shape.x2 - shape.x1) * t,
        y: shape.y1 + (shape.y2 - shape.y1) * t,
        pressure: 0.5,
      });
    }
    return pts;
  }

  if (shape.kind === 'polygon') {
    const pts: StrokePoint[] = [];
    const n = shape.vertices.length;
    for (let i = 0; i < n; i++) {
      const a = shape.vertices[i];
      const b = shape.vertices[(i + 1) % n];
      for (let s = 0; s < 4; s++) {
        const t = s / 4;
        pts.push({
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t,
          pressure: 0.5,
        });
      }
    }
    return pts;
  }

  const samples = 24;
  const cosA = Math.cos(shape.rotation);
  const sinA = Math.sin(shape.rotation);
  const pts: StrokePoint[] = [];
  for (let i = 0; i < samples; i++) {
    const t = (i / samples) * Math.PI * 2;
    const lx = Math.cos(t) * shape.rx;
    const ly = Math.sin(t) * shape.ry;
    pts.push({
      x: shape.cx + lx * cosA - ly * sinA,
      y: shape.cy + lx * sinA + ly * cosA,
      pressure: 0.5,
    });
  }
  return pts;
}

export function recognizeGeometricShape(rawPoints: StrokePoint[]): RecognizedShapeResult | null {
  if (rawPoints.length < 6) return null;

  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const p of rawPoints) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }

  const bboxW = maxX - minX;
  const bboxH = maxY - minY;
  const diag = Math.hypot(bboxW, bboxH);
  if (diag < 36) return null;

  const arcLen = polylineLength(rawPoints);
  if (arcLen < 32) return null;

  const startPt = rawPoints[0];
  const endPt = rawPoints[rawPoints.length - 1];
  const endGap = dist(startPt, endPt);

  // 1. deteccion para linea recta
  const straightness = endGap / arcLen;
  if (straightness >= 0.915) {
    let maxDev = 0;
    for (const p of rawPoints) {
      const d = perpendicularDistance(p, startPt, endPt);
      if (d > maxDev) maxDev = d;
    }
    if (maxDev <= Math.max(10, endGap * 0.06)) {
      const snappedEnd = snapLineEndpoint(startPt, endPt);
      const shape: GeometricShape = {
        kind: 'line',
        x1: startPt.x,
        y1: startPt.y,
        x2: snappedEnd.x,
        y2: snappedEnd.y,
      };
      return {
        kind: 'line',
        label: 'Línea recta',
        shape,
        controlPoints: getShapeControlPoints(shape),
      };
    }
  }

  // 2. verificacion trazo contorno cerrado
  const closeThreshold = Math.max(36, arcLen * 0.24, diag * 0.32);
  if (endGap > closeThreshold) return null;

  const loop = resampleClosedLoop(rawPoints, 96);
  const area = polygonArea(loop);
  if (area <= 120) return null;

  const obb = computeMinimumAreaOBB(loop);
  if (obb.width < 18 || obb.height < 18) return null;

  const bboxFill = area / (obb.width * obb.height);
  const aspectRatio = Math.min(obb.width, obb.height) / Math.max(obb.width, obb.height);

  const rx = obb.width / 2;
  const ry = obb.height / 2;
  const minHalf = Math.min(rx, ry);

  let radialErrorSum = 0;
  let rectErrorSum = 0;
  let cornerHits = 0;
  const cornerSeen = [false, false, false, false];

  for (const p of loop) {
    const lp = rotateVec(p.x - obb.cx, p.y - obb.cy, -obb.angle);

    // error normalizado respecto a elipse 
    const normR = Math.hypot(lp.x / rx, lp.y / ry);
    radialErrorSum += Math.abs(normR - 1);

    // error normalizado para 4 lados en caso rectangulo
    const ax = Math.abs(lp.x);
    const ay = Math.abs(lp.y);
    let distRect: number;
    if (ax <= rx && ay <= ry) {
      distRect = Math.min(rx - ax, ry - ay);
    } else {
      distRect = Math.hypot(Math.max(0, ax - rx), Math.max(0, ay - ry));
    }
    rectErrorSum += distRect / minHalf;

    // verificacion de proximidad en esquinas de cuadrado, sino no hace figura
    if (ax >= rx * 0.68 && ay >= ry * 0.68) {
      const qIdx = (lp.x >= 0 ? 1 : 0) + (lp.y >= 0 ? 2 : 0);
      if (!cornerSeen[qIdx]) {
        cornerSeen[qIdx] = true;
        cornerHits++;
      }
    }
  }

  const meanRadialError = radialErrorSum / loop.length;
  const meanRectError = rectErrorSum / loop.length;

  // 3. circulo y ovalo (todas las direcciones)
  if (
    meanRadialError <= 0.135 &&
    bboxFill >= 0.62 &&
    bboxFill <= 0.88 &&
    meanRadialError <= meanRectError
  ) {
    if (aspectRatio >= 0.85) {
      const r = (rx + ry) / 2;
      const shape: GeometricShape = {
        kind: 'ellipse',
        cx: obb.cx,
        cy: obb.cy,
        rx: r,
        ry: r,
        rotation: 0,
      };
      return {
        kind: 'circle',
        label: 'Círculo',
        shape,
        controlPoints: getShapeControlPoints(shape),
      };
    }

    const shape: GeometricShape = {
      kind: 'ellipse',
      cx: obb.cx,
      cy: obb.cy,
      rx,
      ry,
      rotation: obb.angle,
    };
    return {
      kind: 'oval',
      label: 'Óvalo',
      shape,
      controlPoints: getShapeControlPoints(shape),
    };
  }

  // cuadrado y recangulo
  if (
    bboxFill >= 0.74 &&
    bboxFill <= 1.12 &&
    meanRectError <= 0.145 &&
    cornerHits >= 3
  ) {
    let finalW = obb.width;
    let finalH = obb.height;
    let kind: RecognizedShapeKind = 'rectangle';
    let label = 'Rectángulo';

    if (aspectRatio >= 0.85) {
      const side = (obb.width + obb.height) / 2;
      finalW = side;
      finalH = side;
      kind = 'square';
      label = 'Cuadrado';
    }

    const hw = finalW / 2;
    const hh = finalH / 2;
    const localCorners: Pt2D[] = [
      { x: -hw, y: -hh },
      { x: hw, y: -hh },
      { x: hw, y: hh },
      { x: -hw, y: hh },
    ];
    const vertices = localCorners.map((c) => {
      const wv = rotateVec(c.x, c.y, obb.angle);
      return { x: obb.cx + wv.x, y: obb.cy + wv.y };
    });

    const shape: GeometricShape = {
      kind: 'polygon',
      vertices,
    };
    return {
      kind,
      label,
      shape,
      controlPoints: getShapeControlPoints(shape),
    };
  }

  // triangulo
  if (bboxFill >= 0.35 && bboxFill <= 0.68) {
    const simplified = rdpSimplify([...loop, loop[0]], Math.max(12, diag * 0.085));
    const uniqueVerts = simplified.slice(0, -1);
    if (uniqueVerts.length === 3) {
      const triArea = polygonArea(uniqueVerts);
      const areaRatio = triArea > 0 ? area / triArea : 0;
      if (areaRatio >= 0.78 && areaRatio <= 1.24) {
        const shape: GeometricShape = {
          kind: 'polygon',
          vertices: uniqueVerts.map((v) => ({ x: v.x, y: v.y })),
        };
        return {
          kind: 'triangle',
          label: 'Triángulo',
          shape,
          controlPoints: getShapeControlPoints(shape),
        };
      }
    }
  }

  return null;
}
