import {
  computeSha256Hex,
  decodeBinaryFrame,
  encodeBinaryFrame,
  FRAME_KIND_ASSET_CHUNK,
  FRAME_KIND_SNAPSHOT_CHUNK,
} from './binary-framing';
import type {
  CollabAssetAckMsg,
  CollabAssetEndMsg,
  CollabAssetErrorMsg,
  CollabAssetMeta,
  CollabAssetStartMsg,
  CollabMessage,
  CollabSnapshotEndMsg,
  CollabSnapshotStartMsg,
  CollabSyncProgress,
} from './types';

export const MAX_ASSET_BYTES = 100 * 1024 * 1024; // 100 MB
export const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024; // 32 MB JSON
const HIGH_WATER_MARK = 512 * 1024; // 512 KB
const MIN_CHUNK_BYTES = 4096;
const PROGRESS_THROTTLE_MS = 100;

export interface AssetTransferTransport {
  send: (msg: CollabMessage) => boolean | void;
  sendBinary: (frame: ArrayBuffer) => boolean | void;
  waitForBufferedAmountLow: (highWater?: number) => Promise<void>;
  getMaxSafeChunkPayload: (overheadBytes?: number) => number;
}

export interface AssetTransferCallbacks {
  onAssetComplete: (meta: CollabAssetMeta, bytes: Uint8Array) => Promise<void>;
  onSnapshotComplete: (rawJson: string) => Promise<void>;
  onProgress?: (progress: CollabSyncProgress) => void;
  onError?: (reason: string, assetId?: string) => void;
}

