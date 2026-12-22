import { AssetTransferManager } from './asset-transfer';
import {
  FRAME_KIND_ASSET_CHUNK,
  FRAME_KIND_SNAPSHOT_CHUNK,
} from './binary-framing';
import { CollabTransport, type CreatedRoom } from './collab-transport';
import { generateRandomToken } from './signaling-client';
import type {
  CollabAssetMeta,
  CollabMessage,
  CollabNotebookSnapshot,
  CollabOp,
  CollabOpKind,
  CollabRole,
  CollabSyncProgress,
  ConnectionState,
  LiveStrokeEvent,
  RoomLinkInfo,
} from './types';

const MAX_SEEN_OPS = 2000;
const CHUNK_CHAR_SIZE = 16_000;
const MAX_CHUNKS_PER_MESSAGE = 512;
const MAX_INFLIGHT_TRANSFERS = 8;

const VALID_OP_KINDS = new Set<string>([
  'stroke:add',
  'stroke:delete',
  'stroke:update',
  'stroke:patch',
  'image:patch',
  'page:add',
  'page:delete',
  'page:move',
  'page:style',
  'page:clear',
  'page:reset',
  'page:pdf',
]);

interface ChunkFrame {
  __c: 1;
  id: string;
  i: number;
  n: number;
  d: string;
}

interface PendingTransfer {
  parts: string[];
  received: number;
  total: number;
}

function isCollabOpKind(value: unknown): value is CollabOpKind {
  return typeof value === 'string' && VALID_OP_KINDS.has(value);
}

function isCollabAssetMeta(value: unknown): value is CollabAssetMeta {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.assetId !== 'string' ||
    obj.assetId.length === 0 ||
    (obj.kind !== 'image' && obj.kind !== 'pdf') ||
    typeof obj.name !== 'string' ||
    typeof obj.mimeType !== 'string' ||
    typeof obj.ext !== 'string' ||
    typeof obj.byteLength !== 'number' ||
    !Number.isInteger(obj.byteLength) ||
    obj.byteLength < 0
  ) {
    return false;
  }
  if (obj.sha256 !== undefined && typeof obj.sha256 !== 'string') {
    return false;
  }
  return true;
}

function parseAssetMetaList(raw: unknown): CollabAssetMeta[] | null {
  if (!Array.isArray(raw)) return null;
  const out: CollabAssetMeta[] = [];
  for (const item of raw) {
    if (!isCollabAssetMeta(item)) return null;
    out.push(item);
  }
  return out;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function safeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;

  for (let i = 0; i < maxLen; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }

  return diff === 0;
}

function isChunkFrame(
  obj: Record<string, unknown>
): obj is ChunkFrame & Record<string, unknown> {
  return (
    obj.__c === 1 &&
    typeof obj.id === 'string' &&
    typeof obj.i === 'number' &&
    typeof obj.n === 'number' &&
    typeof obj.d === 'string' &&
    Number.isInteger(obj.i) &&
    Number.isInteger(obj.n) &&
    obj.n >= 1 &&
    obj.n <= MAX_CHUNKS_PER_MESSAGE &&
    obj.i >= 0 &&
    obj.i < obj.n
  );
}

function parseCollabOp(raw: unknown): CollabOp | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;

  if (
    typeof obj.opId !== 'string' ||
    typeof obj.authorId !== 'string' ||
    typeof obj.timestamp !== 'number' ||
    !isCollabOpKind(obj.kind) ||
    typeof obj.pageIndex !== 'number' ||
    !('payload' in obj)
  ) {
    return null;
  }

  return {
    opId: obj.opId,
    authorId: obj.authorId,
    timestamp: obj.timestamp,
    kind: obj.kind,
    pageIndex: obj.pageIndex,
    payload: obj.payload,
  };
}

