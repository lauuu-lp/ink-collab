import type {
  GeometricShape,
  PageTemplate,
  SerializedPageData,
  Stroke,
  StrokePoint,
} from "../models/stroke";

export type CollabRole = "editor" | "viewer";

export type ConnectionState =
  | "idle"
  | "creating"
  | "waiting-peer"
  | "joining"
  | "connecting"
  | "connected"
  | "disconnected"
  | "error";

export interface SessionDescriptor {
  type: "offer" | "answer";
  sdp: string;
}

export interface RoomLinkInfo {
  roomId: string;
  role: CollabRole;
  secretKey: string;
}

export type CollabOpKind =
  | "stroke:add"
  | "stroke:delete"
  | "stroke:update"
  | "stroke:patch"
  | "page:add"
  | "page:delete"
  | "page:move"
  | "page:style"
  | "page:clear"
  | "page:reset";

export interface CollabOp {
  opId: string;
  authorId: string;
  timestamp: number;
  kind: CollabOpKind;
  pageIndex: number;
  payload: unknown;
}

export interface CollabStrokePatchPayload {
  pageId: string;
  upsert: Stroke[];
  removeIds: string[];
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

export type LiveStrokeEvent =
  | { phase: "start"; pageId: string; stroke: Stroke }
  | { phase: "points"; pageId: string; strokeId: string; points: StrokePoint[] }
  | {
      phase: "shape";
      pageId: string;
      strokeId: string;
      shape: GeometricShape;
      points: StrokePoint[];
      isStylus: boolean;
    }
  | { phase: "end"; pageId: string; strokeId: string };

export interface CollabEngineAdapter {
  onLocalOp: (kind: CollabOpKind, pageIndex: number, payload: unknown) => void;
  onLocalFormatPatch: (pageIndex: number, patch: CollabStrokePatchPayload) => void;
  onLocalLiveStroke: (event: LiveStrokeEvent) => void;
}

export type CollabMessage =
  | { type: "auth:hello"; peerId: string; key: string }
  | { type: "auth:ok"; grantedRole: CollabRole; hostPeerId: string }
  | { type: "auth:rejected"; reason: string }
  | { type: "sync:state"; snapshot: CollabNotebookSnapshot }
  | { type: "stroke:live"; event: LiveStrokeEvent }
  | { type: "op"; op: CollabOp }
  | { type: "ping"; sentAt: number }
  | { type: "pong"; sentAt: number };
