import {
  SignalingError,
  deleteRoomOffer,
  generateRandomToken,
  pollForSignal,
  postSignal,
} from './signaling-client';
import type { CollabRole, ConnectionState, RoomLinkInfo } from './types';

const ICE_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
  ],
};

const ICE_GATHER_TIMEOUT_MS = 4000;
const DEFAULT_HIGH_WATER_MARK = 512 * 1024;
const BUFFER_WAIT_TIMEOUT_MS = 45_000;
const BUFFER_POLL_FALLBACK_MS = 50;
const SAFE_FALLBACK_MESSAGE_BYTES = 16 * 1024;
const MAX_CHUNK_MESSAGE_CAP = 64 * 1024;
const MIN_CHUNK_PAYLOAD_BYTES = 4096;

export function buildShareLink(
  roomId: string,
  role: CollabRole,
  secretKey: string,
  preserveTestFlag = false
): string {
  const url = new URL(window.location.href);
  url.search = '';
  url.searchParams.set('room', roomId);
  if (preserveTestFlag) {
    url.searchParams.set('test-collab', '1');
  }
  const hash = new URLSearchParams();
  hash.set('role', role);
  hash.set('key', secretKey);
  url.hash = hash.toString();
  return url.toString();
}

export function parseRoomLink(href = window.location.href): RoomLinkInfo | null {
  const url = new URL(href);
  const roomId = url.searchParams.get('room');
  if (!roomId) return null;

  const hash = new URLSearchParams(url.hash.replace(/^#/, ''));
  const rawRole = hash.get('role');
  const secretKey = hash.get('key') ?? '';

  if (rawRole !== 'editor' && rawRole !== 'viewer') {
    return null;
  }

  return {
    roomId,
    role: rawRole,
    secretKey,
  };
}

function waitForIceGathering(
  pc: RTCPeerConnection,
  timeoutMs = ICE_GATHER_TIMEOUT_MS
): Promise<void> {
  if (pc.iceGatheringState === 'complete') {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let done = false;
    let timerId = 0;

    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timerId);
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      pc.removeEventListener('icecandidate', onIceCandidate);
      resolve();
    };

    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') {
        finish();
      }
    };

    const onIceCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate === null) {
        finish();
      }
    };

    pc.addEventListener('icegatheringstatechange', onStateChange);
    pc.addEventListener('icecandidate', onIceCandidate);
    timerId = window.setTimeout(finish, timeoutMs);
  });
}

export interface CollabTransportCallbacks {
  onStateChange?: (state: ConnectionState, detail?: string) => void;
  onMessage?: (raw: string) => void;
  onBinaryMessage?: (data: ArrayBuffer) => void;
}

export interface CreatedRoom {
  roomId: string;
  editorKey: string;
  viewerKey: string;
  editorUrl: string;
  viewerUrl: string;
}

export class CollabTransport {
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private abortController: AbortController | null = null;
  private callbacks: CollabTransportCallbacks;
  private bufferAbortListeners = new Set<() => void>();

  private hostedRoom: { roomId: string; hostToken: string } | null = null;
  private hostGeneration = 0;
  private rearmTimerId: number | null = null;
  private isRearming = false;
  private isClosing = false;

  constructor(callbacks: CollabTransportCallbacks = {}) {
    this.callbacks = callbacks;
  }

  private emitState(state: ConnectionState, detail?: string): void {
    this.callbacks.onStateChange?.(state, detail);
  }

  private rejectPendingBufferWaiters(): void {
    if (this.bufferAbortListeners.size === 0) return;
    const waiters = Array.from(this.bufferAbortListeners);
    this.bufferAbortListeners.clear();
    for (const abort of waiters) {
      abort();
    }
  }

