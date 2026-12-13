import { ICONS } from './icons';

export interface ColorPickerCallbacks {
  onSelectColor: (hex: string) => void;
  onRequestEyedropper: () => void;
}

const SWATCH_GRID: string[][] = [
  ['#FFFFFF', '#F3F4F6', '#D1D5DB', '#9CA3AF', '#6B7280', '#4B5563', '#374151', '#1F2937', '#111827', '#000000'],
  ['#FEE2E2', '#FECACA', '#FCA5A5', '#F87171', '#EF4444', '#DC2626', '#B91C1C', '#991B1B', '#7F1D1D', '#450A0A'],
  ['#FFEDD5', '#FED7AA', '#FDBA74', '#FB923C', '#F97316', '#EA580C', '#C2410C', '#9A3412', '#7C2D12', '#431407'],
  ['#FEF3C7', '#FDE68A', '#FCD34D', '#FBBF24', '#F59E0B', '#D97706', '#B45309', '#92400E', '#78350F', '#451A03'],
  ['#DCFCE7', '#BBF7D0', '#86EFAC', '#4ADE80', '#22C55E', '#16A34A', '#15803D', '#166534', '#14532D', '#052E16'],
  ['#CFFAFE', '#A5F3FC', '#67E8F9', '#22D3EE', '#06B6D4', '#0891B2', '#0E7490', '#155E75', '#164E63', '#083344'],
  ['#DBEAFE', '#BFDBFE', '#93C5FD', '#60A5FA', '#3B82F6', '#2563EB', '#1D4ED8', '#1E40AF', '#1E3A8A', '#172554'],
  ['#EDE9FE', '#DDD6FE', '#C4B5FD', '#A78BFA', '#8B5CF6', '#7C3AED', '#6D28D9', '#5B21B6', '#4C1D95', '#2E1065'],
  ['#FCE7F3', '#FBCFE8', '#F9A8D4', '#F472B6', '#EC4899', '#DB2777', '#BE185D', '#9D174D', '#831843', '#500724'],
];

const QUICK_SWATCHES = ['#111827', '#FFFFFF', '#EF4444', '#2563EB', '#16A34A', '#F59E0B'];

export class ColorPickerPopover {
  private container: HTMLDivElement;
  private currentHex = '#111827';
  private activeTab: 'swatches' | 'spectrum' = 'swatches';
  private hue = 220;
  private sat = 0.85;
  private val = 0.92;
  private callbacks: ColorPickerCallbacks;

  constructor(callbacks: ColorPickerCallbacks) {
    this.callbacks = callbacks;
    this.container = document.createElement('div');
    this.container.className = 'popover color-popover hidden';
    document.body.appendChild(this.container);
    this.render();
  }

  public isOpen(): boolean {
    return !this.container.classList.contains('hidden');
  }

  public open(initialColor: string): void {
    this.currentHex = initialColor.toUpperCase();
    this.render();
    this.container.classList.remove('hidden');
  }

  public close(): void {
    this.container.classList.add('hidden');
  }

  public toggle(initialColor: string): void {
    if (this.isOpen()) {
      this.close();
    } else {
      this.open(initialColor);
    }
  }

  private setColor(hex: string): void {
    this.currentHex = hex.toUpperCase();
    this.updatePreviewUI();
    this.callbacks.onSelectColor(this.currentHex);
  }

  private updatePreviewUI(): void {
    const preview = this.container.querySelector<HTMLDivElement>('.cp-preview-box');
    const hexLabel = this.container.querySelector<HTMLSpanElement>('.cp-hex-val');
    const rgbLabel = this.container.querySelector<HTMLSpanElement>('.cp-rgb-val');

    if (preview) preview.style.backgroundColor = this.currentHex;
    if (hexLabel) hexLabel.textContent = this.currentHex;
    if (rgbLabel) {
      const r = parseInt(this.currentHex.slice(1, 3), 16) || 0;
      const g = parseInt(this.currentHex.slice(3, 5), 16) || 0;
      const b = parseInt(this.currentHex.slice(5, 7), 16) || 0;
      rgbLabel.textContent = `${r}, ${g}, ${b}`;
    }
  }

  private hsvToHex(h: number, s: number, v: number): string {
    const c = v * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = v - c;
    let r = 0, g = 0, b = 0;

    if (h < 60) [r, g, b] = [c, x, 0];
    else if (h < 120) [r, g, b] = [x, c, 0];
    else if (h < 180) [r, g, b] = [0, c, x];
    else if (h < 240) [r, g, b] = [0, x, c];
    else if (h < 300) [r, g, b] = [x, 0, c];
    else [r, g, b] = [c, 0, x];

    const toHex = (n: number) =>
      Math.round((n + m) * 255)
        .toString(16)
        .padStart(2, '0')
        .toUpperCase();
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  }

