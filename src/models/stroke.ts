export const PAGE_WIDTH = 1000;
export const PAGE_HEIGHT = 1414;

export type ToolType = 'pen' | 'highlighter' | 'eraser' | 'lasso';
export type EraserMode = 'stroke' | 'highlighter' | 'partial';
export type PageTemplate = 'blank' | 'lined' | 'grid' | 'dots';

export interface PageBgOption {
  hex: string;
  label: string;
}

export const PAGE_BG_OPTIONS: PageBgOption[] = [
  { hex: '#FFFFFF', label: 'Blanco' },
  { hex: '#E6E6E6', label: 'Gris claro' },
  { hex: '#F5DDDD', label: 'Rosa suave' },
  { hex: '#CBDADD', label: 'Celeste grisáceo' },
  { hex: '#F4E4D7', label: 'Crema cálido' },
  { hex: '#000000', label: 'Negro' },
];

export interface StrokePoint {
  x: number;
  y: number;
  pressure: number;
}

export interface BoundingBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export type GeometricShape =
  | {
      kind: 'line';
      x1: number;
      y1: number;
      x2: number;
      y2: number;
    }
  | {
      kind: 'polygon';
      vertices: { x: number; y: number }[];
    }
  | {
      kind: 'ellipse';
      cx: number;
      cy: number;
      rx: number;
      ry: number;
      rotation: number;
    };

export interface Stroke {
  id: string;
  tool: ToolType;
  color: string;
  size: number;
  isStylus: boolean;
  points: StrokePoint[];
  bbox?: BoundingBox;
  shape?: GeometricShape;
  groupId?: string;
}

export interface ImageCrop {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export interface ImageObject {
  id: string;
  assetId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  crop: ImageCrop;
  groupId?: string;
}

export interface PdfBackgroundRef {
  pdfId: string;
  pageNumber: number;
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

export interface SavedNotebookState {
  pages: SerializedPageData[];
  currentPageIndex: number;
  toolState?: {
    currentTool: ToolType;
    currentColor: string;
    penSize: number;
    highlighterSize: number;
    eraserSize: number;
    eraserMode?: EraserMode;
    palmRejection: boolean;
    lockImageAspectRatio: boolean;
  };
  updatedAt: number;
}
