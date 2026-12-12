import './style.css';
import { CanvasEngine } from './canvas/canvas-engine';

const app = document.querySelector<HTMLDivElement>('#app')!;

app.innerHTML = `
  <div class="toolbar">
    <button id="tool-pen" class="active">Lápiz</button>
    <button id="tool-highlighter">Resaltador</button>
    <button id="tool-eraser">Goma</button>
    <button class="color-dot active" data-color="#111827" style="background:#111827"></button>
    <button class="color-dot" data-color="#2563eb" style="background:#2563eb"></button>
    <button class="color-dot" data-color="#dc2626" style="background:#dc2626"></button>
    <button class="color-dot" data-color="#16a34a" style="background:#16a34a"></button>
    <button id="btn-palm" class="active" title="Ignora dedos/palma al escribir">Solo S-Pen: ON</button>
    <button id="btn-undo">Deshacer</button>
    <button id="btn-clear">Limpiar</button>
  </div>
  <div class="page-wrapper" id="page-wrapper">
    <canvas id="static-canvas"></canvas>
    <canvas id="active-canvas"></canvas>
  </div>
`;

const engine = new CanvasEngine(
  document.getElementById('page-wrapper')!,
  document.getElementById('static-canvas') as HTMLCanvasElement,
  document.getElementById('active-canvas') as HTMLCanvasElement
);

const toolButtons = ['tool-pen', 'tool-highlighter', 'tool-eraser'].map(
  (id) => document.getElementById(id)!
);

function setActiveTool(activeId: string, tool: 'pen' | 'highlighter' | 'eraser') {
  engine.currentTool = tool;
  toolButtons.forEach((btn) => btn.classList.toggle('active', btn.id === activeId));
}

document.getElementById('tool-pen')!.onclick = () => setActiveTool('tool-pen', 'pen');
document.getElementById('tool-highlighter')!.onclick = () =>
  setActiveTool('tool-highlighter', 'highlighter');
document.getElementById('tool-eraser')!.onclick = () =>
  setActiveTool('tool-eraser', 'eraser');

const colorDots = document.querySelectorAll<HTMLButtonElement>('.color-dot');
colorDots.forEach((dot) => {
  dot.onclick = () => {
    engine.currentColor = dot.dataset.color || '#111827';
    colorDots.forEach((d) => d.classList.remove('active'));
    dot.classList.add('active');
    if (engine.currentTool === 'eraser') {
      setActiveTool('tool-pen', 'pen');
    }
  };
});

const palmBtn = document.getElementById('btn-palm')!;
palmBtn.onclick = () => {
  engine.palmRejection = !engine.palmRejection;
  palmBtn.classList.toggle('active', engine.palmRejection);
  palmBtn.textContent = engine.palmRejection ? 'Solo S-Pen: ON' : 'Solo S-Pen: OFF';
};

document.getElementById('btn-undo')!.onclick = () => engine.undo();
document.getElementById('btn-clear')!.onclick = () => engine.clearAll();
