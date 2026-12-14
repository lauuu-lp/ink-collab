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

export interface BoundingBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface StrokePoint {
  x: number;
  y: number;
  pressure: number;
}

export interface Stroke {
  id: string;
  tool: 'pen' | 'highlighter';
  color: string;
  size: number;
  isStylus: boolean;
  points: StrokePoint[];
  bbox?: BoundingBox;
  groupId?: string;
}

export interface ImageCrop {
  sx: number; // normalizado [0 .. 1]
  sy: number; // normalizado [0 .. 1]
  sw: number; // normalizado (0 .. 1]
  sh: number; // normalizado (0 .. 1]
}

export interface ImageObject {
  id: string;
  assetId: string;
  x: number; // coordenada en [0 .. 1000]
  y: number; // coordenada en [0 .. 1414]
  width: number;
  height: number;
  rotation: number; // radianes
  crop: ImageCrop;
  groupId?: string;
}

export interface PdfBackgroundRef {
  pdfId: string;
  pageNumber: number; // 1-based
}

export interface PageSnapshot {
  strokes: Stroke[];
  images: ImageObject[];
  pdfBackground?: PdfBackgroundRef;
}

export interface PageData {
  id: string;
  template: PageTemplate;
  backgroundColor: string;
  pdfBackground?: PdfBackgroundRef;
  images: ImageObject[];
  strokes: Stroke[];
  undoStack: PageSnapshot[];
  redoStack: PageSnapshot[];
}

export interface SerializedPageData {
  id: string;
  template: PageTemplate;
  backgroundColor: string;
  pdfBackground?: PdfBackgroundRef;
  images: ImageObject[];
  strokes: Stroke[];
}

export interface SavedToolState {
  currentTool: ToolType;
  currentColor: string;
  penSize: number;
  highlighterSize: number;
  eraserSize: number;
  palmRejection: boolean;
  lockImageAspectRatio: boolean;
}

export interface SavedNotebookState {
  pages: SerializedPageData[];
  currentPageIndex: number;
  toolState?: SavedToolState;
  updatedAt: number;
}
