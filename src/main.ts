import './style.css';
import { CanvasEngine } from './canvas/canvas-engine';
import {
  PAGE_BG_OPTIONS,
  type PageTemplate,
  type ToolType,
} from './models/stroke';
import { ColorPickerPopover } from './ui/color-picker';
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

    <button id="btn-undo" class="icon-btn" title="Deshacer" disabled>${ICONS.undo}</button>
    <button id="btn-redo" class="icon-btn" title="Rehacer" disabled>${ICONS.redo}</button>

    <div class="tb-divider"></div>

  <button id="btn-palm" class="icon-btn active" title="Solo Lápiz/Mouse (Dedo mueve y hace zoom)">${ICONS.stylus}</button>
    <button id="btn-more" class="icon-btn" title="Estilo de página">${ICONS.dotsVertical}</button>
  </div>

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

  <!-- Panel lateral de miniaturas -->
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

  <div id="eyedropper-banner" class="floating-banner hidden">
    <span>Toca un color en la hoja para copiarlo</span>
  </div>

  <div id="status-pill" class="status-pill">UI v2 lista</div>
`;

const statusPill = document.getElementById('status-pill')!;
window.addEventListener('error', (ev) => {
  statusPill.textContent = `Error: ${ev.message}`;
  statusPill.style.color = '#f87171';
});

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
const eyedropperBanner = document.getElementById('eyedropper-banner')!;

let colorPicker: ColorPickerPopover | null = null;

function closeAllPopovers(): void {
  thicknessPopover.classList.add('hidden');
  stylePopover.classList.add('hidden');
  colorPicker?.close();
}

let isEngineReady = false;

const engine = new CanvasEngine(
  document.getElementById('viewport')!,
  document.getElementById('zoom-stage')!,
  document.getElementById('page-wrapper')!,
  document.getElementById('static-canvas') as HTMLCanvasElement,
  document.getElementById('active-canvas') as HTMLCanvasElement,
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
    onZoomChanged: (zoom) => {
      const pct = Math.round(zoom * 100);
      zoomResetBtn.textContent = `${pct}%`;
      zoomResetBtn.classList.toggle('hidden', pct === 100);
    },
    onCanvasPointerDown: () => {
      closeAllPopovers();
    },
  }
);

isEngineReady = true;
syncPageStyleUI();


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
}

const toolMap: Record<ToolType, string> = {
  pen: 'tool-pen',
  highlighter: 'tool-highlighter',
  eraser: 'tool-eraser',
  lasso: 'tool-lasso',
};

function openThicknessPopover(tool: ToolType): void {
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
});

// para todos los botones
let lastHandledTime = 0;

function handleUIAction(e: Event): void {
  const target = e.target as HTMLElement | null;
  if (!target) return;

  // ignoro toques lienzo
  if (target.id === 'active-canvas' || target.tagName === 'INPUT') return;

  const btn = target.closest('button, .thumb-card') as HTMLElement | null;
  if (!btn) return;

  const now = Date.now();
  if (now - lastHandledTime < 260) return;
  lastHandledTime = now;

  if (e.cancelable) e.preventDefault();
  e.stopPropagation();

  statusPill.textContent = `OK: ${btn.id || btn.className.split(' ')[0]}`;

  if (btn.id === 'tool-pen') return selectTool('pen', true);
  if (btn.id === 'tool-highlighter') return selectTool('highlighter', true);
  if (btn.id === 'tool-eraser') return selectTool('eraser', true);
  if (btn.id === 'tool-lasso') return selectTool('lasso', false);

  if (btn.classList.contains('ink-preset')) {
    closeAllPopovers();
    return applyInkColor(btn.dataset.color!);
  }

  if (btn.id === 'btn-rainbow') {
    thicknessPopover.classList.add('hidden');
    stylePopover.classList.add('hidden');
    colorPicker?.toggle(engine.currentColor);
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
    return;
  }


  if (btn.id === 'btn-more') {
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
}

document.addEventListener('pointerdown', handleUIAction, true);
document.addEventListener('click', handleUIAction, true);
