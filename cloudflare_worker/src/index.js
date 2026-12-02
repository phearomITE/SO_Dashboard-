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
import { flushD1Usage, instrumentD1, syncQuotaGuardCache } from "./db.js";

function withSecurityHeaders(resp) {
  const headers = new Headers(resp.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "SAMEORIGIN");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers });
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
]);

function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function roleForEmail(email) {
  return FULL_ACCESS_EMAILS.has(normalizeEmail(email)) ? "admin" : "cctv_viewer";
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

async function handleAuthRoutes(request, env, path) {
  const method = request.method.toUpperCase();
  const kv = env.SO_CACHE;
  const json = (obj, status = 200, extraHeaders = {}) =>
    withSecurityHeaders(
      new Response(JSON.stringify(obj), {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders },
      })
    );

  if (path === "/api/v1/auth/session" && method === "GET") {
    const token = getSessionToken(request);
    if (!token || !kv) return json({ authenticated: false, email: null, role: null });
    const raw = await kv.get(`auth_sess:${token}`);
    if (!raw) return json({ authenticated: false, email: null, role: null });
    try {
      const sess = JSON.parse(raw);
      const email = normalizeEmail(sess.email);
      return json({
        authenticated: true,
        email,
        role: roleForEmail(email),
        expires_at: sess.expires_at || null,
      });
    } catch {
      return json({ authenticated: false, email: null, role: null });
    }
  }

  if (path === "/api/v1/auth/request-code" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const email = normalizeEmail(body?.email);
    if (!isValidEmail(email)) {
      return json({ detail: "Please enter a valid email address." }, 422);
    }
    if (!kv) return json({ detail: "Auth KV storage is not configured." }, 500);

    const code = randomDigits(6);
    const expiresAt = Date.now() + 10 * 60 * 1000;
    await kv.put(`auth_otp:${email}`, JSON.stringify({ code, email, expiresAt, attempts: 0 }), { expirationTtl: 600 });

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
    if (!kv) return json({ detail: "Auth KV storage is not configured." }, 500);
    const raw = await kv.get(`auth_otp:${email}`);
    if (!raw) return json({ detail: "Verification code expired or not requested. Please request a new code." }, 400);
    const rec = JSON.parse(raw);
    if (Date.now() > Number(rec.expiresAt || 0)) {
      await kv.delete(`auth_otp:${email}`);
      return json({ detail: "Verification code expired. Please request a new code." }, 400);
    }
    if (!timingSafeEqualStr(rec.code, code)) {
      const attempts = Number(rec.attempts || 0) + 1;
      if (attempts >= 5) {
        await kv.delete(`auth_otp:${email}`);
        return json({ detail: "Too many incorrect attempts. Please request a new code." }, 429);
      }
      await kv.put(`auth_otp:${email}`, JSON.stringify({ ...rec, attempts }), { expirationTtl: 600 });
      return json({ detail: "Incorrect verification code. Please try again." }, 401);
    }

    await kv.delete(`auth_otp:${email}`);
    const token = randomHex(24);
    const role = roleForEmail(email);
    const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    await kv.put(`auth_sess:${token}`, JSON.stringify({ email, role, expires_at: expiresAt }), { expirationTtl: 7 * 24 * 3600 });

    return json(
      { authenticated: true, email, role, token, expires_at: expiresAt },
      200,
      { "Set-Cookie": `so_dash_sess=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=604800` }
    );
  }

  if (path === "/api/v1/auth/logout" && method === "POST") {
    const token = getSessionToken(request);
    if (token && kv) await kv.delete(`auth_sess:${token}`);
    return json(
      { ok: true, authenticated: false },
      200,
      { "Set-Cookie": "so_dash_sess=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0" }
    );
  }

  return null;
}

let LAST_HEALTH_OK_TS = 0;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const rawDb = env.DB;
    const meteredEnv = rawDb ? { ...env, DB: instrumentD1(rawDb), RAW_DB: rawDb } : env;

    try {
      // 1. Health Check (60s in-memory cache to avoid D1 polling spam)
      if (path === "/health") {
        let ok = Date.now() - LAST_HEALTH_OK_TS < 60_000;
        if (!ok) {
          const row = await meteredEnv.DB.prepare("SELECT 1 AS ok").first();
          ok = row?.ok === 1;
          if (ok) LAST_HEALTH_OK_TS = Date.now();
        }
        return withSecurityHeaders(
          new Response(JSON.stringify({ status: "ready", database: ok, runtime: "cloudflare-workers-d1" }), {
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          })
        );
      }

      // Sync lightweight in-memory quota guard flag (at most once per 60s)
      if (rawDb && (path.startsWith("/telegram/") || path.startsWith("/api/"))) {
        await syncQuotaGuardCache(rawDb);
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

      // 3. Dashboard Snapshot & Live Map APIs
      if (path === "/api/v1/dashboard/snapshot") {
        return withSecurityHeaders(await handleDashboardSnapshot(request, meteredEnv));
      }
      if (path === "/api/v1/dashboard/routes") {
        return withSecurityHeaders(await handleDashboardRoutes(request, meteredEnv));
      }
      if (path === "/api/v1/dashboard/road-route") {
        return withSecurityHeaders(await handleDashboardRoadRoute(request));
      }
      if (path === "/api/v1/dashboard/available-dates") {
        return withSecurityHeaders(await handleAvailableDates(meteredEnv));
      }
      if (path.startsWith("/api/v1/dashboard/telegram-avatar/")) {
        const uid = path.slice("/api/v1/dashboard/telegram-avatar/".length);
        return await handleTelegramAvatar(meteredEnv, uid);
      }

      // 4. Report GP APIs
      if (path.startsWith("/api/v1/admin/gp/")) {
        const gpResp = await handleGpRoutes(request, meteredEnv, path);
        if (gpResp) return withSecurityHeaders(gpResp);
      }

      // 5. Admin APIs
      if (path.startsWith("/api/v1/admin/")) {
        const adminResp = await handleAdminRoutes(request, meteredEnv, path);
        if (adminResp) return withSecurityHeaders(adminResp);
      }

      // 6. Email + OTP Authentication & Session APIs (0 D1 usage — stored in KV)
      if (path.startsWith("/api/v1/auth/")) {
        const authResp = await handleAuthRoutes(request, meteredEnv, path);
        if (authResp) return authResp;
      }

      // 7. Static Assets (KV-synced latest build + Cloudflare ASSETS fallback)
      if (meteredEnv.SO_CACHE && (request.method === "GET" || request.method === "HEAD")) {
        const kvPath = path === "/" ? "/index.html" : path;
        if (
          kvPath === "/index.html" ||
          kvPath.startsWith("/assets/index-") ||
          kvPath === "/static/cctv-master.json" ||
          kvPath === "/static/master-so-roster.json"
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
                  "Cache-Control": kvPath === "/index.html" ? "no-cache" : "public, max-age=3600",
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
        if (assetResp.status !== 404) return withSecurityHeaders(assetResp);
      }

      return withSecurityHeaders(new Response(JSON.stringify({ detail: "Not Found" }), { status: 404, headers: { "Content-Type": "application/json" } }));
    } catch (err) {
      console.error("Worker error:", path, err?.stack || err?.message);
      return withSecurityHeaders(
        new Response(JSON.stringify({ detail: err?.message || "Internal Server Error" }), {
          status: 500,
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
    if (rawDb && ctx?.waitUntil) {
      ctx.waitUntil(flushD1Usage(rawDb, { force: true }));
    }
  },
};