interface IncomingTransfer<TMeta> {
  meta: TMeta;
  totalChunks: number;
  expectedBytes: number;
  chunks: Array<Uint8Array | null>;
  receivedCount: number;
  receivedBytes: number;
  lastProgressAt: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function createTransferId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export class AssetTransferManager {
  private transport: AssetTransferTransport;
  private callbacks: AssetTransferCallbacks;

  private incomingAssets = new Map<string, IncomingTransfer<CollabAssetMeta>>();
  private incomingSnapshots = new Map<
    string,
    IncomingTransfer<{ sha256?: string }>
  >();

  private sendChain: Promise<void> = Promise.resolve();
  private generation = 0;
  private disposed = false;

  constructor(
    transport: AssetTransferTransport,
    callbacks: AssetTransferCallbacks
  ) {
    this.transport = transport;
    this.callbacks = callbacks;
  }

  /** Cancela transferencias en curso y limpia buffers, manteniendo la instancia reutilizable. */
  public reset(): void {
    this.generation++;
    this.incomingAssets.clear();
    this.incomingSnapshots.clear();
    this.sendChain = Promise.resolve();
  }

  public dispose(): void {
    this.disposed = true;
    this.reset();
  }

  public enqueueAssetSend(
    meta: CollabAssetMeta,
    bytes: Uint8Array
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const myGen = this.generation;
    const task = async () => {
      if (this.disposed || myGen !== this.generation) return;
      await this.streamAssetNow(meta, bytes, myGen);
    };
    this.sendChain = this.sendChain.then(task, task).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onError?.(`Error enviando ${meta.name}: ${msg}`, meta.assetId);
    });
    return this.sendChain;
  }

  public enqueueSnapshotSend(rawJson: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const myGen = this.generation;
    const task = async () => {
      if (this.disposed || myGen !== this.generation) return;
      await this.streamSnapshotNow(rawJson, myGen);
    };
    this.sendChain = this.sendChain.then(task, task).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onError?.(`Error enviando snapshot inicial: ${msg}`);
    });
    return this.sendChain;
  }

  private async streamAssetNow(
    meta: CollabAssetMeta,
    bytes: Uint8Array,
    myGen: number
  ): Promise<void> {
    if (bytes.byteLength === 0) return;
    if (bytes.byteLength > MAX_ASSET_BYTES) {
      this.transport.send({
        type: 'asset:error',
        transferId: 'rejected',
        assetId: meta.assetId,
        reason: `Archivo supera el límite de ${Math.round(MAX_ASSET_BYTES / (1024 * 1024))} MB`,
      });
      return;
    }

    const transferId = createTransferId();
    const overhead = 15 + textEncoder.encode(transferId).byteLength;
    const chunkSize = Math.max(
      MIN_CHUNK_BYTES,
      this.transport.getMaxSafeChunkPayload(overhead)
    );
    const totalChunks = Math.ceil(bytes.byteLength / chunkSize);
    const sha256 = meta.sha256 ?? (await computeSha256Hex(bytes));
    if (this.disposed || myGen !== this.generation) return;

    const fullMeta: CollabAssetMeta = {
      ...meta,
      byteLength: bytes.byteLength,
      sha256,
    };

    const startMsg: CollabAssetStartMsg = {
      type: 'asset:start',
      transferId,
      meta: fullMeta,
      chunkSize,
      totalChunks,
    };
    const startSent = this.transport.send(startMsg);
    if (startSent === false) {
      throw new Error('Canal cerrado al iniciar transferencia');
    }

    let lastProgressAt = 0;
    for (let i = 0; i < totalChunks; i++) {
      if (this.disposed || myGen !== this.generation) return;

      await this.transport.waitForBufferedAmountLow(HIGH_WATER_MARK);
      if (this.disposed || myGen !== this.generation) return;

      const start = i * chunkSize;
      const end = Math.min(bytes.byteLength, start + chunkSize);
      const slice = bytes.subarray(start, end);
      const frame = encodeBinaryFrame(
        FRAME_KIND_ASSET_CHUNK,
        transferId,
        i,
        totalChunks,
        slice
      );
      const binSent = this.transport.sendBinary(frame);
      if (binSent === false) {
        throw new Error('Canal cerrado durante el envío binario');
      }

      const now = performance.now();
      if (
        i === totalChunks - 1 ||
        now - lastProgressAt >= PROGRESS_THROTTLE_MS
      ) {
        lastProgressAt = now;
        this.callbacks.onProgress?.({
          direction: 'send',
          kind: fullMeta.kind,
          assetId: fullMeta.assetId,
          label: fullMeta.name,
          loadedBytes: end,
          totalBytes: bytes.byteLength,
        });
      }
    }

    await this.transport.waitForBufferedAmountLow(HIGH_WATER_MARK);
    if (this.disposed || myGen !== this.generation) return;

    const endMsg: CollabAssetEndMsg = {
      type: 'asset:end',
      transferId,
      assetId: fullMeta.assetId,
    };
    const endSent = this.transport.send(endMsg);
    if (endSent === false) {
      throw new Error('Canal cerrado al finalizar transferencia');
    }
  }

  private async streamSnapshotNow(rawJson: string, myGen: number): Promise<void> {
    const bytes = textEncoder.encode(rawJson);
    if (bytes.byteLength > MAX_SNAPSHOT_BYTES) {
      throw new Error('Snapshot del cuaderno excede 32 MB');
    }

    const transferId = createTransferId();
    const overhead = 15 + textEncoder.encode(transferId).byteLength;
    const chunkSize = Math.max(
      MIN_CHUNK_BYTES,
      this.transport.getMaxSafeChunkPayload(overhead)
    );
    const totalChunks = Math.max(1, Math.ceil(bytes.byteLength / chunkSize));
    const sha256 = await computeSha256Hex(bytes);
    if (this.disposed || myGen !== this.generation) return;

    const startMsg: CollabSnapshotStartMsg = {
      type: 'snapshot:start',
      transferId,
      byteLength: bytes.byteLength,
      totalChunks,
      sha256,
    };
    const startSent = this.transport.send(startMsg);
    if (startSent === false) {
      throw new Error('Canal cerrado al iniciar envío de snapshot');
    }

    for (let i = 0; i < totalChunks; i++) {
      if (this.disposed || myGen !== this.generation) return;
      await this.transport.waitForBufferedAmountLow(HIGH_WATER_MARK);
      if (this.disposed || myGen !== this.generation) return;

      const start = i * chunkSize;
      const end = Math.min(bytes.byteLength, start + chunkSize);
      const frame = encodeBinaryFrame(
        FRAME_KIND_SNAPSHOT_CHUNK,
        transferId,
        i,
        totalChunks,
        bytes.subarray(start, end)
      );
      const binSent = this.transport.sendBinary(frame);
      if (binSent === false) {
        throw new Error('Canal cerrado durante envío de snapshot');
      }
    }

    await this.transport.waitForBufferedAmountLow(HIGH_WATER_MARK);
    if (this.disposed || myGen !== this.generation) return;

    const endMsg: CollabSnapshotEndMsg = {
      type: 'snapshot:end',
      transferId,
    };
    const endSent = this.transport.send(endMsg);
    if (endSent === false) {
      throw new Error('Canal cerrado al finalizar envío de snapshot');
    }
  }

  public handleBinaryMessage(raw: ArrayBuffer): void {
    if (this.disposed) return;
    const frame = decodeBinaryFrame(raw);
    if (!frame) return;

    if (frame.kind === FRAME_KIND_ASSET_CHUNK) {
      const entry = this.incomingAssets.get(frame.transferId);
      if (!entry || frame.totalChunks !== entry.totalChunks) return;
      if (entry.chunks[frame.chunkIndex] !== null) return; // duplica reintentos
      if (entry.receivedBytes + frame.payload.byteLength > entry.expectedBytes) {
        this.failIncomingAsset(frame.transferId, entry.meta.assetId, 'Exceso de bytes');
        return;
      }

      entry.chunks[frame.chunkIndex] = frame.payload;
      entry.receivedCount++;
      entry.receivedBytes += frame.payload.byteLength;

      const now = performance.now();
      if (
        entry.receivedCount === entry.totalChunks ||
        now - entry.lastProgressAt >= PROGRESS_THROTTLE_MS
      ) {
        entry.lastProgressAt = now;
        this.callbacks.onProgress?.({
          direction: 'receive',
          kind: entry.meta.kind,
          assetId: entry.meta.assetId,
          label: entry.meta.name,
          loadedBytes: entry.receivedBytes,
          totalBytes: entry.expectedBytes,
        });
      }
      return;
    }

    if (frame.kind === FRAME_KIND_SNAPSHOT_CHUNK) {
      const entry = this.incomingSnapshots.get(frame.transferId);
      if (!entry || frame.totalChunks !== entry.totalChunks) return;
      if (entry.chunks[frame.chunkIndex] !== null) return;
      if (entry.receivedBytes + frame.payload.byteLength > entry.expectedBytes) {
        this.incomingSnapshots.delete(frame.transferId);
        this.callbacks.onError?.('Snapshot corrupto: exceso de bytes');
        return;
      }
      entry.chunks[frame.chunkIndex] = frame.payload;
      entry.receivedCount++;
      entry.receivedBytes += frame.payload.byteLength;
    }
  }

  public handleAssetStart(msg: CollabAssetStartMsg): void {
    const maxAllowedChunks = Math.ceil(MAX_ASSET_BYTES / MIN_CHUNK_BYTES) + 1;
    if (
      msg.meta.byteLength <= 0 ||
      msg.meta.byteLength > MAX_ASSET_BYTES ||
      msg.totalChunks <= 0 ||
      msg.totalChunks > maxAllowedChunks
    ) {
      this.failIncomingAsset(
        msg.transferId,
        msg.meta.assetId,
        'Metadatos inválidos o tamaño excesivo'
      );
      return;
    }

    this.incomingAssets.set(msg.transferId, {
      meta: msg.meta,
      totalChunks: msg.totalChunks,
      expectedBytes: msg.meta.byteLength,
      chunks: new Array<Uint8Array | null>(msg.totalChunks).fill(null),
      receivedCount: 0,
      receivedBytes: 0,
      lastProgressAt: 0,
    });
  }

  public async handleAssetEnd(msg: CollabAssetEndMsg): Promise<void> {
    const entry = this.incomingAssets.get(msg.transferId);
    this.incomingAssets.delete(msg.transferId);
    if (!entry) return;

    if (
      entry.receivedCount !== entry.totalChunks ||
      entry.receivedBytes !== entry.expectedBytes
    ) {
      this.failIncomingAsset(
        msg.transferId,
        entry.meta.assetId,
        `Transferencia incompleta (${entry.receivedCount}/${entry.totalChunks} bloques)`
      );
      return;
    }

    const merged = this.mergeChunks(entry.chunks, entry.expectedBytes);
    if (!merged) {
      this.failIncomingAsset(
        msg.transferId,
        entry.meta.assetId,
        'Error al ensamblar bloques'
      );
      return;
    }

    const myGen = this.generation;
    if (entry.meta.sha256) {
      const actualHash = await computeSha256Hex(merged);
      if (this.disposed || myGen !== this.generation) return;
      if (actualHash && actualHash !== entry.meta.sha256) {
        this.failIncomingAsset(
          msg.transferId,
          entry.meta.assetId,
          'SHA-256 no coincide'
        );
        return;
      }
    }

    try {
      await this.callbacks.onAssetComplete(entry.meta, merged);
    } catch (err) {
      if (this.disposed || myGen !== this.generation) return;
      const reason =
        err instanceof Error ? err.message : 'No se pudo aplicar el archivo recibido';
      this.failIncomingAsset(msg.transferId, entry.meta.assetId, reason);
      return;
    }

    if (this.disposed || myGen !== this.generation) return;
    const ack: CollabAssetAckMsg = {
      type: 'asset:ack',
      transferId: msg.transferId,
      assetId: entry.meta.assetId,
      ok: true,
    };
    this.transport.send(ack);
  }

  public handleAssetError(msg: CollabAssetErrorMsg): void {
    this.incomingAssets.delete(msg.transferId);
    this.callbacks.onError?.(msg.reason, msg.assetId);
  }

  public handleSnapshotStart(msg: CollabSnapshotStartMsg): void {
    const maxAllowedChunks = Math.ceil(MAX_SNAPSHOT_BYTES / MIN_CHUNK_BYTES) + 1;
    if (
      msg.byteLength <= 0 ||
      msg.byteLength > MAX_SNAPSHOT_BYTES ||
      msg.totalChunks <= 0 ||
      msg.totalChunks > maxAllowedChunks
    ) {
      this.callbacks.onError?.('Snapshot inicial inválido o demasiado grande');
      return;
    }

    this.incomingSnapshots.set(msg.transferId, {
      meta: { sha256: msg.sha256 },
      totalChunks: msg.totalChunks,
      expectedBytes: msg.byteLength,
      chunks: new Array<Uint8Array | null>(msg.totalChunks).fill(null),
      receivedCount: 0,
      receivedBytes: 0,
      lastProgressAt: 0,
    });
  }

  public async handleSnapshotEnd(msg: CollabSnapshotEndMsg): Promise<void> {
    const entry = this.incomingSnapshots.get(msg.transferId);
    this.incomingSnapshots.delete(msg.transferId);
    if (!entry) return;

    if (
      entry.receivedCount !== entry.totalChunks ||
      entry.receivedBytes !== entry.expectedBytes
    ) {
      this.callbacks.onError?.('Snapshot inicial incompleto');
      return;
    }

    const merged = this.mergeChunks(entry.chunks, entry.expectedBytes);
    if (!merged) {
      this.callbacks.onError?.('Error ensamblando snapshot inicial');
      return;
    }

    const myGen = this.generation;
    if (entry.meta.sha256) {
      const actualHash = await computeSha256Hex(merged);
      if (this.disposed || myGen !== this.generation) return;
      if (actualHash && actualHash !== entry.meta.sha256) {
        this.callbacks.onError?.('SHA-256 de snapshot no coincide');
        return;
      }
    }

    try {
      const rawJson = textDecoder.decode(merged);
      await this.callbacks.onSnapshotComplete(rawJson);
    } catch (err) {
      if (this.disposed || myGen !== this.generation) return;
      const reason =
        err instanceof Error ? err.message : 'Error procesando snapshot inicial';
      this.callbacks.onError?.(reason);
    }
  }

  private mergeChunks(
    chunks: Array<Uint8Array | null>,
    expectedBytes: number
  ): Uint8Array | null {
    const out = new Uint8Array(expectedBytes);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (!chunk || offset + chunk.byteLength > expectedBytes) return null;
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return offset === expectedBytes ? out : null;
  }

  private failIncomingAsset(
    transferId: string,
    assetId: string,
    reason: string
  ): void {
    this.incomingAssets.delete(transferId);
    this.transport.send({
      type: 'asset:error',
      transferId,
      assetId,
      reason,
    });
    this.callbacks.onError?.(reason, assetId);
  }
}