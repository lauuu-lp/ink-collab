import './style.css';
import { CanvasEngine, type SelectionSummary } from './canvas/canvas-engine';
import {
  PAGE_BG_OPTIONS,
  type EraserMode,
  type PageTemplate,
  type ToolType,
} from './models/stroke';
import { AssetManager } from './pdf/asset-manager';
import { AssetDrawer } from './ui/asset-drawer';
import { ColorPickerPopover } from './ui/color-picker';
import { NotebookStorage } from './storage/notebook-storage';
import { ICONS } from './ui/icons';
import {
  applyParsedInkArchive,
  exportNotebookToInk,
  exportNotebookToPdf,
  parseInkArchive,
  type ParsedInkArchive,
} from './export/notebook-io';

const EXTRA_ICONS = {
  copy:
    (ICONS as Record<string, string>).copy ??
    `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  cut:
    (ICONS as Record<string, string>).cut ??
    `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>`,
  paste:
    (ICONS as Record<string, string>).paste ??
    `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/></svg>`,
  group:
    (ICONS as Record<string, string>).group ??
    `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><rect x="7" y="7" width="10" height="10" rx="1"/></svg>`,
  ungroup:
    (ICONS as Record<string, string>).ungroup ??
    `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="13" width="8" height="8" rx="1"/><path d="M13 7h4a2 2 0 0 1 2 2v2"/><path d="M11 17H7a2 2 0 0 1-2-2v-2"/></svg>`,
  shapes:
    (ICONS as Record<string, string>).shapes ??
    `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="7.5" r="4.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/><path d="M17 3l4 7h-8l4-7z"/></svg>`,
  download:
    `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
  chevronDown:
    `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`,
  chevronUp:
    `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>`,
  inkFile:
    `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19l7-7 3 3-7 7-3-3z"/><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/><path d="M2 2l7.586 7.586"/><circle cx="11" cy="11" r="2"/></svg>`,
  duplicatePage:
    `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="12" height="14" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h2"/></svg>`,
};

const PENDING_INK_DB = 'pizarra-pending-import';
const PENDING_INK_STORE = 'pending';

function openPendingInkDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(PENDING_INK_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(PENDING_INK_STORE)) {
        req.result.createObjectStore(PENDING_INK_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function savePendingInkFile(file: File): Promise<void> {
  try {
    const buf = await file.arrayBuffer();
    const db = await openPendingInkDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(PENDING_INK_STORE, 'readwrite');
      tx.objectStore(PENDING_INK_STORE).put(
        { name: file.name, type: file.type, buffer: buf },
        'current'
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('No se pudo respaldar .ink temporal:', err);
  }
}

async function loadPendingInkFile(): Promise<File | null> {
  try {
    const db = await openPendingInkDB();
    const record = await new Promise<{ name: string; type: string; buffer: ArrayBuffer } | undefined>(
      (resolve, reject) => {
        const tx = db.transaction(PENDING_INK_STORE, 'readonly');
        const req = tx.objectStore(PENDING_INK_STORE).get('current');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }
    );
    db.close();
    if (!record?.buffer) return null;
    return new File([record.buffer], record.name || 'cuaderno.ink', {
      type: record.type || 'application/octet-stream',
    });
  } catch {
    return null;
  }
}

async function clearPendingInkFile(): Promise<void> {
  try {
    const db = await openPendingInkDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(PENDING_INK_STORE, 'readwrite');
      tx.objectStore(PENDING_INK_STORE).delete('current');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignorar
  }
}

const app = document.querySelector<HTMLDivElement>('#app')!;

app.innerHTML = `
  <div class="toolbar">
    <div id="toolbar-scroll" class="toolbar-scroll">
      <button type="button" id="tool-pen" class="icon-btn active" title="Lápiz">${ICONS.pen}</button>
      <button type="button" id="tool-highlighter" class="icon-btn" title="Resaltador">${ICONS.highlighter}</button>
      <button type="button" id="tool-eraser" class="icon-btn" title="Goma">${ICONS.eraser}</button>
      <button type="button" id="tool-lasso" class="icon-btn" title="Selección de lazo">${ICONS.lasso}</button>
      <button type="button" id="btn-auto-shapes" class="icon-btn active" title="Auto-formas geométricas (mantener al terminar trazo)">${EXTRA_ICONS.shapes}</button>

      <div class="tb-divider"></div>

      <button type="button" class="circle-swatch ink-preset active" data-color="#111827" style="background:#111827"></button>
      <button type="button" class="circle-swatch ink-preset" data-color="#2563EB" style="background:#2563EB"></button>
      <button type="button" class="circle-swatch ink-preset" data-color="#DC2626" style="background:#DC2626"></button>
      <button type="button" id="btn-rainbow" class="circle-swatch rainbow-swatch" title="Más colores y gotero"></button>

      <div class="tb-divider"></div>

      <button type="button" id="btn-insert" class="icon-btn" title="Insertar PDF, Imagen o archivo .ink">${ICONS.paperclip}</button>
      <button type="button" id="btn-paste" class="icon-btn hidden" title="Pegar selección">${EXTRA_ICONS.paste}</button>

      <div class="tb-divider"></div>

      <button type="button" id="btn-undo" class="icon-btn" title="Deshacer" disabled>${ICONS.undo}</button>
      <button type="button" id="btn-redo" class="icon-btn" title="Rehacer" disabled>${ICONS.redo}</button>

      <div class="tb-divider"></div>

      <button type="button" id="btn-palm" class="icon-btn active" title="Solo Lápiz/Mouse (Dedo mueve y hace zoom)">${ICONS.stylus}</button>
      <button type="button" id="btn-more" class="icon-btn" title="Estilo de página">${ICONS.dotsVertical}</button>
    </div>

    <div class="tb-divider"></div>

    <div id="download-menu-wrapper" class="download-menu-wrapper">
      <button type="button" id="btn-download-menu" class="download-trigger-btn" title="Descargar cuaderno">
        ${EXTRA_ICONS.download}
        <span class="download-btn-label">Descargar</span>
        ${EXTRA_ICONS.chevronDown}
      </button>
    </div>
  </div>

  <div id="download-popover" class="popover download-popover hidden">
    <button type="button" id="btn-export-pdf" class="insert-option-btn">
      ${ICONS.filePdf}
      <span>Descargar PDF (alta calidad)</span>
    </button>
    <button type="button" id="btn-export-ink" class="insert-option-btn">
      ${EXTRA_ICONS.inkFile}
      <span>Descargar editable (.ink)</span>
    </button>
  </div>

  <div id="insert-popover" class="popover insert-popover hidden">
    <label for="input-pdf-file" id="btn-pick-pdf" class="insert-option-btn" style="cursor:pointer">
      ${ICONS.filePdf}
      <span>Cargar PDF</span>
    </label>
    <label for="input-img-files" id="btn-pick-images" class="insert-option-btn" style="cursor:pointer">
      ${ICONS.image}
      <span>Cargar Imágenes</span>
    </label>
    <button type="button" id="btn-pick-ink" class="insert-option-btn">
      ${EXTRA_ICONS.inkFile}
      <span>Cargar archivo .ink</span>
    </button>
  </div>

  <input type="file" id="input-pdf-file" accept="application/pdf,.pdf" style="position:fixed;width:1px;height:1px;opacity:0;overflow:hidden;clip-path:inset(50%)" />
  <input type="file" id="input-img-files" accept="image/*" multiple style="position:fixed;width:1px;height:1px;opacity:0;overflow:hidden;clip-path:inset(50%)" />
  <input type="file" id="input-ink-file" accept=".ink,application/octet-stream,application/zip" style="position:fixed;width:1px;height:1px;opacity:0;overflow:hidden;clip-path:inset(50%)" />

  <div id="thickness-popover" class="popover thickness-popover hidden">
    <div class="slider-row">
      <span id="thickness-label" style="font-size:12px;color:#a1a1aa">Grosor</span>
      <input type="range" id="thickness-slider" min="1" max="40" value="4" />
      <span id="thickness-value" class="size-badge">4 px</span>
    </div>
    <div id="eraser-modes-row" class="eraser-modes-row hidden">
      <button type="button" class="eraser-mode-btn active" data-eraser-mode="stroke">Trazo</button>
      <button type="button" class="eraser-mode-btn" data-eraser-mode="partial">Parcial</button>
      <button type="button" class="eraser-mode-btn" data-eraser-mode="highlighter">Resaltador</button>
    </div>
  </div>

  <div id="style-popover" class="popover style-popover hidden">
    <div>
      <div class="section-label">Estilo de página</div>
      <div class="template-grid">
        <button type="button" class="tpl-btn active" data-tpl="blank">Vacío</button>
        <button type="button" class="tpl-btn" data-tpl="lined">Renglones</button>
        <button type="button" class="tpl-btn" data-tpl="grid">Cuadrícula</button>
        <button type="button" class="tpl-btn" data-tpl="dots">Puntos</button>
      </div>
    </div>
    <div>
      <div class="section-label">Color de fondo</div>
      <div class="bg-colors-row">
        ${PAGE_BG_OPTIONS.map(
          (bg) => `
          <button type="button" class="circle-swatch bg-preset ${bg.hex === '#FFFFFF' ? 'active' : ''}" 
                  data-bg="${bg.hex}" 
                  title="${bg.label}"
                  style="background:${bg.hex}"></button>`
        ).join('')}
      </div>
    </div>
  </div>

  <div id="viewport" class="viewport">
    <div id="zoom-stage" class="zoom-stage">
      <div id="page-wrapper" class="page-wrapper">
        <canvas id="static-canvas"></canvas>
        <canvas id="active-canvas"></canvas>
      </div>
      <button type="button" id="btn-add-page-below" class="add-page-below-btn">
        ${ICONS.plus}
        <span>Nueva página</span>
      </button>
    </div>
  </div>

  <div class="bottom-hud">
    <button type="button" id="btn-zoom-reset" class="hud-pill hidden" title="Restablecer zoom">100%</button>
    <div class="hud-pill">
      <button type="button" id="btn-prev-page" class="icon-btn" style="width:26px;height:26px">${ICONS.chevronLeft}</button>
      <span id="page-indicator" style="padding:0 6px">1 / 1</span>
      <button type="button" id="btn-next-page" class="icon-btn" style="width:26px;height:26px">${ICONS.chevronRight}</button>
      <button type="button" id="btn-toggle-drawer" class="icon-btn" style="width:28px;height:28px" title="Vista previa de páginas">
        ${ICONS.pages}
      </button>
    </div>
  </div>

  <aside id="pages-drawer" class="pages-drawer hidden">
    <div class="drawer-header">
      <span>Páginas</span>
      <div class="drawer-header-actions">
        <button type="button" id="btn-clear-all-pages" class="drawer-trash-btn" title="Eliminar todas las páginas">
          ${ICONS.trash}
        </button>
        <button type="button" id="btn-drawer-add" class="icon-btn" style="width:28px;height:28px" title="Añadir página">${ICONS.plus}</button>
      </div>
    </div>
    <div id="drawer-list" class="drawer-list"></div>
  </aside>


  <div id="selection-banner" class="floating-banner hidden" style="flex-wrap:wrap;gap:6px;max-width:94vw">
    <div id="sel-stroke-controls" class="hidden" style="display:flex;align-items:center;gap:6px">
      <button type="button" class="circle-swatch sel-ink-preset" data-color="#111827" style="width:20px;height:20px;background:#111827" title="Negro"></button>
      <button type="button" class="circle-swatch sel-ink-preset" data-color="#2563EB" style="width:20px;height:20px;background:#2563EB" title="Azul"></button>
      <button type="button" class="circle-swatch sel-ink-preset" data-color="#DC2626" style="width:20px;height:20px;background:#DC2626" title="Rojo"></button>
      <button type="button" class="circle-swatch sel-ink-preset" data-color="#16A34A" style="width:20px;height:20px;background:#16A34A" title="Verde"></button>
      <input type="color" id="sel-stroke-color-input" value="#111827" title="Color personalizado" style="width:24px;height:24px;border:none;background:transparent;padding:0;cursor:pointer" />
      <input type="range" id="sel-stroke-size-slider" min="1" max="50" value="4" title="Grosor de trazos" style="width:74px" />
      <span id="sel-stroke-size-val" class="size-badge">4 px</span>
    </div>

    <div id="sel-image-controls" class="hidden" style="display:flex;align-items:center;gap:6px">
      <button type="button" id="btn-lock-aspect" class="secondary-pill-btn" title="Activar o desactivar proporción fija">
        <span id="lock-aspect-icon">${ICONS.unlock}</span>
        <span id="lock-aspect-label">Fijar proporción</span>
      </button>
      <button type="button" id="btn-crop-image" class="secondary-pill-btn">
        ${ICONS.crop}
        <span id="crop-btn-label">Recortar</span>
      </button>
    </div>

    <button type="button" id="btn-group-selection" class="secondary-pill-btn hidden" title="Agrupar elementos">
      ${EXTRA_ICONS.group}
      <span>Agrupar</span>
    </button>
    <button type="button" id="btn-ungroup-selection" class="secondary-pill-btn hidden" title="Desagrupar elementos">
      ${EXTRA_ICONS.ungroup}
      <span>Desagrupar</span>
    </button>

    <button type="button" id="btn-copy-selection" class="secondary-pill-btn" title="Copiar (Ctrl+C)">
      ${EXTRA_ICONS.copy}
      <span>Copiar</span>
    </button>
    <button type="button" id="btn-cut-selection" class="secondary-pill-btn" title="Cortar (Ctrl+X)">
      ${EXTRA_ICONS.cut}
      <span>Cortar</span>
    </button>
    <button type="button" id="btn-delete-selection" class="danger-btn">Eliminar</button>
  </div>

  <div id="canvas-context-menu" class="popover hidden" style="position:fixed;z-index:80;min-width:175px;padding:6px;display:flex;flex-direction:column;gap:4px">
    <button type="button" id="btn-ctx-paste-internal" class="insert-option-btn">
      ${EXTRA_ICONS.paste}
      <span>Pegar aquí</span>
    </button>
    <button type="button" id="btn-ctx-paste-system" class="insert-option-btn">
      ${ICONS.image}
      <span>Pegar imagen externa</span>
    </button>
    <button type="button" id="btn-ctx-copy" class="insert-option-btn hidden">
      ${EXTRA_ICONS.copy}
      <span>Copiar selección</span>
    </button>
    <button type="button" id="btn-ctx-cut" class="insert-option-btn hidden">
      ${EXTRA_ICONS.cut}
      <span>Cortar selección</span>
    </button>
    <button type="button" id="btn-ctx-delete" class="insert-option-btn hidden" style="color:#f87171">
      ${ICONS.trash}
      <span>Eliminar selección</span>
    </button>
  </div>

  <div id="eyedropper-banner" class="floating-banner hidden">
    <span>Toca un color en la hoja para copiarlo</span>
  </div>

  <div id="pdf-modal" class="modal-backdrop hidden">
    <div class="modal-card">
      <div id="pdf-modal-title" class="modal-title">Insertar PDF</div>
      <div id="pdf-modal-desc" class="modal-desc"></div>
      <div class="modal-actions">
        <button type="button" id="btn-modal-overwrite" class="modal-btn-primary">Sobreescribir desde página actual</button>
        <button type="button" id="btn-modal-append" class="modal-btn-secondary">Agregar en página(s) nueva(s)</button>
        <button type="button" id="btn-modal-cancel" class="modal-btn-cancel">Cancelar</button>
      </div>
    </div>
  </div>

  <div id="ink-modal" class="modal-backdrop hidden">
    <div class="modal-card">
      <div id="ink-modal-title" class="modal-title">Abrir cuaderno .ink</div>
      <div id="ink-modal-desc" class="modal-desc"></div>
      <div class="modal-actions">
        <button type="button" id="btn-ink-modal-replace" class="modal-btn-primary">Reemplazar cuaderno actual</button>
        <button type="button" id="btn-ink-modal-append" class="modal-btn-secondary">Anexar páginas al final</button>
        <button type="button" id="btn-ink-modal-backup-replace" class="modal-btn-secondary">Guardar respaldo .ink y reemplazar</button>
        <button type="button" id="btn-ink-modal-cancel" class="modal-btn-cancel">Cancelar</button>
      </div>
    </div>
  </div>

  <div id="paste-modal" class="modal-backdrop hidden">
    <div class="modal-card">
      <div class="modal-title">Pegar imagen externa</div>
      <div
        id="paste-modal-zone"
        class="paste-dropzone"
        contenteditable="true"
        data-placeholder="Toca aquí y selecciona «Pegar» (o Ctrl+V)"
      ></div>
      <div class="modal-actions">
        <button type="button" id="btn-paste-modal-cancel" class="modal-btn-cancel">Cancelar</button>
      </div>
    </div>
  </div>

  <div id="status-pill" class="status-pill">Listo</div>
`;

const statusPill = document.getElementById('status-pill')!;
window.addEventListener('error', (ev) => {
  statusPill.textContent = `Error: ${ev.message}`;
  statusPill.style.color = '#f87171';
});

const toolbarScroll = document.getElementById('toolbar-scroll')!;
const downloadPopover = document.getElementById('download-popover')!;
const downloadMenuBtn = document.getElementById('btn-download-menu') as HTMLButtonElement;

const insertPopover = document.getElementById('insert-popover')!;
const thicknessPopover = document.getElementById('thickness-popover')!;
const thicknessSlider = document.getElementById('thickness-slider') as HTMLInputElement;
const thicknessValue = document.getElementById('thickness-value')!;
const thicknessLabel = document.getElementById('thickness-label')!;
const eraserModesRow = document.getElementById('eraser-modes-row')!;
const stylePopover = document.getElementById('style-popover')!;
const pagesDrawer = document.getElementById('pages-drawer')!;
const drawerList = document.getElementById('drawer-list')!;
const pageIndicator = document.getElementById('page-indicator')!;
const zoomResetBtn = document.getElementById('btn-zoom-reset')!;
const pasteToolbarBtn = document.getElementById('btn-paste')!;

const selectionBanner = document.getElementById('selection-banner')!;
const selStrokeControls = document.getElementById('sel-stroke-controls')!;
const selStrokeColorInput = document.getElementById('sel-stroke-color-input') as HTMLInputElement;
const selStrokeSizeSlider = document.getElementById('sel-stroke-size-slider') as HTMLInputElement;
const selStrokeSizeVal = document.getElementById('sel-stroke-size-val')!;

const selImageControls = document.getElementById('sel-image-controls')!;
const cropBtn = document.getElementById('btn-crop-image')!;
const cropBtnLabel = document.getElementById('crop-btn-label')!;
const lockAspectBtn = document.getElementById('btn-lock-aspect') as HTMLButtonElement;
const lockAspectIcon = document.getElementById('lock-aspect-icon')!;
const lockAspectLabel = document.getElementById('lock-aspect-label')!;
const groupSelectionBtn = document.getElementById('btn-group-selection')!;
const ungroupSelectionBtn = document.getElementById('btn-ungroup-selection')!;

const canvasContextMenu = document.getElementById('canvas-context-menu')!;
const ctxPasteInternalBtn = document.getElementById('btn-ctx-paste-internal')!;
const ctxCopyBtn = document.getElementById('btn-ctx-copy')!;
const ctxCutBtn = document.getElementById('btn-ctx-cut')!;
const ctxDeleteBtn = document.getElementById('btn-ctx-delete')!;
const eyedropperBanner = document.getElementById('eyedropper-banner')!;

const pdfModal = document.getElementById('pdf-modal')!;
const pdfModalTitle = document.getElementById('pdf-modal-title')!;
const pdfModalDesc = document.getElementById('pdf-modal-desc')!;

const inkModal = document.getElementById('ink-modal')!;
const inkModalTitle = document.getElementById('ink-modal-title')!;
const inkModalDesc = document.getElementById('ink-modal-desc')!;
const inkModalBackupBtn = document.getElementById('btn-ink-modal-backup-replace')!;

const pasteModal = document.getElementById('paste-modal')!;
const pasteModalZone = document.getElementById('paste-modal-zone')!;

let pendingPdfInsert: { pdfId: string; pageNumbers: number[] } | null = null;
let pendingInkImport: ParsedInkArchive | null = null;
let pendingContextLogicalPt: { x: number; y: number } | null = null;
let pendingManualPastePt: { x: number; y: number } | undefined;
let lastSelectionSummary: SelectionSummary | null = null;
let didToolbarDrag = false;
let drawerThumbRefreshTimer: number | null = null;
let draggedPageIndex: number | null = null;

const storage = new NotebookStorage();
const assetManager = new AssetManager(storage);
let colorPicker: ColorPickerPopover | null = null;
let assetDrawer: AssetDrawer | null = null;
let isEngineReady = false;
let saveTimer: number | null = null;
let localSavePaused = false;
let isCollabReadOnly = false;

function getNotebookTitle(): string {
  const dateTag = new Date().toISOString().slice(0, 10);
  return `cuaderno-${dateTag}`;
}

function enableHorizontalToolbarScroll(container: HTMLElement): void {
  let pointerId: number | null = null;
  let startX = 0;
  let scrollLeftStart = 0;
  let isMouseOrPen = false;

  container.addEventListener('pointerdown', (e: PointerEvent) => {
    pointerId = e.pointerId;
    startX = e.clientX;
    scrollLeftStart = container.scrollLeft;
    didToolbarDrag = false;
    isMouseOrPen = e.pointerType !== 'touch';
    if (isMouseOrPen) {
      container.classList.add('is-dragging');
    }
  });

  window.addEventListener('pointermove', (e: PointerEvent) => {
    if (e.pointerId !== pointerId) return;
    const dx = e.clientX - startX;
    if (Math.abs(dx) > 6) {
      didToolbarDrag = true;
      if (isMouseOrPen) {
        container.scrollLeft = scrollLeftStart - dx;
      }
    }
  });

  const endDrag = (e: PointerEvent) => {
    if (e.pointerId !== pointerId) return;
    pointerId = null;
    container.classList.remove('is-dragging');
    window.setTimeout(() => {
      didToolbarDrag = false;
    }, 60);
  };

  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  container.addEventListener(
    'wheel',
    (e: WheelEvent) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        container.scrollLeft += e.deltaY;
      }
    },
    { passive: false }
  );
}

enableHorizontalToolbarScroll(toolbarScroll);

async function flushSave(): Promise<void> {
  if (!isEngineReady || localSavePaused) return;
  if (saveTimer !== null) {
    window.clearTimeout(saveTimer);
    saveTimer = null;
  }
  await storage.saveNotebook(engine.exportNotebookState());
}

function scheduleSave(): void {
  if (!isEngineReady) return;
  if (saveTimer !== null) {
    window.clearTimeout(saveTimer);
  }
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    void flushSave();
  }, 300);

  if (!pagesDrawer.classList.contains('hidden')) {
    if (drawerThumbRefreshTimer !== null) {
      window.clearTimeout(drawerThumbRefreshTimer);
    }
    drawerThumbRefreshTimer = window.setTimeout(() => {
      drawerThumbRefreshTimer = null;
      if (!pagesDrawer.classList.contains('hidden')) {
        renderDrawerThumbnails();
      }
    }, 220);
  }
}

