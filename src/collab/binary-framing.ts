const MAGIC_0 = 0x49; // 'I'
const MAGIC_1 = 0x4e; // 'N'
const MAGIC_2 = 0x4b; // 'K'
const MAGIC_3 = 0x43; // 'C'
const PROTOCOL_VERSION = 0x01;
const FIXED_HEADER_LEN = 15; // 4 magic + 1 ver + 1 kind + 1 idLen + 4 idx + 4 total
const MAX_TRANSFER_ID_BYTES = 96;

export const FRAME_KIND_ASSET_CHUNK = 0x01;
export const FRAME_KIND_SNAPSHOT_CHUNK = 0x02;

export type BinaryFrameKind =
  | typeof FRAME_KIND_ASSET_CHUNK
  | typeof FRAME_KIND_SNAPSHOT_CHUNK;

export interface DecodedBinaryFrame {
  kind: BinaryFrameKind;
  transferId: string;
  chunkIndex: number;
  totalChunks: number;
  payload: Uint8Array;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

export async function computeSha256Hex(
  bytes: Uint8Array
): Promise<string | undefined> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    return undefined;
  }
  const source: ArrayBuffer =
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : toOwnedArrayBuffer(bytes);
  const digest = await crypto.subtle.digest('SHA-256', source);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function encodeBinaryFrame(
  kind: BinaryFrameKind,
  transferId: string,
  chunkIndex: number,
  totalChunks: number,
  payload: Uint8Array
): ArrayBuffer {
  const idBytes = textEncoder.encode(transferId);
  if (idBytes.byteLength === 0 || idBytes.byteLength > MAX_TRANSFER_ID_BYTES) {
    throw new Error(`transferId inválido (largo ${idBytes.byteLength})`);
  }

  const totalLen = FIXED_HEADER_LEN + idBytes.byteLength + payload.byteLength;
  const buf = new ArrayBuffer(totalLen);
  const out = new Uint8Array(buf);
  const view = new DataView(buf);

  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = MAGIC_2;
  out[3] = MAGIC_3;
  out[4] = PROTOCOL_VERSION;
  out[5] = kind;
  out[6] = idBytes.byteLength;
  view.setUint32(7, chunkIndex, false);
  view.setUint32(11, totalChunks, false);

  out.set(idBytes, FIXED_HEADER_LEN);
  out.set(payload, FIXED_HEADER_LEN + idBytes.byteLength);
  return buf;
}

export function decodeBinaryFrame(raw: ArrayBuffer): DecodedBinaryFrame | null {
  if (raw.byteLength < FIXED_HEADER_LEN) return null;
  const bytes = new Uint8Array(raw);
  if (
    bytes[0] !== MAGIC_0 ||
    bytes[1] !== MAGIC_1 ||
    bytes[2] !== MAGIC_2 ||
    bytes[3] !== MAGIC_3
  ) {
    return null;
  }
  if (bytes[4] !== PROTOCOL_VERSION) return null;

  const kindByte = bytes[5];
  if (
    kindByte !== FRAME_KIND_ASSET_CHUNK &&
    kindByte !== FRAME_KIND_SNAPSHOT_CHUNK
  ) {
    return null;
  }

  const idLen = bytes[6];
  if (idLen === 0 || idLen > MAX_TRANSFER_ID_BYTES) return null;
  const payloadStart = FIXED_HEADER_LEN + idLen;
  if (raw.byteLength < payloadStart) return null;

  const view = new DataView(raw);
  const chunkIndex = view.getUint32(7, false);
  const totalChunks = view.getUint32(11, false);
  if (totalChunks === 0 || chunkIndex >= totalChunks) return null;

  const transferId = textDecoder.decode(bytes.subarray(FIXED_HEADER_LEN, payloadStart));
  const payload = bytes.slice(payloadStart);
  return {
    kind: kindByte,
    transferId,
    chunkIndex,
    totalChunks,
    payload,
  };
}
