import type { AssetManager } from '../pdf/asset-manager';
import { ICONS } from './icons';

export interface AssetDrawerCallbacks {
  onInsertImage: (assetId: string) => void;
  onInsertPdfPage: (pdfId: string, pageNumber: number) => void;
  onInsertFullPdf: (pdfId: string) => void;
  onDrawerOpened?: () => void;
  onStatusMessage?: (message: string) => void;
}

const DRAWER_ICON_PLUS = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`;
const DRAWER_ICON_MINUS = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>`;
const DRAWER_ICON_TRASH =
  ICONS.trash ??
  `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>`;

function ensureAssetDrawerStyles(): void {
  if (document.getElementById('asset-drawer-custom-styles')) return;
  const style = document.createElement('style');
  style.id = 'asset-drawer-custom-styles';
  style.textContent = `
    #assets-drawer .asset-card {
      position: relative;
      cursor: pointer;
    }
    #assets-drawer .asset-corner-btn {
      position: absolute;
      top: 6px;
      width: 24px;
      height: 24px;
      min-width: 24px;
      min-height: 24px;
      padding: 0;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: 2px solid #18181b;
      color: #ffffff;
      cursor: pointer;
      z-index: 4;
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.45);
      transition: transform 0.12s ease, filter 0.12s ease;
    }
    #assets-drawer .asset-corner-btn:active {
      transform: scale(0.9);
    }
    #assets-drawer .asset-corner-remove {
      left: 6px;
      background: #dc2626;
    }
    #assets-drawer .asset-corner-remove:hover {
      background: #ef4444;
    }
    #assets-drawer .asset-corner-add {
      right: 6px;
      background: #2563eb;
    }
    #assets-drawer .asset-corner-add:hover {
      background: #3b82f6;
    }
    #assets-drawer .asset-header-actions,
    #pages-drawer .drawer-header-actions {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    #assets-drawer .drawer-trash-btn,
    #pages-drawer .drawer-trash-btn {
      width: 28px;
      height: 28px;
      border-radius: 8px;
      border: 1px solid rgba(239, 68, 68, 0.32);
      background: rgba(239, 68, 68, 0.14);
      color: #f87171;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      cursor: pointer;
    }
    #assets-drawer .drawer-trash-btn:hover,
    #pages-drawer .drawer-trash-btn:hover {
      background: rgba(239, 68, 68, 0.25);
      color: #fca5a5;
    }
    #assets-drawer .drawer-trash-btn.hidden,
    #pages-drawer .drawer-trash-btn.hidden {
      display: none;
    }
    #assets-drawer .asset-images-section--spaced {
      margin-top: 28px;
      padding-top: 18px;
      border-top: 1px solid rgba(255, 255, 255, 0.12);
    }
    #assets-drawer .asset-images-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 10px;
    }
    #assets-drawer .clear-images-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 4px 8px;
      border-radius: 7px;
      border: 1px solid rgba(239, 68, 68, 0.35);
      background: rgba(239, 68, 68, 0.14);
      color: #f87171;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    #assets-drawer .clear-images-btn:hover {
      background: rgba(239, 68, 68, 0.24);
      color: #fca5a5;
    }
    #assets-drawer .clear-images-btn svg {
      width: 13px;
      height: 13px;
    }
  `;
  document.head.appendChild(style);
}

export class AssetDrawer {
  private assetManager: AssetManager;
  private callbacks: AssetDrawerCallbacks;
  private drawerEl: HTMLElement;
  private toggleTabEl: HTMLButtonElement;
  private contentEl: HTMLElement;
  private clearPdfBtn: HTMLButtonElement;
  private observer: IntersectionObserver | null = null;
  private imageObjectUrls: string[] = [];
  private isOpenState = false;