function closeContextMenu(): void {
  canvasContextMenu.classList.add('hidden');
  pendingContextLogicalPt = null;
}

function openCanvasContextMenu(
  clientX: number,
  clientY: number,
  logicalPt: { x: number; y: number }
): void {
  closeAllPopovers();
  pendingContextLogicalPt = logicalPt;

  const hasInternal = engine.hasInternalClipboard();
  const hasSel = Boolean(lastSelectionSummary?.hasSelection);

  ctxPasteInternalBtn.classList.toggle('hidden', !hasInternal);
  ctxCopyBtn.classList.toggle('hidden', !hasSel);
  ctxCutBtn.classList.toggle('hidden', !hasSel);
  ctxDeleteBtn.classList.toggle('hidden', !hasSel);

  canvasContextMenu.classList.remove('hidden');
  const menuW = canvasContextMenu.offsetWidth || 185;
  const menuH = canvasContextMenu.offsetHeight || 120;
  const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, clientX));
  const top = Math.max(8, Math.min(window.innerHeight - menuH - 8, clientY));
  canvasContextMenu.style.left = `${left}px`;
  canvasContextMenu.style.top = `${top}px`;
}

function closeAllPopovers(): void {
  downloadPopover.classList.add('hidden');
  insertPopover.classList.add('hidden');
  thicknessPopover.classList.add('hidden');
  stylePopover.classList.add('hidden');
  closeContextMenu();
  colorPicker?.close();
}