function parseCollabMessage(parsed: unknown): CollabMessage | null {
  if (typeof parsed !== 'object' || parsed === null) return null;
  const msg = parsed as Record<string, unknown>;

  switch (msg.type) {
    case 'auth:hello':
      if (typeof msg.peerId !== 'string' || typeof msg.key !== 'string') {
        return null;
      }
      return { type: 'auth:hello', peerId: msg.peerId, key: msg.key };

    case 'auth:ok':
      if (
        (msg.grantedRole !== 'editor' && msg.grantedRole !== 'viewer') ||
        typeof msg.hostPeerId !== 'string'
      ) {
        return null;
      }
      return {
        type: 'auth:ok',
        grantedRole: msg.grantedRole,
        hostPeerId: msg.hostPeerId,
      };

    case 'auth:rejected':
      if (typeof msg.reason !== 'string') return null;
      return { type: 'auth:rejected', reason: msg.reason };

    case 'sync:state': {
      const snap = msg.snapshot;
      if (
        typeof snap !== 'object' ||
        snap === null ||
        !Array.isArray((snap as Record<string, unknown>).pages) ||
        typeof (snap as Record<string, unknown>).currentPageIndex !== 'number'
      ) {
        return null;
      }
      let assetsManifest: CollabAssetMeta[] | undefined;
      if (msg.assetsManifest !== undefined) {
        const parsedList = parseAssetMetaList(msg.assetsManifest);
        if (!parsedList) return null;
        assetsManifest = parsedList;
      }
      return {
        type: 'sync:state',
        snapshot: snap as CollabNotebookSnapshot,
        assetsManifest,
      };
    }

    case 'stroke:live': {
      const ev = msg.event;
      if (typeof ev !== 'object' || ev === null) return null;
      const evObj = ev as Record<string, unknown>;
      if (
        typeof evObj.pageId !== 'string' ||
        (evObj.phase !== 'start' &&
          evObj.phase !== 'points' &&
          evObj.phase !== 'shape' &&
          evObj.phase !== 'end')
      ) {
        return null;
      }
      return { type: 'stroke:live', event: ev as LiveStrokeEvent };
    }

    case 'op': {
      const op = parseCollabOp(msg.op);
      return op ? { type: 'op', op } : null;
    }

    case 'ping':
      if (typeof msg.sentAt !== 'number') return null;
      return { type: 'ping', sentAt: msg.sentAt };

    case 'pong':
      if (typeof msg.sentAt !== 'number') return null;
      return { type: 'pong', sentAt: msg.sentAt };

    case 'assets:request': {
      if (
        !Array.isArray(msg.assetIds) ||
        !msg.assetIds.every((id) => typeof id === 'string' && id.length > 0)
      ) {
        return null;
      }
      return { type: 'assets:request', assetIds: msg.assetIds as string[] };
    }

    case 'assets:announce': {
      const assets = parseAssetMetaList(msg.assets);
      if (!assets) return null;
      return { type: 'assets:announce', assets };
    }

    case 'asset:start': {
      if (
        typeof msg.transferId !== 'string' ||
        msg.transferId.length === 0 ||
        !isCollabAssetMeta(msg.meta) ||
        !isPositiveSafeInt(msg.chunkSize) ||
        !isPositiveSafeInt(msg.totalChunks)
      ) {
        return null;
      }
      return {
        type: 'asset:start',
        transferId: msg.transferId,
        meta: msg.meta,
        chunkSize: msg.chunkSize,
        totalChunks: msg.totalChunks,
      };
    }

    case 'asset:end': {
      if (
        typeof msg.transferId !== 'string' ||
        typeof msg.assetId !== 'string'
      ) {
        return null;
      }
      return {
        type: 'asset:end',
        transferId: msg.transferId,
        assetId: msg.assetId,
      };
    }

    case 'asset:ack': {
      if (
        typeof msg.transferId !== 'string' ||
        typeof msg.assetId !== 'string' ||
        typeof msg.ok !== 'boolean'
      ) {
        return null;
      }
      return {
        type: 'asset:ack',
        transferId: msg.transferId,
        assetId: msg.assetId,
        ok: msg.ok,
      };
    }

    case 'asset:error': {
      if (
        typeof msg.transferId !== 'string' ||
        typeof msg.reason !== 'string' ||
        (msg.assetId !== undefined && typeof msg.assetId !== 'string')
      ) {
        return null;
      }
      return {
        type: 'asset:error',
        transferId: msg.transferId,
        assetId: msg.assetId,
        reason: msg.reason,
      };
    }

    case 'snapshot:start': {
      if (
        typeof msg.transferId !== 'string' ||
        msg.transferId.length === 0 ||
        !isPositiveSafeInt(msg.byteLength) ||
        !isPositiveSafeInt(msg.totalChunks) ||
        (msg.sha256 !== undefined && typeof msg.sha256 !== 'string')
      ) {
        return null;
      }
      return {
        type: 'snapshot:start',
        transferId: msg.transferId,
        byteLength: msg.byteLength,
        totalChunks: msg.totalChunks,
        sha256: msg.sha256,
      };
    }

    case 'snapshot:end': {
      if (typeof msg.transferId !== 'string') return null;
      return { type: 'snapshot:end', transferId: msg.transferId };
    }

    default:
      return null;
  }
}

