// Enterprise OpenAPI 3.0.3 Specification & Swagger UI (/api/docs) for SO Alert Bot & Admin Dashboard

const TAG_GROUPS = [
  { name: "Authentication", description: "Email login, 30-day HMAC session inspection, and logout" },
  { name: "Dashboard", description: "Live Map Check In snapshots, routes, and available dates" },
  { name: "Performance", description: "Operations overview, Commune visits, Monthly Matrix, Issue Comparison, and Plan Coverage" },
  { name: "Roster", description: "Master SO/SS sales team directory management" },
  { name: "PlanSale", description: "Daily commune plans, outlet targets, and alert rules" },
  { name: "AnnualLeave", description: "Annual Leave / Day Off single-day & date-range management" },
  { name: "MissReport", description: "Missing report tracking, written reasons, and first-check alerts" },
  { name: "ReasonSummary", description: "Categorized SO reasons & export endpoints" },
  { name: "Dealer", description: "Dealer master list and GPS origin overrides" },
  { name: "CCTV", description: "CCTV overview & map dataset management" },
  { name: "ReportGP", description: "Live Report GP analytics & styled Excel (.xlsx) downloads" },
  { name: "HistoryRecovery", description: "Telethon history backfill and Cloudflare KV auto-queue replay" },
  { name: "Telegram", description: "Execution groups, central topic routing, and webhook control" },
  { name: "Settings", description: "Bot control, alert intervals, Cambodia public holidays, and audit logs" },
  { name: "System", description: "Service health & edge status" },
];

function okResp(desc, schemaRef) {
  return {
    description: desc,
    content: {
      "application/json": {
        schema: { $ref: `#/components/schemas/${schemaRef}` },
      },
    },
  };
}

function jsonBody(schemaRef, required = true) {
  return {
    required,
    content: {
      "application/json": {
        schema: { $ref: `#/components/schemas/${schemaRef}` },
      },
    },
  };
}

function qParam(name, schemaType = "string", desc = "") {
  return { name, in: "query", required: false, description: desc, schema: { type: schemaType } };
}

function pParam(name, desc = "") {
  return { name, in: "path", required: true, description: desc, schema: { type: "string" } };
}

