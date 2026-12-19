const ROOM_ID_RE = /^[a-zA-Z0-9_-]{16,64}$/;
const MAX_PAYLOAD_BYTES = 32 * 1024; // 32 KB (un SDP suele ocupar pocos KB)
const SIGNAL_TTL_SECONDS = 600; // 10 minutos (mínimo permitido en KV: 60 s)

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function readJsonPayload(request: Request): Promise<string | Response> {
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (declaredLength > MAX_PAYLOAD_BYTES) {
    return json({ error: "payload_too_large" }, 413);
  }

  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_PAYLOAD_BYTES) {
    return json({ error: "payload_too_large" }, 413);
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return json({ error: "invalid_json_object" }, 400);
    }
    return JSON.stringify(parsed);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    // Si por alguna razón entra una ruta fuera de /api/, la devolvemos al frontend estático
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      return json({ ok: true });
    }

    // Rutas: /api/rooms/:roomId/offer  y  /api/rooms/:roomId/answer
    const match = url.pathname.match(/^\/api\/rooms\/([^/]+)\/(offer|answer)$/);
    if (!match) {
      return json({ error: "not_found" }, 404);
    }

    const [, roomId, kind] = match;
    if (!ROOM_ID_RE.test(roomId)) {
      return json({ error: "invalid_room_id" }, 400);
    }

    const key = `room:${roomId}:${kind}`;

    if (request.method === "POST") {
      const payload = await readJsonPayload(request);
      if (payload instanceof Response) return payload;

      // Evita sobrescritura accidental (mejor esfuerzo, KV es eventualmente consistente)
      const existing = await env.SIGNALING_KV.get(key);
      if (existing !== null) {
        return json({ error: "already_exists" }, 409);
      }

      await env.SIGNALING_KV.put(key, payload, {
        expirationTtl: SIGNAL_TTL_SECONDS,
      });
      return json({ ok: true, key, ttlSeconds: SIGNAL_TTL_SECONDS }, 201);
    }

    if (request.method === "GET") {
      const value = await env.SIGNALING_KV.get(key);
      if (value === null) {
        return json({ error: "not_found" }, 404);
      }
      return new Response(value, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    return json({ error: "method_not_allowed" }, 405);
  },
} satisfies ExportedHandler<Env>;