import './style.css';
import { CanvasEngine } from './canvas/canvas-engine';
import {
  PAGE_BG_OPTIONS,
  type PageTemplate,
  type ToolType,
} from './models/stroke';
import { AssetManager } from './pdf/asset-manager';
import { AssetDrawer } from './ui/asset-drawer';
import { ColorPickerPopover } from './ui/color-picker';
import { NotebookStorage } from './storage/notebook-storage';
import { ICONS } from './ui/icons';

const app = document.querySelector<HTMLDivElement>('#app')!;

app.innerHTML = `
  <div class="toolbar">
    <button id="tool-pen" class="icon-btn active" title="Lápiz">${ICONS.pen}</button>
    <button id="tool-highlighter" class="icon-btn" title="Resaltador">${ICONS.highlighter}</button>
    <button id="tool-eraser" class="icon-btn" title="Goma">${ICONS.eraser}</button>
    <button id="tool-lasso" class="icon-btn" title="Selección de lazo">${ICONS.lasso}</button>

    <div class="tb-divider"></div>

    <button class="circle-swatch ink-preset active" data-color="#111827" style="background:#111827"></button>
    <button class="circle-swatch ink-preset" data-color="#2563EB" style="background:#2563EB"></button>
    <button class="circle-swatch ink-preset" data-color="#DC2626" style="background:#DC2626"></button>
    <button id="btn-rainbow" class="circle-swatch rainbow-swatch" title="Más colores y gotero"></button>

    <div class="tb-divider"></div>

    <button id="btn-insert" class="icon-btn" title="Insertar PDF o Imagen">${ICONS.paperclip}</button>

    <div class="tb-divider"></div>

    <button id="btn-undo" class="icon-btn" title="Deshacer" disabled>${ICONS.undo}</button>
    <button id="btn-redo" class="icon-btn" title="Rehacer" disabled>${ICONS.redo}</button>

    <div class="tb-divider"></div>

    <button id="btn-palm" class="icon-btn active" title="Solo Lápiz/Mouse (Dedo mueve y hace zoom)">${ICONS.stylus}</button>
    <button id="btn-more" class="icon-btn" title="Estilo de página">${ICONS.dotsVertical}</button>
  </div>

  <!-- Menú desplegable de Inserción (PDF / Imágenes) -->
  <div id="insert-popover" class="popover insert-popover hidden">
    <button id="btn-pick-pdf" class="insert-option-btn">
      ${ICONS.filePdf}
      <span>Cargar PDF</span>
    </button>
    <button id="btn-pick-images" class="insert-option-btn">
      ${ICONS.image}
      <span>Cargar Imágenes</span>
    </button>
  </div>

  <input type="file" id="input-pdf-file" accept="application/pdf" class="hidden" />
  <input type="file" id="input-img-files" accept="image/*" multiple class="hidden" />

  <!-- Desplazador horizontal de grosor -->
  <div id="thickness-popover" class="popover thickness-popover hidden">
    <div class="slider-row">
      <span id="thickness-label" style="font-size:12px;color:#a1a1aa">Grosor</span>
      <input type="range" id="thickness-slider" min="1" max="40" value="4" />
      <span id="thickness-value" class="size-badge">4 px</span>
    </div>
  </div>

  <!-- Menú de Estilo de Página (3 puntitos) -->
  <div id="style-popover" class="popover style-popover hidden">
    <div>
      <div class="section-label">Estilo de página</div>
      <div class="template-grid">
        <button class="tpl-btn active" data-tpl="blank">Vacío</button>
        <button class="tpl-btn" data-tpl="lined">Renglones</button>
        <button class="tpl-btn" data-tpl="grid">Cuadrícula</button>
        <button class="tpl-btn" data-tpl="dots">Puntos</button>
      </div>
    </div>
    <div>
      <div class="section-label">Color de fondo</div>
      <div class="bg-colors-row">
        ${PAGE_BG_OPTIONS.map(
          (bg) => `
          <button class="circle-swatch bg-preset ${bg.hex === '#FFFFFF' ? 'active' : ''}" 
                  data-bg="${bg.hex}" 
                  title="${bg.label}"
                  style="background:${bg.hex}"></button>`
        ).join('')}
      </div>
    </div>
  </div>

  <!-- Área principal con Zoom y Paneo -->
  <div id="viewport" class="viewport">
    <div id="zoom-stage" class="zoom-stage">
      <div id="page-wrapper" class="page-wrapper">
        <canvas id="static-canvas"></canvas>
        <canvas id="active-canvas"></canvas>
      </div>
      <button id="btn-add-page-below" class="add-page-below-btn">
        ${ICONS.plus}
        <span>Nueva página</span>
      </button>
    </div>
  </div>

  <!-- Navegador de páginas compacto abajo a la derecha -->
  <div class="bottom-hud">
    <button id="btn-zoom-reset" class="hud-pill hidden" title="Restablecer zoom">100%</button>
    <div class="hud-pill">
      <button id="btn-prev-page" class="icon-btn" style="width:26px;height:26px">${ICONS.chevronLeft}</button>
      <span id="page-indicator" style="padding:0 6px">1 / 1</span>
      <button id="btn-next-page" class="icon-btn" style="width:26px;height:26px">${ICONS.chevronRight}</button>
      <button id="btn-toggle-drawer" class="icon-btn" style="width:28px;height:28px" title="Vista previa de páginas">
        ${ICONS.pages}
      </button>
    </div>
  </div>

  <!-- Panel lateral derecho de miniaturas -->
  <aside id="pages-drawer" class="pages-drawer hidden">
    <div class="drawer-header">
      <span>Páginas</span>
      <button id="btn-drawer-add" class="icon-btn" style="width:28px;height:28px" title="Añadir página">${ICONS.plus}</button>
    </div>
    <div id="drawer-list" class="drawer-list"></div>
  </aside>

  <!-- Banners flotantes -->
  <div id="selection-banner" class="floating-banner hidden">
    <span>Arrastra para mover</span>
    <button id="btn-delete-selection" class="danger-btn">Eliminar</button>
  </div>

 <div id="image-banner" class="floating-banner hidden">
  <button id="btn-lock-aspect" class="secondary-pill-btn" title="Activar o desactivar proporción fija">
    <span id="lock-aspect-icon">${ICONS.unlock}</span>
    <span id="lock-aspect-label">Fijar proporción</span>
  </button>
  <button id="btn-crop-image" class="secondary-pill-btn">
    ${ICONS.crop}
    <span id="crop-btn-label">Recortar</span>
  </button>
  <button id="btn-delete-image" class="danger-btn">Eliminar</button>
</div>



  <div id="eyedropper-banner" class="floating-banner hidden">
    <span>Toca un color en la hoja para copiarlo</span>
  </div>

  <!-- Modal de confirmación para inserción de PDF -->
  <div id="pdf-modal" class="modal-backdrop hidden">
    <div class="modal-card">
      <div id="pdf-modal-title" class="modal-title">Insertar PDF</div>
      <div id="pdf-modal-desc" class="modal-desc"></div>
      <div class="modal-actions">
        <button id="btn-modal-overwrite" class="modal-btn-primary">Sobreescribir desde página actual</button>
        <button id="btn-modal-append" class="modal-btn-secondary">Agregar en página(s) nueva(s)</button>
        <button id="btn-modal-cancel" class="modal-btn-cancel">Cancelar</button>
      </div>
    </div>
  </div>

  <div id="status-pill" class="status-pill">Bloque 1 listo</div>
`;

