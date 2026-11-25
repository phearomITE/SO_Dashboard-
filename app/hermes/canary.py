"""Layer 7 — Synthetic E2E Canary Probe (Zero-Side-Effect Production Health Verification).

Runs periodically inside Hermes's autonomous loop (every 5 minutes) to catch silent
degradation before users notice:
1. DB SELECT 1 query & latency (ms)
2. Core business tables readability (so_roster_v1, so_groups_v1)
3. Storage (<460 MB) & Server RAM (<92%) envelope
"""
from __future__ import annotations

import time
from typing import Any

from sqlalchemy import text

from app import db

CANARY_INTERVAL_SECONDS = 300.0  # 5 minutes
_LAST_CANARY_MONO: float = 0.0
_LAST_CANARY_RESULT: dict[str, Any] = {}


def run_e2e_canary() -> dict[str, Any]:
    """Run synchronous zero-side-effect synthetic probes and return structured telemetry."""
    from app.hermes_agent import get_database_storage_stats, get_system_resource_stats

    started = time.monotonic()
    checks: dict[str, bool] = {
        "db_select_1": False,
        "core_tables_readable": False,
        "resource_envelope_ok": False,
    }
    db_latency_ms = 0.0
    roster_count = 0
    groups_count = 0
    error_detail = ""

    try:
        t0 = time.monotonic()
        with db.session() as s:
            checks["db_select_1"] = s.execute(text("SELECT 1")).scalar() == 1
            db_latency_ms = round((time.monotonic() - t0) * 1000.0, 2)
            roster_count = int(s.execute(text("SELECT count(*) FROM so_roster_v1")).scalar() or 0)
            groups_count = int(s.execute(text("SELECT count(*) FROM so_groups_v1")).scalar() or 0)
            checks["core_tables_readable"] = True
            st_db = get_database_storage_stats(s)
        res = get_system_resource_stats()
        checks["resource_envelope_ok"] = (not bool(st_db.get("is_critical"))) and (float(res.get("ram_pct") or 0.0) < 92.0)
    except Exception as exc:
        error_detail = str(exc)[:240]

    passed = sum(1 for v in checks.values() if v)
    total = len(checks)
    result = {
        "ok": passed == total,
        "passed": passed,
        "total": total,
        "db_latency_ms": db_latency_ms,
        "roster_count": roster_count,
        "groups_count": groups_count,
        "checks": checks,
        "error": error_detail,
        "checked_at": db.now().isoformat(),
        "duration_ms": round((time.monotonic() - started) * 1000.0, 2),
    }
    global _LAST_CANARY_MONO, _LAST_CANARY_RESULT
    _LAST_CANARY_MONO = time.monotonic()
    _LAST_CANARY_RESULT = result
    return result


def get_last_canary_result() -> dict[str, Any]:
    return dict(_LAST_CANARY_RESULT) if _LAST_CANARY_RESULT else run_e2e_canary()


async def run_canary_if_due(target_day=None, *, force: bool = False) -> dict[str, Any]:
    """Run E2E canary every 5 minutes; auto-trigger Hermes self-healing if core DB/table probes fail."""
    now_m = time.monotonic()
    if not force and _LAST_CANARY_RESULT and (now_m - _LAST_CANARY_MONO) < CANARY_INTERVAL_SECONDS:
        return {"skipped": True, "last": _LAST_CANARY_RESULT}

    result = run_e2e_canary()
    if not result["checks"]["db_select_1"] or not result["checks"]["core_tables_readable"]:
        from app.hermes_agent import handle_incident

        await handle_incident(
            "system_health",
            "CanaryDegraded",
            f"Synthetic E2E canary failed ({result['passed']}/{result['total']}): {result.get('error') or 'DB/table probe failed'}",
            severity="error",
            notify_telegram=True,
            target_day=target_day,
        )
    return {"skipped": False, "result": result}
