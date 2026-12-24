// Quota-proof authentication & approval store for Cloudflare Workers.
// Survives 100% Cloudflare D1 daily limit AND 100% KV daily write limit by combining:
//   1. Isolate in-memory Map (0ms, unlimited)
//   2. Cloudflare Edge Cache API `caches.default` (unlimited free reads & writes)
//   3. Cloudflare KV `SO_CACHE` (best-effort)
//   4. Cloudflare D1 `so_states_v1` (best-effort)
//   5. HMAC-SHA256 stateless signed session & magic-grant tokens (works cross-colo with 0 DB/KV)

const MEM_AUTH_PERM = new Map();

function edgePermRequest(email) {
  return new Request(`https://so-auth-edge.internal/v1/perm/${encodeURIComponent(String(email || "").trim().toLowerCase())}`);
}

export function authSigningSecret(env) {
  return String(env.AUTH_SECRET || env.TELEGRAM_BOT_TOKEN || "so-alert-bot-stateless-auth-v2");
}

export async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqualStr(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

export async function saveAuthPermQuotaProof(env, email, permPayload) {
  const clean = String(email || "").trim().toLowerCase();
  if (!clean || !permPayload) return;
  const serialized = JSON.stringify(permPayload);

  // 1. Always update isolate memory immediately (0 quota)
  MEM_AUTH_PERM.set(clean, permPayload);

  // 2. Always persist in Cloudflare Edge Cache (unlimited free writes & reads)
  try {
    if (typeof caches !== "undefined" && caches.default) {
      await caches.default.put(
        edgePermRequest(clean),
        new Response(serialized, {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=2592000",
          },
        })
      );
    }
  } catch {
    // non-fatal
  }

  // 3. Best-effort Cloudflare KV (may fail if 1,000/day free KV write quota is full)
  if (env.SO_CACHE) {
    await env.SO_CACHE.put(`auth_perm:${clean}`, serialized).catch(() => {});
  }

  // 4. Best-effort Cloudflare D1 (may fail if daily D1 write quota is full)
  if (env.DB) {
    await env.DB.prepare(
      "INSERT INTO so_states_v1 (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data"
    )
      .bind(`auth_perm:${clean}`, serialized)
      .run()
      .catch(() => {});
  }
}

export async function readAuthPermQuotaProof(env, email) {
  const clean = String(email || "").trim().toLowerCase();
  if (!clean) return null;

  // 1. Check Cloudflare Edge Cache first (shared across isolates in colo, unlimited, reflects latest update)
  try {
    if (typeof caches !== "undefined" && caches.default) {
      const hit = await caches.default.match(edgePermRequest(clean));
      if (hit) {
        const parsed = await hit.json().catch(() => null);
        if (parsed && typeof parsed === "object") {
          MEM_AUTH_PERM.set(clean, parsed);
          return parsed;
        }
      }
    }
  } catch {
    // fall through
  }

  // 2. Check isolate memory
  if (MEM_AUTH_PERM.has(clean)) {
    return MEM_AUTH_PERM.get(clean);
  }

  // 3. Check Cloudflare KV (100,000 free reads/day, survives D1 daily quota)
  if (env.SO_CACHE) {
    try {
      const raw = await env.SO_CACHE.get(`auth_perm:${clean}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        MEM_AUTH_PERM.set(clean, parsed);
        return parsed;
      }
    } catch {
      // fall through
    }
  }

  // 4. Fallback to D1 only when not found in Edge/Memory/KV
  if (env.DB) {
    try {
      const row = await env.DB.prepare("SELECT data FROM so_states_v1 WHERE key = ?")
        .bind(`auth_perm:${clean}`)
        .first();
      if (row?.data) {
        const parsed = JSON.parse(row.data);
        MEM_AUTH_PERM.set(clean, parsed);
        if (typeof caches !== "undefined" && caches.default) {
          await caches.default
            .put(
              edgePermRequest(clean),
              new Response(row.data, {
                headers: {
                  "Content-Type": "application/json; charset=utf-8",
                  "Cache-Control": "public, max-age=2592000",
                },
              })
            )
            .catch(() => {});
        }
        return parsed;
      }
    } catch {
      // ignore D1 daily quota errors
    }
  }

  return null;
}

export async function signAuthGrantToken(env, email, scope, expMs) {
  const clean = String(email || "").trim().toLowerCase();
  const payload = btoa(JSON.stringify({ email: clean, scope, exp: expMs }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const sig = await hmacHex(authSigningSecret(env), `grant:${payload}`);
  return `g1.${payload}.${sig.slice(0, 40)}`;
}

export async function verifyAuthGrantToken(env, token) {
  if (!token || !token.startsWith("g1.")) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [, payload, sig] = parts;
  const expected = (await hmacHex(authSigningSecret(env), `grant:${payload}`)).slice(0, 40);
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const b64 = payload.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (payload.length % 4)) % 4);
    const obj = JSON.parse(atob(b64));
    if (!obj?.email || !obj?.scope || !obj?.exp || Date.now() > Number(obj.exp)) return null;
    return {
      email: String(obj.email).trim().toLowerCase(),
      scope: String(obj.scope),
      exp: Number(obj.exp),
    };
  } catch {
    return null;
  }
}

function ictDayString(offsetDays = 0) {
  return new Date(Date.now() + (7 + offsetDays * 24) * 3600 * 1000).toISOString().slice(0, 10);
}

export async function computeApprovalCode(env, email, scope, dayStr = ictDayString(0)) {
  const clean = String(email || "").trim().toLowerCase();
  const hex = await hmacHex(authSigningSecret(env), `approve-code:${clean}:${scope}:${dayStr}`);
  const num = parseInt(hex.slice(0, 8), 16) % 1000000;
  return String(num).padStart(6, "0");
}

export async function verifyApprovalCode(env, email, code) {
  const cleanCode = String(code || "").replace(/\D+/g, "").trim();
  if (cleanCode.length !== 6) return null;
  const days = [ictDayString(0), ictDayString(-1)];
  const scopes = ["all", "so", "cctv"];
  for (const dayStr of days) {
    for (const scope of scopes) {
      const expected = await computeApprovalCode(env, email, scope, dayStr);
      if (timingSafeEqualStr(expected, cleanCode)) {
        return { scope, dayStr };
      }
    }
  }
  return null;
}
