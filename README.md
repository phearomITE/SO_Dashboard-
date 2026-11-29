# SO Alert Bot & Operations Dashboard

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20Edge-F38020?logo=cloudflareworkers&logoColor=white)](https://workers.cloudflare.com/)
[![Cloudflare D1](https://img.shields.io/badge/Cloudflare-D1%20SQLite%20(5%20GB)-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/d1/)
[![React + Vite](https://img.shields.io/badge/React-Vite-61DAFB?logo=react&logoColor=black)](https://vitejs.dev/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Webhook%2024%2F7-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![Hermes AI](https://img.shields.io/badge/Hermes%20AI-Autonomous%20AIOps-10B981)](AGENTS.md)
[![CI/CD](https://img.shields.io/badge/Deploy-GitHub%20Actions-2088FF?logo=githubactions&logoColor=white)](.github/workflows/deploy-cloudflare.yml)

Serverless **Sales Officer (SO) Field Operations Platform** running **100% on Cloudflare Workers + Cloudflare D1 (APAC)** — featuring 24/7 Telegram webhook check-in tracking across 65 dealer groups, a real-time Cambodia GPS Live Map, exact on-time Miss Report alerts, Report GP Excel analytics, and **Hermes AI** autonomous self-healing with real-time D1 quota protection (`>= 80%`).

> **Live Production:** `https://so-dashboard.so-alert-bot.workers.dev` · Zero cold starts · Zero Render / Supabase dependencies

---

## System Architecture

```mermaid
flowchart LR
    TG["Telegram Field Groups\n(65 Groups · R1–R8)"] -->|Instant Webhook| CW["Cloudflare Workers Edge\n(so-dashboard · 0ms Cold Start)"]
    CRON["Cloudflare Cron Triggers\n(*/5m · 16:00 AL · 23:15 Summary)"] --> CW
    CW <-->|Indexed SQL + Metering| D1[("Cloudflare D1 SQLite (APAC)\n15 Tables · 5 GB Quota")]
    CW --> CTRL["Group_SO_Controll Topics\n(Banner · Parasol · Detect Error)"]
    HERMES["Hermes AI Autonomous Agent\n(5-Min Audit · Holiday Guard · >=80% Quota Guard)"] <--> D1
    HERMES --> CTRL
    UI["React Admin Dashboard &\nCambodia GPS Live Map"] <-->|30s Cached API| CW
```

---

## Core Capabilities

| Module | Highlights |
| :--- | :--- |
| **Live Map Check-In** | Real-time Cambodia GPS map with crisp Leaflet Canvas dots, `Street \| Satellite \| Areas \| ☑ Dealers` toolbar, 25-province vector boundaries, `34×34` Chip Mong dealer pins, `#17715a` road polyline routes, numbered stops, `>10 km` alerts, and Wrong Plan detection. |
| **Exact On-Time Miss Reports** | Simultaneous 65-group dispatch at exact `:00` / `:30` reporting windows via Cloudflare Cron (`*/5 * * * *`), configurable follow-up question ON/OFF toggle, written reason capture, and `16:00 ICT` weekday Auto AL. |
| **Banner & Parasol Forwarding** | Instant 24/7 webhook forwarding to `Group_SO_Controll` (`Banner_Report` & `Parasol` topics) with zero duplicates, backed by 5-minute Hermes AI forwarding self-healing. |
| **2026 Cambodia Holiday Auto-Skip** | Official 21-day Cambodia Public Holiday schedule (including Feb 17–19 Chinese New Year substitutions) automatically pauses Miss Report alerts on holidays while keeping 24/7 tracking, forwarding, and Hermes monitoring active. |
| **Report GP & Analytics** | Live Excel workbook generation (`Report GP` & `Report with Dealer`), Actual Plan %, Performance Analyst trends, Reason Summary, and Annual Leave (AL) management. |
| **Hermes AI & `>= 80%` D1 Quota Guard** | 100% deterministic edge automation (immune to Prompt Injection) that monitors `Total databases`, `Rows read`, `Rows written`, and `Total storage`. Automatically purges old logs, enables **Read Saver** (5-min cache), or enables **Write Saver** at `>= 80%` with bilingual **EN + KM** alerts to `Detect Error`. |

---

## Repository Structure

```text
SO_Dashboard-/
├── cloudflare_worker/           # Production Serverless Backend (Cloudflare Workers + D1)
│   ├── src/
│   │   ├── index.js             # Worker entry point, D1 metering proxy & static asset router
│   │   ├── db.js                # D1 helpers, 2026 Khmer holidays, real-time quota metering
│   │   ├── telegram.js          # 24/7 Telegram webhook, /db_size, /db_purge & commands
│   │   ├── cron.js              # 5-min Miss Reports, Hermes audit, >=80% Quota Guard & Auto AL
│   │   ├── api_dashboard.js     # Live Map snapshot API (30s cache, indexed queries) & routes
│   │   ├── api_admin.js         # Roster, Plans, Actual Plan, Performance, AL & Settings APIs
│   │   ├── api_gp.js            # Live Report GP & Report with Dealer Excel generator
│   │   └── rules.js             # Cambodia geo bounds, Banner/Parasol & window rules
│   ├── public/                  # Compiled React Admin UI + Live Map static assets
│   ├── schema.sql               # Cloudflare D1 SQLite schema & covering indexes
│   └── wrangler.toml            # Worker bindings, D1 config & Cron triggers
├── admin_frontend/              # React + Vite Admin Workspace source
├── app/                         # Legacy Python reference modules & shared static Live Map
├── tests/                       # Unit, holiday, export & Hermes guardrail test suites
├── .github/workflows/           # Automated Cloudflare Workers CI/CD deployment
└── AGENTS.md                    # 7-Layer AI Agent architecture & safety guardrails
```

---

## Hermes AI & Admin Telegram Commands

| Command | Description |
| :--- | :--- |
| `/db_size` | Live Cloudflare D1 quota report (`Total databases`, `Rows read`, `Rows written`, `Total storage`, `Metered storage`), Hermes Quota Guard status, and Top 8 tables breakdown |
| `/db_purge` | Safe one-shot cleanup of expired caches, old `checked:` states, and historical logs (strictly protects all Core Business Tables) |
| `/hermes_status` | Live Hermes AI 24/7 Edge status, today's GPS pins, Banner/Parasol audit, auto-healed incidents, and Second-Brain playbook count |
| `/hermes_summary [YYYY-MM-DD]` | Send bilingual **EN + KM** daily operational & D1 usage summary to `Group_SO_Controll → Detect Error` |
| `/status` | Quick bot & group monitoring status check |
| `/reset_miss` | Reset today's Miss Report tracking state for the current group |

---

## Cloudflare Deployment & Verification

### Automated CI/CD
Push to `main` triggers [deploy-cloudflare.yml](.github/workflows/deploy-cloudflare.yml) (requires `CLOUDFLARE_API_TOKEN` & `CLOUDFLARE_ACCOUNT_ID` repository secrets).

### Manual Deploy & Local Checks
```powershell
# 1. Verify all Cloudflare Worker ES modules
Get-ChildItem cloudflare_worker\src\*.js | ForEach-Object { node --check $_.FullName }

# 2. Deploy Worker + Static Assets to Cloudflare Edge
cd cloudflare_worker
npx wrangler deploy

# 3. Run unit & guardrail tests
pytest -q tests/test_hermes_agent.py tests/test_gp_live_export.py tests/test_miss_report.py tests/test_weekend_alerts.py
```

### Worker Secrets (`wrangler secret put`)
- `TELEGRAM_BOT_TOKEN` — Telegram BotFather token
- `TELEGRAM_WEBHOOK_SECRET` — Shared secret validating `X-Telegram-Bot-Api-Secret-Token`
- `DASHBOARD_ADMIN_TOKEN` — Admin session signing token

---

## Documentation

- [AGENTS.md](AGENTS.md) — 7-Layer AI Agent Architecture, Autonomous Decision Policy & Guardrails
- [docs/ADMIN_DASHBOARD_SETUP.md](docs/ADMIN_DASHBOARD_SETUP.md) — Admin Dashboard Setup
- [docs/REPORT_GP_DASHBOARD.md](docs/REPORT_GP_DASHBOARD.md) — Report GP Export Guide
