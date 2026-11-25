# SO Alert Bot & Operations Dashboard

[![Python 3.11](https://img.shields.io/badge/Python-3.11-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115-009688?logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![React + Vite](https://img.shields.io/badge/React-Vite-61DAFB?logo=react&logoColor=black)](https://vitejs.dev/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Supabase-3ECF8E?logo=supabase&logoColor=white)](https://supabase.com/)
[![Docker](https://img.shields.io/badge/Docker-Multi--Stage-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)
[![Deploy on Render](https://img.shields.io/badge/Deploy-Render-46E3B7?logo=render&logoColor=black)](https://render.com/)

Enterprise-grade **Sales Officer (SO) Field Operations Platform** combining 24/7 Telegram check-in tracking, real-time Cambodia GPS Live Map, automated Banner & Parasol forwarding, Report GP Excel analytics, and **Hermes — a 7-Layer Autonomous AIOps Self-Healing & Security Agent**.

---

## System Architecture

```mermaid
flowchart LR
    TG["Telegram Field Groups (R1–R8)"] --> BOT["SO Alert Bot (python-telegram-bot)"]
    BOT --> DB[("Supabase PostgreSQL\nBronze · Silver · Gold")]
    BOT --> CTRL["Group_SO_Controll Topics\n(Banner · Parasol · Detect Error)"]
    HERMES["Hermes 7-Layer AI Agent\n(1-Min Audit · Semantic Memory · Security Shield)"] <--> DB
    HERMES --> CTRL
    API["FastAPI Backend + Security Shield"] <--> DB
    UI["React Admin Dashboard & Live Map"] <--> API
    PBI["Power BI / Report GP Excel"] <--> DB
```

---

## Core Capabilities

| Module | Highlights |
| :--- | :--- |
| **Live Check-In & GPS Map** | 24/7 Telegram photo, form, and Cambodia GPS pin ingestion with dealer-to-outlet leg tracking (`Dealer → Outlet 1 → Outlet 2`), >10 km alerts, and Wrong Plan detection. |
| **Banner & Parasol Forwarding** | Zero-duplicate 100% delivery to `Group_SO_Controll` (active 24/7 including weekends & holidays), backed by 1-minute Hermes self-healing and 23:00 ICT Telethon backfill. |
| **Cambodia Holiday Auto-Skip** | Khmer Public Holiday calendar automatically pauses Miss Report alerts on holidays while keeping tracking, forwarding, and monitoring live. |
| **Report GP & Analytics** | Live Excel workbook generation (`Report GP` & `Report with Dealer`), Actual Plan %, Reason Summary analysis, and Annual Leave (AL) tracking. |
| **Hermes 7-Layer Autonomous AI** | Self-healing AIOps with **Semantic Vector / `pg_trgm` Memory ($\ge 80\%$)**, **Multi-Step Sub-Task Planner**, **3/3 Health Proof**, **Pillow Photo Compression + `VACUUM FULL`**, **Linux `malloc_trim(0)` RAM Relief**, **5-min E2E Canary**, and **FastAPI Security Shield** (SQLi/XSS/Brute-Force auto-ban). |

---

## Repository Structure

```text
SO_Dashboard-/
├── admin_frontend/          # React + Vite Admin Workspace (built in Docker)
├── app/
│   ├── hermes/              # 7-Layer Autonomous AI Agent Package
│   │   ├── guardrails.py    # Layer 6: Prompt-injection shield, LLM cap, trace IDs
│   │   ├── security.py      # Layer 6: FastAPI WAF & Brute-Force IP auto-ban
│   │   ├── memory.py        # Layer 3: Exact SHA-256 + Semantic Vector / pg_trgm
│   │   ├── planner.py       # Layer 2: Multi-step sub-task planner & autonomy policy
│   │   ├── tools.py         # Layer 4: Typed READ_ONLY / MUTATING tool registry
│   │   └── canary.py        # Layer 7: 5-minute synthetic E2E health probe
│   ├── hermes_agent.py      # Layer 5: 1-min orchestration runtime & facade
│   ├── bot.py               # Telegram bot commands, alerts & forwarding
│   ├── dashboard.py         # FastAPI application & Live Map server
│   ├── admin_api.py         # Authenticated Admin REST API
│   ├── db.py                # SQLAlchemy models & Pillow photo compression
│   ├── exports.py           # Report GP & operational Excel exports
│   ├── parasol.py           # Parasol qualification & evidence pairing
│   ├── tracking.py          # GPS pin analysis & road-distance checks
│   └── warehouse.py         # Bronze -> Silver -> Gold ETL pipeline
├── data/                    # Cambodia boundaries, master roster & plan templates
├── docs/                    # Detailed setup & domain documentation
├── powerbi/                 # Power BI Live Map setup & data model docs
├── scripts/                 # Silent Windows 1-min autofix & operational scripts
├── tests/                   # Pytest unit, regression & AI guardrail eval suites
├── AGENTS.md                # 7-Layer AI Agent rules & safety boundaries
├── Dockerfile               # Multi-stage production build (Node 22 + Python 3.11)
├── render.yaml              # Render auto-deploy blueprint
└── requirements.txt         # Python dependencies
```

---

## Hermes AI & Admin Telegram Commands

| Command | Description |
| :--- | :--- |
| `/db_size` | Live Supabase DB usage (`MB / 500 MB`), connections, Server CPU/RAM/Disk/Network, top tables & unused table check |
| `/server_status` | Quick live view of Render CPU, RAM, Disk, Network I/O & DB status |
| `/clean_all [days]` | One-shot cleanup: purge old blobs, compress photos in-place, prune `dq_issue_v1`, `VACUUM FULL` & free Linux RAM |
| `/clean_ram` | Release unused Python & Linux `glibc` heap RAM immediately |
| `/db_purge [days]` | Purge old images (`>N` days) & historical logs + `VACUUM FULL` |
| `/db_drop_unused` | Admin-approved removal of unused tables (strictly protects all 22 active tables) |
| `/hermes_status` | Live Hermes AI stats, today's Banner/Parasol delivery, and learned playbook count |
| `/hermes_summary [YYYY-MM-DD]` | Send bilingual EN + KM Region/Dealer summary to `Detect Error` topic |

---

## Cloud Deployment (Render + Supabase)

This repository deploys automatically on push to `main` via [render.yaml](render.yaml) and [Dockerfile](Dockerfile) (`healthCheckPath: /health`).

### Required Environment Variables
```env
DATABASE_URL=postgresql://...          # Supabase PostgreSQL connection string
TELEGRAM_BOT_TOKEN=...                 # Telegram BotFather token
DASHBOARD_ADMIN_TOKEN=...              # Admin session signing token
DASHBOARD_ADMIN_EMAILS=...             # Comma-separated admin emails
APP_TIMEZONE=Asia/Phnom_Penh
RUN_BOT_IN_WEB=true
```

### Optional Hermes AI Variables
```env
RENDER_DEPLOY_HOOK_URL=...             # Enables autonomous redeploy (15-min cooldown)
GEMINI_API_KEY=...                     # Optional LLM root-cause diagnosis (capped 20 calls/day)
```

---

## Local Development & Verification

```powershell
# 1. Syntax check
python -m compileall -q app

# 2. Run core & AI guardrail eval suite
pytest -q tests/test_hermes_agent.py tests/test_gp_live_export.py tests/test_miss_report.py

# 3. Local Docker Compose
docker compose up -d --build
```

---

## Documentation

- [AGENTS.md](AGENTS.md) — 7-Layer AI Agent Architecture, Autonomous Decision Policy & Guardrails
- [docs/ADMIN_DASHBOARD_SETUP.md](docs/ADMIN_DASHBOARD_SETUP.md) — Admin Dashboard Setup
- [docs/DATA_ENGINEERING.md](docs/DATA_ENGINEERING.md) — Bronze–Silver–Gold Warehouse Pipeline
- [docs/EMAIL_SIGN_IN_SETUP.md](docs/EMAIL_SIGN_IN_SETUP.md) — Email OTP Authentication Setup
- [docs/REPORT_GP_DASHBOARD.md](docs/REPORT_GP_DASHBOARD.md) — Report GP Export Guide
- [docs/REPORT_STORAGE.md](docs/REPORT_STORAGE.md) — PostgreSQL Report Image Storage
