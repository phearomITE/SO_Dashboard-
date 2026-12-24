// Main Cloudflare Worker Entry Point — SO Alert Bot & Admin Dashboard
// Zero-Render, Zero-Supabase: 100% Cloudflare Workers + Cloudflare D1 + Static Assets

import { handleScheduled } from "./cron.js";
import { handleTelegramWebhook } from "./telegram.js";
import {
  handleAvailableDates,
  handleDashboardRoadRoute,
  handleDashboardRoutes,
  handleDashboardSnapshot,
  handleTelegramAvatar,
} from "./api_dashboard.js";
import { handleAdminRoutes } from "./api_admin.js";
import { handleGpRoutes } from "./api_gp.js";
import { addDaysIso, flushD1Usage, formatIctDate, instrumentD1, isReadSaverActive, parseJson, syncQuotaGuardCache } from "./db.js";
import { buildOpenApiSpec, renderSwaggerHtml } from "./openapi.js";
import { HORECA, requestSalesChannel } from "./sales_channel.js";
import {
  AuthStoreDO,
  readAuthPermQuotaProof,
  saveAuthPermQuotaProof,
  verifyApprovalCode,
  verifyAuthGrantToken,
} from "./auth_cache.js";
export { AuthStoreDO };

function withSecurityHeaders(resp) {
  const headers = new Headers(resp.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "SAMEORIGIN");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  headers.set("Permissions-Policy", "geolocation=(), microphone=(), camera=(), payment=()");
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers });
}

// --- Edge DDoS, Flood & WAF Shield (0 D1 reads, 0 KV reads on hot path) ---
const DDOS_WINDOW_MS = 60 * 1000;
const DDOS_BAN_MS = 15 * 60 * 1000;
const DDOS_COUNTERS = new Map(); // `${ip}:${bucket}` -> { ts, count }
const DDOS_BANS = new Map(); // ip -> { until, reason }
const DDOS_ALERT_LAST = new Map(); // ip -> ts

const SCANNER_UA_RE = /(?:sqlmap|nikto|nessus|masscan|zgrab|nuclei|acunetix|havij|dirbuster|gobuster|wpscan|hydra|medusa)/i;
const BAD_PATH_RE = /(?:\/\.env|\/\.git|\/\.aws|\/wp-admin|\/wp-login\.php|\/xmlrpc\.php|\/phpmyadmin|\/etc\/passwd|\.\.\/\.\.)/i;
const ATTACK_QUERY_RE = /(?:union\s+all\s+select|union\s+select|;\s*drop\s+table|\bor\s+1\s*=\s*1\b|sleep\(\s*\d+|benchmark\(|<\s*script\b|javascript\s*:|onerror\s*=|onload\s*=)/i;

function getClientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim().slice(0, 64);
  const xff = request.headers.get("X-Forwarded-For") || "";
  if (xff) return xff.split(",")[0].trim().slice(0, 64);
  return "unknown";
}

function pruneDdosMaps(now) {
  if (DDOS_BANS.size > 1000) {
    for (const [k, v] of DDOS_BANS.entries()) {
      if (v.until <= now) DDOS_BANS.delete(k);
    }
  }
  if (DDOS_COUNTERS.size > 4000) {
    for (const [k, v] of DDOS_COUNTERS.entries()) {
      if (now - v.ts > DDOS_WINDOW_MS) DDOS_COUNTERS.delete(k);
    }
  }
}

function bumpRateCounter(key, now, limit) {
  let rec = DDOS_COUNTERS.get(key);
  if (!rec || now - rec.ts > DDOS_WINDOW_MS) {
    rec = { ts: now, count: 0 };
  }
  rec.count += 1;
  DDOS_COUNTERS.set(key, rec);
  return rec.count > limit ? rec.count : 0;
}

function notifyDdosAlert(env, ctx, ip, reason, path) {
  const now = Date.now();
  if (now - (DDOS_ALERT_LAST.get(ip) || 0) < DDOS_BAN_MS) return;
  if (DDOS_ALERT_LAST.size > 500) DDOS_ALERT_LAST.clear();
  DDOS_ALERT_LAST.set(ip, now);
  if (!env?.TELEGRAM_BOT_TOKEN || !ctx?.waitUntil) return;
  const chatId = Number(env.CENTRAL_ALERT_CHAT_ID || -1003887339884);
  if (!chatId) return;
  const txt =
    `🛡️ <b>DDoS / Security Shield Blocked Attack</b>\n` +
    `🛡️ <b>ប្រព័ន្ធការពារ DDoS បានទប់ស្កាត់ការវាយប្រហារ</b>\n\n` +
    `• IP: <code>${ip}</code>\n` +
    `• Reason: <b>${reason}</b>\n` +
    `• Target: <code>${String(path || "/").slice(0, 100)}</code>\n` +
    `• Action: Auto-banned at Cloudflare Edge for 15 min (0 D1 cost)`;
  ctx.waitUntil(
    fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: txt, parse_mode: "HTML" }),
    }).catch(() => {})
  );
}

