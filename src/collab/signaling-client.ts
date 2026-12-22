import type { SessionDescriptor } from "./types";

export class SignalingError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "SignalingError";
    this.status = status;
    this.code = code;
  }
}

async function readErrorCode(res: Response): Promise<string | undefined> {
  try {
    const data: unknown = await res.json();
    if (
      typeof data === "object" &&
      data !== null &&
      "error" in data &&
      typeof (data as Record<string, unknown>).error === "string"
    ) {
      return (data as Record<string, unknown>).error as string;
    }
  } catch {
    // el cuerpo no era JSON
  }
  return undefined;
}

export function generateRandomToken(byteLength = 18): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export async function postSignal(
  roomId: string,
  kind: "offer" | "answer",
  desc: SessionDescriptor,
  options: { hostToken?: string } = {}
): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (options.hostToken) {
    headers["X-Host-Token"] = options.hostToken;
  }

  const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/${kind}`, {
    method: "POST",
    headers,
    body: JSON.stringify(desc),
  });

  if (!res.ok) {
    const code = await readErrorCode(res);
    throw new SignalingError(
      `No se pudo subir ${kind} (HTTP ${res.status}${code ? `: ${code}` : ""})`,
      res.status,
      code
    );
  }
}

export async function deleteRoomOffer(
  roomId: string,
  hostToken: string,
  keepHost = true
): Promise<void> {
  const query = keepHost ? "?keepHost=1" : "";
  const res = await fetch(
    `/api/rooms/${encodeURIComponent(roomId)}/offer${query}`,
    {
      method: "DELETE",
      headers: {
        "X-Host-Token": hostToken,
      },
    }
  );

  if (res.status === 404 || res.ok) return;

  const code = await readErrorCode(res);
  throw new SignalingError(
    `No se pudo limpiar la oferta (HTTP ${res.status}${code ? `: ${code}` : ""})`,
    res.status,
    code
  );
}

export async function getSignal(
  roomId: string,
  kind: "offer" | "answer"
): Promise<SessionDescriptor | null> {
  const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/${kind}`, {
    method: "GET",
    cache: "no-store",
  });

  if (res.status === 404) {
    return null;
  }

  if (!res.ok) {
    const code = await readErrorCode(res);
    throw new SignalingError(
      `Error al leer ${kind} (HTTP ${res.status}${code ? `: ${code}` : ""})`,
      res.status,
      code
    );
  }

  const data: unknown = await res.json();
  if (
    typeof data !== "object" ||
    data === null ||
    !("type" in data) ||
    !("sdp" in data) ||
    (data.type !== "offer" && data.type !== "answer") ||
    typeof data.sdp !== "string"
  ) {
    throw new Error(`Formato de ${kind} inválido`);
  }

  const offerId =
    "offerId" in data &&
    typeof (data as Record<string, unknown>).offerId === "string" &&
    ((data as Record<string, unknown>).offerId as string).length > 0
      ? ((data as Record<string, unknown>).offerId as string)
      : undefined;

  return offerId
    ? { type: data.type, sdp: data.sdp, offerId }
    : { type: data.type, sdp: data.sdp };
}

export function pollForSignal(
  roomId: string,
  kind: "offer" | "answer",
  options: {
    intervalMs?: number;
    timeoutMs?: number;
    timeoutMessage?: string;
    signal?: AbortSignal;
    accept?: (desc: SessionDescriptor) => boolean;
  } = {}
): Promise<SessionDescriptor> {
  const intervalMs = options.intervalMs ?? 2000;
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
  const timeoutMessage =
    options.timeoutMessage ?? "Se agotó el tiempo esperando respuesta";
  const abortSignal = options.signal;
  const accept = options.accept;

  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let timerId: number | null = null;
    let settled = false;
    let lastError: string | null = null;

    const cleanup = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      abortSignal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      fail(new Error("Espera cancelada"));
    };

    if (abortSignal?.aborted) {
      onAbort();
      return;
    }

    abortSignal?.addEventListener("abort", onAbort);

    const tick = async () => {
      if (settled) return;
      try {
        const result = await getSignal(roomId, kind);
        if (settled) return;

        if (result !== null && (!accept || accept(result))) {
          settled = true;
          cleanup();
          resolve(result);
          return;
        }
        lastError = null;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        console.warn("Reintentando lectura de señalización:", err);
      }

      if (Date.now() - startedAt >= timeoutMs) {
        const detail = lastError ? ` (${lastError})` : "";
        fail(new Error(`${timeoutMessage}${detail}`));
        return;
      }

      timerId = window.setTimeout(() => {
        void tick();
      }, intervalMs);
    };

    void tick();
  });
}