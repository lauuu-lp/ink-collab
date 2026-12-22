import type { CanvasEngine } from '../canvas/canvas-engine';
import type { AssetManager } from '../pdf/asset-manager';
import { CollabBridge } from './collab-bridge';
import { parseRoomLink } from './collab-transport';
import { SessionManager } from './session-manager';
import type { CollabSyncProgress } from './types';

export interface DebugPanelDeps {
  engine: CanvasEngine;
  assetManager: AssetManager;
  setLocalSavePaused: (paused: boolean) => void;
  setReadOnlyUI: (readOnly: boolean) => void;
  syncUIAfterCollab: () => void;
  onAssetsUpdated?: () => void;
}

function formatMb(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function mountCollabDebugPanel(deps: DebugPanelDeps): void {
  if (document.getElementById('collab-debug-panel')) return;

  const panel = document.createElement('div');
  panel.id = 'collab-debug-panel';
  panel.style.cssText = [
    'position:fixed',
    'right:12px',
    'bottom:12px',
    'z-index:9999',
    'width:340px',
    'max-width:calc(100vw - 24px)',
    'background:#111827',
    'color:#f3f4f6',
    'border:1px solid #374151',
    'border-radius:10px',
    'padding:12px',
    'font:12px/1.4 system-ui,sans-serif',
    'box-shadow:0 8px 24px rgba(0,0,0,0.4)',
  ].join(';');

  const title = document.createElement('div');
  title.textContent = 'Collab P2P en vivo (Trazo + PDF/Imágenes)';
  title.style.cssText = 'font-weight:700;margin-bottom:6px;font-size:13px;';

  const status = document.createElement('div');
  status.textContent = 'Estado: idle';
  status.style.cssText = 'color:#93c5fd;margin-bottom:2px;font-weight:600;';

  const roleLine = document.createElement('div');
  roleLine.textContent = 'Rol confirmado: sin autenticar';
  roleLine.style.cssText = 'color:#d1d5db;margin-bottom:8px;font-size:11px;';

  const progressWrap = document.createElement('div');
  progressWrap.style.cssText =
    'display:none;margin-bottom:8px;padding:6px;border-radius:6px;background:#1f2937;border:1px solid #374151;';
  const progressLabel = document.createElement('div');
  progressLabel.style.cssText =
    'font-size:11px;color:#e5e7eb;margin-bottom:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
  const progressTrack = document.createElement('div');
  progressTrack.style.cssText =
    'height:6px;border-radius:999px;background:#030712;overflow:hidden;';
  const progressFill = document.createElement('div');
  progressFill.style.cssText =
    'height:100%;width:0%;background:#3b82f6;transition:width 0.1s linear;';
  progressTrack.append(progressFill);
  progressWrap.append(progressLabel, progressTrack);

  const renderProgress = (progress: CollabSyncProgress | null) => {
    if (!progress) {
      progressWrap.style.display = 'none';
      progressFill.style.width = '0%';
      return;
    }
    const pct =
      progress.totalBytes > 0
        ? Math.min(100, Math.round((progress.loadedBytes / progress.totalBytes) * 100))
        : 0;
    const verb = progress.direction === 'send' ? 'Enviando' : 'Recibiendo';
    const kindTag = progress.kind === 'pdf' ? 'PDF' : 'Img';
    progressWrap.style.display = 'block';
    progressLabel.textContent = `${verb} ${kindTag}: ${progress.label} (${formatMb(progress.loadedBytes)} / ${formatMb(progress.totalBytes)} · ${pct}%)`;
    progressFill.style.width = `${pct}%`;
    progressFill.style.background =
      pct >= 100 ? '#22c55e' : progress.direction === 'send' ? '#3b82f6' : '#f59e0b';
  };

  const controls = document.createElement('div');
  controls.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;';

  const makeButton = (label: string): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.style.cssText =
      'padding:5px 9px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#f9fafb;cursor:pointer;font-size:12px;';
    return btn;
  };

  const setButtonDisabled = (btn: HTMLButtonElement, disabled: boolean): void => {
    btn.disabled = disabled;
    btn.style.opacity = disabled ? '0.45' : '1';
    btn.style.cursor = disabled ? 'not-allowed' : 'pointer';
  };

  const linksBox = document.createElement('div');
  linksBox.style.cssText = 'display:flex;flex-direction:column;gap:4px;margin-bottom:8px;';

  const logBox = document.createElement('pre');
  logBox.style.cssText =
    'margin:0;padding:6px;max-height:150px;overflow:auto;background:#030712;border-radius:6px;white-space:pre-wrap;font-size:11px;color:#d1d5db;';

  const appendLog = (text: string) => {
    const time = new Date().toLocaleTimeString();
    logBox.textContent += `[${time}] ${text}\n`;
    logBox.scrollTop = logBox.scrollHeight;
  };

  const pingBtn = makeButton('Ping');
  const forceOpBtn = makeButton('Forzar op (test)');
  const closeBtn = makeButton('Desconectar');

  setButtonDisabled(pingBtn, true);
  setButtonDisabled(forceOpBtn, true);
  setButtonDisabled(closeBtn, true);

  let bridge: CollabBridge;

  const session = new SessionManager({
    onStateChange: (state, detail) => {
      status.textContent = `Estado: ${state}`;
      status.style.color =
        state === 'connected' ? '#86efac' : state === 'error' ? '#fca5a5' : '#93c5fd';
      appendLog(detail ? `${state}: ${detail}` : state);

      if (state !== 'connected') {
        roleLine.textContent = 'Rol confirmado: sin autenticar';
        setButtonDisabled(pingBtn, true);
        setButtonDisabled(forceOpBtn, true);
      }
      if (state === 'disconnected' || state === 'error') {
        bridge.detach();
      }
      setButtonDisabled(closeBtn, state === 'idle' || state === 'disconnected');
    },
    onAuthenticated: (role, remotePeerId) => {
      roleLine.textContent = session.getIsHost()
        ? `Tú: host (editor) | Invitado: ${role}`
        : `Rol confirmado por Host: ${role}${role === 'viewer' ? ' (solo lectura)' : ''}`;
      roleLine.style.color = role === 'editor' ? '#86efac' : '#fde68a';
      appendLog(`AUTH OK → ${role} (peer ${remotePeerId})`);

      setButtonDisabled(pingBtn, false);
      setButtonDisabled(forceOpBtn, false);
      bridge.handleAuthenticated(role);
    },
    onAuthRejected: (reason) => {
      roleLine.textContent = `Acceso rechazado: ${reason}`;
      roleLine.style.color = '#fca5a5';
      appendLog(`AUTH RECHAZADO → ${reason}`);
    },
    onSyncState: (snapshot, assetsManifest) => {
      bridge.handleSyncState(snapshot, assetsManifest);
    },
    onAssetsRequest: (assetIds) => {
      bridge.handleAssetsRequest(assetIds);
    },
    onAssetsAnnounce: (assets) => {
      bridge.handleAssetsAnnounce(assets);
    },
    onAssetComplete: async (meta, bytes) => {
      await bridge.handleAssetComplete(meta, bytes);
    },
    onAssetAck: (assetId, ok) => {
      bridge.handleAssetAck(assetId, ok);
    },
    onSyncProgress: (progress) => {
      bridge.handleSyncProgress(progress);
    },
    onTransferError: (reason) => {
      renderProgress(null);
      appendLog(`TRANSFER ERROR → ${reason}`);
    },
    onRemoteLiveStroke: (event) => {
      bridge.handleRemoteLiveStroke(event);
    },
    onRemoteOp: (op) => {
      bridge.handleRemoteOp(op);
    },
    onBlockedOp: (reason, kind) => {
      appendLog(`BLOQUEADO (${kind}): ${reason}`);
    },
    onPingRtt: (rttMs) => {
      appendLog(`← pong (RTT: ${rttMs} ms)`);
    },
    onLog: (text) => {
      appendLog(text);
    },
  });

  bridge = new CollabBridge({
    engine: deps.engine,
    assetManager: deps.assetManager,
    session,
    setLocalSavePaused: deps.setLocalSavePaused,
    setReadOnlyUI: deps.setReadOnlyUI,
    syncUIAfterCollab: deps.syncUIAfterCollab,
    onAssetsUpdated: deps.onAssetsUpdated,
    onProgress: renderProgress,
    onLog: appendLog,
  });

  pingBtn.addEventListener('click', () => {
    const ok = session.sendPing();
    appendLog(ok ? '→ ping enviado' : 'No autenticado aún');
  });

  forceOpBtn.addEventListener('click', () => {
    const sent = session.sendUnsafeOpForTest('stroke:patch', 0, {
      pageId: deps.engine.getCurrentPage().id,
      upsert: [],
      removeIds: [],
    });
    appendLog(
      sent
        ? '→ op forzada enviada (revisa si el Host la bloquea)'
        : 'Sin sesión autenticada'
    );
  });

  closeBtn.addEventListener('click', () => {
    bridge.detach();
    session.close();
    appendLog('Sesión cerrada manualmente');
  });

  const addLinkRow = (label: string, url: string) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:4px;align-items:center;';

    const input = document.createElement('input');
    input.readOnly = true;
    input.value = url;
    input.style.cssText =
      'flex:1;min-width:0;padding:3px 6px;border-radius:4px;border:1px solid #374151;background:#030712;color:#e5e7eb;font-size:11px;';

    const copyBtn = makeButton(`Copiar ${label}`);
    copyBtn.addEventListener('click', async () => {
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
    appendLog(`Link detectado (dice ${roomInfo.role}): ${roomInfo.roomId}`);
    const joinBtn = makeButton(`Unirse (${roomInfo.role})`);
    joinBtn.addEventListener('click', async () => {
      setButtonDisabled(joinBtn, true);
      try {
        await session.joinAsGuest(roomInfo);
      } catch (err) {
        status.textContent = "Estado: error";
        status.style.color = "#fca5a5";
        appendLog(err instanceof Error ? err.message : 'Error al unirse');
        setButtonDisabled(joinBtn, false);
      }
    });
    controls.append(joinBtn, pingBtn, forceOpBtn, closeBtn);
  } else {
    const createBtn = makeButton('Crear sala (Host)');
    createBtn.addEventListener('click', async () => {
      setButtonDisabled(createBtn, true);
      linksBox.innerHTML = '';
      try {
        const room = await session.startHosting(true);
        appendLog(`Sala creada (tu peerId: ${session.getLocalPeerId()})`);
        addLinkRow('Editor', room.editorUrl);
        addLinkRow('Visitante', room.viewerUrl);
      } catch (err) {
        appendLog(err instanceof Error ? err.message : 'Error al crear sala');
        setButtonDisabled(createBtn, false);
      }
    });
    controls.append(createBtn, pingBtn, forceOpBtn, closeBtn);
  }

  panel.append(title, status, roleLine, progressWrap, controls, linksBox, logBox);
  document.body.append(panel);
}