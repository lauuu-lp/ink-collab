export const PAGE_WIDTH = 1000;
export const PAGE_HEIGHT = 1414;

export type ToolType = 'pen' | 'highlighter' | 'eraser' | 'lasso';
export type PageTemplate = 'blank' | 'lined' | 'grid' | 'dots'; 

export interface PageBgOption {
  id: string;
  label: string;
  hex: string;
}

export const PAGE_BG_OPTIONS: PageBgOption[] = [
  { id: 'white', label: 'Blanco puro', hex: '#FFFFFF' },
  { id: 'gray', label: 'Gris claro', hex: '#E6E6E6' },
  { id: 'blush', label: 'Rosa suave', hex: '#F5DDDD' },
  { id: 'ice', label: 'Celeste grisáceo', hex: '#CBDADD' },
  { id: 'cream', label: 'Crema cálido', hex: '#F4E4D7' }, 
  { id: 'black', label: 'Negro puro', hex: '#000000' },
];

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

export interface PageData {
  id: string;
  template: PageTemplate;
  backgroundColor: string;
  strokes: Stroke[];
  undoStack: Stroke[][];
  redoStack: Stroke[][];
}