function openPdfConfirmModal(title: string, desc: string, pdfId: string, pageNumbers: number[]): void {
  pendingPdfInsert = { pdfId, pageNumbers };
  pdfModalTitle.textContent = title;
  pdfModalDesc.textContent = desc;
  pdfModal.classList.remove('hidden');
}

function openInkConfirmModal(parsed: ParsedInkArchive): void {
  pendingInkImport = parsed;
  const incomingCount = parsed.manifest.notebook.pages.length;
  const currentCount = engine.getPages().length;
  const hasExisting = engine.hasAnyContent();

  inkModalTitle.textContent = `Abrir "${parsed.fileName}" (${incomingCount} pág.)`;
  inkModalDesc.textContent = hasExisting
    ? `El cuaderno actual tiene ${currentCount} página(s). ¿Deseas reemplazarlo por completo o anexar estas páginas al final?`
    : `Este archivo contiene ${incomingCount} página(s) editables. Elige cómo cargarlo:`;
  inkModalBackupBtn.classList.toggle('hidden', !hasExisting);
  inkModal.classList.remove('hidden');
}

function syncUIAfterNotebookLoad(statusMessage: string): void {
  const activeTool = engine.currentTool;
  applyInkColor(engine.currentColor);
  selectTool(activeTool, false);
  syncEraserModeUI();

  const palmBtn = document.getElementById('btn-palm');
  if (palmBtn) palmBtn.classList.toggle('active', engine.palmRejection);

  lockAspectBtn.classList.toggle('locked', engine.lockImageAspectRatio);
  lockAspectIcon.innerHTML = engine.lockImageAspectRatio ? ICONS.lock : ICONS.unlock;
  lockAspectLabel.textContent = engine.lockImageAspectRatio
    ? 'Proporción fija'
    : 'Fijar proporción';

  syncPageStyleUI();
  assetDrawer?.refresh();
  if (!pagesDrawer.classList.contains('hidden')) {
    renderDrawerThumbnails();
  }
  scheduleSave();
  statusPill.style.color = '';
  statusPill.textContent = statusMessage;
}

function openManualPasteModal(targetLogical?: { x: number; y: number }): void {
  pendingManualPastePt = targetLogical;
  pasteModalZone.innerHTML = '';
  pasteModal.classList.remove('hidden');
  pasteModalZone.focus();
}

function closeManualPasteModal(): void {
  pendingManualPastePt = undefined;
  pasteModalZone.innerHTML = '';
  pasteModal.classList.add('hidden');
}

async function pasteFromSystemClipboard(targetLogical?: { x: number; y: number }): Promise<boolean> {
  if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
    openManualPasteModal(targetLogical);
    return false;
  }
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const imgType = item.types.find((t) => t.startsWith('image/'));
      if (imgType) {
        const blob = await item.getType(imgType);
        const ok = await engine.pasteExternalImageBlob(blob, targetLogical);
        if (ok) {
          statusPill.textContent = 'Imagen pegada';
          return true;
        }
      }
    }
    statusPill.textContent = 'No hay ninguna imagen copiada en el portapapeles';
  } catch {
    openManualPasteModal(targetLogical);
  }
  return false;
}

pasteModalZone.addEventListener('paste', async (ev: ClipboardEvent) => {
  ev.preventDefault();
  ev.stopPropagation();
  const targetPt = pendingManualPastePt;
  const items = ev.clipboardData?.items;
  if (items) {
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) {
          closeManualPasteModal();
          const ok = await engine.pasteExternalImageBlob(blob, targetPt);
          statusPill.textContent = ok ? 'Imagen pegada' : 'Error al procesar la imagen';
          return;
        }
      }
    }
  }
  closeManualPasteModal();
  statusPill.textContent = 'No se encontró ninguna imagen en el portapapeles';
});

document.getElementById('btn-paste-modal-cancel')!.addEventListener('click', closeManualPasteModal);
pasteModal.addEventListener('click', (ev) => {
  if (ev.target === pasteModal) closeManualPasteModal();
});

const engine = new CanvasEngine(
  document.getElementById('viewport')!,
  document.getElementById('zoom-stage')!,
  document.getElementById('page-wrapper')!,
  document.getElementById('static-canvas') as HTMLCanvasElement,
  document.getElementById('active-canvas') as HTMLCanvasElement,
  assetManager,
  {
    onPageChanged: (index, total) => {
      pageIndicator.textContent = `${index + 1} / ${total}`;
      syncPageStyleUI();
      if (!pagesDrawer.classList.contains('hidden')) {
        renderDrawerThumbnails();
      }
    },
    onHistoryChanged: (canUndo, canRedo) => {
      (document.getElementById('btn-undo') as HTMLButtonElement).disabled = !canUndo;
      (document.getElementById('btn-redo') as HTMLButtonElement).disabled = !canRedo;
    },
    onSelectionStateChanged: (state) => {
      lastSelectionSummary = state;
      selectionBanner.classList.toggle('hidden', !state.hasSelection);

      const hasStrokes = state.strokeCount > 0;
      selStrokeControls.classList.toggle('hidden', !hasStrokes);
      selStrokeControls.style.display = hasStrokes ? 'flex' : 'none';
      if (hasStrokes) {
        if (/^#[0-9A-Fa-f]{6}$/.test(state.sampleStrokeColor)) {
          selStrokeColorInput.value = state.sampleStrokeColor;
        }
        selStrokeSizeSlider.value = String(state.sampleStrokeSize);
        selStrokeSizeVal.textContent = `${state.sampleStrokeSize} px`;
      }

      selImageControls.classList.toggle('hidden', !state.isSingleImage);
      selImageControls.style.display = state.isSingleImage ? 'flex' : 'none';
      cropBtn.classList.toggle('active', state.isCropping);
      cropBtnLabel.textContent = state.isCropping ? 'Listo' : 'Recortar';

      lockAspectBtn.disabled = state.isCropping;
      lockAspectBtn.classList.toggle('locked', state.lockAspectRatio && !state.isCropping);
      lockAspectIcon.innerHTML = state.lockAspectRatio ? ICONS.lock : ICONS.unlock;
      lockAspectLabel.textContent = state.lockAspectRatio ? 'Proporción fija' : 'Fijar proporción';

      groupSelectionBtn.classList.toggle('hidden', !state.canGroup);
      ungroupSelectionBtn.classList.toggle('hidden', !state.canUngroup);
    },
    onClipboardChanged: (hasInternalClipboard) => {
      pasteToolbarBtn.classList.toggle('hidden', !hasInternalClipboard);
    },
    onLongPressContextMenu: (clientX, clientY, logicalPt) => {
      openCanvasContextMenu(clientX, clientY, logicalPt);
    },
    onShapeSnapped: (shapeLabel) => {
      statusPill.textContent = `Auto-forma: ${shapeLabel}`;
    },
    onZoomChanged: (zoom) => {
      const pct = Math.round(zoom * 100);
      zoomResetBtn.textContent = `${pct}%`;
      zoomResetBtn.classList.toggle('hidden', pct === 100);
    },
    onCanvasPointerDown: () => {
      closeAllPopovers();
    },
    onStateDirty: () => {
      scheduleSave();
    },
  }
);

isEngineReady = true;
syncPageStyleUI();

