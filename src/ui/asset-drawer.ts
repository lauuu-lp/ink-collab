import type { AssetManager } from '../pdf/asset-manager';
import { ICONS } from './icons';

export interface AssetDrawerCallbacks {
  onInsertImage: (assetId: string) => void;
  onInsertPdfPage: (pdfId: string, pageNumber: number) => void;
  onInsertFullPdf: (pdfId: string) => void;
  onDrawerOpened?: () => void;
}

export class AssetDrawer {
  private assetManager: AssetManager;
  private callbacks: AssetDrawerCallbacks;
  private drawerEl: HTMLElement;
  private toggleTabEl: HTMLButtonElement;
  private contentEl: HTMLElement;
  private observer: IntersectionObserver;
  private isOpenState = false;

  constructor(assetManager: AssetManager, callbacks: AssetDrawerCallbacks) {
    this.assetManager = assetManager;
    this.callbacks = callbacks;

    // flotante de ">"
    this.toggleTabEl = document.createElement('button');
    this.toggleTabEl.id = 'btn-left-drawer-tab';
    this.toggleTabEl.className = 'left-drawer-tab';
    this.toggleTabEl.title = 'Mostrar / ocultar recursos cargados';
    this.toggleTabEl.innerHTML = ICONS.chevronRight;
    document.body.appendChild(this.toggleTabEl);

    // barra lateral izquierda
    this.drawerEl = document.createElement('aside');
    this.drawerEl.id = 'assets-drawer';
    this.drawerEl.className = 'assets-drawer hidden';
    this.drawerEl.innerHTML = `
      <div class="drawer-header">
        <span>Recursos</span>
        <button id="btn-close-left-drawer" class="icon-btn" style="width:26px;height:26px" title="Ocultar">
          ${ICONS.chevronLeft}
        </button>
      </div>
      <div id="assets-drawer-list" class="assets-drawer-list">
        <div class="assets-empty">Usa el clip superior para cargar PDFs o imágenes</div>
      </div>
    `;
    document.body.appendChild(this.drawerEl);
    this.contentEl = this.drawerEl.querySelector('#assets-drawer-list')!;

    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const card = entry.target as HTMLElement;
          const pdfId = card.dataset.pdfId;
          const pageNum = Number(card.dataset.pageNum);
          if (pdfId && pageNum && !card.dataset.loaded) {
            card.dataset.loaded = '1';
            this.loadPdfCardThumbnail(card, pdfId, pageNum);
          }
        }
      },
      { root: this.contentEl, rootMargin: '120px' }
    );

    this.toggleTabEl.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggle();
    });

    this.drawerEl.querySelector('#btn-close-left-drawer')!.addEventListener('click', (e) => {
      e.stopPropagation();
      this.close();
    });
  }

  public isOpen(): boolean {
    return this.isOpenState;
  }

  public open(): void {
    if (this.isOpenState) return;
    this.isOpenState = true;
    this.drawerEl.classList.remove('hidden');
    this.toggleTabEl.classList.add('shifted');
    this.toggleTabEl.innerHTML = ICONS.chevronLeft;
    this.callbacks.onDrawerOpened?.();
  }

  public close(): void {
    if (!this.isOpenState) return;
    this.isOpenState = false;
    this.drawerEl.classList.add('hidden');
    this.toggleTabEl.classList.remove('shifted');
    this.toggleTabEl.innerHTML = ICONS.chevronRight;
  }

  public toggle(): void {
    if (this.isOpenState) this.close();
    else this.open();
  }

  public prepareForPdfReload(fileName: string): void {
    this.observer.disconnect();
    this.contentEl.innerHTML = `<div class="assets-empty">Cargando <strong>${fileName}</strong>...</div>`;
  }


  public refresh(): void {
    this.observer.disconnect();
    const images = this.assetManager.getAllImages();
    const pdfs = this.assetManager.getAllPdfs();

    if (images.length === 0 && pdfs.length === 0) {
      this.contentEl.innerHTML = `<div class="assets-empty">Usa el clip superior para cargar PDFs o imágenes</div>`;
      return;
    }

    let html = '';

    // seccion para imagenes cargadas
    if (images.length > 0) {
      html += `<div class="asset-group-title">Imágenes (${images.length})</div>`;
      html += `<div class="asset-cards-grid">`;
      for (const img of images) {
        html += `
          <div class="asset-card">
            <button class="asset-add-badge" data-action="add-img" data-id="${img.id}" title="Insertar imagen en hoja">
              ${ICONS.plus}
            </button>
            <img src="${img.thumbnailUrl}" alt="${img.name}" />
            <div class="asset-caption" title="${img.name}">${img.name}</div>
          </div>
        `;
      }
      html += `</div>`;
    }

    // desglose por paginas pdf cargado
    for (const pdf of pdfs) {
      html += `
        <div class="pdf-block">
          <div class="pdf-block-header">
            <div class="pdf-title" title="${pdf.name}">${pdf.name} (${pdf.numPages} pág.)</div>
            <button class="load-full-pdf-btn" data-action="add-full-pdf" data-pdf-id="${pdf.id}">
              Cargar PDF completo
            </button>
          </div>
          <div class="asset-cards-grid">
      `;

      for (let p = 1; p <= pdf.numPages; p++) {
        html += `
          <div class="asset-card pdf-page-card" data-pdf-id="${pdf.id}" data-page-num="${p}">
            <button class="asset-add-badge" data-action="add-pdf-page" data-pdf-id="${pdf.id}" data-page-num="${p}" title="Insertar página ${p}">
              ${ICONS.plus}
            </button>
            <div class="pdf-thumb-slot">Pág. ${p}</div>
            <div class="asset-caption">Pág. ${p}</div>
          </div>
        `;
      }

      html += `</div></div>`;
    }

    this.contentEl.innerHTML = html;

    // enlace entre el + y Cargar PDF completo
    this.contentEl.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const action = btn.dataset.action;
        if (action === 'add-img') {
          this.callbacks.onInsertImage(btn.dataset.id!);
        } else if (action === 'add-pdf-page') {
          this.callbacks.onInsertPdfPage(btn.dataset.pdfId!, Number(btn.dataset.pageNum));
        } else if (action === 'add-full-pdf') {
          this.callbacks.onInsertFullPdf(btn.dataset.pdfId!);
        }
      });
    });

    // renderiza miniaturas solo al ser visibles las paginas, observa tarjetas pdf
    this.contentEl.querySelectorAll<HTMLElement>('.pdf-page-card').forEach((card) => {
      this.observer.observe(card);
    });
  }

  private async loadPdfCardThumbnail(
    card: HTMLElement,
    pdfId: string,
    pageNumber: number
  ): Promise<void> {
    const url = await this.assetManager.getPdfThumbnail(pdfId, pageNumber);
    if (!url) return;
    const slot = card.querySelector('.pdf-thumb-slot');
    if (slot) {
      slot.outerHTML = `<img src="${url}" alt="Página ${pageNumber}" />`;
    }
  }
}