  private attachChannel(
    channel: RTCDataChannel,
    options: {
      isHost?: boolean;
      hostGeneration?: number;
      onOpened?: () => void;
      wasOpened?: () => boolean;
    } = {}
  ): void {
    this.channel = channel;
    channel.binaryType = 'arraybuffer';

    channel.addEventListener('open', () => {
      if (this.channel !== channel || this.isClosing) return;
      options.onOpened?.();
      this.emitState('connected', 'Canal de datos P2P abierto');
    });

    channel.addEventListener('close', () => {
      if (this.channel !== channel || this.isClosing) return;
      this.rejectPendingBufferWaiters();
      this.emitState('disconnected', 'Canal de datos cerrado');

      if (
        options.isHost &&
        options.hostGeneration !== undefined &&
        options.wasOpened?.()
      ) {
        this.scheduleHostRearm(
          options.hostGeneration,
          'Invitado desconectado. Reabriendo sala con el mismo link...'
        );
      }
    });

    channel.addEventListener('error', () => {
      if (this.channel !== channel || this.isClosing) return;
      this.rejectPendingBufferWaiters();
      if (
        options.isHost &&
        options.hostGeneration !== undefined &&
        options.wasOpened?.()
      ) {
        this.emitState('disconnected', 'Se interrumpió el enlace con el invitado');
        this.scheduleHostRearm(
          options.hostGeneration,
          'Invitado desconectado. Reabriendo sala con el mismo link...'
        );
        return;
      }
      this.emitState('error', 'Error en el canal de datos P2P');
    });

    channel.addEventListener('message', (event) => {
      if (this.channel !== channel || this.isClosing) return;
      if (typeof event.data === 'string') {
        this.callbacks.onMessage?.(event.data);
      } else if (event.data instanceof ArrayBuffer) {
        this.callbacks.onBinaryMessage?.(event.data);
      } else if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => {
          this.callbacks.onBinaryMessage?.(buf);
        });
      }
    });
  }

  private createPeerConnection(
    options: {
      isHost?: boolean;
      hostGeneration?: number;
      wasOpened?: () => boolean;
    } = {}
  ): RTCPeerConnection {
    const pc = new RTCPeerConnection(ICE_CONFIG);
    this.pc = pc;

    pc.addEventListener('connectionstatechange', () => {
      if (this.pc !== pc || this.isClosing) return;
      const state = pc.connectionState;
      if (state === 'connecting') {
        this.emitState('connecting', 'Negociando enlace directo...');
      } else if (state === 'disconnected' || state === 'closed') {
        this.rejectPendingBufferWaiters();
        this.emitState('disconnected', `WebRTC: ${state}`);
        if (
          state === 'closed' &&
          options.isHost &&
          options.hostGeneration !== undefined &&
          options.wasOpened?.()
        ) {
          this.scheduleHostRearm(
            options.hostGeneration,
            'Se cerró la conexión. Reabriendo sala con el mismo link...'
          );
        }
      } else if (state === 'failed') {
        this.rejectPendingBufferWaiters();
        if (
          options.isHost &&
          options.hostGeneration !== undefined &&
          options.wasOpened?.()
        ) {
          this.scheduleHostRearm(
            options.hostGeneration,
            'Se perdió el enlace con el invitado. Reabriendo sala...'
          );
          return;
        }
        this.emitState(
          'error',
          'Falló la conexión directa (posible firewall/NAT estricto que requiere TURN)'
        );
      }
    });

    return pc;
  }

  async hostRoom(preserveTestFlag = false): Promise<CreatedRoom> {
    this.close();
    this.isClosing = false;
    this.emitState('creating', 'Creando sala y recolectando rutas ICE...');

    const roomId = generateRandomToken(18);
    const editorKey = generateRandomToken(18);
    const viewerKey = generateRandomToken(18);
    const hostToken = generateRandomToken(18);

    this.hostedRoom = { roomId, hostToken };
    const generation = ++this.hostGeneration;

    try {
      await this.openHostOffer(roomId, hostToken, generation, true);
    } catch (err) {
      this.hostedRoom = null;
      this.close();
      throw err;
    }

    return {
      roomId,
      editorKey,
      viewerKey,
      editorUrl: buildShareLink(roomId, 'editor', editorKey, preserveTestFlag),
      viewerUrl: buildShareLink(roomId, 'viewer', viewerKey, preserveTestFlag),
    };
  }

  private scheduleHostRearm(generation: number, reason: string): void {
    if (
      this.isClosing ||
      !this.hostedRoom ||
      this.hostGeneration !== generation ||
      this.rearmTimerId !== null ||
      this.isRearming
    ) {
      return;
    }

    this.rearmTimerId = window.setTimeout(() => {
      this.rearmTimerId = null;
      if (this.isClosing || !this.hostedRoom || this.hostGeneration !== generation) {
        return;
      }
      void this.rearmHostOffer(reason);
    }, 50);
  }

  private async rearmHostOffer(reason: string): Promise<void> {
    const room = this.hostedRoom;
    if (!room || this.isClosing || this.isRearming) return;

    this.isRearming = true;
    const nextGeneration = ++this.hostGeneration;

    this.abortController?.abort();
    this.abortController = null;
    this.rejectPendingBufferWaiters();

    const oldChannel = this.channel;
    const oldPc = this.pc;
    this.channel = null;
    this.pc = null;
    oldChannel?.close();
    oldPc?.close();

    this.emitState('creating', reason);

    try {
      await this.openHostOffer(room.roomId, room.hostToken, nextGeneration, false);
    } catch (err) {
      if (!this.isClosing && this.hostGeneration === nextGeneration) {
        const message =
          err instanceof Error ? err.message : 'Error reabriendo la sala';
        this.emitState('error', message);
      }
    } finally {
      if (this.hostGeneration === nextGeneration) {
        this.isRearming = false;
      }
    }
  }

  private async openHostOffer(
    roomId: string,
    hostToken: string,
    generation: number,
    isInitial: boolean
  ): Promise<void> {
    if (!isInitial) {
      // se borra inmediatamente la oferta/respuesta previa para evitar que el invitado lea la vieja
      await deleteRoomOffer(roomId, hostToken, true).catch(() => {});
      if (this.isClosing || this.hostGeneration !== generation) return;
    }

    let channelOpened = false;
    const pc = this.createPeerConnection({
      isHost: true,
      hostGeneration: generation,
      wasOpened: () => channelOpened,
    });
    const channel = pc.createDataChannel('ink-collab', { ordered: true });
    this.attachChannel(channel, {
      isHost: true,
      hostGeneration: generation,
      onOpened: () => {
        channelOpened = true;
      },
      wasOpened: () => channelOpened,
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc);

    if (this.isClosing || this.hostGeneration !== generation || this.pc !== pc) {
      return;
    }

    const localDesc = pc.localDescription;
    if (!localDesc) {
      throw new Error('No se pudo generar la oferta SDP local');
    }

    const offerId = generateRandomToken(12);
    await postSignal(
      roomId,
      'offer',
      {
        type: 'offer',
        sdp: localDesc.sdp,
        offerId,
      },
      { hostToken }
    );

    if (this.isClosing || this.hostGeneration !== generation || this.pc !== pc) {
      return;
    }

    this.abortController = new AbortController();
    this.emitState(
      'waiting-peer',
      isInitial
        ? 'Esperando a que el invitado abra el link...'
        : 'Sala lista otra vez con el mismo link (esperando reconexión)...'
    );

    void this.waitForGuestAnswer(
      roomId,
      offerId,
      pc,
      generation,
      this.abortController.signal
    );
  }

  private async waitForGuestAnswer(
    roomId: string,
    offerId: string,
    pc: RTCPeerConnection,
    generation: number,
    signal: AbortSignal
  ): Promise<void> {
    try {
      const answer = await pollForSignal(roomId, 'answer', {
        intervalMs: 1500,
        timeoutMs: 15 * 60 * 1000,
        timeoutMessage: 'Se agotó el tiempo esperando respuesta del invitado',
        signal,
        accept: (desc) => desc.offerId === offerId,
      });

      if (
        this.pc !== pc ||
        this.hostGeneration !== generation ||
        signal.aborted ||
        this.isClosing
      ) {
        return;
      }

      this.emitState('connecting', 'Respuesta recibida, abriendo túnel P2P...');
      await pc.setRemoteDescription({ type: answer.type, sdp: answer.sdp });
    } catch (err) {
      if (signal.aborted || this.isClosing || this.hostGeneration !== generation) {
        return;
      }
      const message =
        err instanceof Error ? err.message : 'Error esperando respuesta';
      this.emitState('error', message);
    }
  }

  async joinRoom(roomId: string): Promise<void> {
    this.close();
    this.isClosing = false;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal.aborted || this.isClosing) {
        throw new Error('Espera cancelada');
      }

      this.emitState(
        'joining',
        attempt === 1
          ? 'Buscando oferta de la sala...'
          : `La sala se actualizó, reintentando (${attempt}/${maxAttempts})...`
      );

      const offer = await pollForSignal(roomId, 'offer', {
        intervalMs: 1500,
        timeoutMs: 20_000,
        timeoutMessage: 'La sala no existe o ya expiró',
        signal,
      });

      if (signal.aborted || this.isClosing) {
        throw new Error('Espera cancelada');
      }

      const pc = this.createPeerConnection();
      pc.addEventListener('datachannel', (event) => {
        if (this.pc !== pc || this.isClosing) return;
        this.attachChannel(event.channel);
      });

      try {
        await pc.setRemoteDescription({ type: offer.type, sdp: offer.sdp });
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await waitForIceGathering(pc);

        if (signal.aborted || this.isClosing || this.pc !== pc) {
          throw new Error('Espera cancelada');
        }

        const localDesc = pc.localDescription;
        if (!localDesc) {
          throw new Error('No se pudo generar la respuesta SDP local');
        }

        this.emitState('connecting', 'Enviando respuesta al anfitrión...');
        await postSignal(roomId, 'answer', {
          type: 'answer',
          sdp: localDesc.sdp,
          ...(offer.offerId ? { offerId: offer.offerId } : {}),
        });
        return;
      } catch (err) {
        if (this.pc === pc) {
          this.pc = null;
          pc.close();
        }
        if (
          err instanceof SignalingError &&
          (err.code === 'stale_offer' || err.code === 'offer_not_found') &&
          attempt < maxAttempts
        ) {
          continue;
        }
        throw err;
      }
    }
  }

  send(raw: string): boolean {
    if (!this.channel || this.channel.readyState !== 'open') {
      return false;
    }
    this.channel.send(raw);
    return true;
  }

  sendBinary(data: ArrayBuffer): boolean {
    if (!this.channel || this.channel.readyState !== 'open') {
      return false;
    }
    this.channel.send(data);
    return true;
  }

  getMaxSafeChunkPayload(overheadBytes = 64): number {
    const sctpMax = this.pc?.sctp?.maxMessageSize;
    const rawLimit =
      typeof sctpMax === 'number' && Number.isFinite(sctpMax) && sctpMax > 0
        ? Math.min(MAX_CHUNK_MESSAGE_CAP, Math.floor(sctpMax))
        : SAFE_FALLBACK_MESSAGE_BYTES;
    return Math.max(MIN_CHUNK_PAYLOAD_BYTES, rawLimit - overheadBytes);
  }

  waitForBufferedAmountLow(highWater = DEFAULT_HIGH_WATER_MARK): Promise<void> {
    const ch = this.channel;
    if (!ch || ch.readyState !== 'open') {
      return Promise.reject(new Error('Canal de datos P2P cerrado'));
    }
    if (ch.bufferedAmount <= highWater) {
      return Promise.resolve();
    }

    try {
      ch.bufferedAmountLowThreshold = Math.min(
        highWater,
        Math.max(64 * 1024, Math.floor(highWater / 2))
      );
    } catch {
      // algunos navegadores pueden restringir el umbral dinámicamente
    }

    return new Promise((resolve, reject) => {
      let done = false;
      let pollTimer = 0;
      let timeoutTimer = 0;

      const cleanup = () => {
        if (pollTimer) window.clearInterval(pollTimer);
        if (timeoutTimer) window.clearTimeout(timeoutTimer);
        ch.removeEventListener('bufferedamountlow', onLow);
        ch.removeEventListener('close', onAbort);
        ch.removeEventListener('error', onAbort);
        this.bufferAbortListeners.delete(onAbort);
      };

      const finishOk = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      };

      const finishErr = (err: Error) => {
        if (done) return;
        done = true;
        cleanup();
        reject(err);
      };

      const onLow = () => {
        if (ch.readyState !== 'open') {
          finishErr(new Error('Canal de datos P2P cerrado'));
          return;
        }
        if (ch.bufferedAmount <= highWater) {
          finishOk();
        }
      };

      const onAbort = () => {
        finishErr(new Error('Transferencia interrumpida: canal cerrado'));
      };

      this.bufferAbortListeners.add(onAbort);
      ch.addEventListener('bufferedamountlow', onLow);
      ch.addEventListener('close', onAbort);
      ch.addEventListener('error', onAbort);

      // respaldo de polling para Safari/WebKit si no dispara bufferedamountlow
      pollTimer = window.setInterval(() => {
        if (this.channel !== ch || ch.readyState !== 'open') {
          onAbort();
        } else if (ch.bufferedAmount <= highWater) {
          finishOk();
        }
      }, BUFFER_POLL_FALLBACK_MS);

      timeoutTimer = window.setTimeout(() => {
        finishErr(new Error('Tiempo agotado vaciando el buffer P2P'));
      }, BUFFER_WAIT_TIMEOUT_MS);
    });
  }

  close(): void {
    const hosted = this.hostedRoom;
    this.hostedRoom = null;
    this.isClosing = true;
    this.isRearming = false;
    this.hostGeneration += 1;

    if (this.rearmTimerId !== null) {
      window.clearTimeout(this.rearmTimerId);
      this.rearmTimerId = null;
    }

    this.abortController?.abort();
    this.abortController = null;
    this.rejectPendingBufferWaiters();

    const ch = this.channel;
    const pc = this.pc;
    this.channel = null;
    this.pc = null;

    if (ch) ch.close();
    if (pc) pc.close();

    if (hosted) {
      void deleteRoomOffer(hosted.roomId, hosted.hostToken, false).catch(() => {});
    }
  }
}