export interface SessionManagerCallbacks {
  onStateChange?: (state: ConnectionState, detail?: string) => void;
  onAuthenticated?: (role: CollabRole, remotePeerId: string) => void;
  onAuthRejected?: (reason: string) => void;
  onSyncState?: (
    snapshot: CollabNotebookSnapshot,
    assetsManifest: CollabAssetMeta[]
  ) => void;
  onRemoteLiveStroke?: (event: LiveStrokeEvent) => void;
  onRemoteOp?: (op: CollabOp) => void;
  onAssetsRequest?: (assetIds: string[]) => void;
  onAssetsAnnounce?: (assets: CollabAssetMeta[]) => void;
  onAssetComplete?: (meta: CollabAssetMeta, bytes: Uint8Array) => Promise<void>;
  onAssetAck?: (assetId: string, ok: boolean) => void;
  onSyncProgress?: (progress: CollabSyncProgress) => void;
  onTransferError?: (reason: string, assetId?: string) => void;
  onBlockedOp?: (reason: string, kind: string) => void;
  onPingRtt?: (rttMs: number) => void;
  onLog?: (text: string) => void;
}

export class SessionManager {
  private readonly transport: CollabTransport;
  private readonly assetTransfer: AssetTransferManager;
  private readonly callbacks: SessionManagerCallbacks;
  private readonly localPeerId: string;

  private roomId: string | null = null;
  private isHost = false;
  private localRole: CollabRole = 'viewer';
  private remoteRole: CollabRole | null = null;
  private remotePeerId: string | null = null;
  private remoteAuthenticated = false;

  private expectedEditorKey: string | null = null;
  private expectedViewerKey: string | null = null;
  private pendingGuestKey: string | null = null;

  private sessionEpoch = 0;
  private readonly seenOpIds = new Set<string>();
  private readonly pendingChunks = new Map<string, PendingTransfer>();

  constructor(callbacks: SessionManagerCallbacks = {}) {
    this.callbacks = callbacks;
    this.localPeerId = generateRandomToken(9);

    this.transport = new CollabTransport({
      onStateChange: (state, detail) => {
        this.handleStateChange(state, detail);
      },
      onMessage: (raw) => {
        this.handleRawFrame(raw);
      },
      onBinaryMessage: (data) => {
        this.handleBinaryFrame(data);
      },
    });

    this.assetTransfer = new AssetTransferManager(
      {
        send: (msg) => this.sendMessage(msg),
        sendBinary: (frame) => this.transport.sendBinary(frame),
        waitForBufferedAmountLow: (highWater) =>
          this.transport.waitForBufferedAmountLow(highWater),
        getMaxSafeChunkPayload: (overhead) =>
          this.transport.getMaxSafeChunkPayload(overhead),
      },
      {
        onAssetComplete: async (meta, bytes) => {
          if (this.callbacks.onAssetComplete) {
            await this.callbacks.onAssetComplete(meta, bytes);
          }
        },
        onSnapshotComplete: async (rawJson) => {
          this.handleCompletedSnapshotJson(rawJson);
        },
        onProgress: (progress) => {
          this.callbacks.onSyncProgress?.(progress);
        },
        onError: (reason, assetId) => {
          this.callbacks.onTransferError?.(reason, assetId);
          this.callbacks.onLog?.(`ERROR TRANSFERENCIA: ${reason}`);
        },
      }
    );
  }