  constructor(assetManager: AssetManager, callbacks: AssetDrawerCallbacks) {
    this.assetManager = assetManager;
    this.callbacks = callbacks;
    ensureAssetDrawerStyles();

    this.toggleTabEl = document.createElement('button');
    this.toggleTabEl.type = 'button';
    this.toggleTabEl.id = 'btn-left-drawer-tab';
    this.toggleTabEl.className = 'left-drawer-tab';
    this.toggleTabEl.title = 'Recursos (PDF e Imágenes)';
    this.toggleTabEl.innerHTML = `${ICONS.paperclip}`;
    document.body.appendChild(this.toggleTabEl);

    this.drawerEl = document.createElement('aside');
    this.drawerEl.id = 'assets-drawer';
    this.drawerEl.className = 'assets-drawer hidden';
    this.drawerEl.innerHTML = `
      <div class="drawer-header">
        <span>Recursos</span>
        <div class="asset-header-actions">
          <button type="button" id="btn-clear-all-pdf" class="drawer-trash-btn hidden" title="Eliminar todo el PDF">
            ${DRAWER_ICON_TRASH}
          </button>
          <button type="button" id="btn-close-assets-drawer" class="icon-btn" style="width:28px;height:28px" title="Cerrar">✕</button>
        </div>
      </div>
      <div id="assets-drawer-list" class="assets-drawer-list"></div>
    `;
    document.body.appendChild(this.drawerEl);

    this.contentEl = this.drawerEl.querySelector('#assets-drawer-list')!;
    this.clearPdfBtn = this.drawerEl.querySelector('#btn-clear-all-pdf')!;

    this.toggleTabEl.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggle();
    });

    this.clearPdfBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await this.assetManager.clearActivePdf();
      this.refresh();
      this.callbacks.onStatusMessage?.('PDF eliminado de recursos');
    });

    this.drawerEl
      .querySelector('#btn-close-assets-drawer')!
      .addEventListener('click', (e) => {
        e.stopPropagation();
        this.close();
      });

    this.contentEl.addEventListener('click', async (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const clearImgsBtn = target.closest<HTMLElement>('#btn-clear-all-images');
      if (clearImgsBtn) {
        e.stopPropagation();
        await this.assetManager.clearAllImages();
        this.refresh();
        this.callbacks.onStatusMessage?.('Todas las imágenes eliminadas de recursos');
        return;
      }

      const removePdfPageBtn = target.closest<HTMLElement>('[data-remove-pdf-id][data-remove-page-num]');
      if (removePdfPageBtn) {
        e.stopPropagation();
        const pdfId = removePdfPageBtn.dataset.removePdfId!;
        const pageNum = Number(removePdfPageBtn.dataset.removePageNum);
        if (pdfId && !Number.isNaN(pageNum)) {
          await this.assetManager.removePdfPageFromDrawer(pdfId, pageNum);
          this.refresh();
          this.callbacks.onStatusMessage?.(`Página ${pageNum} quitada de recursos`);
        }
        return;
      }

      const removeImgBtn = target.closest<HTMLElement>('[data-remove-img-id]');
      if (removeImgBtn) {
        e.stopPropagation();
        const imgId = removeImgBtn.dataset.removeImgId!;
        if (imgId) {
          await this.assetManager.removeImage(imgId);
          this.refresh();
          this.callbacks.onStatusMessage?.('Imagen eliminada de recursos');
        }
        return;
      }

      const fullPdfBtn = target.closest<HTMLElement>('[data-insert-full-pdf]');
      if (fullPdfBtn) {
        e.stopPropagation();
        const pdfId = fullPdfBtn.dataset.insertFullPdf;
        if (pdfId) this.callbacks.onInsertFullPdf(pdfId);
        return;
      }

      const pdfCard = target.closest<HTMLElement>('[data-pdf-id][data-page-num]');
      if (pdfCard) {
        e.stopPropagation();
        const pdfId = pdfCard.dataset.pdfId!;
        const pageNum = Number(pdfCard.dataset.pageNum);
        if (pdfId && !Number.isNaN(pageNum)) {
          this.callbacks.onInsertPdfPage(pdfId, pageNum);
        }
        return;
      }

      const imgCard = target.closest<HTMLElement>('[data-img-id]');
      if (imgCard) {
        e.stopPropagation();
        const imgId = imgCard.dataset.imgId!;
        if (imgId) this.callbacks.onInsertImage(imgId);
      }
    });

    this.refresh();
  }

  public open(): void {
    this.isOpenState = true;
    this.drawerEl.classList.remove('hidden');
    this.callbacks.onDrawerOpened?.();
  }

  public close(): void {
    this.isOpenState = false;
    this.drawerEl.classList.add('hidden');
  }

  public toggle(): void {
    if (this.isOpenState && !this.drawerEl.classList.contains('hidden')) {
      this.close();
    } else {
      this.open();
    }
  }

  private cleanupResources(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    for (const url of this.imageObjectUrls) {
      URL.revokeObjectURL(url);
    }
    this.imageObjectUrls = [];
  }

  public prepareForPdfReload(filename: string): void {
    this.cleanupResources();
    this.contentEl.innerHTML = `
      <div style="padding:16px 12px;color:#a1a1aa;font-size:13px;text-align:center">
        Procesando <strong>${this.escapeHtml(filename)}</strong>...
      </div>
    `;
  }

  public refresh(): void {
    this.cleanupResources();

    const activePdf = this.assetManager.getActivePdf();
    const visiblePdfPages = activePdf
      ? this.assetManager.getVisiblePdfPages(activePdf.id)
      : [];
    const hasPdfContent = Boolean(activePdf && visiblePdfPages.length > 0);
    const images = this.assetManager.getAllImages();

    this.clearPdfBtn.classList.toggle('hidden', !hasPdfContent);

    if (!hasPdfContent && images.length === 0) {
      this.contentEl.innerHTML = `
        <div style="padding:18px 12px;color:#a1a1aa;font-size:13px;text-align:center">
          Usa el clip superior para cargar PDFs o imágenes
        </div>
      `;
      return;
    }

    const parts: string[] = [];

    if (activePdf && visiblePdfPages.length > 0) {
      const pageCards = visiblePdfPages.map(
        (p) => `
          <div class="asset-card" data-pdf-id="${activePdf.id}" data-page-num="${p}">
            <button
              type="button"
              class="asset-corner-btn asset-corner-remove"
              data-remove-pdf-id="${activePdf.id}"
              data-remove-page-num="${p}"
              title="Eliminar página ${p} de recursos"
            >${DRAWER_ICON_MINUS}</button>
            <button
              type="button"
              class="asset-corner-btn asset-corner-add"
              title="Insertar página ${p}"
            >${DRAWER_ICON_PLUS}</button>
            <div class="asset-thumb-box" data-lazy-pdf="${activePdf.id}" data-lazy-page="${p}">
              <span style="font-size:11px;color:#71717a">Pág. ${p}</span>
            </div>
            <div class="asset-card-footer">
              <span>Página ${p}</span>
            </div>
          </div>
        `
      );

      parts.push(`
        <div class="asset-section">
          <div class="asset-section-header" style="display:flex;flex-direction:column;gap:6px;margin-bottom:8px">
            <div style="font-size:12px;font-weight:600;color:#e4e4e7;word-break:break-word">
              ${this.escapeHtml(activePdf.filename)} (${visiblePdfPages.length} pág.)
            </div>
            <button type="button" class="secondary-pill-btn" data-insert-full-pdf="${activePdf.id}" style="width:100%;justify-content:center">
              Insertar PDF completo
            </button>
          </div>
          <div class="asset-grid">
            ${pageCards.join('')}
          </div>
        </div>
      `);
    }

    if (images.length > 0) {
      const imgCards = images
        .map((img) => {
          const url = URL.createObjectURL(img.blob);
          this.imageObjectUrls.push(url);
          return `
            <div class="asset-card" data-img-id="${img.id}">
              <button
                type="button"
                class="asset-corner-btn asset-corner-remove"
                data-remove-img-id="${img.id}"
                title="Eliminar imagen de recursos"
              >${DRAWER_ICON_MINUS}</button>
              <button
                type="button"
                class="asset-corner-btn asset-corner-add"
                title="Insertar imagen"
              >${DRAWER_ICON_PLUS}</button>
              <div class="asset-thumb-box">
                <img src="${url}" alt="${this.escapeHtml(img.name)}" style="width:100%;height:100%;object-fit:contain" />
              </div>
              <div class="asset-card-footer">
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%">${this.escapeHtml(img.name)}</span>
              </div>
            </div>
          `;
        })
        .join('');

      parts.push(`
        <div class="asset-section ${hasPdfContent ? 'asset-images-section--spaced' : ''}">
          <div class="asset-images-header">
            <span style="font-size:12px;font-weight:600;color:#e4e4e7">
              Imágenes (${images.length})
            </span>
            <button type="button" id="btn-clear-all-images" class="clear-images-btn" title="Eliminar todas las imágenes">
              ${DRAWER_ICON_TRASH}
              <span>Limpiar todo</span>
            </button>
          </div>
          <div class="asset-grid">
            ${imgCards}
          </div>
        </div>
      `);
    }

    this.contentEl.innerHTML = parts.join('');

    if (hasPdfContent) {
      this.setupLazyThumbnails();
    }
  }

  private setupLazyThumbnails(): void {
    const boxes = this.contentEl.querySelectorAll<HTMLElement>('[data-lazy-pdf][data-lazy-page]');
    if (boxes.length === 0) return;

    const renderBox = (box: HTMLElement) => {
      const pdfId = box.dataset.lazyPdf!;
      const pageNum = Number(box.dataset.lazyPage);
      const applyUrl = (url: string) => {
        box.innerHTML = `<img src="${url}" alt="Página ${pageNum}" style="width:100%;height:100%;object-fit:contain" />`;
      };
      const immediate = this.assetManager.requestPdfThumbnail(pdfId, pageNum, applyUrl);
      if (immediate) applyUrl(immediate);
    };

    if (typeof IntersectionObserver === 'undefined') {
      boxes.forEach(renderBox);
      return;
    }

    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const box = entry.target as HTMLElement;
          this.observer?.unobserve(box);
          renderBox(box);
        }
      },
      { root: this.contentEl, rootMargin: '120px' }
    );

    boxes.forEach((box) => this.observer!.observe(box));
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}