assetDrawer = new AssetDrawer(assetManager, {
  onInsertImage: (assetId) => {
    engine.insertImageAsset(assetId);
    statusPill.textContent = 'Imagen insertada (toca esquinas para ajustar)';
  },
  onInsertPdfPage: async (pdfId, pageNumber) => {
    const current = engine.getCurrentPage();
    if (!current.pdfBackground) {
      statusPill.textContent = `Aplicando página ${pageNumber}...`;
      await engine.applyPdfPageToCurrent(pdfId, pageNumber);
      statusPill.textContent = `Página ${pageNumber} de PDF aplicada`;
    } else {
      openPdfConfirmModal(
        `Insertar página ${pageNumber}`,
        'La página actual ya tiene un PDF de fondo. ¿Deseas reemplazarlo o agregar esta hoja como una nueva página siguiente?',
        pdfId,
        [pageNumber]
      );
    }
  },
  onInsertFullPdf: (pdfId) => {
    const visiblePages = assetManager.getVisiblePdfPages(pdfId);
    if (visiblePages.length === 0) return;
    openPdfConfirmModal(
      `Cargar PDF completo (${visiblePages.length} pág.)`,
      '¿Cómo deseas insertar todas las páginas visibles de este documento?',
      pdfId,
      visiblePages
    );
  },
  onDrawerOpened: () => {
    pagesDrawer.classList.add('hidden');
  },
  onStatusMessage: (message) => {
    statusPill.style.color = '';
    statusPill.textContent = message;
  },
});


colorPicker = new ColorPickerPopover({
  onSelectColor: (hex) => applyInkColor(hex),
  onRequestEyedropper: () => {
    eyedropperBanner.classList.remove('hidden');
    engine.startEyedropper((pickedHex) => {
      eyedropperBanner.classList.add('hidden');
      applyInkColor(pickedHex);
    });
  },
});

const pdfInput = document.getElementById('input-pdf-file') as HTMLInputElement;
const imgInput = document.getElementById('input-img-files') as HTMLInputElement;
const inkInput = document.getElementById('input-ink-file') as HTMLInputElement;

type OpenFilePickerFn = (opts?: unknown) => Promise<Array<{ getFile: () => Promise<File> }>>;
function getOpenFilePicker(): OpenFilePickerFn | undefined {
  return (window as Window & { showOpenFilePicker?: OpenFilePickerFn }).showOpenFilePicker;
}

async function handleSelectedPdfFile(file: File): Promise<void> {
  statusPill.style.color = '';
  statusPill.textContent = `Cargando ${file.name}...`;
  assetDrawer?.prepareForPdfReload(file.name);
  assetDrawer?.open();
  try {
    const pdfAsset = await assetManager.addPdfFile(file);
    assetDrawer?.refresh();
    statusPill.textContent = `PDF listo (${pdfAsset.numPages} páginas)`;
  } catch (err) {
    console.error('Error al leer el PDF:', err);
    assetDrawer?.refresh();
    statusPill.style.color = '#f87171';
    statusPill.textContent = 'Error al leer el PDF';
  }
}

async function handleSelectedImageFiles(selectedFiles: File[]): Promise<void> {
  if (selectedFiles.length === 0) return;
  statusPill.style.color = '';
  statusPill.textContent = `Procesando ${selectedFiles.length} imagen(es)...`;
  try {
    for (const file of selectedFiles) {
      await assetManager.addImageFile(file);
    }
    assetDrawer?.refresh();
    assetDrawer?.open();
    statusPill.textContent = `${selectedFiles.length} imagen(es) cargada(s)`;
  } catch (err) {
    console.error('Error al cargar imagen:', err);
    assetDrawer?.refresh();
    statusPill.style.color = '#f87171';
    statusPill.textContent = 'Error al cargar imagen';
  }
}

async function handleSelectedInkFile(file: File): Promise<void> {
  statusPill.style.color = '';
  statusPill.textContent = `Leyendo ${file.name}...`;
  try {
    await savePendingInkFile(file);
    const parsed = await parseInkArchive(file);
    openInkConfirmModal(parsed);
    statusPill.textContent = 'Selecciona cómo abrir el archivo .ink';
  } catch (err) {
    await clearPendingInkFile();
    console.error('Error leyendo .ink:', err);
    statusPill.style.color = '#f87171';
    statusPill.textContent = 'El archivo .ink está dañado o no es válido';
  }
}

document.getElementById('btn-pick-pdf')!.addEventListener('click', async (e) => {
  e.stopPropagation();
  const pickerApi = getOpenFilePicker();
  if (typeof pickerApi === 'function') {
    e.preventDefault();
    closeAllPopovers();
    try {
      const [handle] = await pickerApi({
        multiple: false,
        types: [
          {
            description: 'Documento PDF',
            accept: { 'application/pdf': ['.pdf'] },
          },
        ],
      });
      if (handle) {
        const file = await handle.getFile();
        await handleSelectedPdfFile(file);
      }
      return;
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
    }
  }
  
  requestAnimationFrame(() => closeAllPopovers());
});

