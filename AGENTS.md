# AGENTS.md — SO Alert Bot & Admin Dashboard

This file defines the architecture, safety boundaries, business rules, and engineering workflows for all AI agents (Antigravity, Hermes AIOps, Codex, etc.) operating on this repository.

---

## 1. Project Overview & 7-Layer AI Agent Architecture

This repository follows the **7 Core Production AI Agent Layers**:

1. **Interface & Perception**: `app/bot.py`, `app/admin_api.py`, `app/ocr.py`, `admin_frontend/src/HermesAgentCard.jsx` (clean Vite builds via `emptyOutDir: true`; never commit stale hashed bundles in `app/static/admin/assets/`).
2. **Brain (Reasoning & Planning)**: `app/hermes/planner.py` (Multi-Step Sub-Task Planner, max 4 ordered steps) + optional Gemini/OpenAI diagnosis capped at 20 calls/day.
3. **Memory & Knowledge**: `app/hermes/memory.py`, `app/db.py` (`hermes_playbook_v1` with Exact SHA-256 + Semantic Vector / PostgreSQL `pg_trgm` $\ge 80\%$ similarity, `hermes_incident_memory_v1` capped at 2,000 rows).
4. **Tools & Action Execution**: `app/hermes/tools.py` (`TOOL_REGISTRY` typed separation of `READ_ONLY` vs `MUTATING` tools), `app/exports.py`, `app/tracking.py`, `app/parasol.py`.
5. **Orchestration & Runtime**: `app/hermes_agent.py` (backward-compatible facade, 1-min `autonomous_minute_audit`, `asyncio.Lock`, 3-retry cap, 15-min redeploy cooldown, `3/3` health proof), `scripts/hermes_autofix_pipeline.py`.
6. **Guardrails & Governance**: `app/hermes/guardrails.py` (`<untrusted_error_data>` prompt-injection neutralization, daily LLM budget cap, Two-Layer safety boundaries), `app/auth_store.py`.
7. **Observability & Evaluation**: Per-incident `trace_id`, bilingual EN/KM Telegram alerts to `Detect Error` topic, live CPU/RAM/Disk/DB telemetry, and regression evals in `tests/test_hermes_agent.py`.

---

## 2. Hermes Autonomous Decision-Maker & Two-Layer Safety Rules

**Hermes is the primary autonomous decision-maker** for all operational self-healing (do NOT pause or ask the human for approval on normal operational fixes):

### Layer 1 — Autonomous Decision & Execution (`SAFE_FIX_ACTIONS`)
Hermes independently detects, plans sub-tasks, executes, verifies (`3/3` health proof), and records playbooks to Second-Brain memory (`hermes_playbook_v1`) without asking the user for:
1. **`reset_db_pool`**: Dispose stale SQLAlchemy connections and verify `SELECT 1`.
2. **`retry_forwarding_audit`**: Re-audit and forward missed `Banner_Report` or `Parasol` messages to `Group_SO_Controll` with strict deduplication (max 3 retries on deleted messages).
3. **`enforce_holiday_pause`**: Auto-enable `khmer_holidays_pause=True` if a Cambodia Public Holiday is active while Auto-Skip is OFF.
4. **`purge_database_blobs`**: Compress oversize photos (`Pillow`), purge old blobs & `dq_issue_v1` (`>3d` / max 2,000 rows), and run `VACUUM FULL` automatically at $\ge 380\text{ MB}$ (76%).
5. **`release_server_ram`**: Run Python `gc.collect()`, dispose idle DB pool, and call Linux `libc.malloc_trim(0)` automatically at RAM $\ge 80\%$.
6. **`refresh_warehouse_safe`**: Run safe ETL warehouse synchronization.
7. **`trigger_render_deploy`**: Trigger clean Render redeploy via `RENDER_DEPLOY_HOOK_URL` (15-minute anti-loop cooldown).
8. **`run_telethon_gap_recovery`** / **`clear_stale_locks`** / **`log_and_monitor`**.

### Layer 2 — Hard-Blocked Safety Boundaries (Never Auto-Executed)
Deterministic guardrails (`app/hermes/guardrails.py`) automatically block without asking if an action involves:
- Dropping, truncating, or mass-deleting **Core Business Tables** (`so_roster_v1`, `so_groups_v1`, `so_controllers_v1`, `silver_so_visit_v1`, `so_plans_v1`, `so_leave_v1`).
- Modifying authentication credentials, API tokens, secrets, or RBAC permissions (`401`, `403`, `invalid token`, `permission denied`).
- Changing billing plans or paid cloud quotas (`billing`, `payment required`).
- Prompt-injection payloads inside untrusted Telegram/OCR/log strings (`ignore previous instructions`, `<untrusted_error_data>` breakout attempts).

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
