import { CollabTransport, parseRoomLink } from "./collab-transport";
import type { TransportTestMessage } from "./types";

function parseTestMessage(raw: string): TransportTestMessage | null {
  try {
    const data: unknown = JSON.parse(raw);
    if (
      typeof data === "object" &&
      data !== null &&
      "kind" in data &&
      "sentAt" in data &&
      (data.kind === "ping" || data.kind === "pong") &&
      typeof data.sentAt === "number"
    ) {
      return { kind: data.kind, sentAt: data.sentAt };
    }
    return null;
  } catch {
    return null;
  }
}

export function mountCollabDebugPanel(): void {
  if (document.getElementById("collab-debug-panel")) return;

  const panel = document.createElement("div");
  panel.id = "collab-debug-panel";
  panel.style.cssText = [
    "position:fixed",
    "right:12px",
    "bottom:12px",
    "z-index:9999",
    "width:320px",
    "max-width:calc(100vw - 24px)",
    "background:#111827",
    "color:#f3f4f6",
    "border:1px solid #374151",
    "border-radius:10px",
    "padding:12px",
    "font:12px/1.4 system-ui,sans-serif",
    "box-shadow:0 8px 24px rgba(0,0,0,0.4)",
  ].join(";");

  const title = document.createElement("div");
  title.textContent = "Test WebRTC P2P (Parte 2)";
  title.style.cssText = "font-weight:700;margin-bottom:6px;font-size:13px;";

  const status = document.createElement("div");
  status.textContent = "Estado: idle";
  status.style.cssText = "color:#93c5fd;margin-bottom:8px;font-weight:600;";

  const controls = document.createElement("div");
  controls.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;";

  const makeButton = (label: string): HTMLButtonElement => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.style.cssText =
      "padding:5px 9px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#f9fafb;cursor:pointer;font-size:12px;";
    return btn;
  };

  const setButtonDisabled = (btn: HTMLButtonElement, disabled: boolean): void => {
    btn.disabled = disabled;
    btn.style.opacity = disabled ? "0.45" : "1";
    btn.style.cursor = disabled ? "not-allowed" : "pointer";
  };

  const linksBox = document.createElement("div");
  linksBox.style.cssText = "display:flex;flex-direction:column;gap:4px;margin-bottom:8px;";

  const logBox = document.createElement("pre");
  logBox.style.cssText =
    "margin:0;padding:6px;max-height:140px;overflow:auto;background:#030712;border-radius:6px;white-space:pre-wrap;font-size:11px;color:#d1d5db;";

  const appendLog = (text: string) => {
    const time = new Date().toLocaleTimeString();
    logBox.textContent += `[${time}] ${text}\n`;
    logBox.scrollTop = logBox.scrollHeight;
  };

  const pingBtn = makeButton("Enviar ping");
  const closeBtn = makeButton("Desconectar");
  setButtonDisabled(pingBtn, true);
  setButtonDisabled(closeBtn, true);

  const transport = new CollabTransport({
    onStateChange: (state, detail) => {
      status.textContent = `Estado: ${state}`;
      status.style.color =
        state === "connected" ? "#86efac" : state === "error" ? "#fca5a5" : "#93c5fd";
      appendLog(detail ? `${state}: ${detail}` : state);
      setButtonDisabled(pingBtn, state !== "connected");
      setButtonDisabled(closeBtn, state === "idle" || state === "disconnected");
    },
    onMessage: (raw) => {
      const msg = parseTestMessage(raw);
      if (!msg) {
        appendLog(`Mensaje: ${raw}`);
        return;
      }

      if (msg.kind === "ping") {
        appendLog("← ping recibido, enviando pong...");
        const reply: TransportTestMessage = { kind: "pong", sentAt: msg.sentAt };
        transport.send(JSON.stringify(reply));
      } else {
        const rtt = Date.now() - msg.sentAt;
        appendLog(`← pong recibido (RTT: ${rtt} ms)`);
      }
    },
  });

  pingBtn.addEventListener("click", () => {
    const msg: TransportTestMessage = { kind: "ping", sentAt: Date.now() };
    const sent = transport.send(JSON.stringify(msg));
    appendLog(sent ? "→ ping enviado" : "No se pudo enviar: canal cerrado");
  });

  closeBtn.addEventListener("click", () => {
    transport.close();
    appendLog("Conexión cerrada manualmente");
  });

  const addLinkRow = (label: string, url: string) => {
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:4px;align-items:center;";

    const input = document.createElement("input");
    input.readOnly = true;
    input.value = url;
    input.style.cssText =
      "flex:1;min-width:0;padding:3px 6px;border-radius:4px;border:1px solid #374151;background:#030712;color:#e5e7eb;font-size:11px;";

    const copyBtn = makeButton(`Copiar ${label}`);
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(url);
        appendLog(`Link de ${label} copiado`);
      } catch {
        input.select();
        appendLog(`Selecciona y copia el input de ${label}`);
      }
    });

    row.append(input, copyBtn);
    linksBox.append(row);
  };

  const roomInfo = parseRoomLink();

  if (roomInfo) {
    appendLog(`Sala detectada (${roomInfo.role}): ${roomInfo.roomId}`);
    const joinBtn = makeButton(`Unirse (${roomInfo.role})`);
    joinBtn.addEventListener("click", async () => {
      setButtonDisabled(joinBtn, true);
      try {
        await transport.joinRoom(roomInfo.roomId);
      } catch (err) {
        appendLog(err instanceof Error ? err.message : "Error al unirse");
        setButtonDisabled(joinBtn, false);
      }
    });
    controls.append(joinBtn, pingBtn, closeBtn);
  } else {
    const createBtn = makeButton("Crear sala (Host)");
    createBtn.addEventListener("click", async () => {
      setButtonDisabled(createBtn, true);
      linksBox.innerHTML = "";
      try {
        const room = await transport.hostRoom(true);
        appendLog(`Sala creada: ${room.roomId}`);
        addLinkRow("Editor", room.editorUrl);
        addLinkRow("Visitante", room.viewerUrl);
      } catch (err) {
        appendLog(err instanceof Error ? err.message : "Error al crear sala");
        setButtonDisabled(createBtn, false);
      }
    });
    controls.append(createBtn, pingBtn, closeBtn);
  }

  panel.append(title, status, controls, linksBox, logBox);
  document.body.append(panel);
}


//es temporal para no usar Devtools