document.getElementById('btn-pick-images')!.addEventListener('click', async (e) => {
  e.stopPropagation();
  const pickerApi = getOpenFilePicker();
  if (typeof pickerApi === 'function') {
    e.preventDefault();
    closeAllPopovers();
    try {
      const handles = await pickerApi({
        multiple: true,
        types: [
          {
            description: 'Imágenes',
            accept: { 'image/*': ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'] },
          },
        ],
      });
      if (handles && handles.length > 0) {
        const files = await Promise.all(handles.map((h) => h.getFile()));
        await handleSelectedImageFiles(files);
      }
      return;
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
    }
  }
  requestAnimationFrame(() => closeAllPopovers());
});

document.getElementById('btn-pick-ink')!.addEventListener('click', async (e) => {
  e.stopPropagation();
  closeAllPopovers();

  const pickerApi = getOpenFilePicker();
  if (typeof pickerApi === 'function') {
    try {
      const [handle] = await pickerApi({
        multiple: false,
        types: [
          {
            description: 'Cuaderno editable (.ink)',
            accept: { 'application/octet-stream': ['.ink'] },
          },
        ],
      });
      if (handle) {
        const file = await handle.getFile();
        await handleSelectedInkFile(file);
      }
      return;
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
    }
  }

  inkInput.value = '';
  inkInput.click();
});

pdfInput.addEventListener('change', async () => {
  const file = pdfInput.files?.[0];
  pdfInput.value = '';
  if (!file) return;
  await handleSelectedPdfFile(file);
});

imgInput.addEventListener('change', async () => {
  const files = imgInput.files ? Array.from(imgInput.files) : [];
  imgInput.value = '';
  if (files.length === 0) return;
  await handleSelectedImageFiles(files);
});

inkInput.addEventListener('change', async () => {
  const file = inkInput.files?.[0];
  inkInput.value = '';
  if (!file) return;
  await handleSelectedInkFile(file);
});

document.getElementById('btn-ink-modal-replace')!.addEventListener('click', async () => {
  const pending = pendingInkImport;
  pendingInkImport = null;
  inkModal.classList.add('hidden');
  await clearPendingInkFile();
  if (!pending) return;

  statusPill.textContent = 'Cargando cuaderno .ink...';
  try {
    await applyParsedInkArchive(pending, engine, assetManager, 'replace');
    syncUIAfterNotebookLoad(`Cuaderno .ink cargado (${engine.getPages().length} pág.)`);
  } catch (err) {
    console.error(err);
    statusPill.textContent = 'Error al cargar el archivo .ink';
  }
});

document.getElementById('btn-ink-modal-append')!.addEventListener('click', async () => {
  const pending = pendingInkImport;
  pendingInkImport = null;
  inkModal.classList.add('hidden');
  await clearPendingInkFile();
  if (!pending) return;

  const addedCount = pending.manifest.notebook.pages.length;
  statusPill.textContent = `Anexando ${addedCount} página(s)...`;
  try {
    await applyParsedInkArchive(pending, engine, assetManager, 'append');
    syncUIAfterNotebookLoad(`${addedCount} pág. anexadas (total: ${engine.getPages().length})`);
  } catch (err) {
    console.error(err);
    statusPill.textContent = 'Error al anexar el archivo .ink';
  }
});

document.getElementById('btn-ink-modal-backup-replace')!.addEventListener('click', async () => {
  const pending = pendingInkImport;
  pendingInkImport = null;
  inkModal.classList.add('hidden');
  await clearPendingInkFile();
  if (!pending) return;

  try {
    statusPill.textContent = 'Guardando respaldo .ink...';
    await exportNotebookToInk(engine, assetManager, `${getNotebookTitle()}-respaldo`);
    statusPill.textContent = 'Cargando nuevo cuaderno .ink...';
    await applyParsedInkArchive(pending, engine, assetManager, 'replace');
    syncUIAfterNotebookLoad(`Respaldo guardado y .ink cargado (${engine.getPages().length} pág.)`);
  } catch (err) {
    console.error(err);
    statusPill.textContent = 'Error durante el respaldo o carga';
  }
});

document.getElementById('btn-ink-modal-cancel')!.addEventListener('click', async () => {
  pendingInkImport = null;
  inkModal.classList.add('hidden');
  await clearPendingInkFile();
  statusPill.textContent = 'Carga cancelada';
});

document.getElementById('btn-export-pdf')!.addEventListener('click', async (e) => {
  e.stopPropagation();
  closeAllPopovers();
  downloadMenuBtn.disabled = true;
  try {
    await exportNotebookToPdf(engine, getNotebookTitle(), (curr: number, total: number) => {
      statusPill.textContent = `Exportando PDF (${curr}/${total})...`;
    });
    statusPill.textContent = 'PDF descargado';
  } catch (err) {
    console.error('Error exportando PDF:', err);
    statusPill.textContent = 'Error al generar el PDF';
  } finally {
    downloadMenuBtn.disabled = false;
  }
});

document.getElementById('btn-export-ink')!.addEventListener('click', async (e) => {
  e.stopPropagation();
  closeAllPopovers();
  downloadMenuBtn.disabled = true;
  try {
    statusPill.textContent = 'Guardando archivo .ink...';
    await exportNotebookToInk(engine, assetManager, getNotebookTitle());
    statusPill.textContent = 'Archivo .ink descargado';
  } catch (err) {
    console.error('Error exportando .ink:', err);
    statusPill.textContent = 'Error al guardar el archivo .ink';
  } finally {
    downloadMenuBtn.disabled = false;
  }
});

document.getElementById('btn-modal-overwrite')!.addEventListener('click', async () => {
  const pending = pendingPdfInsert;
  pendingPdfInsert = null;
  pdfModal.classList.add('hidden');
  if (!pending) return;

  await engine.insertPdfPages(pending.pdfId, pending.pageNumbers, 'overwrite', (done, total) => {
    statusPill.textContent = `Insertando página ${done}/${total}...`;
  });
  statusPill.textContent = 'PDF insertado';
});

document.getElementById('btn-modal-append')!.addEventListener('click', async () => {
  const pending = pendingPdfInsert;
  pendingPdfInsert = null;
  pdfModal.classList.add('hidden');
  if (!pending) return;

  await engine.insertPdfPages(pending.pdfId, pending.pageNumbers, 'append', (done, total) => {
    statusPill.textContent = `Insertando página ${done}/${total}...`;
  });
  statusPill.textContent = 'Páginas de PDF agregadas';
});

document.getElementById('btn-modal-cancel')!.addEventListener('click', () => {
  pendingPdfInsert = null;
  pdfModal.classList.add('hidden');
});

function applyInkColor(hex: string): void {
  engine.currentColor = hex;
  document.querySelectorAll<HTMLButtonElement>('.ink-preset').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.color?.toUpperCase() === hex.toUpperCase());
  });
  const rainbowBtn = document.getElementById('btn-rainbow')!;
  const isPreset = Array.from(document.querySelectorAll<HTMLButtonElement>('.ink-preset')).some(
    (b) => b.dataset.color?.toUpperCase() === hex.toUpperCase()
  );
  rainbowBtn.classList.toggle('active', !isPreset);

  if (engine.currentTool === 'eraser' || engine.currentTool === 'lasso') {
    selectTool('pen', false);
  }
  scheduleSave();
}

function syncEraserModeUI(): void {
  document.querySelectorAll<HTMLButtonElement>('.eraser-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.eraserMode === engine.eraserMode);
  });
}

const toolMap: Record<ToolType, string> = {
  pen: 'tool-pen',
  highlighter: 'tool-highlighter',
  eraser: 'tool-eraser',
  lasso: 'tool-lasso',
};

function openThicknessPopover(tool: ToolType): void {
  downloadPopover.classList.add('hidden');
  insertPopover.classList.add('hidden');
  stylePopover.classList.add('hidden');
  closeContextMenu();
  colorPicker?.close();

  const isEraser = tool === 'eraser';
  eraserModesRow.classList.toggle('hidden', !isEraser);
  if (isEraser) {
    syncEraserModeUI();
  }

  if (tool === 'pen') {
    thicknessLabel.textContent = 'Grosor lápiz';
    thicknessSlider.min = '1';
    thicknessSlider.max = '24';
  } else if (tool === 'highlighter') {
    thicknessLabel.textContent = 'Resaltador';
    thicknessSlider.min = '10';
    thicknessSlider.max = '55';
  } else if (tool === 'eraser') {
    thicknessLabel.textContent = 'Tamaño goma';
    thicknessSlider.min = '8';
    thicknessSlider.max = '65';
  }

  const currentVal = engine.getActiveToolSize();
  thicknessSlider.value = String(currentVal);
  thicknessValue.textContent = `${currentVal} px`;
  thicknessPopover.classList.remove('hidden');
}

function selectTool(tool: ToolType, showSlider = true): void {
  engine.currentTool = tool;
  if (tool !== 'lasso') {
    engine.clearSelection();
  }
  Object.entries(toolMap).forEach(([key, id]) => {
    document.getElementById(id)!.classList.toggle('active', key === tool);
  });

  if (showSlider && (tool === 'pen' || tool === 'highlighter' || tool === 'eraser')) {
    openThicknessPopover(tool);
  } else {
    closeAllPopovers();
  }
}

function syncPageStyleUI(): void {
  if (!isEngineReady) return;
  const page = engine.getCurrentPage();
  document.querySelectorAll<HTMLButtonElement>('.tpl-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tpl === page.template);
  });
  document.querySelectorAll<HTMLButtonElement>('.bg-preset').forEach((btn) => {
    btn.classList.toggle(
      'active',
      btn.dataset.bg?.toUpperCase() === page.backgroundColor.toUpperCase()
    );
  });
}

function setCollabReadOnlyUI(readOnly: boolean): void {
  isCollabReadOnly = readOnly;
  const idsToDisable = [
    'tool-pen',
    'tool-highlighter',
    'tool-eraser',
    'tool-lasso',
    'btn-auto-shapes',
    'btn-rainbow',
    'btn-insert',
    'btn-paste',
    'btn-more',
    'btn-add-page-below',
    'btn-drawer-add',
    'btn-clear-all-pages',
  ];
  for (const id of idsToDisable) {
    const el = document.getElementById(id) as HTMLButtonElement | null;
    if (el) el.disabled = readOnly;
  }
  document.querySelectorAll<HTMLButtonElement>('.ink-preset').forEach((btn) => {
    btn.disabled = readOnly;
  });
  if (readOnly) {
    closeAllPopovers();
    statusPill.textContent = 'Modo solo lectura (Visitante)';
  }
  if (!pagesDrawer.classList.contains('hidden')) {
    renderDrawerThumbnails();
  }
}

function renderDrawerThumbnails(): void {
  const pages = engine.getPages();
  const activeIdx = engine.getCurrentPageIndex();
  const total = pages.length;

  drawerList.innerHTML = pages
    .map(
      (_page, idx) => `
      <div class="thumb-card ${idx === activeIdx ? 'active' : ''}" data-idx="${idx}" draggable="${isCollabReadOnly ? 'false' : 'true'}">
        <img src="${engine.renderPageThumbnail(idx)}" alt="Página ${idx + 1}" />
        <div class="thumb-footer">
          <span class="thumb-num">Pág. ${idx + 1}</span>
          <div class="thumb-actions">
            <button type="button" class="icon-btn thumb-move-up" data-up="${idx}" ${idx === 0 || isCollabReadOnly ? 'disabled' : ''} title="Subir página">
              ${EXTRA_ICONS.chevronUp}
            </button>
            <button type="button" class="icon-btn thumb-move-down" data-down="${idx}" ${idx === total - 1 || isCollabReadOnly ? 'disabled' : ''} title="Bajar página">
              ${EXTRA_ICONS.chevronDown}
            </button>
            <button type="button" class="icon-btn thumb-dup" data-dup="${idx}" ${isCollabReadOnly ? 'disabled' : ''} title="Duplicar página">
              ${EXTRA_ICONS.duplicatePage}
            </button>
            <button type="button" class="icon-btn thumb-del" data-del="${idx}" ${isCollabReadOnly ? 'disabled' : ''} title="Eliminar página">
              ${ICONS.trash}
            </button>
          </div>
        </div>
      </div>`
    )
    .join('');
}

