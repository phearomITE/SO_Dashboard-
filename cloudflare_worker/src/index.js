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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // 1. Health Check
      if (path === "/health") {
        const row = await env.DB.prepare("SELECT 1 AS ok").first();
        return withSecurityHeaders(
          new Response(JSON.stringify({ status: "ready", database: row?.ok === 1, runtime: "cloudflare-workers-d1" }), {
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          })
        );
      }

      // 2. Telegram Webhook (validated by X-Telegram-Bot-Api-Secret-Token or path secret)
      if (path === "/telegram/webhook" || path.startsWith("/telegram/webhook/")) {
        if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        const expected = env.TELEGRAM_WEBHOOK_SECRET || "";
        if (expected) {
          const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
          const pathSecret = path.startsWith("/telegram/webhook/") ? path.slice("/telegram/webhook/".length) : "";
          if (!timingSafeEqualStr(headerSecret, expected) && !timingSafeEqualStr(pathSecret, expected)) {
            return new Response("Forbidden", { status: 403 });
          }
        }
        return handleTelegramWebhook(request, env, ctx);
      }

      // 3. Dashboard Snapshot & Live Map APIs
      if (path === "/api/v1/dashboard/snapshot") {
        return withSecurityHeaders(await handleDashboardSnapshot(request, env));
      }
      if (path === "/api/v1/dashboard/routes") {
        return withSecurityHeaders(await handleDashboardRoutes(request, env));
      }
      if (path === "/api/v1/dashboard/road-route") {
        return withSecurityHeaders(await handleDashboardRoadRoute(request));
      }
      if (path === "/api/v1/dashboard/available-dates") {
        return withSecurityHeaders(await handleAvailableDates(env));
      }
      if (path.startsWith("/api/v1/dashboard/telegram-avatar/")) {
        const uid = path.slice("/api/v1/dashboard/telegram-avatar/".length);
        return await handleTelegramAvatar(env, uid);
      }

      // 4. Report GP APIs
      if (path.startsWith("/api/v1/admin/gp/")) {
        const gpResp = await handleGpRoutes(request, env, path);
        if (gpResp) return withSecurityHeaders(gpResp);
      }

      // 5. Admin APIs
      if (path.startsWith("/api/v1/admin/")) {
        const adminResp = await handleAdminRoutes(request, env, path);
        if (adminResp) return withSecurityHeaders(adminResp);
      }

      // 6. Auth session helper (same-origin open dashboard session)
      if (path === "/api/v1/auth/session") {
        return withSecurityHeaders(
          new Response(JSON.stringify({ authenticated: true, role: "admin", email: env.DASHBOARD_ADMIN_EMAIL || "raphearom098@gmail.com" }), {
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          })
        );
      }

      // 7. Static Assets (React Admin Dashboard + Legacy Live Map iframe /static/dashboard.html)
      if (env.ASSETS) {
        if (path === "/dashboard" || path === "/dashboard.html") {
          const mapUrl = new URL("/static/dashboard.html", url.origin);
          return withSecurityHeaders(await env.ASSETS.fetch(new Request(mapUrl, request)));
        }
        const assetResp = await env.ASSETS.fetch(request);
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
    }
  },

  async scheduled(event, env, ctx) {
    await handleScheduled(event, env, ctx);
  },
};
