import {
  generateRandomToken,
  pollForSignal,
  postSignal,
} from "./signaling-client";
import type { CollabRole, ConnectionState, RoomLinkInfo } from "./types";

const ICE_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: "stun:stun.cloudflare.com:3478" },
    { urls: "stun:stun.l.google.com:19302" },
  ],
};

const ICE_GATHER_TIMEOUT_MS = 4000;

export function buildShareLink(
  roomId: string,
  role: CollabRole,
  secretKey: string,
  preserveTestFlag = false
): string {
  const url = new URL(window.location.href);
  url.search = "";
  url.searchParams.set("room", roomId);
  if (preserveTestFlag) {
    url.searchParams.set("test-collab", "1");
  }
  const hash = new URLSearchParams();
  hash.set("role", role);
  hash.set("key", secretKey);
  url.hash = hash.toString();
  return url.toString();
}

export function parseRoomLink(href = window.location.href): RoomLinkInfo | null {
  const url = new URL(href);
  const roomId = url.searchParams.get("room");
  if (!roomId) return null;

  const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
  const rawRole = hash.get("role");
  const secretKey = hash.get("key") ?? "";

  if (rawRole !== "editor" && rawRole !== "viewer") {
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
  if (pc.iceGatheringState === "complete") {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let done = false;
    let timerId = 0;

    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timerId);
      pc.removeEventListener("icegatheringstatechange", onStateChange);
      pc.removeEventListener("icecandidate", onIceCandidate);
      resolve();
    };

    const onStateChange = () => {
      if (pc.iceGatheringState === "complete") {
        finish();
      }
    };

    const onIceCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate === null) {
        finish();
      }
    };

    pc.addEventListener("icegatheringstatechange", onStateChange);
    pc.addEventListener("icecandidate", onIceCandidate);
    timerId = window.setTimeout(finish, timeoutMs);
  });
}

export interface CollabTransportCallbacks {
  onStateChange?: (state: ConnectionState, detail?: string) => void;
  onMessage?: (raw: string) => void;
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

  constructor(callbacks: CollabTransportCallbacks = {}) {
    this.callbacks = callbacks;
  }

  private emitState(state: ConnectionState, detail?: string): void {
    this.callbacks.onStateChange?.(state, detail);
  }

  private attachChannel(channel: RTCDataChannel): void {
    this.channel = channel;

    channel.addEventListener("open", () => {
      this.emitState("connected", "Canal de datos P2P abierto");
    });

    channel.addEventListener("close", () => {
      this.emitState("disconnected", "Canal de datos cerrado");
    });

    channel.addEventListener("error", () => {
      this.emitState("error", "Error en el canal de datos P2P");
    });

    channel.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        this.callbacks.onMessage?.(event.data);
      }
    });
  }

  private createPeerConnection(): RTCPeerConnection {
    const pc = new RTCPeerConnection(ICE_CONFIG);
    this.pc = pc;

    pc.addEventListener("connectionstatechange", () => {
      const state = pc.connectionState;
      if (state === "connecting") {
        this.emitState("connecting", "Negociando enlace directo...");
      } else if (state === "disconnected" || state === "closed") {
        this.emitState("disconnected", `WebRTC: ${state}`);
      } else if (state === "failed") {
        this.emitState(
          "error",
          "Falló la conexión directa (posible firewall/NAT estricto que requiere TURN)"
        );
      }
    });

    return pc;
  }

  async hostRoom(preserveTestFlag = false): Promise<CreatedRoom> {
    this.close();
    this.emitState("creating", "Creando sala y recolectando rutas ICE...");

    const roomId = generateRandomToken(18);
    const editorKey = generateRandomToken(18);
    const viewerKey = generateRandomToken(18);

    const pc = this.createPeerConnection();
    const channel = pc.createDataChannel("ink-collab", { ordered: true });
    this.attachChannel(channel);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc);

    const localDesc = pc.localDescription;
    if (!localDesc) {
      throw new Error("No se pudo generar la oferta SDP local");
    }

    await postSignal(roomId, "offer", {
      type: "offer",
      sdp: localDesc.sdp,
    });

    this.abortController = new AbortController();
    this.emitState(
      "waiting-peer",
      "Esperando a que el invitado abra el link..."
    );

    void this.waitForGuestAnswer(roomId, pc, this.abortController.signal);

    return {
      roomId,
      editorKey,
      viewerKey,
      editorUrl: buildShareLink(roomId, "editor", editorKey, preserveTestFlag),
      viewerUrl: buildShareLink(roomId, "viewer", viewerKey, preserveTestFlag),
    };
  }

  private async waitForGuestAnswer(
    roomId: string,
    pc: RTCPeerConnection,
    signal: AbortSignal
  ): Promise<void> {
    try {
      const answer = await pollForSignal(roomId, "answer", {
        intervalMs: 2000,
        timeoutMs: 5 * 60 * 1000,
        timeoutMessage: "Se agotó el tiempo esperando respuesta del invitado",
        signal,
      });

      if (this.pc !== pc || signal.aborted) return;

      this.emitState("connecting", "Respuesta recibida, abriendo túnel P2P...");
      await pc.setRemoteDescription(answer);
    } catch (err) {
      if (signal.aborted) return;
      const message =
        err instanceof Error ? err.message : "Error esperando respuesta";
      this.emitState("error", message);
    }
  }

  async joinRoom(roomId: string): Promise<void> {
    this.close();
    this.abortController = new AbortController();
    this.emitState("joining", "Buscando oferta de la sala...");

    // Pequeña espera con reintentos por si KV todavía está propagando la oferta
    const offer = await pollForSignal(roomId, "offer", {
      intervalMs: 1500,
      timeoutMs: 15000,
      timeoutMessage: "La sala no existe o ya expiró",
      signal: this.abortController.signal,
    });

    const pc = this.createPeerConnection();
    pc.addEventListener("datachannel", (event) => {
      this.attachChannel(event.channel);
    });

    await pc.setRemoteDescription(offer);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIceGathering(pc);

    const localDesc = pc.localDescription;
    if (!localDesc) {
      throw new Error("No se pudo generar la respuesta SDP local");
    }

    this.emitState("connecting", "Enviando respuesta al anfitrión...");
    await postSignal(roomId, "answer", {
      type: "answer",
      sdp: localDesc.sdp,
    });
  }

  send(raw: string): boolean {
    if (!this.channel || this.channel.readyState !== "open") {
      return false;
    }
    this.channel.send(raw);
    return true;
  }

  close(): void {
    this.abortController?.abort();
    this.abortController = null;

    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }

    if (this.pc) {
      this.pc.close();
      this.pc = null;
    }
  }
}