drawerList.addEventListener('dragstart', (e: DragEvent) => {
  if (isCollabReadOnly) return;
  const card = (e.target as HTMLElement | null)?.closest('.thumb-card') as HTMLElement | null;
  if (!card) return;
  draggedPageIndex = Number(card.dataset.idx);
  card.classList.add('is-dragging');
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(draggedPageIndex));
  }
});

drawerList.addEventListener('dragover', (e: DragEvent) => {
  if (draggedPageIndex === null) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
});

drawerList.addEventListener('drop', (e: DragEvent) => {
  e.preventDefault();
  const targetCard = (e.target as HTMLElement | null)?.closest('.thumb-card') as HTMLElement | null;
  if (targetCard && draggedPageIndex !== null) {
    const toIdx = Number(targetCard.dataset.idx);
    if (!Number.isNaN(toIdx) && toIdx !== draggedPageIndex) {
      engine.movePage(draggedPageIndex, toIdx);
      statusPill.textContent = `Página movida a posición ${toIdx + 1}`;
    }
  }
  draggedPageIndex = null;
});

drawerList.addEventListener('dragend', () => {
  draggedPageIndex = null;
  drawerList.querySelectorAll('.thumb-card.is-dragging').forEach((el) => {
    el.classList.remove('is-dragging');
  });
});

thicknessSlider.addEventListener('input', () => {
  const val = Number(thicknessSlider.value);
  engine.setActiveToolSize(val);
  thicknessValue.textContent = `${val} px`;
  scheduleSave();
});

selStrokeColorInput.addEventListener('input', () => {
  engine.updateSelectedStrokesFormat({ color: selStrokeColorInput.value.toUpperCase() });
});

selStrokeSizeSlider.addEventListener('input', () => {
  const size = Number(selStrokeSizeSlider.value);
  selStrokeSizeVal.textContent = `${size} px`;
  engine.updateSelectedStrokesFormat({ size });
});

document.getElementById('active-canvas')!.addEventListener('contextmenu', (e: MouseEvent) => {
  e.preventDefault();
  const pt = engine.getVisibleViewportCenterLogical();
  openCanvasContextMenu(e.clientX, e.clientY, pt);
});

let lastHandledTime = 0;

function handleUIAction(e: Event): void {
  const target = e.target as HTMLElement | null;
  if (!target) return;

  if (!canvasContextMenu.classList.contains('hidden') && !target.closest('#canvas-context-menu')) {
    closeContextMenu();
  }

  if (
    !downloadPopover.classList.contains('hidden') &&
    !target.closest('#download-menu-wrapper') &&
    !target.closest('#download-popover')
  ) {
    downloadPopover.classList.add('hidden');
  }

  if (
    target.id === 'active-canvas' ||
    target.tagName === 'INPUT' ||
    target.tagName === 'LABEL' ||
    target.closest('#insert-popover') ||
    target.closest('#download-popover') ||
    target.closest('#assets-drawer') ||
    target.closest('#btn-left-drawer-tab') ||
    target.closest('#pdf-modal') ||
    target.closest('#ink-modal') ||
    target.closest('#paste-modal') ||
    target.closest('#collab-debug-panel')
  ) {
    return;
  }

  const btn = target.closest('button, .thumb-card') as HTMLElement | null;
  if (!btn) return;

  if (btn.closest('#toolbar-scroll')) {
    if (e.type === 'pointerdown' || didToolbarDrag) return;
  }

  if (btn.id === 'btn-ctx-paste-system' && e.type === 'pointerdown') {
    return;
  }

  const now = Date.now();
  if (now - lastHandledTime < 260) return;
  lastHandledTime = now;

  if (e.cancelable) e.preventDefault();
  e.stopPropagation();

  const allowedInReadOnly =
    btn.id === 'btn-download-menu' ||
    btn.id === 'btn-prev-page' ||
    btn.id === 'btn-next-page' ||
    btn.id === 'btn-toggle-drawer' ||
    btn.id === 'btn-zoom-reset' ||
    btn.id === 'btn-palm' ||
    btn.classList.contains('thumb-card');

  if (isCollabReadOnly && !allowedInReadOnly) {
    return;
  }

  if (btn.id === 'btn-download-menu') {
    insertPopover.classList.add('hidden');
    thicknessPopover.classList.add('hidden');
    stylePopover.classList.add('hidden');
    closeContextMenu();
    colorPicker?.close();

    const willOpen = downloadPopover.classList.contains('hidden');
    downloadPopover.classList.toggle('hidden', !willOpen);
    if (willOpen) {
      const rect = downloadMenuBtn.getBoundingClientRect();
      downloadPopover.style.position = 'fixed';
      downloadPopover.style.top = `${Math.round(rect.bottom + 8)}px`;
      downloadPopover.style.right = `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`;
      downloadPopover.style.left = 'auto';
      downloadPopover.style.transform = 'none';
    }
    return;
  }

  if (btn.classList.contains('eraser-mode-btn')) {
    const mode = btn.dataset.eraserMode as EraserMode;
    engine.eraserMode = mode;
    syncEraserModeUI();
    scheduleSave();
    const labels: Record<EraserMode, string> = {
      stroke: 'Goma: Trazo completo',
      partial: 'Goma: Borrador parcial',
      highlighter: 'Goma: Solo resaltador',
    };
    statusPill.textContent = labels[mode];
    return;
  }

  if (btn.id === 'tool-pen') return selectTool('pen', true);
  if (btn.id === 'tool-highlighter') return selectTool('highlighter', true);
  if (btn.id === 'tool-eraser') return selectTool('eraser', true);
  if (btn.id === 'tool-lasso') return selectTool('lasso', false);

  if (btn.id === 'btn-auto-shapes') {
    engine.autoShapes = !engine.autoShapes;
    btn.classList.toggle('active', engine.autoShapes);
    statusPill.textContent = engine.autoShapes
      ? 'Auto-formas activadas (mantener al cerrar trazo)'
      : 'Auto-formas desactivadas';
    return;
  }

  if (btn.classList.contains('ink-preset')) {
    closeAllPopovers();
    return applyInkColor(btn.dataset.color!);
  }

  if (btn.id === 'btn-rainbow') {
    downloadPopover.classList.add('hidden');
    insertPopover.classList.add('hidden');
    thicknessPopover.classList.add('hidden');
    stylePopover.classList.add('hidden');
    closeContextMenu();
    colorPicker?.toggle(engine.currentColor);
    return;
  }

  if (btn.id === 'btn-insert') {
    downloadPopover.classList.add('hidden');
    thicknessPopover.classList.add('hidden');
    stylePopover.classList.add('hidden');
    closeContextMenu();
    colorPicker?.close();
    insertPopover.classList.toggle('hidden');
    return;
  }

  if (btn.id === 'btn-paste') {
    if (engine.pasteInternalClipboard()) {
      statusPill.textContent = 'Pegado';
    }
    return;
  }

  if (btn.id === 'btn-undo') return engine.undo();
  if (btn.id === 'btn-redo') return engine.redo();

  if (btn.id === 'btn-palm') {
    engine.palmRejection = !engine.palmRejection;
    btn.classList.toggle('active', engine.palmRejection);
    statusPill.textContent = engine.palmRejection
      ? 'Solo Lápiz/Mouse (Dedo: mover/zoom)'
      : 'Dedo también dibuja';
    scheduleSave();
    return;
  }

  if (btn.id === 'btn-more') {
    downloadPopover.classList.add('hidden');
    insertPopover.classList.add('hidden');
    thicknessPopover.classList.add('hidden');
    closeContextMenu();
    colorPicker?.close();
    syncPageStyleUI();
    stylePopover.classList.toggle('hidden');
    return;
  }

  if (btn.classList.contains('tpl-btn')) {
    const page = engine.getCurrentPage();
    return engine.setPageStyle(btn.dataset.tpl as PageTemplate, page.backgroundColor);
  }

  if (btn.classList.contains('bg-preset')) {
    const page = engine.getCurrentPage();
    const newBg = btn.dataset.bg!;
    engine.setPageStyle(page.template, newBg);
    if (newBg === '#000000' && engine.currentColor === '#111827') {
      applyInkColor('#FFFFFF');
    } else if (newBg !== '#000000' && engine.currentColor === '#FFFFFF') {
      applyInkColor('#111827');
    }
    return;
  }
  if (btn.id === 'btn-clear-all-pages') {
    engine.resetToSingleBlankPage();
    syncPageStyleUI();
    renderDrawerThumbnails();
    statusPill.style.color = '';
    statusPill.textContent = 'Páginas eliminadas (1 página en blanco)';
    return;
  }


  if (btn.id === 'btn-add-page-below' || btn.id === 'btn-drawer-add') {
    return engine.addPage();
  }

  if (btn.id === 'btn-prev-page') {
    return engine.goToPage(engine.getCurrentPageIndex() - 1);
  }

  if (btn.id === 'btn-next-page') {
    return engine.goToPage(engine.getCurrentPageIndex() + 1);
  }

  if (btn.id === 'btn-toggle-drawer') {
    pagesDrawer.classList.toggle('hidden');
    if (!pagesDrawer.classList.contains('hidden')) {
      assetDrawer?.close();
      renderDrawerThumbnails();
    }
    return;
  }

  if (btn.classList.contains('thumb-move-up')) {
    const idx = Number(btn.dataset.up);
    engine.movePage(idx, idx - 1);
    return;
  }

  if (btn.classList.contains('thumb-move-down')) {
    const idx = Number(btn.dataset.down);
    engine.movePage(idx, idx + 1);
    return;
  }

  if (btn.classList.contains('thumb-dup')) {
    const idx = Number(btn.dataset.dup);
    engine.duplicatePage(idx);
    statusPill.textContent = `Página ${idx + 1} duplicada`;
    return;
  }

  if (btn.classList.contains('thumb-del')) {
    return engine.deletePage(Number(btn.dataset.del));
  }

  if (btn.classList.contains('thumb-card')) {
    return engine.goToPage(Number(btn.dataset.idx));
  }

  if (btn.id === 'btn-zoom-reset') {
    return engine.resetZoom();
  }

  if (btn.classList.contains('sel-ink-preset')) {
    engine.updateSelectedStrokesFormat({ color: btn.dataset.color! });
    return;
  }

  if (btn.id === 'btn-lock-aspect') {
    return engine.toggleImageAspectLock();
  }

  if (btn.id === 'btn-crop-image') {
    return engine.toggleImageCropMode();
  }

  if (btn.id === 'btn-group-selection') {
    engine.groupSelection();
    statusPill.textContent = 'Elementos agrupados';
    return;
  }

  if (btn.id === 'btn-ungroup-selection') {
    engine.ungroupSelection();
    statusPill.textContent = 'Elementos desagrupados';
    return;
  }

  if (btn.id === 'btn-copy-selection') {
    if (engine.copySelection()) {
      statusPill.textContent = 'Selección copiada';
    }
    return;
  }

  if (btn.id === 'btn-cut-selection') {
    if (engine.cutSelection()) {
      statusPill.textContent = 'Selección cortada';
    }
    return;
  }

  if (btn.id === 'btn-delete-selection') {
    return engine.deleteSelection();
  }

  if (btn.id === 'btn-ctx-paste-internal') {
    const pt = pendingContextLogicalPt ?? undefined;
    closeContextMenu();
    if (engine.pasteInternalClipboard(pt)) {
      statusPill.textContent = 'Pegado';
    }
    return;
  }

  if (btn.id === 'btn-ctx-paste-system') {
    const pt = pendingContextLogicalPt ?? undefined;
    closeContextMenu();
    void pasteFromSystemClipboard(pt);
    return;
  }

  if (btn.id === 'btn-ctx-copy') {
    closeContextMenu();
    if (engine.copySelection()) {
      statusPill.textContent = 'Selección copiada';
    }
    return;
  }

  if (btn.id === 'btn-ctx-cut') {
    closeContextMenu();
    if (engine.cutSelection()) {
      statusPill.textContent = 'Selección cortada';
    }
    return;
  }

  if (btn.id === 'btn-ctx-delete') {
    closeContextMenu();
    engine.deleteSelection();
    return;
  }
}