  getLocalPeerId(): string {
    return this.localPeerId;
  }

  getRemotePeerId(): string | null {
    return this.remotePeerId;
  }

  getRoomId(): string | null {
    return this.roomId;
  }

  getRole(): CollabRole {
    return this.localRole;
  }

  getIsHost(): boolean {
    return this.isHost;
  }

  isAuthenticated(): boolean {
    return this.remoteAuthenticated;
  }

  async startHosting(preserveTestFlag = false): Promise<CreatedRoom> {
    this.resetSessionState();
    this.isHost = true;
    this.localRole = 'editor';

    const room = await this.transport.hostRoom(preserveTestFlag);
    this.roomId = room.roomId;
    this.expectedEditorKey = room.editorKey;
    this.expectedViewerKey = room.viewerKey;
    return room;
  }

  async joinAsGuest(roomInfo: RoomLinkInfo): Promise<void> {
    this.resetSessionState();
    this.isHost = false;
    this.localRole = 'viewer';
    this.roomId = roomInfo.roomId;
    this.pendingGuestKey = roomInfo.secretKey;

    await this.transport.joinRoom(roomInfo.roomId);
  }

  sendSyncState(
    snapshot: CollabNotebookSnapshot,
    assetsManifest: CollabAssetMeta[] = []
  ): boolean {
    if (!this.isHost || !this.remoteAuthenticated) {
      return false;
    }
    const message: CollabMessage = {
      type: 'sync:state',
      snapshot,
      assetsManifest,
    };
    const serialized = JSON.stringify(message);
    if (serialized.length <= CHUNK_CHAR_SIZE) {
      return this.transport.send(serialized);
    }
    // Snapshots grandes viajan por framing binario con backpressure (sin límite de 512 chunks)
    void this.assetTransfer.enqueueSnapshotSend(serialized);
    return true;
  }

  sendAssetsRequest(assetIds: string[]): boolean {
    if (!this.remoteAuthenticated || assetIds.length === 0) {
      return false;
    }
    const uniqueIds = Array.from(new Set(assetIds.filter((id) => id.length > 0)));
    if (uniqueIds.length === 0) return false;
    return this.sendMessage({ type: 'assets:request', assetIds: uniqueIds });
  }

  sendAssetsAnnounce(assets: CollabAssetMeta[]): boolean {
    if (!this.remoteAuthenticated || assets.length === 0) {
      return false;
    }
    if (!this.isHost && this.localRole !== 'editor') {
      return false;
    }
    return this.sendMessage({ type: 'assets:announce', assets });
  }

  sendAsset(meta: CollabAssetMeta, bytes: Uint8Array): Promise<void> {
    if (!this.remoteAuthenticated) {
      return Promise.resolve();
    }
    if (!this.isHost && this.localRole !== 'editor') {
      return Promise.resolve();
    }
    return this.assetTransfer.enqueueAssetSend(meta, bytes);
  }

  sendLiveStroke(event: LiveStrokeEvent): boolean {
    if (!this.remoteAuthenticated || this.localRole !== 'editor') {
      return false;
    }
    return this.sendMessage({ type: 'stroke:live', event });
  }

  sendOp(kind: CollabOpKind, pageIndex: number, payload: unknown): CollabOp | null {
    if (!this.remoteAuthenticated || this.localRole !== 'editor') {
      return null;
    }

    const op = this.createOp(kind, pageIndex, payload);
    this.recordSeenOp(op.opId);

    const sent = this.sendMessage({ type: 'op', op });
    return sent ? op : null;
  }

