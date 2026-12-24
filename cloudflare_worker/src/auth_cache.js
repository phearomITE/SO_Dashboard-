// Quota-proof authentication & approval store for Cloudflare Workers.
// Survives 100% Cloudflare D1 daily limit AND 100% KV daily write limit by combining:
//   1. Isolate in-memory Map (0ms, unlimited)
//   2. Cloudflare Edge Cache API `caches.default` (unlimited free reads & writes)
//   3. Cloudflare KV `SO_CACHE` (best-effort)
//   4. Cloudflare D1 `so_states_v1` (best-effort)
//   5. HMAC-SHA256 stateless signed session & magic-grant tokens (works cross-colo with 0 DB/KV)

const MEM_AUTH_PERM = new Map();

export class AuthStoreDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS auth_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/get") {
      const key = url.searchParams.get("k") || "";
      if (!key) return new Response("null", { status: 404 });
      const rows = [...this.sql.exec("SELECT v FROM auth_kv WHERE k = ?", key)];
      if (!rows.length) return new Response("null", { status: 404 });
      return new Response(String(rows[0].v), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
    if (url.pathname === "/put" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const key = String(body?.k || "");
      const val = String(body?.v || "");
      if (!key || !val) return new Response("bad request", { status: 400 });
      this.sql.exec(
        "INSERT INTO auth_kv (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at",
        key,
        val,
        Date.now()
      );
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
    return new Response("not found", { status: 404 });
  }
}

function authDoStub(env) {
  if (!env?.AUTH_STORE) return null;
  try {
    return env.AUTH_STORE.get(env.AUTH_STORE.idFromName("global-auth-v1"));
  } catch {
    return null;
  }
}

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

  // 2. Primary: Globally strongly-consistent SQLite Durable Object (100% independent of D1 & KV quotas!)
  const stub = authDoStub(env);
  if (stub) {
    await stub
      .fetch("https://auth-do.internal/put", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ k: `auth_perm:${clean}`, v: serialized }),
      })
      .catch(() => {});
  }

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

  // 0. Primary: Globally strongly-consistent SQLite Durable Object (instant cross-region AMS -> SIN/PNH!)
  const stub = authDoStub(env);
  if (stub) {
    try {
      const resp = await stub.fetch(`https://auth-do.internal/get?k=${encodeURIComponent(`auth_perm:${clean}`)}`);
      if (resp.ok) {
        const parsed = await resp.json().catch(() => null);
        if (parsed && typeof parsed === "object") {
          MEM_AUTH_PERM.set(clean, parsed);
          return parsed;
        }
      }
    } catch {
      // fall through
    }
  }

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