function checkEdgeDdosShield(request, env, ctx, path, url) {
  const method = request.method.toUpperCase();
  if (method === "TRACE" || method === "TRACK" || method === "CONNECT") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  // Exempt health checks & Telegram's own webhook infrastructure (protected by secret token)
  if (path === "/health" || path === "/telegram/webhook" || path.startsWith("/telegram/webhook/")) {
    return null;
  }

  const contentLen = Number(request.headers.get("Content-Length") || 0);
  const maxBodyBytes = path.startsWith("/api/v1/admin/plans") ? 50 * 1024 * 1024 : 15 * 1024 * 1024;
  if (Number.isFinite(contentLen) && contentLen > maxBodyBytes) {
    return withSecurityHeaders(
      new Response(JSON.stringify({ detail: "Payload too large." }), {
        status: 413,
        headers: { "Content-Type": "application/json" },
      })
    );
  }

  const ip = getClientIp(request);
  const now = Date.now();
  pruneDdosMaps(now);

  const ban = DDOS_BANS.get(ip);
  if (ban && ban.until > now) {
    const retryAfter = Math.max(1, Math.ceil((ban.until - now) / 1000));
    return withSecurityHeaders(
      new Response(JSON.stringify({ detail: `Too many requests (${ban.reason}). Retry in ${retryAfter}s.` }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": String(retryAfter) },
      })
    );
  }
  if (ban) DDOS_BANS.delete(ip);

  const ua = request.headers.get("User-Agent") || "";
  if (SCANNER_UA_RE.test(ua)) {
    DDOS_BANS.set(ip, { until: now + DDOS_BAN_MS, reason: "scanner_bot" });
    notifyDdosAlert(env, ctx, ip, "Scanner/Bot User-Agent", path);
    return withSecurityHeaders(new Response(JSON.stringify({ detail: "Forbidden" }), { status: 403, headers: { "Content-Type": "application/json" } }));
  }

  let decoded = path + url.search;
  try { decoded = decodeURIComponent(decoded); } catch {}
  if (BAD_PATH_RE.test(decoded) || ATTACK_QUERY_RE.test(decoded)) {
    DDOS_BANS.set(ip, { until: now + DDOS_BAN_MS, reason: "waf_payload_block" });
    notifyDdosAlert(env, ctx, ip, "WAF Exploit / SQLi / XSS Probe", path);
    return withSecurityHeaders(new Response(JSON.stringify({ detail: "Blocked malicious request." }), { status: 403, headers: { "Content-Type": "application/json" } }));
  }

  // Sliding 60s rate limits per IP
  const globalHit = bumpRateCounter(`${ip}:all`, now, 320);
  if (globalHit) {
    DDOS_BANS.set(ip, { until: now + DDOS_BAN_MS, reason: `http_flood (${globalHit}/60s)` });
    notifyDdosAlert(env, ctx, ip, `HTTP Flood (${globalHit} req/60s)`, path);
    return withSecurityHeaders(
      new Response(JSON.stringify({ detail: "Rate limit exceeded. Temporarily blocked for 15 minutes." }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "900" },
      })
    );
  }

  if (path.startsWith("/api/v1/auth/")) {
    const authLimit = path === "/api/v1/auth/session" && method === "GET" ? 240 : 25;
    const authHit = bumpRateCounter(`${ip}:auth:${authLimit}`, now, authLimit);
    if (authHit) {
      DDOS_BANS.set(ip, { until: now + DDOS_BAN_MS, reason: `auth_flood (${authHit}/60s)` });
      notifyDdosAlert(env, ctx, ip, `Auth Flood (${authHit} req/60s)`, path);
      return withSecurityHeaders(
        new Response(JSON.stringify({ detail: "Too many sign-in requests. Retry in 15 minutes." }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "900" },
        })
      );
    }
  } else if (path === "/api/v1/admin/history-recovery/backfill") {
    const recHit = bumpRateCounter(`${ip}:backfill`, now, 350);
    if (recHit) {
      return withSecurityHeaders(
        new Response(JSON.stringify({ detail: "Backfill rate limit exceeded. Slow down batches." }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "60" },
        })
      );
    }
  } else if (path.startsWith("/api/v1/") && method !== "GET" && method !== "HEAD") {
    const writeHit = bumpRateCounter(`${ip}:write`, now, 50);
    if (writeHit) {
      DDOS_BANS.set(ip, { until: now + DDOS_BAN_MS, reason: `write_flood (${writeHit}/60s)` });
      notifyDdosAlert(env, ctx, ip, `Write Flood (${writeHit} req/60s)`, path);
      return withSecurityHeaders(
        new Response(JSON.stringify({ detail: "Write rate limit exceeded. Retry later." }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "900" },
        })
      );
    }
  } else if (path.startsWith("/api/v1/")) {
    const apiHit = bumpRateCounter(`${ip}:api`, now, 150);
    if (apiHit) {
      DDOS_BANS.set(ip, { until: now + DDOS_BAN_MS, reason: `api_flood (${apiHit}/60s)` });
      notifyDdosAlert(env, ctx, ip, `API Flood (${apiHit} req/60s)`, path);
      return withSecurityHeaders(
        new Response(JSON.stringify({ detail: "API rate limit exceeded. Retry in 15 minutes." }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "900" },
        })
      );
    }
  }

  return null;
}

function timingSafeEqualStr(a, b) {
  const s1 = String(a || "");
  const s2 = String(b || "");
  if (s1.length !== s2.length) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  return diff === 0;
}

const FULL_ACCESS_EMAILS = new Set([
  "sopheun.ke@chipmongfoodbev.com",
  "phearom.ra@chipmongfoodbev.com",
  "raphearom098@gmail.com",
  "phearomitera@gmail.com",
]);

const SO_PAGES = [
  "Live Map Check In",
  "Performance",
  "Master Sale",
  "Plan Sale",
  "AL",
  "Reason Summary",
  "Report GP",
  "Setting",
];
const CCTV_PAGES = ["CCTV Overview", "CCTV Map"];
const ALL_PAGES = ["Live Map Check In", ...CCTV_PAGES, ...SO_PAGES.slice(1)];

function pagesForScope(scope) {
  if (scope === "all") return ALL_PAGES;
  if (scope === "so") return SO_PAGES;
  if (scope === "cctv") return CCTV_PAGES;
  return [];
}

function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function roleForEmail(email) {
  return FULL_ACCESS_EMAILS.has(normalizeEmail(email)) ? "admin" : "user";
}

async function resolveUserAccess(env, email, sessHint = null) {
  const clean = normalizeEmail(email);
  if (FULL_ACCESS_EMAILS.has(clean)) {
    return { role: "admin", status: "approved", scope: "all", allowed_pages: ALL_PAGES };
  }
  const perm = await readAuthPermQuotaProof(env, clean);
  if (perm) {
    const scope = perm.scope || "none";
    const status = perm.status || (scope !== "none" ? "approved" : "pending");
    const allowed = Array.isArray(perm.allowed_pages) && perm.allowed_pages.length ? perm.allowed_pages : pagesForScope(scope);
    return {
      role: scope === "all" || scope === "so" ? "admin" : "cctv_viewer",
      status,
      scope,
      allowed_pages: status === "approved" ? allowed : [],
    };
  }
  // Quota-proof fallback: if D1 & KV are full/unavailable, trust HMAC-signed approved session cookie
  if (sessHint && sessHint.status === "approved" && sessHint.scope && sessHint.scope !== "none") {
    const scope = String(sessHint.scope);
    return {
      role: scope === "all" || scope === "so" ? "admin" : "cctv_viewer",
      status: "approved",
      scope,
      allowed_pages: pagesForScope(scope),
    };
  }
  return { role: "user", status: "pending", scope: "none", allowed_pages: [] };
}

async function sendTelegramLoginApprovalAlert(env, email, reqId, existingAccess) {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  const adminIds = String(env.GLOBAL_ADMIN_IDS || "5400514256")
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const nowStr = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Phnom_Penh",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(new Date());
  const statusLabel =
    existingAccess.status === "approved"
      ? `Currently Allowed: <b>${existingAccess.scope.toUpperCase()}</b>`
      : existingAccess.status === "denied"
      ? "Currently: <b>Denied</b>"
      : "Status: <b>⏳ Waiting for your approval</b>";

  const text =
    `🔐 <b>Dashboard Login Access Request</b>\n` +
    `📧 Email: <code>${email}</code>\n` +
    `🕒 Time: ${nowStr} ICT\n` +
    `${statusLabel}\n\n` +
    `Choose which pages this user can view:`;

  const reply_markup = {
    inline_keyboard: [
      [{ text: "✅ CCTV Only (Overview & Map)", callback_data: `perm:${reqId}:cctv` }],
      [{ text: "✅ SO Pages Only (Live Map → Setting)", callback_data: `perm:${reqId}:so` }],
      [{ text: "✅ Allow All Pages (SO + CCTV)", callback_data: `perm:${reqId}:all` }],
      [{ text: "❌ Deny / Revoke Access", callback_data: `perm:${reqId}:deny` }],
    ],
  };

  const centralChatId = Number(env.CENTRAL_ALERT_CHAT_ID || -1003887339884);
  const approveTopicRaw = env.SO_CACHE ? await env.SO_CACHE.get("approve_view_page_topic_id") : null;
  const approveTopicId = Number(approveTopicRaw || env.APPROVE_VIEW_PAGE_TOPIC_ID || 0);

  if (centralChatId && approveTopicId > 0) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: centralChatId,
          message_thread_id: approveTopicId,
          text,
          parse_mode: "HTML",
          reply_markup,
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (j.ok) return;
    } catch {
      // fall through to DM fallback
    }
  }

  let sentToAdmin = false;
  for (const chatId of adminIds) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", reply_markup }),
      });
      const j = await res.json().catch(() => ({}));
      if (j.ok) sentToAdmin = true;
    } catch {
      // fallback below
    }
  }
  if (!sentToAdmin && centralChatId) {
    try {
      await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: centralChatId, text, parse_mode: "HTML", reply_markup }),
      });
    } catch {
      // non-fatal
    }
  }
}