  /** Solo para pruebas de seguridad en el panel debug: omite el chequeo local de rol. */
  sendUnsafeOpForTest(
    kind: CollabOpKind,
    pageIndex: number,
    payload: unknown
  ): boolean {
    if (!this.remoteAuthenticated) {
      return false;
    }
    const op = this.createOp(kind, pageIndex, payload);
    return this.sendMessage({ type: 'op', op });
  }

  sendPing(): boolean {
    if (!this.remoteAuthenticated) {
      return false;
    }
    return this.sendMessage({ type: 'ping', sentAt: Date.now() });
  }

  close(): void {
    this.resetSessionState();
    this.transport.close();
  }

  private createOp(
    kind: CollabOpKind,
    pageIndex: number,
    payload: unknown
  ): CollabOp {
    return {
      opId: generateRandomToken(9),
      authorId: this.localPeerId,
      timestamp: Date.now(),
      kind,
      pageIndex,
      payload,
    };
  }

  private recordSeenOp(opId: string): void {
    this.seenOpIds.add(opId);
    if (this.seenOpIds.size > MAX_SEEN_OPS) {
      const oldest = this.seenOpIds.values().next().value;
      if (oldest !== undefined) {
        this.seenOpIds.delete(oldest);
      }
    }
  }

  private resetSessionState(): void {
    this.sessionEpoch += 1;
    this.roomId = null;
    this.remoteAuthenticated = false;
    this.remoteRole = null;
    this.remotePeerId = null;
    this.expectedEditorKey = null;
    this.expectedViewerKey = null;
    this.pendingGuestKey = null;
    this.seenOpIds.clear();
    this.pendingChunks.clear();
    this.assetTransfer.reset();
  }

  private sendMessage(message: CollabMessage): boolean {
    const serialized = JSON.stringify(message);
    if (serialized.length <= CHUNK_CHAR_SIZE) {
      return this.transport.send(serialized);
    }

    const total = Math.ceil(serialized.length / CHUNK_CHAR_SIZE);
    if (total > MAX_CHUNKS_PER_MESSAGE) {
      this.callbacks.onLog?.('Mensaje demasiado grande para transmitir por P2P');
      return false;
    }

    const id = generateRandomToken(6);
    for (let i = 0; i < total; i++) {
      const frame: ChunkFrame = {
        __c: 1,
        id,
        i,
        n: total,
        d: serialized.slice(i * CHUNK_CHAR_SIZE, (i + 1) * CHUNK_CHAR_SIZE),
      };
      if (!this.transport.send(JSON.stringify(frame))) {
        return false;
      }
    }
    return true;
  }

  private handleStateChange(state: ConnectionState, detail?: string): void {
    if (state === 'disconnected' || state === 'error') {
      this.remoteAuthenticated = false;
      this.remoteRole = null;
      this.remotePeerId = null;
      this.pendingChunks.clear();
      this.assetTransfer.reset();
    }

    this.callbacks.onStateChange?.(state, detail);

    if (state === 'connected' && !this.isHost && this.pendingGuestKey !== null) {
      this.callbacks.onLog?.('Canal abierto, enviando clave de acceso al Host...');
      this.sendMessage({
        type: 'auth:hello',
        peerId: this.localPeerId,
        key: this.pendingGuestKey,
      });
    }
  }

  private handleBinaryFrame(data: ArrayBuffer): void {
    if (!this.remoteAuthenticated) {
      return;
    }
    if (data.byteLength < 6) {
      return;
    }
    const kindByte = new Uint8Array(data)[5];
    if (kindByte === FRAME_KIND_SNAPSHOT_CHUNK && this.isHost) {
      this.callbacks.onBlockedOp?.(
        'invitado_no_puede_enviar_snapshot',
        'snapshot:chunk'
      );
      return;
    }
    if (
      kindByte === FRAME_KIND_ASSET_CHUNK &&
      this.isHost &&
      this.remoteRole !== 'editor'
    ) {
      this.callbacks.onBlockedOp?.(
        'visitante_sin_permiso_de_edicion',
        'asset:chunk'
      );
      return;
    }
    this.assetTransfer.handleBinaryMessage(data);
  }