const statusPill = document.getElementById('status-pill')!;
window.addEventListener('error', (ev) => {
  statusPill.textContent = `Error: ${ev.message}`;
  statusPill.style.color = '#f87171';
});

const insertPopover = document.getElementById('insert-popover')!;
const thicknessPopover = document.getElementById('thickness-popover')!;
const thicknessSlider = document.getElementById('thickness-slider') as HTMLInputElement;
const thicknessValue = document.getElementById('thickness-value')!;
const thicknessLabel = document.getElementById('thickness-label')!;
const stylePopover = document.getElementById('style-popover')!;
const pagesDrawer = document.getElementById('pages-drawer')!;
const drawerList = document.getElementById('drawer-list')!;
const pageIndicator = document.getElementById('page-indicator')!;
const zoomResetBtn = document.getElementById('btn-zoom-reset')!;
const selectionBanner = document.getElementById('selection-banner')!;
const imageBanner = document.getElementById('image-banner')!;
const cropBtn = document.getElementById('btn-crop-image')!;
const cropBtnLabel = document.getElementById('crop-btn-label')!;
const lockAspectBtn = document.getElementById('btn-lock-aspect') as HTMLButtonElement;
const lockAspectIcon = document.getElementById('lock-aspect-icon')!;
const lockAspectLabel = document.getElementById('lock-aspect-label')!;
const eyedropperBanner = document.getElementById('eyedropper-banner')!;

