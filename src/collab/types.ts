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

export interface CollabPingMessage {
  kind: "ping";
  sentAt: number;
}

export interface CollabPongMessage {
  kind: "pong";
  sentAt: number;
}

export type TransportTestMessage = CollabPingMessage | CollabPongMessage;