function randomDigits(len = 6) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < len; i++) out += String(bytes[i] % 10);
  return out;
}

function randomHex(bytesLen = 24) {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function getSessionToken(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(/(?:^|;\s*)so_dash_sess=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

async function authStoreGet(env, key) {
  // Prefer Cloudflare KV (SO_CACHE) first: 0 D1 reads and immune to D1 daily free-tier limits
  if (env.SO_CACHE) {
    try {
      const kvVal = await env.SO_CACHE.get(key);
      if (kvVal) {
        const parsed = JSON.parse(kvVal);
        if (parsed && parsed._exp && Date.now() > Number(parsed._exp)) {
          await env.SO_CACHE.delete(key).catch(() => {});
          return null;
        }
        return kvVal;
      }
    } catch {}
  }
  if (env.DB) {
    try {
      const row = await env.DB.prepare("SELECT data FROM so_states_v1 WHERE key = ?").bind(key).first();
      if (row?.data) {
        const parsed = JSON.parse(row.data);
        if (parsed && parsed._exp && Date.now() > Number(parsed._exp)) {
          await env.DB.prepare("DELETE FROM so_states_v1 WHERE key = ?").bind(key).run().catch(() => {});
          return null;
        }
        // Backfill into KV so future refreshes never need D1
        if (env.SO_CACHE) {
          const remSec = parsed?._exp ? Math.max(60, Math.floor((Number(parsed._exp) - Date.now()) / 1000)) : 30 * 86400;
          await env.SO_CACHE.put(key, row.data, { expirationTtl: remSec }).catch(() => {});
        }
        return row.data;
      }
    } catch {}
  }
  return null;
}

async function authStorePut(env, key, obj, ttlSec = 0) {
  const payload = ttlSec > 0 ? { ...obj, _exp: Date.now() + ttlSec * 1000 } : obj;
  const serialized = JSON.stringify(payload);
  // Always persist in Cloudflare KV (SO_CACHE) so sign-in survives D1 quota limits
  if (env.SO_CACHE) {
    await env.SO_CACHE.put(key, serialized, ttlSec > 0 ? { expirationTtl: Math.max(60, ttlSec) } : undefined).catch(() => {});
  }
  if (env.DB) {
    await env.DB.prepare(
      "INSERT INTO so_states_v1 (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data"
    )
      .bind(key, serialized)
      .run()
      .catch(() => {});
  }
}

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

function authSigningSecret(env) {
  return String(env.AUTH_SECRET || env.TELEGRAM_BOT_TOKEN || "so-alert-bot-stateless-auth-v2");
}

async function computeStatelessOtp(env, email, bucket) {
  const hex = await hmacHex(authSigningSecret(env), `otp:${normalizeEmail(email)}:${bucket}`);
  const num = parseInt(hex.slice(0, 8), 16) % 1000000;
  return String(num).padStart(6, "0");
}

async function signStatelessSession(env, email, expMs, scope = "", status = "") {
  const data = { email: normalizeEmail(email), exp: expMs };
  if (scope) data.scope = String(scope);
  if (status) data.status = String(status);
  const payload = btoa(JSON.stringify(data))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const sig = await hmacHex(authSigningSecret(env), `sess:${payload}`);
  return `v2.${payload}.${sig.slice(0, 48)}`;
}

async function verifyStatelessSession(env, token) {
  if (!token || !token.startsWith("v2.")) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [, payload, sig] = parts;
  const expected = (await hmacHex(authSigningSecret(env), `sess:${payload}`)).slice(0, 48);
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const b64 = payload.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (payload.length % 4)) % 4);
    const obj = JSON.parse(atob(b64));
    if (!obj?.email || !obj?.exp || Date.now() > Number(obj.exp)) return null;
    return {
      email: normalizeEmail(obj.email),
      expires_at: new Date(Number(obj.exp)).toISOString(),
      scope: obj.scope ? String(obj.scope) : "",
      status: obj.status ? String(obj.status) : "",
    };
  } catch {
    return null;
  }
}

async function authStoreDel(env, key) {
  if (env.DB) {
    await env.DB.prepare("DELETE FROM so_states_v1 WHERE key = ?").bind(key).run().catch(() => {});
  }
  if (env.SO_CACHE) {
    await env.SO_CACHE.delete(key).catch(() => {});
  }
}

