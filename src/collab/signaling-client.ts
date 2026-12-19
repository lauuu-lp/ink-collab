import type { SessionDescriptor } from "./types";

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
  desc: SessionDescriptor
): Promise<void> {
  const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/${kind}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(desc),
  });

  if (!res.ok) {
    throw new Error(`No se pudo subir ${kind} (HTTP ${res.status})`);
  }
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
    throw new Error(`Error al leer ${kind} (HTTP ${res.status})`);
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

  return { type: data.type, sdp: data.sdp };
}

export function pollForSignal(
  roomId: string,
  kind: "offer" | "answer",
  options: {
    intervalMs?: number;
    timeoutMs?: number;
    timeoutMessage?: string;
    signal?: AbortSignal;
  } = {}
): Promise<SessionDescriptor> {
  const intervalMs = options.intervalMs ?? 2000;
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
  const timeoutMessage =
    options.timeoutMessage ?? "Se agotó el tiempo esperando respuesta";
  const abortSignal = options.signal;

  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let timerId: number | null = null;
    let settled = false;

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

        if (result !== null) {
          settled = true;
          cleanup();
          resolve(result);
          return;
        }
      } catch (err) {
        console.warn("Reintentando lectura de señalización:", err);
      }

      if (Date.now() - startedAt >= timeoutMs) {
        fail(new Error(timeoutMessage));
        return;
      }

      timerId = window.setTimeout(() => {
        void tick();
      }, intervalMs);
    };

    void tick();
  });
}