const pdfModal = document.getElementById('pdf-modal')!;
const pdfModalTitle = document.getElementById('pdf-modal-title')!;
const pdfModalDesc = document.getElementById('pdf-modal-desc')!;
let pendingPdfInsert: { pdfId: string; pageNumbers: number[] } | null = null;

const storage = new NotebookStorage();
const assetManager = new AssetManager(storage);
let colorPicker: ColorPickerPopover | null = null;
let assetDrawer: AssetDrawer | null = null;
let isEngineReady = false;
let saveTimer: number | null = null;

async function flushSave(): Promise<void> {
  if (!isEngineReady) return;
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
}


function closeAllPopovers(): void {
  insertPopover.classList.add('hidden');
  thicknessPopover.classList.add('hidden');
  stylePopover.classList.add('hidden');
  colorPicker?.close();
}

function openPdfConfirmModal(title: string, desc: string, pdfId: string, pageNumbers: number[]): void {
  pendingPdfInsert = { pdfId, pageNumbers };
  pdfModalTitle.textContent = title;
  pdfModalDesc.textContent = desc;
  pdfModal.classList.remove('hidden');
}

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
    onSelectionChanged: (hasSelection) => {
      selectionBanner.classList.toggle('hidden', !hasSelection);
    },
    onImageSelectionChanged: (selectedImage, isCropping, lockAspectRatio) => {
    imageBanner.classList.toggle('hidden', !selectedImage);
    cropBtn.classList.toggle('active', isCropping);
    cropBtnLabel.textContent = isCropping ? 'Listo' : 'Recortar';

    lockAspectBtn.disabled = isCropping;
    lockAspectBtn.classList.toggle('locked', lockAspectRatio && !isCropping);
    lockAspectIcon.innerHTML = lockAspectRatio ? ICONS.lock : ICONS.unlock;
    lockAspectLabel.textContent = lockAspectRatio ? 'Proporción fija' : 'Fijar proporción';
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
    const pdf = assetManager.getPdfAsset(pdfId);
    if (!pdf) return;
    const allPages = Array.from({ length: pdf.numPages }, (_, i) => i + 1);
    openPdfConfirmModal(
      `Cargar PDF completo (${pdf.numPages} pág.)`,
      '¿Cómo deseas insertar todas las páginas de este documento?',
      pdfId,
      allPages
    );
  },
  onDrawerOpened: () => {
    // exlusion mutua barra lateral derecha
    pagesDrawer.classList.add('hidden');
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

// carga archivos disp
const pdfInput = document.getElementById('input-pdf-file') as HTMLInputElement;
const imgInput = document.getElementById('input-img-files') as HTMLInputElement;

document.getElementById('btn-pick-pdf')!.addEventListener('click', (e) => {
  e.stopPropagation();
  closeAllPopovers();
  pdfInput.value = '';
  pdfInput.click();
});

document.getElementById('btn-pick-images')!.addEventListener('click', (e) => {
  e.stopPropagation();
  closeAllPopovers();
  imgInput.value = '';
  imgInput.click();
});

pdfInput.addEventListener('change', async () => {
  const file = pdfInput.files?.[0];
  if (!file) return;
  statusPill.textContent = `Cargando ${file.name}...`;
  assetDrawer?.prepareForPdfReload(file.name);
  assetDrawer?.open();
  try {
    const pdfAsset = await assetManager.addPdfFile(file);
    assetDrawer?.refresh();
    statusPill.textContent = `PDF listo (${pdfAsset.numPages} páginas)`;
  } catch (err) {
    console.error(err);
    assetDrawer?.refresh();
    statusPill.textContent = 'Error al leer el PDF';
  }
});


imgInput.addEventListener('change', async () => {
  const files = imgInput.files;
  if (!files || files.length === 0) return;
  statusPill.textContent = `Procesando ${files.length} imagen(es)...`;
  try {
    for (const file of Array.from(files)) {
      await assetManager.addImageFile(file);
    }
    assetDrawer?.refresh();
    assetDrawer?.open();
    statusPill.textContent = `${files.length} imagen(es) cargada(s)`;
  } catch (err) {
    console.error(err);
    statusPill.textContent = 'Error al cargar imagen';
  }
});

// modal de confirmacion del pdf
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

// herramientas, colores y UI general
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

const toolMap: Record<ToolType, string> = {
  pen: 'tool-pen',
  highlighter: 'tool-highlighter',
  eraser: 'tool-eraser',
  lasso: 'tool-lasso',
};

function openThicknessPopover(tool: ToolType): void {
  insertPopover.classList.add('hidden');
  stylePopover.classList.add('hidden');
  colorPicker?.close();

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

function renderDrawerThumbnails(): void {
  const pages = engine.getPages();
  const activeIdx = engine.getCurrentPageIndex();

  drawerList.innerHTML = pages
    .map(
      (_page, idx) => `
      <div class="thumb-card ${idx === activeIdx ? 'active' : ''}" data-idx="${idx}">
        <img src="${engine.renderPageThumbnail(idx)}" alt="Página ${idx + 1}" />
        <div class="thumb-footer">
          <span>Pág. ${idx + 1}</span>
          <button class="icon-btn thumb-del" data-del="${idx}" style="width:22px;height:22px" title="Eliminar">
            ${ICONS.trash}
          </button>
        </div>
      </div>`
    )
    .join('');
}

thicknessSlider.addEventListener('input', () => {
  const val = Number(thicknessSlider.value);
  engine.setActiveToolSize(val);
  thicknessValue.textContent = `${val} px`;
  scheduleSave();
});

let lastHandledTime = 0;

function handleUIAction(e: Event): void {
  const target = e.target as HTMLElement | null;
  if (!target) return;

  // ignorar imputs, elementos de barra lateral izquierda, modal
  if (
    target.id === 'active-canvas' ||
    target.tagName === 'INPUT' ||
    target.closest('#insert-popover') ||
    target.closest('#assets-drawer') ||
    target.closest('#btn-left-drawer-tab') ||
    target.closest('#pdf-modal')
  ) {
    return;
  }

  const btn = target.closest('button, .thumb-card') as HTMLElement | null;
  if (!btn) return;

  const now = Date.now();
  if (now - lastHandledTime < 260) return;
  lastHandledTime = now;

  if (e.cancelable) e.preventDefault();
  e.stopPropagation();

  if (btn.id === 'tool-pen') return selectTool('pen', true);
  if (btn.id === 'tool-highlighter') return selectTool('highlighter', true);
  if (btn.id === 'tool-eraser') return selectTool('eraser', true);
  if (btn.id === 'tool-lasso') return selectTool('lasso', false);

  if (btn.classList.contains('ink-preset')) {
    closeAllPopovers();
    return applyInkColor(btn.dataset.color!);
  }

  if (btn.id === 'btn-rainbow') {
    insertPopover.classList.add('hidden');
    thicknessPopover.classList.add('hidden');
    stylePopover.classList.add('hidden');
    colorPicker?.toggle(engine.currentColor);
    return;
  }

  if (btn.id === 'btn-insert') {
    thicknessPopover.classList.add('hidden');
    stylePopover.classList.add('hidden');
    colorPicker?.close();
    insertPopover.classList.toggle('hidden');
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
    insertPopover.classList.add('hidden');
    thicknessPopover.classList.add('hidden');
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
      assetDrawer?.close(); // exclusion mutua entre barras laterales
      renderDrawerThumbnails();
    }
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

  if (btn.id === 'btn-delete-selection') {
    return engine.deleteSelectedStrokes();
  }

  if (btn.id === 'btn-lock-aspect') {
  return engine.toggleImageAspectLock();
  }

  if (btn.id === 'btn-crop-image') {
    return engine.toggleImageCropMode();
  }

  if (btn.id === 'btn-delete-image') {
    return engine.deleteSelectedImage();
  }
}

document.addEventListener('pointerdown', handleUIAction, true);
document.addEventListener('click', handleUIAction, true);
// guardado instantaneo al salir
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    void flushSave();
  }
});

window.addEventListener('pagehide', () => {
  void flushSave();
});

// restauracion del pdf 
(async () => {
  await assetManager.restoreFromStorage();
  assetDrawer?.refresh();

  const savedNotebook = await storage.loadNotebook();
  if (savedNotebook && savedNotebook.pages.length > 0) {
    engine.importNotebookState(savedNotebook);

    const activeTool = engine.currentTool;
    applyInkColor(engine.currentColor);
    selectTool(activeTool, false);

    const palmBtn = document.getElementById('btn-palm');
    if (palmBtn) palmBtn.classList.toggle('active', engine.palmRejection);

    lockAspectBtn.classList.toggle('locked', engine.lockImageAspectRatio);
    lockAspectIcon.innerHTML = engine.lockImageAspectRatio ? ICONS.lock : ICONS.unlock;
    lockAspectLabel.textContent = engine.lockImageAspectRatio
      ? 'Proporción fija'
      : 'Fijar proporción';

    statusPill.textContent = `Sesión restaurada (${savedNotebook.pages.length} pág.)`;
  }
})();
