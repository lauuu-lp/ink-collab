import type {
  GeometricShape,
  ImageObject,
  PageTemplate,
  PdfBackgroundRef,
  SerializedPageData,
  Stroke,
  StrokePoint,
} from '../models/stroke';

export type CollabRole = 'editor' | 'viewer';

export type ConnectionState =
  | 'idle'
  | 'creating'
  | 'waiting-peer'
  | 'joining'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'error';

export interface SessionDescriptor {
  type: "offer" | "answer";
  sdp: string;
  offerId?: string;
}

export interface RoomLinkInfo {
  roomId: string;
  role: CollabRole;
  secretKey: string;
}

export type CollabOpKind =
  | 'stroke:add'
  | 'stroke:delete'
  | 'stroke:update'
  | 'stroke:patch'
  | 'image:patch'
  | 'page:add'
  | 'page:delete'
  | 'page:move'
  | 'page:style'
  | 'page:clear'
  | 'page:reset'
  | 'page:pdf';

export interface CollabOp {
  opId: string;
  authorId: string;
  timestamp: number;
  kind: CollabOpKind;
  pageIndex: number;
  payload: unknown;
}

export type CollabAssetKind = 'image' | 'pdf';

export interface CollabAssetMeta {
  assetId: string;
  kind: CollabAssetKind;
  name: string;
  mimeType: string;
  ext: string;
  byteLength: number;
  sha256?: string;
}

export interface CollabSyncProgress {
  direction: 'send' | 'receive';
  kind: CollabAssetKind;
  assetId: string;
  label: string;
  loadedBytes: number;
  totalBytes: number;
}

export interface CollabStrokePatchPayload {
  pageId: string;
  upsert: Stroke[];
  removeIds: string[];
}

export interface CollabImagePatchPayload {
  pageId: string;
  upsert: ImageObject[];
  removeIds: string[];
}

export interface CollabPagePdfPayload {
  pageId: string;
  pdfBackground?: PdfBackgroundRef;
}

export interface CollabPageAddPayload {
  page: SerializedPageData;
  insertIndex: number;
}

export interface CollabPageDeletePayload {
  pageId: string;
}

export interface CollabPageMovePayload {
  pageId: string;
  toIndex: number;
}

export interface CollabPageStylePayload {
  pageId: string;
  template: PageTemplate;
  backgroundColor: string;
}

export interface CollabPageClearPayload {
  pageId: string;
}

export interface CollabPageResetPayload {
  page: SerializedPageData;
}

export interface CollabNotebookSnapshot {
  pages: SerializedPageData[];
  currentPageIndex: number;
}

export interface CollabAssetsRequestMsg {
  type: 'assets:request';
  assetIds: string[];
}

export interface CollabAssetsAnnounceMsg {
  type: 'assets:announce';
  assets: CollabAssetMeta[];
}

export interface CollabAssetStartMsg {
  type: 'asset:start';
  transferId: string;
  meta: CollabAssetMeta;
  chunkSize: number;
  totalChunks: number;
}

export interface CollabAssetEndMsg {
  type: 'asset:end';
  transferId: string;
  assetId: string;
}

export interface CollabAssetAckMsg {
  type: 'asset:ack';
  transferId: string;
  assetId: string;
  ok: boolean;
}

export interface CollabAssetErrorMsg {
  type: 'asset:error';
  transferId: string;
  assetId?: string;
  reason: string;
}

export interface CollabSnapshotStartMsg {
  type: 'snapshot:start';
  transferId: string;
  byteLength: number;
  totalChunks: number;
  sha256?: string;
}

export interface CollabSnapshotEndMsg {
  type: 'snapshot:end';
  transferId: string;
}

export type LiveStrokeEvent =
  | { phase: 'start'; pageId: string; stroke: Stroke }
  | { phase: 'points'; pageId: string; strokeId: string; points: StrokePoint[] }
  | {
      phase: 'shape';
      pageId: string;
      strokeId: string;
      shape: GeometricShape;
      points: StrokePoint[];
      isStylus: boolean;
    }
  | { phase: 'end'; pageId: string; strokeId: string };

export interface CollabEngineAdapter {
  onLocalOp: (kind: CollabOpKind, pageIndex: number, payload: unknown) => void;
  onLocalFormatPatch: (pageIndex: number, patch: CollabStrokePatchPayload) => void;
  onLocalImagePatch?: (pageIndex: number, patch: CollabImagePatchPayload) => void;
  onLocalLiveStroke: (event: LiveStrokeEvent) => void;
}

export type CollabMessage =
  | { type: 'auth:hello'; peerId: string; key: string }
  | { type: 'auth:ok'; grantedRole: CollabRole; hostPeerId: string }
  | { type: 'auth:rejected'; reason: string }
  | {
      type: 'sync:state';
      snapshot: CollabNotebookSnapshot;
      assetsManifest?: CollabAssetMeta[];
    }
  | { type: 'stroke:live'; event: LiveStrokeEvent }
  | { type: 'op'; op: CollabOp }
  | { type: 'ping'; sentAt: number }
  | { type: 'pong'; sentAt: number }
  | CollabAssetsRequestMsg
  | CollabAssetsAnnounceMsg
  | CollabAssetStartMsg
  | CollabAssetEndMsg
  | CollabAssetAckMsg
  | CollabAssetErrorMsg
  | CollabSnapshotStartMsg
  | CollabSnapshotEndMsg;