export function buildOpenApiSpec(origin = "https://so-dashboard.so-alert-bot.workers.dev") {
  return {
    openapi: "3.0.3",
    info: {
      title: "KHB SO Alert Bot & Operations Dashboard API",
      version: "1.0.0",
      description:
        "Enterprise Sales Field Survey, Live GPS Tracking, Telegram Compliance Automation, Performance Analytics, and Report GP API.",
    },
    servers: [
      { url: origin, description: "Current Environment" },
      { url: "https://kobo-api.chip.com", description: "Company Production (KHB-KOBO-PRD01)" },
    ],
    tags: TAG_GROUPS,
    paths: {
      "/api/v1/auth/login": {
        post: {
          tags: ["Authentication"],
          summary: "Sign in with email directly (returns 30-day session token & allowed pages)",
          requestBody: jsonBody("AuthLoginRequest"),
          responses: { 200: okResp("Authenticated", "AuthSessionResponse"), 422: okResp("Invalid email", "ErrorResponse") },
        },
      },
      "/api/v1/auth/session": {
        get: {
          tags: ["Authentication"],
          summary: "Inspect current authenticated session & page permissions",
          security: [{ BearerAuth: [] }],
          responses: { 200: okResp("Session state", "AuthSessionResponse") },
        },
      },
      "/api/v1/auth/logout": {
        post: {
          tags: ["Authentication"],
          summary: "Sign out and clear session cookie",
          responses: { 200: okResp("Signed out", "BaseResponse") },
        },
      },
      "/api/v1/dashboard/snapshot": {
        get: {
          tags: ["Dashboard"],
          summary: "Live Map Check In snapshot (pins, KPIs, AL, miss reports, dealers, roster)",
          parameters: [qParam("start", "string", "YYYY-MM-DD"), qParam("end", "string", "YYYY-MM-DD")],
          responses: { 200: okResp("Dashboard snapshot", "DashboardSnapshotResponse") },
        },
      },
      "/api/v1/dashboard/routes": {
        get: {
          tags: ["Dashboard"],
          summary: "Route leg list for selected date",
          parameters: [qParam("day", "string", "YYYY-MM-DD")],
          responses: { 200: okResp("Routes", "BaseResponse") },
        },
      },
      "/api/v1/dashboard/road-route": {
        get: {
          tags: ["Dashboard"],
          summary: "Road driving geometry & total distance between GPS coordinates",
          parameters: [qParam("coords", "string", "lon,lat;lon,lat;...")],
          responses: { 200: okResp("Road route", "BaseResponse") },
        },
      },
      "/api/v1/dashboard/available-dates": {
        get: {
          tags: ["Dashboard"],
          summary: "Dates containing recorded check-ins",
          responses: { 200: okResp("Dates list", "BaseResponse") },
        },
      },
      "/api/v1/admin/performance": {
        get: {
          tags: ["Performance"],
          summary: "Operations overview analytics & Commune visit breakdown",
          parameters: [
            qParam("start", "string", "YYYY-MM-DD"),
            qParam("end", "string", "YYYY-MM-DD"),
            qParam("region", "string", "R1..R8"),
            qParam("dealer", "string", "Dealer code"),
            qParam("summary", "string", "Set '1' for lightweight overview summary"),
          ],
          responses: { 200: okResp("Performance analytics", "PerformanceSummaryResponse") },
        },
      },
      "/api/v1/admin/performance/monthly": {
        get: {
          tags: ["Performance"],
          summary: "Monthly Visit Matrix (31-day SO Visit/Start/Finish/Late/Early)",
          parameters: [qParam("month", "string", "YYYY-MM"), qParam("region"), qParam("dealer")],
          responses: { 200: okResp("Monthly matrix", "BaseResponse") },
        },
      },
      "/api/v1/admin/performance/comparison": {
        get: {
          tags: ["Performance"],
          summary: "Comparison Issue Monthly (MoM % Change & categorized written reasons)",
          parameters: [qParam("year", "integer", "YYYY")],
          responses: { 200: okResp("Annual comparison", "BaseResponse") },
        },
      },
      "/api/v1/admin/performance/plan-coverage": {
        get: {
          tags: ["Performance"],
          summary: "Plan Coverage & Daily Visit (2026-MM) with Missed/Wrong Plan",
          parameters: [qParam("month", "string", "YYYY-MM"), qParam("region"), qParam("dealer")],
          responses: { 200: okResp("Plan coverage matrix", "BaseResponse") },
        },
      },
      "/api/v1/admin/roster": {
        get: {
          tags: ["Roster"],
          summary: "List all active SO/SS roster members",
          responses: { 200: okResp("Roster list", "RosterListResponse") },
        },
        post: {
          tags: ["Roster"],
          summary: "Create or update an SO/SS roster member",
          requestBody: jsonBody("RosterMember"),
          responses: { 200: okResp("Saved", "BaseResponse") },
        },
      },
      "/api/v1/admin/roster/sync-master": {
        post: {
          tags: ["Roster"],
          summary: "Sync active roster against List_SO master file",
          responses: { 200: okResp("Synced", "BaseResponse") },
        },
      },
      "/api/v1/admin/roster/{employee_id}": {
        delete: {
          tags: ["Roster"],
          summary: "Deactivate/remove a roster member",
          parameters: [pParam("employee_id", "Employee ID")],
          responses: { 200: okResp("Removed", "BaseResponse") },
        },
      },
      "/api/v1/admin/plans": {
        get: {
          tags: ["PlanSale"],
          summary: "Get uploaded Plan Sale schedules & targets",
          responses: { 200: okResp("Plan data", "BaseResponse") },
        },
        delete: {
          tags: ["PlanSale"],
          summary: "Clear active Plan Sale schedules",
          responses: { 200: okResp("Cleared", "BaseResponse") },
        },
      },
      "/api/v1/admin/plans/upload-json": {
        post: {
          tags: ["PlanSale"],
          summary: "Upload parsed Plan Sale rows from Excel",
          requestBody: jsonBody("GenericObject"),
          responses: { 200: okResp("Uploaded", "BaseResponse") },
        },
      },
      "/api/v1/admin/plans/update-cells": {
        post: {
          tags: ["PlanSale"],
          summary: "Inline-edit Plan Sale commune schedule cells",
          requestBody: jsonBody("PlanCellUpdateRequest"),
          responses: { 200: okResp("Updated", "BaseResponse") },
        },
      },
      "/api/v1/admin/plans/actual": {
        get: {
          tags: ["PlanSale"],
          summary: "Actual vs. Plan commune compliance summary",
          parameters: [qParam("day", "string", "YYYY-MM-DD"), qParam("region"), qParam("dealer")],
          responses: { 200: okResp("Actual vs plan", "BaseResponse") },
        },
      },
      "/api/v1/admin/plans/alert-rules": {
        get: { tags: ["PlanSale"], summary: "Get per-day / per-SO Telegram alert toggle rules", responses: { 200: okResp("Alert rules", "BaseResponse") } },
        put: { tags: ["PlanSale"], summary: "Update per-day / per-SO Telegram alert toggle rules", requestBody: jsonBody("GenericObject"), responses: { 200: okResp("Saved", "BaseResponse") } },
      },
      "/api/v1/admin/al": {
        get: {
          tags: ["AnnualLeave"],
          summary: "Get unified AL / Day Off list for a date (Dashboard AL + Morning Talk AL + Auto AL)",
          parameters: [qParam("day", "string", "YYYY-MM-DD")],
          responses: { 200: okResp("AL records", "BaseResponse") },
        },
      },
      "/api/v1/admin/al/range": {
        get: { tags: ["AnnualLeave"], summary: "Get AL records across date range", parameters: [qParam("start"), qParam("end")], responses: { 200: okResp("AL range", "BaseResponse") } },
        put: { tags: ["AnnualLeave"], summary: "Set AL date range for an employee", requestBody: jsonBody("LeaveRangeRequest"), responses: { 200: okResp("Saved", "BaseResponse") } },
      },
      "/api/v1/admin/al/{employee_id}": {
        delete: {
          tags: ["AnnualLeave"],
          summary: "Delete an employee AL entry",
          parameters: [pParam("employee_id"), qParam("day", "string", "YYYY-MM-DD")],
          responses: { 200: okResp("Deleted", "BaseResponse") },
        },
      },
      "/api/v1/admin/miss-report": {
        get: {
          tags: ["MissReport"],
          summary: "List missed 30-min report alerts for a date",
          parameters: [qParam("day", "string", "YYYY-MM-DD"), qParam("region"), qParam("dealer")],
          responses: { 200: okResp("Miss alerts", "BaseResponse") },
        },
      },
      "/api/v1/admin/miss-report/{employee_id}/reason": {
        put: {
          tags: ["MissReport"],
          summary: "Record/update written reason for a missed alert",
          parameters: [pParam("employee_id")],
          requestBody: jsonBody("GenericObject"),
          responses: { 200: okResp("Updated", "BaseResponse") },
        },
      },
      "/api/v1/admin/first-check-alerts": {
        get: {
          tags: ["MissReport"],
          summary: "List late/first check-in & distance alerts",
          responses: { 200: okResp("First check alerts", "BaseResponse") },
        },
      },
      "/api/v1/admin/reasons": {
        get: {
          tags: ["ReasonSummary"],
          summary: "List SO written reasons & classifications",
          parameters: [qParam("day"), qParam("start"), qParam("end"), qParam("region"), qParam("dealer")],
          responses: { 200: okResp("Reasons", "BaseResponse") },
        },
      },
      "/api/v1/admin/reasons/users": {
        get: { tags: ["ReasonSummary"], summary: "Per-SO aggregated reason counts", responses: { 200: okResp("Reason users", "BaseResponse") } },
      },
      "/api/v1/admin/dealers": {
        get: { tags: ["Dealer"], summary: "List all dealers with origin coordinates", responses: { 200: okResp("Dealers", "BaseResponse") } },
      },
      "/api/v1/admin/dealers/{dealer_key}/origin": {
        put: {
          tags: ["Dealer"],
          summary: "Override dealer origin GPS latitude/longitude",
          parameters: [pParam("dealer_key", "e.g. R1-CA1")],
          requestBody: jsonBody("DealerOriginRequest"),
          responses: { 200: okResp("Updated", "BaseResponse") },
        },
      },
      "/api/v1/admin/cctv/data": {
        get: { tags: ["CCTV"], summary: "Get CCTV Master Map dataset", responses: { 200: okResp("CCTV items", "BaseResponse") } },
      },
      "/api/v1/admin/cctv/upload": {
        post: { tags: ["CCTV"], summary: "Upload updated CCTV Master dataset", requestBody: jsonBody("GenericObject"), responses: { 200: okResp("Uploaded", "BaseResponse") } },
      },
      "/api/v1/admin/cctv/reset": {
        post: { tags: ["CCTV"], summary: "Reset CCTV dataset to bundled master", responses: { 200: okResp("Reset", "BaseResponse") } },
      },
      "/api/v1/admin/cctv/attendance": {
        get: { tags: ["CCTV"], summary: "Get CCTV Daily Attendance reports (Morning & Afternoon)", responses: { 200: okResp("Daily Attendance Reports", "BaseResponse") } },
      },
      "/api/v1/admin/cctv/attendance/upload": {
        post: { tags: ["CCTV"], summary: "Upload CCTV Daily Attendance report (Morning or Afternoon)", requestBody: jsonBody("GenericObject"), responses: { 200: okResp("Uploaded", "BaseResponse") } },
      },
      "/api/v1/admin/cctv/attendance/delete": {
        post: { tags: ["CCTV"], summary: "Delete a CCTV Daily Attendance report by id", requestBody: jsonBody("GenericObject"), responses: { 200: okResp("Deleted", "BaseResponse") } },
      },
      "/api/v1/admin/gp/live-daily": {
        get: {
          tags: ["ReportGP"],
          summary: "Live Report GP calculation by Region & Dealer",
          parameters: [qParam("start", "string", "YYYY-MM-DD"), qParam("end", "string", "YYYY-MM-DD")],
          responses: { 200: okResp("Report GP summary", "ReportGpResponse") },
        },
      },
      "/api/v1/admin/gp/live-download": {
        get: {
          tags: ["ReportGP"],
          summary: "Download styled Report GP Excel (.xlsx) workbook",
          parameters: [qParam("start"), qParam("end")],
          responses: { 200: { description: "XLSX workbook file" } },
        },
      },
      "/api/v1/admin/gp/status": {
        get: { tags: ["ReportGP"], summary: "Report GP subsystem status", responses: { 200: okResp("GP status", "BaseResponse") } },
      },
      "/api/v1/admin/history-recovery/status": {
        get: { tags: ["HistoryRecovery"], summary: "Check Cloudflare KV queue & Telethon recovery status", responses: { 200: okResp("Recovery status", "BaseResponse") } },
      },
      "/api/v1/admin/history-recovery/backfill": {
        post: {
          tags: ["HistoryRecovery"],
          summary: "Silent batch insert recovered Telegram events into D1 (INSERT OR IGNORE)",
          requestBody: jsonBody("HistoryBackfillRequest"),
          responses: { 200: okResp("Inserted count", "HistoryBackfillResponse") },
        },
      },
      "/api/v1/admin/history-recovery/replay-kv": {
        post: {
          tags: ["HistoryRecovery"],
          summary: "Replay events queued in Cloudflare KV into D1",
          responses: { 200: okResp("Replayed count", "BaseResponse") },
        },
      },
      "/api/v1/admin/telegram": {
        get: { tags: ["Telegram"], summary: "List registered Telegram groups & central chat config", responses: { 200: okResp("Telegram config", "BaseResponse") } },
      },
      "/api/v1/admin/telegram/groups": {
        put: { tags: ["Telegram"], summary: "Update Telegram group metadata", requestBody: jsonBody("GenericObject"), responses: { 200: okResp("Updated", "BaseResponse") } },
      },
      "/api/v1/admin/telegram/central": {
        put: { tags: ["Telegram"], summary: "Update Group_SO_Controll central chat & topic IDs", requestBody: jsonBody("GenericObject"), responses: { 200: okResp("Updated", "BaseResponse") } },
      },
      "/api/v1/admin/telegram/refresh-webhook": {
        post: { tags: ["Telegram"], summary: "Re-register Telegram Bot webhook URL", responses: { 200: okResp("Webhook refreshed", "BaseResponse") } },
      },
      "/api/v1/admin/settings": {
        get: { tags: ["Settings"], summary: "Read bot control, intervals, holidays & question settings", responses: { 200: okResp("Settings", "BaseResponse") } },
        patch: { tags: ["Settings"], summary: "Update bot settings", requestBody: jsonBody("GenericObject"), responses: { 200: okResp("Saved", "BaseResponse") } },
      },
      "/api/v1/admin/settings/holidays": {
        post: { tags: ["Settings"], summary: "Add custom Cambodia holiday date", requestBody: jsonBody("GenericObject"), responses: { 200: okResp("Added", "BaseResponse") } },
      },
      "/api/v1/admin/settings/holidays/{holiday_date}": {
        delete: { tags: ["Settings"], summary: "Delete custom holiday date", parameters: [pParam("holiday_date", "YYYY-MM-DD")], responses: { 200: okResp("Deleted", "BaseResponse") } },
      },
      "/api/v1/admin/audit": {
        get: { tags: ["Settings"], summary: "Read latest admin audit log entries", responses: { 200: okResp("Audit entries", "BaseResponse") } },
      },
      "/health": {
        get: { tags: ["System"], summary: "Worker & Database readiness probe", responses: { 200: okResp("Healthy", "HealthResponse") } },
      },
      "/api/v1/admin/tunnel": {
        get: { tags: ["System"], summary: "Public endpoint status", responses: { 200: okResp("Public URL status", "BaseResponse") } },
      },
    },
    components: {
      securitySchemes: {
        BearerAuth: { type: "http", scheme: "bearer", bearerFormat: "HMAC-SHA256" },
      },
      schemas: {
        BaseResponse: {
          type: "object",
          properties: { ok: { type: "boolean" }, message: { type: "string" }, quota_fallback: { type: "boolean" } },
        },
        ErrorResponse: {
          type: "object",
          properties: { detail: { type: "string" } },
        },
        GenericObject: { type: "object", additionalProperties: true },
        AuthLoginRequest: {
          type: "object",
          required: ["email"],
          properties: { email: { type: "string", format: "email", example: "phearom.ra@chipmongfoodbev.com" } },
        },
        AuthSessionResponse: {
          type: "object",
          properties: {
            authenticated: { type: "boolean" },
            email: { type: "string", nullable: true },
            role: { type: "string", enum: ["admin", "cctv_viewer", "user"], nullable: true },
            status: { type: "string", enum: ["approved", "pending", "denied"], nullable: true },
            scope: { type: "string", nullable: true },
            allowed_pages: { type: "array", items: { type: "string" } },
            token: { type: "string" },
            expires_at: { type: "string", format: "date-time", nullable: true },
          },
        },
        CheckinItem: {
          type: "object",
          properties: {
            pin_id: { type: "integer" },
            date_key: { type: "string" },
            pin_at: { type: "string" },
            pin_time: { type: "string" },
            employee_id: { type: "string" },
            real_name: { type: "string" },
            region: { type: "string" },
            dealer: { type: "string" },
            latitude: { type: "number" },
            longitude: { type: "number" },
            province: { type: "string" },
            district: { type: "string" },
            commune: { type: "string" },
            commune_code: { type: "string" },
            road_distance_km: { type: "number" },
            plan_check: { type: "string" },
          },
        },
        DashboardSnapshotResponse: {
          type: "object",
          properties: {
            date: { type: "string" },
            start_date: { type: "string" },
            end_date: { type: "string" },
            is_live: { type: "boolean" },
            employees_total: { type: "integer" },
            active_sale: { type: "integer" },
            checkin_count: { type: "integer" },
            missing_count: { type: "integer" },
            over_10km_count: { type: "integer" },
            al_count: { type: "integer" },
            checkins: { type: "array", items: { $ref: "#/components/schemas/CheckinItem" } },
          },
        },
        PerformanceTimelinePoint: {
          type: "object",
          properties: {
            date: { type: "string" },
            label: { type: "string" },
            checkins: { type: "integer" },
            miss_reports: { type: "integer" },
            al_count: { type: "integer" },
            active_sale: { type: "integer" },
            over_10km: { type: "integer" },
            less_15_visit: { type: "integer" },
            over_15_visit: { type: "integer" },
            over_20_visit: { type: "integer" },
          },
        },
        PerformanceSummaryResponse: {
          type: "object",
          properties: {
            start: { type: "string" },
            end: { type: "string" },
            active_roster: { type: "integer" },
            al_estimate: { type: "integer" },
            totals: { $ref: "#/components/schemas/GenericObject" },
            timeline: { type: "array", items: { $ref: "#/components/schemas/PerformanceTimelinePoint" } },
            by_region: { type: "array", items: { $ref: "#/components/schemas/GenericObject" } },
            by_dealer: { type: "array", items: { $ref: "#/components/schemas/GenericObject" } },
          },
        },
        RosterMember: {
          type: "object",
          properties: {
            employee_id: { type: "string" },
            telegram_id: { type: "integer", nullable: true },
            real_name: { type: "string" },
            region: { type: "string" },
            dealer: { type: "string" },
            position: { type: "string", enum: ["SO", "SS", "ASM", "HOS"] },
            active: { type: "boolean" },
          },
        },
        RosterListResponse: {
          type: "object",
          properties: { items: { type: "array", items: { $ref: "#/components/schemas/RosterMember" } } },
        },
        PlanCellUpdateRequest: {
          type: "object",
          properties: {
            batch: { type: "string" },
            changes: { type: "array", items: { $ref: "#/components/schemas/GenericObject" } },
          },
        },
        LeaveRangeRequest: {
          type: "object",
          required: ["employee_id", "start", "end"],
          properties: {
            employee_id: { type: "string" },
            start: { type: "string", format: "date" },
            end: { type: "string", format: "date" },
          },
        },
        DealerOriginRequest: {
          type: "object",
          required: ["latitude", "longitude"],
          properties: {
            latitude: { type: "number" },
            longitude: { type: "number" },
          },
        },
        ReportGpResponse: {
          type: "object",
          properties: {
            start: { type: "string" },
            end: { type: "string" },
            regions: { type: "array", items: { $ref: "#/components/schemas/GenericObject" } },
            dealers: { type: "array", items: { $ref: "#/components/schemas/GenericObject" } },
            summary: { $ref: "#/components/schemas/GenericObject" },
          },
        },
        HistoryBackfillEvent: {
          type: "object",
          required: ["chat", "mid", "uid", "at", "kind", "data"],
          properties: {
            chat: { type: "integer" },
            mid: { type: "integer" },
            uid: { type: "integer" },
            at: { type: "string", example: "2026-12-10 08:30:00" },
            kind: { type: "string", enum: ["pin", "photo", "form"] },
            data: { $ref: "#/components/schemas/GenericObject" },
          },
        },
        HistoryBackfillRequest: {
          type: "object",
          required: ["events"],
          properties: {
            events: { type: "array", items: { $ref: "#/components/schemas/HistoryBackfillEvent" } },
          },
        },
        HistoryBackfillResponse: {
          type: "object",
          properties: { ok: { type: "boolean" }, inserted: { type: "integer" }, total: { type: "integer" } },
        },
        HealthResponse: {
          type: "object",
          properties: {
            status: { type: "string", example: "ready" },
            database: { type: "boolean" },
            runtime: { type: "string" },
          },
        },
      },
    },
  };
}

export function renderSwaggerHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>KHB SO Alert & Operations API — Swagger UI</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
  <style>
    body { margin: 0; background: #fafafa; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .swagger-ui .topbar { background-color: #0f5143; }
    .swagger-ui .topbar .download-url-wrapper input[type=text] { border-color: #156454; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-standalone-preset.js"></script>
  <script>
    window.onload = () => {
      window.ui = SwaggerUIBundle({
        url: "/openapi.json",
        dom_id: "#swagger-ui",
        deepLinking: true,
        docExpansion: "list",
        defaultModelsExpandDepth: 1,
        presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
        layout: "StandaloneLayout",
      });
    };
  </script>
</body>
</html>`;
}