document.addEventListener('pointerdown', handleUIAction, true);
document.addEventListener('click', handleUIAction, true);

window.addEventListener('keydown', (e: KeyboardEvent) => {
  const active = document.activeElement as HTMLElement | null;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) {
    return;
  }
  if (isCollabReadOnly && e.key !== 'Escape') return;

  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) engine.redo();
    else engine.undo();
    return;
  }
  if (mod && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    engine.redo();
    return;
  }
  if (mod && e.key.toLowerCase() === 'c') {
    if (engine.copySelection()) {
      e.preventDefault();
      statusPill.textContent = 'Selección copiada';
    }
    return;
  }
  if (mod && e.key.toLowerCase() === 'x') {
    if (engine.cutSelection()) {
      e.preventDefault();
      statusPill.textContent = 'Selección cortada';
    }
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && lastSelectionSummary?.hasSelection) {
    e.preventDefault();
    engine.deleteSelection();
    return;
  }
  if (e.key === 'Escape') {
    closeAllPopovers();
    closeManualPasteModal();
    pendingInkImport = null;
    inkModal.classList.add('hidden');
    void clearPendingInkFile();
    engine.clearSelection();
  }
});

window.addEventListener('paste', async (e: ClipboardEvent) => {
  const active = document.activeElement as HTMLElement | null;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) {
    return;
  }
  if (isCollabReadOnly) return;

  const items = e.clipboardData?.items;
  if (items) {
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) {
          e.preventDefault();
          const ok = await engine.pasteExternalImageBlob(blob);
          if (ok) statusPill.textContent = 'Imagen pegada';
          return;
        }
      }
    }
  }

  if (engine.hasInternalClipboard()) {
    e.preventDefault();
    if (engine.pasteInternalClipboard()) {
      statusPill.textContent = 'Pegado';
    }
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    void flushSave();
  }
});

window.addEventListener('pagehide', () => {
  void flushSave();
});

(async () => {
  await assetManager.restoreFromStorage();
  assetDrawer?.refresh();

  const params = new URLSearchParams(window.location.search);
  const isGuestRoomUrl = params.has('room');

  if (isGuestRoomUrl) {
    localSavePaused = true;
    statusPill.textContent = 'Enlace de sala detectado — pulsa Unirse';
  } else {
    const savedNotebook = await storage.loadNotebook();
    if (savedNotebook && savedNotebook.pages.length > 0) {
      engine.importNotebookState(savedNotebook);
      syncUIAfterNotebookLoad(`Sesión restaurada (${engine.getPages().length} pág.)`);
    }

    const recoveredInkFile = await loadPendingInkFile();
    if (recoveredInkFile) {
      try {
        const parsed = await parseInkArchive(recoveredInkFile);
        openInkConfirmModal(parsed);
        statusPill.textContent = 'Selecciona cómo abrir el archivo .ink';
      } catch {
        await clearPendingInkFile();
      }
    }
  }

  if (params.has('test-collab')) {
    void import('./collab/debug-panel').then(({ mountCollabDebugPanel }) => {
      mountCollabDebugPanel({
        engine,
        assetManager,
        setLocalSavePaused: (paused) => {
          localSavePaused = paused;
        },
        setReadOnlyUI: setCollabReadOnlyUI,
        syncUIAfterCollab: () => {
          syncPageStyleUI();
          if (!pagesDrawer.classList.contains('hidden')) {
            renderDrawerThumbnails();
          }
        },
        onAssetsUpdated: () => {
          assetDrawer?.refresh();
        },
      });
    });
  }
})();