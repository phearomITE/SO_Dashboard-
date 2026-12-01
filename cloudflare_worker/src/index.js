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

      // 6. Auth session helper (same-origin open dashboard session)
      if (path === "/api/v1/auth/session") {
        return withSecurityHeaders(
          new Response(JSON.stringify({ authenticated: true, role: "admin", email: meteredEnv.DASHBOARD_ADMIN_EMAIL || "raphearom098@gmail.com" }), {
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          })
        );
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
