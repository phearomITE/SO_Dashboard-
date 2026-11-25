"""Layer 4 — Typed Tool Registry separating READ_ONLY probes from MUTATING safe actions."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

ToolMode = Literal["READ_ONLY", "MUTATING"]


@dataclass(frozen=True)
class ToolSpec:
    name: str
    mode: ToolMode
    description: str
    timeout_seconds: float = 30.0


TOOL_REGISTRY: dict[str, ToolSpec] = {
    "log_and_monitor": ToolSpec(
        name="log_and_monitor",
        mode="READ_ONLY",
        description="Verify process & DB SELECT 1 health without mutating state.",
        timeout_seconds=10.0,
    ),
    "clear_stale_locks": ToolSpec(
        name="clear_stale_locks",
        mode="READ_ONLY",
        description="Verify single polling session and confirm no stale lock overlap.",
        timeout_seconds=10.0,
    ),
    "reset_db_pool": ToolSpec(
        name="reset_db_pool",
        mode="MUTATING",
        description="Dispose stale SQLAlchemy pooled connections and verify live SELECT 1.",
        timeout_seconds=15.0,
    ),
    "retry_forwarding_audit": ToolSpec(
        name="retry_forwarding_audit",
        mode="MUTATING",
        description="Re-audit and forward missed Banner_Report / Parasol messages with deduplication.",
        timeout_seconds=45.0,
    ),
    "enforce_holiday_pause": ToolSpec(
        name="enforce_holiday_pause",
        mode="MUTATING",
        description="Enable khmer_holidays_pause=True during active Cambodia Public Holidays.",
        timeout_seconds=15.0,
    ),
    "refresh_warehouse_safe": ToolSpec(
        name="refresh_warehouse_safe",
        mode="MUTATING",
        description="Run incremental Bronze-Silver-Gold warehouse synchronization.",
        timeout_seconds=60.0,
    ),
    "purge_database_blobs": ToolSpec(
        name="purge_database_blobs",
        mode="MUTATING",
        description="Compress oversize photos, purge old blobs/DQ logs, and run VACUUM FULL.",
        timeout_seconds=90.0,
    ),
    "release_server_ram": ToolSpec(
        name="release_server_ram",
        mode="MUTATING",
        description="Run Python GC, dispose idle DB pool, and call Linux glibc malloc_trim(0).",
        timeout_seconds=15.0,
    ),
    "run_telethon_gap_recovery": ToolSpec(
        name="run_telethon_gap_recovery",
        mode="MUTATING",
        description="Backfill missed Telegram history via Telethon if configured.",
        timeout_seconds=90.0,
    ),
    "trigger_render_deploy": ToolSpec(
        name="trigger_render_deploy",
        mode="MUTATING",
        description="Trigger clean Render redeploy via Deploy Hook (15-min anti-loop cooldown).",
        timeout_seconds=20.0,
    ),
}


def get_tool_spec(name: str) -> ToolSpec | None:
    return TOOL_REGISTRY.get(str(name or "").strip())


def list_tools_by_mode(mode: ToolMode) -> list[str]:
    return sorted(spec.name for spec in TOOL_REGISTRY.values() if spec.mode == mode)
