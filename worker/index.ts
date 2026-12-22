const ROOM_ID_RE = /^[a-zA-Z0-9_-]{16,64}$/;
const HOST_TOKEN_RE = /^[a-zA-Z0-9_-]{16,128}$/;
const MAX_PAYLOAD_BYTES = 32 * 1024; // 32 KB 
const SIGNAL_TTL_SECONDS = 3600; // 1 hora (minimo permitido en KV: 60 s)

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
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

async function sha256Hex(value: string): Promise<string> {
  const raw = new TextEncoder().encode(value);
  const bytes = new Uint8Array(raw.byteLength);
  bytes.set(raw);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function readJsonObject(
  request: Request
): Promise<Record<string, unknown> | Response> {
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
    return parsed as Record<string, unknown>;
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    // si por alguna razón entra una ruta fuera de /api/ se devuelve al frontend estático
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      return json({ ok: true });
    }

    // rutas: /api/rooms/:roomId/offer  y  /api/rooms/:roomId/answer
    const match = url.pathname.match(/^\/api\/rooms\/([^/]+)\/(offer|answer)$/);
    if (!match) {
      return json({ error: "not_found" }, 404);
    }

    const [, roomId, kind] = match;
    if (!ROOM_ID_RE.test(roomId)) {
      return json({ error: "invalid_room_id" }, 400);
    }

    const hostKey = `room:${roomId}:host`;
    const offerKey = `room:${roomId}:offer`;
    const answerKey = `room:${roomId}:answer`;
    const key = kind === "offer" ? offerKey : answerKey;

    if (request.method === "DELETE" && kind === "offer") {
      const hostToken = request.headers.get("X-Host-Token")?.trim() ?? "";
      if (!HOST_TOKEN_RE.test(hostToken)) {
        return json({ error: "missing_or_invalid_host_token" }, 401);
      }

      const existingHostHash = await env.SIGNALING_KV.get(hostKey);
      if (existingHostHash !== null) {
        const incomingHash = await sha256Hex(hostToken);
        if (!safeEqual(existingHostHash, incomingHash)) {
          return json({ error: "forbidden" }, 403);
        }
      }

      await env.SIGNALING_KV.delete(offerKey);
      await env.SIGNALING_KV.delete(answerKey);

      const keepHost = url.searchParams.get("keepHost") === "1";
      if (!keepHost) {
        await env.SIGNALING_KV.delete(hostKey);
      } else if (existingHostHash !== null) {
        await env.SIGNALING_KV.put(hostKey, existingHostHash, {
          expirationTtl: SIGNAL_TTL_SECONDS,
        });
      }

      return json({ ok: true }, 200);
    }

    if (request.method === "POST") {
      const body = await readJsonObject(request);
      if (body instanceof Response) return body;

      if (body.type !== kind || typeof body.sdp !== "string") {
        return json({ error: "invalid_sdp_payload" }, 400);
      }
      if (
        body.offerId !== undefined &&
        (typeof body.offerId !== "string" ||
          body.offerId.length === 0 ||
          body.offerId.length > 128)
      ) {
        return json({ error: "invalid_offer_id" }, 400);
      }

      if (kind === "offer") {
        const hostToken = request.headers.get("X-Host-Token")?.trim() ?? "";
        const existingHostHash = await env.SIGNALING_KV.get(hostKey);

        if (hostToken.length > 0) {
          if (!HOST_TOKEN_RE.test(hostToken)) {
            return json({ error: "invalid_host_token" }, 400);
          }
          const incomingHash = await sha256Hex(hostToken);
          if (existingHostHash !== null && !safeEqual(existingHostHash, incomingHash)) {
            return json({ error: "forbidden" }, 403);
          }
          await env.SIGNALING_KV.put(hostKey, incomingHash, {
            expirationTtl: SIGNAL_TTL_SECONDS,
          });
        } else if (
          existingHostHash !== null ||
          (await env.SIGNALING_KV.get(offerKey)) !== null
        ) {
          return json({ error: "already_exists" }, 409);
        }

        // al publicar una oferta nueva se descarta cualquier answer anterior
        await env.SIGNALING_KV.delete(answerKey);
        await env.SIGNALING_KV.put(offerKey, JSON.stringify(body), {
          expirationTtl: SIGNAL_TTL_SECONDS,
        });
        return json({ ok: true, key: offerKey, ttlSeconds: SIGNAL_TTL_SECONDS }, 201);
      }

      // kind === "answer" permite sobrescribir solo si coincide con la oferta activa
      const rawOffer = await env.SIGNALING_KV.get(offerKey);
      if (rawOffer === null) {
        return json({ error: "offer_not_found" }, 404);
      }

      try {
        const offer = JSON.parse(rawOffer) as Record<string, unknown>;
        if (
          typeof offer.offerId === "string" &&
          offer.offerId.length > 0 &&
          body.offerId !== offer.offerId
        ) {
          return json({ error: "stale_offer" }, 409);
        }
      } catch {
        return json({ error: "invalid_stored_offer" }, 500);
      }

      await env.SIGNALING_KV.put(answerKey, JSON.stringify(body), {
        expirationTtl: SIGNAL_TTL_SECONDS,
      });
      return json({ ok: true, key: answerKey, ttlSeconds: SIGNAL_TTL_SECONDS }, 201);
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