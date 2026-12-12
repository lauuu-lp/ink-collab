export const PAGE_WIDTH = 1000;
export const PAGE_HEIGHT = 1414;

export type ToolType = 'pen' | 'highlighter' | 'eraser';

export interface StrokePoint {
  x: number; // coordenada en [0 .. 1000]
  y: number; // coordenada en [0 .. 1414]
  pressure: number; // presion real del lápiz en [0.0 .. 1.0]
}

export interface Stroke {
  id: string;
  tool: 'pen' | 'highlighter';
  color: string;
  size: number;
  isStylus: boolean;
  points: StrokePoint[];
}
