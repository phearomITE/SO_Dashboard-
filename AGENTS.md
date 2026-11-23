# AGENTS.md — SO Alert Bot & Admin Dashboard

This file defines the architecture, safety boundaries, business rules, and engineering workflows for all AI agents (Antigravity, Hermes AIOps, Codex, etc.) operating on this repository.

---

## 1. Project Overview & Architecture

- **Telegram Bot & Live Tracking**: `app/bot.py`, `app/tracking.py`, `app/parasol.py`, `app/bot_control.py`
- **FastAPI Backend & Admin API**: `app/dashboard.py`, `app/admin_api.py`, `app/cloud_entry.py`
- **Database Models (SQLAlchemy / PostgreSQL on Supabase)**: `app/db.py`
- **Hermes Autonomous AIOps & Second-Brain Memory**: `app/hermes_agent.py`
- **Excel / GP Reporting**: `app/exports.py`
- **React Admin Frontend (Vite)**: `admin_frontend/src/` (built automatically in `Dockerfile` via `node:22-alpine`)
- **Background Self-Healing Pipeline (Windows)**: `scripts/hermes_autofix_pipeline.py`, `scripts/install_hermes_1min_task.ps1`

---

## 2. Two-Layer AI Agent Safety Rules

All autonomous agents and self-healing actions MUST obey strict two-layer boundaries:

### Layer 1 — Allowed Autonomous Domain (`SAFE_FIX_ACTIONS`)
Agents may detect, diagnose, auto-fix, verify, and record playbooks to Second-Brain memory (`hermes_playbook_v1`) for:
1. **`reset_db_pool`**: Dispose stale SQLAlchemy connections and verify `SELECT 1`.
2. **`retry_forwarding_audit`**: Re-audit and forward missed `Banner_Report` or `Parasol` messages to `Group_SO_Controll` with strict deduplication.
3. **`enforce_holiday_pause`**: Auto-enable `khmer_holidays_pause=True` if a Cambodia Public Holiday is active while Auto-Skip is OFF.
4. **`purge_database_blobs`**: Safely purge old binary image blobs and historical logs when Supabase storage reaches $\ge 450\text{ MB}$ (90%).
5. **`refresh_warehouse_safe`**: Run safe ETL warehouse synchronization.
6. **`trigger_render_deploy`**: Trigger clean Render redeploy via `RENDER_DEPLOY_HOOK_URL` (strictly guarded by a 15-minute anti-loop cooldown).
7. **`run_telethon_gap_recovery`** / **`clear_stale_locks`** / **`log_and_monitor`**.

### Layer 2 — Strictly Blocked (Human Approval Required)
Agents MUST **escalate to human review** (never execute automatically) if an action involves:
- Dropping, truncating, or mass-deleting **Core Business Tables**:
  - `so_roster_v1` (`Roster`)
  - `so_groups_v1` (`Group`)
  - `so_controllers_v1` (`Controller`)
  - `silver_so_visit_v1` (`SilverVisit`)
  - `so_plans_v1` (`Plan`)
  - `so_leave_v1` (`Leave`)
- Modifying authentication credentials, API tokens, secrets, or RBAC permissions (`401`, `403`, `invalid token`, `permission denied`).
- Changing billing plans or paid cloud quotas (`billing`, `payment required`).
- Host-level destructive operations (killing unrelated OS processes, altering firewall/IP rules outside approved scripts).

---

## 3. Core Business Logic Guardrails

### A. Supabase 500 MB Database Quota Protection
- **Monitoring**: Hermes checks `SELECT pg_database_size(current_database())` every 1 minute.
- **Thresholds**:
  - **Warning**: $\ge 450\text{ MB}$ (90% of 500 MB free tier).
  - **Critical**: $\ge 475\text{ MB}$ (95% of 500 MB free tier).
- **Safe Retention Policy (`auto_purge_old_database_data`)**:
  - `so_report_images_v1` (`ReportImage`): Keep at least the latest **7 days** of binary images; purge older blobs.
  - `etl_run_v1` (`WarehouseRun`): Keep latest **14 days**.
  - `dq_issue_v1` (`QualityIssue`) & `reconciliation_v1` (`Reconciliation`): Keep latest **30 days**.
  - `dashboard_audit_v1`: Keep latest **1,000** rows.
- **Compatibility**: All database queries must support both **PostgreSQL** (production on Supabase) and **SQLite** (offline unit tests).

### B. Cambodia Public Holidays (Khmer Calendar Auto-Skip)
- On active Cambodia Public Holidays, `khmer_holidays_pause` must remain **ON** so `Miss Report` alerts are paused.
- 24/7 GPS/photo tracking, `Banner_Report` forwarding, `Parasol` forwarding, and Hermes monitoring **always remain active** even on holidays.

### C. Bilingual Alerting (English + Khmer)
- All Hermes alerts (`Detected`, `Restored`, `Escalated`, and `Daily Summary` at 23:15 ICT) sent to `Group_SO_Controll -> Detect Error` topic MUST include both **English (EN)** and **Khmer (KM)** explanations.

### D. Report GP Excel Exports
- Both `Report GP` and `Report with Dealer` sheets must preserve accurate calculations for `Active` (`G`) and `Average # of Outlets Visit` (`K`).

---

## 4. Development, Testing & Verification

Before committing or pushing any changes:

1. **Syntax Check**:
   ```powershell
   python -m compileall -q app
   ```
2. **Run Unit Tests** (use `--basetemp` inside scratch directory if needed on Windows):
   ```powershell
   pytest -q tests/test_hermes_agent.py tests/test_gp_live_export.py tests/test_miss_report.py
   ```
3. **Frontend Changes**:
   - Edit React components under `admin_frontend/src/`.
   - The multi-stage `Dockerfile` runs `npm ci && npm run build` automatically during Render deployment.
4. **Windows Background Tasks**:
   - Scheduled scripts on the local Windows machine must run silently via `pythonw.exe` with `CREATE_NO_WINDOW` (`0x08000000`) so no terminal window pops up.

---

## 5. Deployment Workflow

- **Branch**: `main` (`origin/main`)
- **Hosting**: Render (`render.yaml` has `autoDeploy: true`, Docker runtime, health check `/health`).
- **Deploy Process**:
  1. Verify syntax and unit tests pass locally.
  2. Commit changes cleanly with conventional commit messages (`feat(...)`, `fix(...)`, `docs(...)`).
  3. Push to `origin main` — Render automatically builds the Docker image (React UI + Python backend) and deploys.
  4. Never commit `.env`, secrets, tokens, or runtime memory files (`data/hermes_pipeline_memory.json`).