  private handleCompletedSnapshotJson(rawJson: string): void {
    if (this.isHost || !this.remoteAuthenticated) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      this.callbacks.onLog?.('Snapshot binario inválido (JSON corrupto)');
      return;
    }
    const msg = parseCollabMessage(parsed);
    if (!msg || msg.type !== 'sync:state') {
      this.callbacks.onLog?.('Snapshot binario inválido (esquema desconocido)');
      return;
    }
    this.callbacks.onSyncState?.(msg.snapshot, msg.assetsManifest ?? []);
  }

  private handleRawFrame(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.callbacks.onLog?.('Mensaje recibido con formato inválido (ignorado)');
      return;
    }

    if (typeof parsed === 'object' && parsed !== null) {
      const obj = parsed as Record<string, unknown>;
      if (isChunkFrame(obj)) {
        if (!this.remoteAuthenticated) {
          return;
        }
        const assembled = this.reassembleChunk(obj);
        if (assembled === null) return;
        try {
          parsed = JSON.parse(assembled);
        } catch {
          this.callbacks.onLog?.('Error al ensamblar mensaje fragmentado');
          return;
        }
      }
    }

    this.dispatchParsedMessage(parsed);
  }

  private reassembleChunk(frame: ChunkFrame): string | null {
    let transfer = this.pendingChunks.get(frame.id);
    if (!transfer) {
      if (this.pendingChunks.size >= MAX_INFLIGHT_TRANSFERS) {
        const oldestKey = this.pendingChunks.keys().next().value;
        if (oldestKey !== undefined) {
          this.pendingChunks.delete(oldestKey);
        }
      }
      transfer = {
        parts: new Array<string>(frame.n),
        received: 0,
        total: frame.n,
      };
      this.pendingChunks.set(frame.id, transfer);
    }

    if (transfer.total !== frame.n) {
      this.pendingChunks.delete(frame.id);
      return null;
    }

    if (transfer.parts[frame.i] === undefined) {
      transfer.parts[frame.i] = frame.d;
      transfer.received += 1;
    }

    if (transfer.received < transfer.total) {
      return null;
    }

    this.pendingChunks.delete(frame.id);
    return transfer.parts.join('');
  }

  private dispatchParsedMessage(parsed: unknown): void {
    const msg = parseCollabMessage(parsed);
    if (!msg) {
      this.callbacks.onLog?.('Mensaje recibido con formato inválido (ignorado)');
      return;
    }

    switch (msg.type) {
      case 'auth:hello':
        this.handleAuthHello(msg.peerId, msg.key);
        return;

      case 'auth:ok':
        if (this.isHost || this.remoteAuthenticated) return;
        this.localRole = msg.grantedRole;
        this.remoteRole = 'editor';
        this.remotePeerId = msg.hostPeerId;
        this.remoteAuthenticated = true;
        this.pendingGuestKey = null;
        this.callbacks.onAuthenticated?.(msg.grantedRole, msg.hostPeerId);
        return;

      case 'auth:rejected': {
        if (this.isHost) return;
        this.callbacks.onAuthRejected?.(msg.reason);
        this.close();
        return;
      }

      case 'sync:state':
        if (this.isHost || !this.remoteAuthenticated) return;
        this.callbacks.onSyncState?.(msg.snapshot, msg.assetsManifest ?? []);
        return;

      case 'snapshot:start':
        if (this.isHost || !this.remoteAuthenticated) {
          if (this.isHost && this.remoteAuthenticated) {
            this.callbacks.onBlockedOp?.(
              'invitado_no_puede_enviar_snapshot',
              'snapshot:start'
            );
          }
          return;
        }
        this.assetTransfer.handleSnapshotStart(msg);
        return;

      case 'snapshot:end':
        if (this.isHost || !this.remoteAuthenticated) return;
        void this.assetTransfer.handleSnapshotEnd(msg);
        return;

      case 'assets:request':
        if (!this.remoteAuthenticated) return;
        this.callbacks.onAssetsRequest?.(msg.assetIds);
        return;

      case 'assets:announce':
        if (!this.remoteAuthenticated) return;
        if (this.isHost && this.remoteRole !== 'editor') {
          this.callbacks.onBlockedOp?.(
            'visitante_sin_permiso_de_edicion',
            'assets:announce'
          );
          return;
        }
        this.callbacks.onAssetsAnnounce?.(msg.assets);
        return;

      case 'asset:start':
        if (!this.remoteAuthenticated) return;
        if (this.isHost && this.remoteRole !== 'editor') {
          this.callbacks.onBlockedOp?.(
            'visitante_sin_permiso_de_edicion',
            'asset:start'
          );
          return;
        }
        this.assetTransfer.handleAssetStart(msg);
        return;

      case 'asset:end':
        if (!this.remoteAuthenticated) return;
        if (this.isHost && this.remoteRole !== 'editor') {
          this.callbacks.onBlockedOp?.(
            'visitante_sin_permiso_de_edicion',
            'asset:end'
          );
          return;
        }
        void this.assetTransfer.handleAssetEnd(msg);
        return;

      case 'asset:ack':
        if (!this.remoteAuthenticated) return;
        this.callbacks.onAssetAck?.(msg.assetId, msg.ok);
        return;

      case 'asset:error':
        if (!this.remoteAuthenticated) return;
        this.assetTransfer.handleAssetError(msg);
        return;

      case 'stroke:live':
        if (!this.remoteAuthenticated) return;
        if (this.isHost && this.remoteRole !== 'editor') {
          this.callbacks.onBlockedOp?.(
            'visitante_sin_permiso_de_edicion',
            'stroke:live'
          );
          return;
        }
        this.callbacks.onRemoteLiveStroke?.(msg.event);
        return;

      case 'op':
        this.handleIncomingOp(msg.op);
        return;

      case 'ping':
        if (!this.remoteAuthenticated) return;
        this.sendMessage({ type: 'pong', sentAt: msg.sentAt });
        return;

      case 'pong':
        if (!this.remoteAuthenticated) return;
        this.callbacks.onPingRtt?.(Date.now() - msg.sentAt);
        return;
    }
  }

  private handleAuthHello(peerId: string, key: string): void {
    if (!this.isHost || this.remoteAuthenticated) return;

    let grantedRole: CollabRole | null = null;
    if (this.expectedEditorKey !== null && safeEqual(key, this.expectedEditorKey)) {
      grantedRole = 'editor';
    } else if (
      this.expectedViewerKey !== null &&
      safeEqual(key, this.expectedViewerKey)
    ) {
      grantedRole = 'viewer';
    }

    if (grantedRole === null) {
      this.callbacks.onLog?.('Clave inválida recibida; cerrando canal...');
      this.sendMessage({ type: 'auth:rejected', reason: 'invalid_key' });
      const epochAtReject = this.sessionEpoch;
      window.setTimeout(() => {
        if (this.sessionEpoch === epochAtReject) {
          this.close();
        }
      }, 150);
      return;
    }

    this.remoteRole = grantedRole;
    this.remotePeerId = peerId;
    this.remoteAuthenticated = true;

    this.sendMessage({
      type: 'auth:ok',
      grantedRole,
      hostPeerId: this.localPeerId,
    });
    this.callbacks.onAuthenticated?.(grantedRole, peerId);
  }

  private handleIncomingOp(op: CollabOp): void {
    if (!this.remoteAuthenticated) {
      this.callbacks.onBlockedOp?.('peer_no_autenticado', op.kind);
      return;
    }

    if (this.isHost && this.remoteRole !== 'editor') {
      this.callbacks.onBlockedOp?.('visitante_sin_permiso_de_edicion', op.kind);
      return;
    }

    if (this.seenOpIds.has(op.opId)) {
      return;
    }

    this.recordSeenOp(op.opId);
    this.callbacks.onRemoteOp?.(op);
  }
}