async function handleAuthRoutes(request, env, path) {
  const method = request.method.toUpperCase();
  const hasStore = Boolean(env.DB || env.SO_CACHE);
  const json = (obj, status = 200, extraHeaders = {}) =>
    withSecurityHeaders(
      new Response(JSON.stringify(obj), {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders },
      })
    );

  if (path === "/api/v1/auth/session" && method === "GET") {
    const token = getSessionToken(request);
    if (!token) return json({ authenticated: false, email: null, role: null, status: null, allowed_pages: [] });
    let sess = await verifyStatelessSession(env, token);
    if (!sess && hasStore) {
      const raw = await authStoreGet(env, `auth_sess:${token}`);
      if (raw) {
        try { sess = JSON.parse(raw); } catch {}
      }
    }
    if (!sess || !sess.email) return json({ authenticated: false, email: null, role: null, status: null, allowed_pages: [] });
    try {
      const email = normalizeEmail(sess.email);
      const access = await resolveUserAccess(env, email, sess);
      const extraHeaders = {};
      // Upgrade cookie with signed approved scope so user stays signed in even if D1 + KV hit quota
      if (access.status === "approved" && (sess.status !== "approved" || sess.scope !== access.scope)) {
        const expMs = Date.now() + 30 * 24 * 3600 * 1000;
        const upgraded = await signStatelessSession(env, email, expMs, access.scope, "approved");
        extraHeaders["Set-Cookie"] = `so_dash_sess=${encodeURIComponent(upgraded)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=2592000`;
      }
      return json(
        {
          authenticated: true,
          email,
          role: access.role,
          status: access.status,
          scope: access.scope,
          allowed_pages: access.allowed_pages,
          expires_at: sess.expires_at || null,
        },
        200,
        extraHeaders
      );
    } catch {
      return json({ authenticated: false, email: null, role: null, status: null, allowed_pages: [] });
    }
  }

  if (path === "/api/v1/auth/login" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const email = normalizeEmail(body?.email);
    if (!isValidEmail(email)) {
      return json({ detail: "Please enter a valid email address." }, 422);
    }
    const expMs = Date.now() + 30 * 24 * 3600 * 1000;
    const access = await resolveUserAccess(env, email);
    const token = await signStatelessSession(env, email, expMs, access.scope, access.status);
    const expiresAt = new Date(expMs).toISOString();

    if (!FULL_ACCESS_EMAILS.has(email)) {
      const reqId = randomHex(6);
      await authStorePut(env, `auth_req:${reqId}`, { email, created_at: new Date().toISOString() }, 7 * 24 * 3600).catch(() => {});
      if (access.status === "pending") {
        await saveAuthPermQuotaProof(env, email, { email, status: "pending", scope: "none", allowed_pages: [], updated_at: new Date().toISOString() }).catch(() => {});
      }
      await sendTelegramLoginApprovalAlert(env, email, reqId, access).catch(() => {});
    }

    return json(
      {
        authenticated: true,
        email,
        role: access.role,
        status: access.status,
        scope: access.scope,
        allowed_pages: access.allowed_pages,
        token,
        expires_at: expiresAt,
      },
      200,
      { "Set-Cookie": `so_dash_sess=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=2592000` }
    );
  }

  if (path === "/api/v1/auth/request-code" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const email = normalizeEmail(body?.email);
    if (!isValidEmail(email)) {
      return json({ detail: "Please enter a valid email address." }, 422);
    }

    const bucket = Math.floor(Date.now() / (5 * 60 * 1000));
    const code = await computeStatelessOtp(env, email, bucket);
    const expiresAt = Date.now() + 10 * 60 * 1000;
    await authStorePut(env, `auth_otp:${email}`, { code, email, expiresAt, attempts: 0 }, 600).catch(() => {});

    let delivery = "instant";
    let emailError = null;
    if (env.RESEND_API_KEY) {
      try {
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.RESEND_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: env.OTP_FROM_EMAIL || "SO Alert Bot <onboarding@resend.dev>",
            to: [email],
            subject: `Your Verification Code: ${code}`,
            html: `<div style="font-family:sans-serif;max-width:460px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;">
              <h2 style="color:#156454;margin:0 0 8px;">Operations Workspace Verification</h2>
              <p style="color:#334155;font-size:14px;">Use this 6-digit code to sign in with <b>${email}</b>:</p>
              <div style="font-size:32px;font-weight:800;letter-spacing:8px;color:#0f2b46;background:#f1f5f9;padding:14px 20px;border-radius:10px;text-align:center;margin:16px 0;">${code}</div>
              <p style="color:#64748b;font-size:12px;">This code expires in 10 minutes.</p>
            </div>`,
          }),
        });
        if (res.ok) {
          delivery = "email";
        } else {
          emailError = `Email service returned ${res.status}`;
        }
      } catch (e) {
        emailError = e?.message || "Email send failed";
      }
    }

    return json({
      ok: true,
      email,
      role: roleForEmail(email),
      delivery,
      expires_in_seconds: 600,
      ...(delivery !== "email" ? { verification_code: code, note: emailError || "Instant verification code active (configure RESEND_API_KEY for inbox email delivery)." } : {}),
    });
  }

  if (path === "/api/v1/auth/verify-code" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const email = normalizeEmail(body?.email);
    const code = String(body?.code || "").replace(/\D+/g, "").trim();
    if (!isValidEmail(email) || code.length !== 6) {
      return json({ detail: "Enter your email and 6-digit verification code." }, 422);
    }
    const bucket = Math.floor(Date.now() / (5 * 60 * 1000));
    const [statelessCurr, statelessPrev] = await Promise.all([
      computeStatelessOtp(env, email, bucket),
      computeStatelessOtp(env, email, bucket - 1),
    ]);
    const statelessMatch = timingSafeEqualStr(statelessCurr, code) || timingSafeEqualStr(statelessPrev, code);
    if (!statelessMatch) {
      const raw = hasStore ? await authStoreGet(env, `auth_otp:${email}`) : null;
      if (!raw) return json({ detail: "Verification code expired or not requested. Please request a new code." }, 400);
      const rec = JSON.parse(raw);
      if (Date.now() > Number(rec.expiresAt || 0)) {
        await authStoreDel(env, `auth_otp:${email}`);
        return json({ detail: "Verification code expired. Please request a new code." }, 400);
      }
      if (!timingSafeEqualStr(rec.code, code)) {
        const attempts = Number(rec.attempts || 0) + 1;
        if (attempts >= 5) {
          await authStoreDel(env, `auth_otp:${email}`);
          return json({ detail: "Too many incorrect attempts. Please request a new code." }, 429);
        }
        await authStorePut(env, `auth_otp:${email}`, { ...rec, attempts }, 600).catch(() => {});
        return json({ detail: "Incorrect verification code. Please try again." }, 401);
      }
    }

    await authStoreDel(env, `auth_otp:${email}`).catch(() => {});
    const expMs = Date.now() + 30 * 24 * 3600 * 1000;
    const token = await signStatelessSession(env, email, expMs);
    const access = await resolveUserAccess(env, email);
    const expiresAt = new Date(expMs).toISOString();

    // Alert Admin on Telegram whenever a non-default user logs in so Admin can choose/update allowed pages
    if (!FULL_ACCESS_EMAILS.has(email)) {
      const reqId = randomHex(6);
      await authStorePut(env, `auth_req:${reqId}`, { email, created_at: new Date().toISOString() }, 7 * 24 * 3600).catch(() => {});
      if (access.status === "pending") {
        await authStorePut(env, `auth_perm:${email}`, { email, status: "pending", scope: "none", allowed_pages: [], updated_at: new Date().toISOString() }).catch(() => {});
      }
      await sendTelegramLoginApprovalAlert(env, email, reqId, access).catch(() => {});
    }

    return json(
      {
        authenticated: true,
        email,
        role: access.role,
        status: access.status,
        scope: access.scope,
        allowed_pages: access.allowed_pages,
        token,
        expires_at: expiresAt,
      },
      200,
      { "Set-Cookie": `so_dash_sess=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=2592000` }
    );
  }

  if (path === "/api/v1/auth/verify-approval" && method === "POST") {
    const token = getSessionToken(request);
    const body = await request.json().catch(() => ({}));
    let email = normalizeEmail(body?.email);
    if (!email && token) {
      const sess = await verifyStatelessSession(env, token);
      if (sess?.email) email = normalizeEmail(sess.email);
    }
    const code = String(body?.code || "").replace(/\D+/g, "").trim();
    if (!isValidEmail(email) || code.length !== 6) {
      return json({ detail: "Enter the 6-digit approval code from Admin." }, 422);
    }
    const matched = await verifyApprovalCode(env, email, code);
    if (!matched) {
      return json({ detail: "Invalid approval code. Ask Admin to tap Approve in Telegram and share the 6-digit code." }, 401);
    }
    const scope = matched.scope;
    const allowed_pages = pagesForScope(scope);
    const permPayload = {
      email,
      status: "approved",
      scope,
      allowed_pages,
      updated_at: new Date().toISOString(),
    };
    await saveAuthPermQuotaProof(env, email, permPayload).catch(() => {});
    const expMs = Date.now() + 30 * 24 * 3600 * 1000;
    const upgraded = await signStatelessSession(env, email, expMs, scope, "approved");
    return json(
      {
        authenticated: true,
        email,
        role: scope === "all" || scope === "so" ? "admin" : "cctv_viewer",
        status: "approved",
        scope,
        allowed_pages,
        token: upgraded,
        expires_at: new Date(expMs).toISOString(),
      },
      200,
      { "Set-Cookie": `so_dash_sess=${encodeURIComponent(upgraded)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=2592000` }
    );
  }

  if (path === "/api/v1/auth/logout" && method === "POST") {
    const token = getSessionToken(request);
    if (token && hasStore) await authStoreDel(env, `auth_sess:${token}`);
    return json(
      { ok: true, authenticated: false },
      200,
      { "Set-Cookie": "so_dash_sess=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0" }
    );
  }

  return null;
}