  private render(): void {
    this.container.innerHTML = `
      <div class="cp-tabs">
        <button class="cp-tab ${this.activeTab === 'swatches' ? 'active' : ''}" data-tab="swatches">Muestras</button>
        <button class="cp-tab ${this.activeTab === 'spectrum' ? 'active' : ''}" data-tab="spectrum">Espectro</button>
      </div>
      <div class="cp-body">
        ${
          this.activeTab === 'swatches'
            ? `<div class="cp-grid">
                ${SWATCH_GRID.flat()
                  .map(
                    (hex) => `
                  <button class="cp-cell ${hex === this.currentHex ? 'selected' : ''}" 
                          data-hex="${hex}" 
                          style="background:${hex}"></button>`
                  )
                  .join('')}
              </div>`
            : `<div class="cp-spectrum-wrap">
                <canvas id="cp-sv-canvas" width="240" height="165"></canvas>
                <input type="range" id="cp-hue-slider" min="0" max="360" value="${this.hue}" />
              </div>`
        }
      </div>
      <div class="cp-info-row">
        <div class="cp-preview-box" style="background:${this.currentHex}"></div>
        <div class="cp-meta">
          <span class="cp-meta-title">Hex</span>
          <span class="cp-hex-val">${this.currentHex}</span>
        </div>
        <div class="cp-meta">
          <span class="cp-meta-title">RGB</span>
          <span class="cp-rgb-val">0, 0, 0</span>
        </div>
      </div>
      <div class="cp-footer">
        <div class="cp-quick-list">
          ${QUICK_SWATCHES.map(
            (hex) => `
            <button class="circle-swatch cp-quick" data-hex="${hex}" style="background:${hex}"></button>`
          ).join('')}
        </div>
        <button class="cp-eyedropper-btn" id="cp-eyedropper" title="Copiar color desde el lienzo">
          ${ICONS.eyedropper}
        </button>
      </div>
    `;

    this.updatePreviewUI();

    const onTap = (el: Element | null, fn: () => void) => {
      if (!el) return;
      let last = 0;
      const run = (e: Event) => {
        const now = Date.now();
        if (now - last < 300) return;
        last = now;
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
        fn();
      };
      el.addEventListener('pointerdown', run);
      el.addEventListener('click', run);
    };


    this.container.querySelectorAll<HTMLButtonElement>('.cp-tab').forEach((btn) => {
      onTap(btn, () => {
        this.activeTab = btn.dataset.tab as 'swatches' | 'spectrum';
        this.render();
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-hex]').forEach((btn) => {
      onTap(btn, () => {
        const hex = btn.dataset.hex!;
        this.setColor(hex);
        this.container.querySelectorAll('.cp-cell').forEach((c) => c.classList.remove('selected'));
        if (btn.classList.contains('cp-cell')) btn.classList.add('selected');
      });
    });

    onTap(this.container.querySelector('#cp-eyedropper'), () => {
      this.close();
      this.callbacks.onRequestEyedropper();
    });

    if (this.activeTab === 'spectrum') {
      this.setupSpectrumCanvas();
    }
  }

  private setupSpectrumCanvas(): void {
    const canvas = this.container.querySelector<HTMLCanvasElement>('#cp-sv-canvas');
    const slider = this.container.querySelector<HTMLInputElement>('#cp-hue-slider');
    if (!canvas || !slider) return;

    const ctx = canvas.getContext('2d')!;
    const drawSV = () => {
      ctx.fillStyle = `hsl(${this.hue}, 100%, 50%)`;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const whiteGrad = ctx.createLinearGradient(0, 0, canvas.width, 0);
      whiteGrad.addColorStop(0, '#FFFFFF');
      whiteGrad.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = whiteGrad;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const blackGrad = ctx.createLinearGradient(0, 0, 0, canvas.height);
      blackGrad.addColorStop(0, 'rgba(0,0,0,0)');
      blackGrad.addColorStop(1, '#000000');
      ctx.fillStyle = blackGrad;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // aca el indicador circular para la seleccion
      const cx = this.sat * canvas.width;
      const cy = (1 - this.val) * canvas.height;
      ctx.beginPath();
      ctx.arc(cx, cy, 7, 0, Math.PI * 2);
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2.5;
      ctx.stroke();
    };

    drawSV();

    const pickFromEvent = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      this.sat = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      this.val = Math.max(0, Math.min(1, 1 - (e.clientY - rect.top) / rect.height));
      drawSV();
      this.setColor(this.hsvToHex(this.hue, this.sat, this.val));
    };

    let dragging = false;
    canvas.addEventListener('pointerdown', (e) => {
      dragging = true;
      canvas.setPointerCapture(e.pointerId);
      pickFromEvent(e);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (dragging) pickFromEvent(e);
    });
    canvas.addEventListener('pointerup', () => {
      dragging = false;
    });

    slider.addEventListener('input', () => {
      this.hue = Number(slider.value);
      drawSV();
      this.setColor(this.hsvToHex(this.hue, this.sat, this.val));
    });
  }
}