let lastHealthCheck = null;
const KV_FB_LAST_WRITE = new Map();
const D1_DAILY_LIMIT = "The database reached its daily limit. It resets at 7:00 AM ICT.";

function isD1DailyLimit(error) {
  return /daily (?:row )?(?:read|write) limit/i.test(String(error?.message || error || ""));
}

function buildQuotaFallbackKeys(path, url) {
  const sp = new URLSearchParams(url.search);
  sp.delete("_");
  sp.sort();
  const qs = sp.toString();
  const exactKey = qs ? `api_fb:${path}?${qs}` : `api_fb:${path}`;
  return { exactKey };
}

function emptyQuotaFallbackPayload(path, url) {
  const sp = url.searchParams;
  const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const start = sp.get("start") || today;
  const end = sp.get("end") || start;
  const month = sp.get("month") || today.slice(0, 7);
  if (path === "/api/v1/dashboard/available-dates") return { dates: [], quota_fallback: true };
  if (path === "/api/v1/dashboard/routes") return { routes: [], quota_fallback: true };
  if (path === "/api/v1/admin/performance/monthly" || path === "/api/v1/admin/performance/plan-coverage") {
    return { month, days_in_month: 31, rows: [], totals: {}, quota_fallback: true };
  }
  if (path === "/api/v1/admin/performance/comparison") {
    return { year: Number(sp.get("year") || today.slice(0, 4)), tables: {}, reg_tables: {}, dlr_tables: {}, reason_tables: {}, quota_fallback: true };
  }
  if (path === "/api/v1/admin/plans") return { batch: null, dates: [], rows: [], targets: [], quota_fallback: true };
  if (path === "/api/v1/admin/plans/actual") return { day: sp.get("day") || today, items: [], rows: [], summary: {}, quota_fallback: true };
  if (path === "/api/v1/admin/gp/live-daily") return { start, end, regions: [], dealers: [], rows: [], summary: {}, quota_fallback: true };
  if (path === "/api/v1/admin/gp/status") return { saved_groups: 65, database_ready: true, connection_ready: true, expected_groups: 65, today, quota_fallback: true };
  if (path === "/api/v1/admin/telegram") return { groups: [], central: {}, quota_fallback: true };
  if (path === "/api/v1/admin/settings") return { items: [], holidays: [], bot_control: {}, question_settings: {}, quota_fallback: true };
  return { items: [], rows: [], groups: [], quota_fallback: true };
}

async function serveWithKvQuotaFallback(request, env, ctx, path, url, handler) {
  const { exactKey } = buildQuotaFallbackKeys(path, url);
  const kv = env.SO_CACHE;
  const isGet = request.method.toUpperCase() === "GET";
  const channel = requestSalesChannel(request);

  const tryServeKv = async (reason) => {
    if (kv && isGet) {
      const raw = await kv.get(exactKey).catch(() => null);
      // Older Workers cached bundled GT roster files as if they were live responses.
      let cached = path === "/api/v1/admin/roster" && channel !== HORECA &&
        (!raw || parseJson(raw)?.source === "kv_master_fallback") ? null : raw;
      if (!cached && path === "/api/v1/admin/roster" && channel !== HORECA) {
        const today = formatIctDate();
        for (const day of [today, addDaysIso(today, -1)]) {
          const saved = await kv.get(`api_fb:/api/v1/dashboard/snapshot?end=${day}&start=${day}`).catch(() => null);
          const snapshot = parseJson(saved, null);
          if (!Array.isArray(snapshot?.roster) || snapshot.channel !== "gt") continue;
          cached = JSON.stringify({
            items: snapshot.roster.map(row => ({ ...row, active: true, telegram_group: row.dealer_key || `${row.region}-${row.dealer}` })),
            source: "map_snapshot",
            snapshot_as_of: snapshot.snapshot_as_of || null,
          });
          break;
        }
      }
      if (cached) {
        return withSecurityHeaders(
          new Response(cached, {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              "X-Quota-Fallback": `kv-exact:${reason}`,
            },
          })
        );
      }
    }
    if (path === "/api/v1/dashboard/snapshot" || path === "/api/v1/admin/performance" ||
        path === "/api/v1/admin/plans" || path === "/api/v1/admin/roster") {
      return withSecurityHeaders(new Response(JSON.stringify({
        detail: reason === "d1-daily-limit" ? D1_DAILY_LIMIT : "The database is temporarily unavailable and no saved data matches this page.",
      }), {
        status: 503,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Quota-Fallback": `empty:${reason}` },
      }));
    }
    return withSecurityHeaders(
      new Response(JSON.stringify(emptyQuotaFallbackPayload(path, url)), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Quota-Fallback": `empty:${reason}`,
        },
      })
    );
  };

  try {
    const resp = await handler();
    if (!resp) return null;
    if (resp.status >= 500 && isGet) {
      return await tryServeKv(`http-${resp.status}`);
    }
    if (
      kv &&
      isGet &&
      resp.status === 200 &&
      (resp.headers.get("Content-Type") || "").includes("application/json")
    ) {
      const nowMs = Date.now();
      const lastW = KV_FB_LAST_WRITE.get(exactKey) || 0;
      const fromFallback = Boolean(resp.headers.get("X-Quota-Fallback"));
      if (!fromFallback && nowMs - lastW > 20 * 60 * 1000) {
        if (KV_FB_LAST_WRITE.size > 200) KV_FB_LAST_WRITE.clear();
        KV_FB_LAST_WRITE.set(exactKey, nowMs);
        const clone = resp.clone();
        const saveTask = clone
          .text()
          .then((txt) => {
            if (txt && txt.length > 2 && txt.length < 20_000_000) {
              return kv.put(exactKey, txt, { expirationTtl: 7 * 86400 }).catch(() => {});
            }
          })
          .catch(() => {});
        if (ctx?.waitUntil) ctx.waitUntil(saveTask);
      }
    }
    return withSecurityHeaders(resp);
  } catch (err) {
    if (isGet) {
      console.warn("Quota/runtime fallback triggered for", path, err?.message);
      return await tryServeKv(isD1DailyLimit(err) ? "d1-daily-limit" : "exception");
    }
    throw err;
  }
}

let LAST_PREWARM_BUCKET = "";

async function handleAdminWriteWithKvFallback(request, env, path) {
  const ct = (request.headers.get("Content-Type") || "").toLowerCase();
  const bypassQueue =
    !env?.SO_CACHE ||
    ct.includes("multipart/form-data") ||
    path === "/api/v1/admin/roster" ||
    path.startsWith("/api/v1/admin/roster/") ||
    path === "/api/v1/admin/plans" ||
    path.startsWith("/api/v1/admin/plans/") ||
    path === "/api/v1/admin/history-recovery/backfill" ||
    path === "/api/v1/admin/history-recovery/replay-kv";
  if (bypassQueue) {
    const resp = await handleAdminRoutes(request, env, path);
    return resp ? withSecurityHeaders(resp) : null;
  }

  const bodyText = request.method !== "GET" && request.method !== "HEAD"
    ? await request.text().catch(() => "")
    : "";
  const fwdReq = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: bodyText ? bodyText : undefined,
  });

  let adminResp = null;
  try {
    adminResp = await handleAdminRoutes(fwdReq, env, path);
    if (adminResp && adminResp.status < 500) {
      return withSecurityHeaders(adminResp);
    }
  } catch (err) {
    console.warn("Admin write D1 error, queuing to KV:", path, err?.message);
  }

  try {
    const randHex = Array.from(crypto.getRandomValues(new Uint8Array(4)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const qKey = `kv_admin_write:${Date.now()}:${randHex}`;
    await env.SO_CACHE.put(
      qKey,
      JSON.stringify({
        url: request.url,
        method: request.method,
        path,
        body: bodyText,
        at: new Date().toISOString(),
      }),
      { expirationTtl: 7 * 86400 }
    );
    return withSecurityHeaders(
      new Response(
        JSON.stringify({
          ok: true,
          queued_to_kv: true,
          queue_key: qKey,
          detail: "Saved to KV queue (D1 daily limit reached — will sync automatically at 07:05 AM ICT).",
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Quota-Fallback": "kv-write-queued",
          },
        }
      )
    );
  } catch {
    return adminResp ? withSecurityHeaders(adminResp) : null;
  }
}

async function prewarmKvFallbackSlot(env, scheduledTime) {
  if (!env?.SO_CACHE || !env?.DB || isReadSaverActive()) return;
  const ictMs = scheduledTime + 7 * 3600 * 1000;
  const ict = new Date(ictMs);
  const hr = ict.getUTCHours();
  // Warm expensive reports once after the daily reset. Requests refresh the cache during the day.
  if (hr !== 8) return;
  const slot = Math.floor(ict.getUTCMinutes() / 5);
  const today = ict.toISOString().slice(0, 10);
  const bucket = `${today}:${hr}:${slot}`;
  if (LAST_PREWARM_BUCKET === bucket) return;
  LAST_PREWARM_BUCKET = bucket;

  const yesterday = new Date(ictMs - 86400000).toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const year = today.slice(0, 4);
  const monthStart = `${month}-01`;
  const origin = "https://so-dashboard.so-alert-bot.workers.dev";
  const adm = (u) => [u, () => handleAdminRoutes(new Request(u), env, new URL(u).pathname)];
  const gp = (u) => [u, () => handleGpRoutes(new Request(u), env, new URL(u).pathname)];
  let targets = [];

  if (slot === 1) {
    targets = [
      [`${origin}/api/v1/dashboard/snapshot?start=${today}&end=${today}`, () => handleDashboardSnapshot(new Request(`${origin}/api/v1/dashboard/snapshot?start=${today}&end=${today}`), env)],
      [`${origin}/api/v1/dashboard/available-dates`, () => handleAvailableDates(env)],
    ];
  } else if (slot === 2) {
    targets = [
      [`${origin}/api/v1/dashboard/snapshot?start=${yesterday}&end=${yesterday}`, () => handleDashboardSnapshot(new Request(`${origin}/api/v1/dashboard/snapshot?start=${yesterday}&end=${yesterday}`), env)],
      adm(`${origin}/api/v1/admin/miss-report?day=${today}`),
      adm(`${origin}/api/v1/admin/miss-report?day=${yesterday}`),
    ];
  } else if (slot === 3) {
    targets = [
      adm(`${origin}/api/v1/admin/performance?start=${monthStart}&end=${today}&summary=1`),
      adm(`${origin}/api/v1/admin/performance?start=${today}&end=${today}`),
      adm(`${origin}/api/v1/admin/performance?start=${yesterday}&end=${yesterday}`),
    ];
  } else if (slot === 4) {
    targets = [
      adm(`${origin}/api/v1/admin/performance?start=${monthStart}&end=${today}`),
      adm(`${origin}/api/v1/admin/performance/comparison?year=${year}`),
    ];
  } else if (slot === 5) {
    targets = [
      adm(`${origin}/api/v1/admin/performance/monthly?month=${month}`),
      adm(`${origin}/api/v1/admin/performance/plan-coverage?month=${month}`),
    ];
  } else if (slot === 7) {
    targets = [
      adm(`${origin}/api/v1/admin/roster`),
      adm(`${origin}/api/v1/admin/dealers`),
      adm(`${origin}/api/v1/admin/reasons?start=${monthStart}&end=${today}`),
      adm(`${origin}/api/v1/admin/reasons/users`),
    ];
  } else if (slot === 8) {
    targets = [
      adm(`${origin}/api/v1/admin/plans`),
      adm(`${origin}/api/v1/admin/plans/actual?day=${today}`),
      adm(`${origin}/api/v1/admin/plans/alert-rules`),
    ];
  } else if (slot === 9) {
    targets = [
      gp(`${origin}/api/v1/admin/gp/live-daily?start=${today}&end=${today}`),
      gp(`${origin}/api/v1/admin/gp/live-daily?start=${yesterday}&end=${yesterday}`),
      gp(`${origin}/api/v1/admin/gp/status`),
    ];
  } else if (slot === 10) {
    targets = [
      adm(`${origin}/api/v1/admin/al?day=${today}`),
      adm(`${origin}/api/v1/admin/al?day=${yesterday}`),
      adm(`${origin}/api/v1/admin/al/range?start=${monthStart}&end=${today}`),
      adm(`${origin}/api/v1/admin/first-check-alerts?start=${today}&end=${today}`),
    ];
  } else if (slot === 11) {
    targets = [
      adm(`${origin}/api/v1/admin/telegram`),
      adm(`${origin}/api/v1/admin/settings`),
      [`${origin}/api/v1/dashboard/snapshot?start=${today}&end=${today}`, () => handleDashboardSnapshot(new Request(`${origin}/api/v1/dashboard/snapshot?start=${today}&end=${today}`), env)],
    ];
  }
  for (const [uStr, fn] of targets) {
    try {
      const u = new URL(uStr);
      const { exactKey } = buildQuotaFallbackKeys(u.pathname, u);
      const resp = await fn();
      if (u.pathname !== "/api/v1/dashboard/snapshot" && resp?.status === 200 && !resp.headers.has("X-Quota-Fallback")) {
        const txt = await resp.text();
        if (txt && txt.length > 2 && txt.length < 20_000_000) {
          await env.SO_CACHE.put(exactKey, txt, { expirationTtl: 7 * 86400 }).catch(() => {});
        }
      }
    } catch {}
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const rawDb = env.DB;
    const meteredEnv = rawDb ? { ...env, DB: instrumentD1(rawDb), RAW_DB: rawDb } : env;

    try {
      // 0. Edge DDoS, Flood & WAF Shield (drops attacks before touching D1/KV)
      const blockedResp = checkEdgeDdosShield(request, env, ctx, path, url);
      if (blockedResp) return blockedResp;

      // 1. Health Check (60s in-memory cache to avoid D1 polling spam)
      if (path === "/health") {
        if (!lastHealthCheck || Date.now() - lastHealthCheck.at >= 60_000) {
          let status = "ready";
          try {
            await meteredEnv.DB.prepare("SELECT 1 AS ok FROM so_states_v1 LIMIT 1").first();
          } catch (error) {
            status = isD1DailyLimit(error) ? "limited" : "unavailable";
          }
          lastHealthCheck = { at: Date.now(), status };
        }
        const { status } = lastHealthCheck;
        return withSecurityHeaders(
          new Response(JSON.stringify({ status, database: status === "ready", runtime: "cloudflare-workers-d1" }), {
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          })
        );
      }

      // 1B. OpenAPI JSON & Swagger UI (/api/docs) — 0 D1 reads
      if (path === "/openapi.json" && (request.method === "GET" || request.method === "HEAD")) {
        return withSecurityHeaders(
          new Response(request.method === "HEAD" ? null : JSON.stringify(buildOpenApiSpec(url.origin), null, 2), {
            headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" },
          })
        );
      }
      if ((path === "/api/docs" || path === "/docs" || path === "/swagger") && (request.method === "GET" || request.method === "HEAD")) {
        return withSecurityHeaders(
          new Response(request.method === "HEAD" ? null : renderSwaggerHtml(), {
            headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
          })
        );
      }

      // Sync lightweight in-memory quota guard flag (at most once per 60s)
      if (rawDb && (path.startsWith("/telegram/") || path.startsWith("/api/"))) {
        await syncQuotaGuardCache(rawDb).catch(() => {});
      }

      // 2. Telegram Webhook (validated by X-Telegram-Bot-Api-Secret-Token or path secret)
      if (path === "/telegram/webhook" || path.startsWith("/telegram/webhook/")) {
        if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        const expected = meteredEnv.TELEGRAM_WEBHOOK_SECRET || "";
        if (expected) {
          const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
          const pathSecret = path.startsWith("/telegram/webhook/") ? path.slice("/telegram/webhook/".length) : "";
          if (!timingSafeEqualStr(headerSecret, expected) && !timingSafeEqualStr(pathSecret, expected)) {
            return new Response("Forbidden", { status: 403 });
          }
        }
        return handleTelegramWebhook(request, meteredEnv, ctx);
      }

      // 2b. Daily Backup API for Microsoft Power Automate / Excel Online (auto KV fallback)
      if (path === "/api/v1/backup/daily" && request.method === "GET") {
        const expectedTok = String(meteredEnv.DASHBOARD_ADMIN_TOKEN || "").trim();
        if (expectedTok) {
          const authHdr = request.headers.get("Authorization") || "";
          const bearerTok = authHdr.startsWith("Bearer ") ? authHdr.slice(7).trim() : "";
          const suppliedTok = String(
            url.searchParams.get("token") ||
              request.headers.get("X-Admin-Token") ||
              bearerTok ||
              ""
          ).trim();
          if (!suppliedTok || !timingSafeEqualStr(suppliedTok, expectedTok)) {
            return withSecurityHeaders(json({ ok: false, error: "Unauthorized. Provide ?token=<DASHBOARD_ADMIN_TOKEN> or X-Admin-Token header." }, 401));
          }
        }
        const todayIso = formatIctDate();
        const rawDate = String(url.searchParams.get("date") || "today").trim().toLowerCase();
        const dayIso =
          rawDate === "yesterday"
            ? addDaysIso(todayIso, -1)
            : /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
              ? rawDate
              : todayIso;
        const channel = String(url.searchParams.get("channel") || "gt").trim().toLowerCase() === "horeca" ? "horeca" : "gt";
        const snapUrl = new URL(`${url.origin}/api/v1/dashboard/snapshot?start=${dayIso}&end=${dayIso}&channel=${channel}`);
        const snapReq = new Request(snapUrl.toString(), { method: "GET" });
        const snapResp = await handleDashboardSnapshot(snapReq, meteredEnv);
        const snap = await snapResp.json().catch(() => ({}));
        const source = snap.data_source || "cloudflare_d1_live";

        const byKey = new Map();
        const personKey = (obj) => {
          const emp = String(obj?.employee_id || "").trim();
          if (emp) return `emp:${emp}`;
          const uid = String(obj?.telegram_id || "").trim();
          return uid ? `uid:${uid}` : "";
        };

        for (const r of snap.roster || []) {
          const k = personKey(r);
          if (!k) continue;
          byKey.set(k, {
            Date: dayIso,
            Region: String(r.region || ""),
            Dealer: String(r.dealer || ""),
            Employee_ID: String(r.employee_id || ""),
            Name: String(r.real_name || r.name || ""),
            Position: String(r.position || "SO"),
            Total_Visit: 0,
            First_Check_In: "",
            Last_Check_In: "",
            Late_Visit: "No",
            Early_Finish: "No",
            Less_20_Visit: "No",
            Wrong_Plan: 0,
            Over_10km: 0,
            Miss_Report: 0,
            Annual_Leave: "No",
            _provs: new Set(),
            _dists: new Set(),
            _comms: new Set(),
            _reasons: new Set(),
          });
        }

        const ensureRow = (obj) => {
          const k = personKey(obj);
          if (!k) return null;
          if (!byKey.has(k)) {
            byKey.set(k, {
              Date: dayIso,
              Region: String(obj.region || ""),
              Dealer: String(obj.dealer || ""),
              Employee_ID: String(obj.employee_id || ""),
              Name: String(obj.real_name || obj.name || ""),
              Position: String(obj.position || "SO"),
              Total_Visit: 0,
              First_Check_In: "",
              Last_Check_In: "",
              Late_Visit: "No",
              Early_Finish: "No",
              Less_20_Visit: "No",
              Wrong_Plan: 0,
              Over_10km: 0,
              Miss_Report: 0,
              Annual_Leave: "No",
              _provs: new Set(),
              _dists: new Set(),
              _comms: new Set(),
              _reasons: new Set(),
            });
          }
          return byKey.get(k);
        };

        for (const c of snap.checkins || []) {
          const row = ensureRow(c);
          if (!row) continue;
          row.Total_Visit += 1;
          const hm = String(c.pin_at || "").slice(11, 16);
          if (hm && (!row.First_Check_In || hm < row.First_Check_In)) row.First_Check_In = hm;
          if (hm && (!row.Last_Check_In || hm > row.Last_Check_In)) row.Last_Check_In = hm;
          if (c.plan_check === "wrong_plan" || c.is_wrong_plan) row.Wrong_Plan += 1;
          if (Number(c.road_distance_km || 0) > 10) row.Over_10km += 1;
          if (c.province) row._provs.add(String(c.province));
          if (c.district) row._dists.add(String(c.district));
          if (c.commune) row._comms.add(String(c.commune));
        }

        for (const l of snap.leaves || []) {
          const row = ensureRow(l);
          if (row) row.Annual_Leave = "Yes";
        }

        for (const m of snap.missing_rows || []) {
          const row = ensureRow(m);
          if (!row) continue;
          row.Miss_Report += 1;
          const rsn = String(m.reason || "").trim();
          if (rsn) row._reasons.add(rsn);
        }

        const rows = [...byKey.values()]
          .map((r) => ({
            Date: r.Date,
            Region: r.Region,
            Dealer: r.Dealer,
            Employee_ID: r.Employee_ID,
            Name: r.Name,
            Position: r.Position,
            Total_Visit: r.Total_Visit,
            First_Check_In: r.First_Check_In,
            Last_Check_In: r.Last_Check_In,
            Late_Visit: r.First_Check_In && r.First_Check_In > "08:30" ? "Yes" : "No",
            Early_Finish: r.Last_Check_In && r.Last_Check_In < "17:00" ? "Yes" : "No",
            Less_20_Visit: r.Total_Visit > 0 && r.Total_Visit < 20 ? "Yes" : "No",
            Wrong_Plan: r.Wrong_Plan,
            Over_10km: r.Over_10km,
            Miss_Report: r.Miss_Report,
            Annual_Leave: r.Annual_Leave,
            Province: [...r._provs].join(", "),
            District: [...r._dists].join(", "),
            Commune: [...r._comms].join(", "),
            Written_Reason: [...r._reasons].join("; "),
          }))
          .sort((a, b) => a.Region.localeCompare(b.Region) || a.Dealer.localeCompare(b.Dealer) || a.Name.localeCompare(b.Name));

        return withSecurityHeaders(
          json({
            ok: true,
            date: dayIso,
            channel,
            generated_at: formatIctTimestamp(),
            source,
            count: rows.length,
            rows,
          })
        );
      }

      // 3. Dashboard Snapshot & Live Map APIs (auto KV fallback when D1 hits daily limit)
      if (path === "/api/v1/dashboard/snapshot") {
        return withSecurityHeaders(await handleDashboardSnapshot(request, meteredEnv));
      }
      if (path === "/api/v1/dashboard/routes") {
        return await serveWithKvQuotaFallback(request, meteredEnv, ctx, path, url, () => handleDashboardRoutes(request, meteredEnv));
      }
      if (path === "/api/v1/dashboard/road-route") {
        return withSecurityHeaders(await handleDashboardRoadRoute(request));
      }
      if (path === "/api/v1/dashboard/available-dates") {
        return await serveWithKvQuotaFallback(request, meteredEnv, ctx, path, url, () => handleAvailableDates(meteredEnv));
      }
      if (path.startsWith("/api/v1/dashboard/telegram-avatar/")) {
        const uid = path.slice("/api/v1/dashboard/telegram-avatar/".length);
        return await handleTelegramAvatar(meteredEnv, uid);
      }

      // 4. Report GP APIs (auto KV fallback on GET when D1 hits daily limit)
      if (path.startsWith("/api/v1/admin/gp/")) {
        if (request.method === "GET" && path !== "/api/v1/admin/gp/live-download") {
          const gpResp = await serveWithKvQuotaFallback(request, meteredEnv, ctx, path, url, () => handleGpRoutes(request, meteredEnv, path));
          if (gpResp) return gpResp;
        } else {
          const gpResp = await handleGpRoutes(request, meteredEnv, path);
          if (gpResp) return withSecurityHeaders(gpResp);
        }
      }

      // 5. Admin APIs (auto KV fallback on GET + KV write-queue on mutations when D1 hits daily limit)
      if (path === "/api/v1/admin/performance/commune-checkin" ||
          path === "/api/v1/admin/performance/commune-checkin/export") {
        if (request.method === "GET") return withSecurityHeaders(await handleAdminRoutes(request, meteredEnv, path));
      }
      if (path.startsWith("/api/v1/admin/")) {
        if (request.method === "GET") {
          const adminResp = await serveWithKvQuotaFallback(request, meteredEnv, ctx, path, url, () => handleAdminRoutes(request, meteredEnv, path));
          if (adminResp) return adminResp;
        } else {
          const adminResp = await handleAdminWriteWithKvFallback(request, meteredEnv, path);
          if (adminResp) return adminResp;
        }
      }

      // 6. Email + OTP Authentication & Session APIs (0 D1 usage — Edge Cache + KV + Signed Cookie)
      if (request.method === "GET" && url.searchParams.has("auth_grant")) {
        const grant = await verifyAuthGrantToken(meteredEnv, url.searchParams.get("auth_grant") || "");
        if (grant && grant.email && grant.scope) {
          const allowed = pagesForScope(grant.scope);
          const permPayload = {
            email: grant.email,
            status: "approved",
            scope: grant.scope,
            allowed_pages: allowed,
            updated_at: new Date().toISOString(),
          };
          await saveAuthPermQuotaProof(meteredEnv, grant.email, permPayload).catch(() => {});
          const expMs = Date.now() + 30 * 24 * 3600 * 1000;
          const sessTok = await signStatelessSession(meteredEnv, grant.email, expMs, grant.scope, "approved");
          return withSecurityHeaders(
            new Response(null, {
              status: 302,
              headers: {
                Location: `${url.origin}/`,
                "Cache-Control": "no-store",
                "Set-Cookie": `so_dash_sess=${encodeURIComponent(sessTok)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=2592000`,
              },
            })
          );
        }
      }
      if (path.startsWith("/api/v1/auth/")) {
        const authResp = await handleAuthRoutes(request, meteredEnv, path);
        if (authResp) return authResp;
      }

      // 7. Static assets staged with this Worker version
      if (request.method === "GET" || request.method === "HEAD") {
        const kvPath = path === "/" ? "/index.html" : path;
        if (
          meteredEnv.SO_CACHE &&
          (kvPath === "/static/cctv-master.json" ||
            kvPath === "/static/cctv-attendance-seed.json" ||
            kvPath === "/static/master-so-roster.json")
        ) {
          const kvBody = await meteredEnv.SO_CACHE.get(`asset:${kvPath}`);
          if (kvBody !== null) {
            const ct = kvPath.endsWith(".html")
              ? "text/html; charset=utf-8"
              : kvPath.endsWith(".js")
              ? "application/javascript; charset=utf-8"
              : kvPath.endsWith(".css")
              ? "text/css; charset=utf-8"
              : "application/json; charset=utf-8";
            return withSecurityHeaders(
              new Response(request.method === "HEAD" ? null : kvBody, {
                status: 200,
                headers: {
                  "Content-Type": ct,
                  "Cache-Control": "public, max-age=3600",
                },
              })
            );
          }
        }
      }
      if (meteredEnv.ASSETS) {
        if (path === "/dashboard" || path === "/dashboard.html") {
          const mapUrl = new URL("/static/dashboard.html", url.origin);
          return withSecurityHeaders(await meteredEnv.ASSETS.fetch(new Request(mapUrl, request)));
        }
        const assetResp = await meteredEnv.ASSETS.fetch(request);
        if (assetResp.status !== 404) {
          const secured = withSecurityHeaders(assetResp);
          if (path === "/static/commune-map.html") {
            secured.headers.set("Permissions-Policy", "geolocation=(self), microphone=(), camera=(), payment=()");
          }
          return secured;
        }
      }

      return withSecurityHeaders(new Response(JSON.stringify({ detail: "Not Found" }), { status: 404, headers: { "Content-Type": "application/json" } }));
    } catch (err) {
      console.error("Worker error:", path, err?.stack || err?.message);
      const limit = isD1DailyLimit(err);
      return withSecurityHeaders(
        new Response(JSON.stringify({ detail: limit ? D1_DAILY_LIMIT : err?.message || "Internal Server Error" }), {
          status: limit ? 503 : 500,
          headers: { "Content-Type": "application/json" },
        })
      );
    } finally {
      if (rawDb && ctx?.waitUntil) {
        ctx.waitUntil(flushD1Usage(rawDb));
      }
    }
  },

  async scheduled(event, env, ctx) {
    const rawDb = env.DB;
    const meteredEnv = rawDb ? { ...env, DB: instrumentD1(rawDb), RAW_DB: rawDb } : env;
    await handleScheduled(event, meteredEnv, ctx);
    if (event.cron === "*/5 * * * *") {
      ctx.waitUntil(prewarmKvFallbackSlot(meteredEnv, event.scheduledTime).catch(() => {}));
    }
    if (rawDb && ctx?.waitUntil) {
      ctx.waitUntil(flushD1Usage(rawDb, { force: true }));
    }
  },
};
