"""Layer 2 — Brain (Reasoning, Autonomy Policy & Multi-Step Sub-Task Planner)."""
from __future__ import annotations

from app.hermes.guardrails import SAFE_FIX_ACTIONS


def decide_autonomy_tier(is_risky: bool, fix_action: str) -> str:
    """Autonomous Decision-Maker policy:
    - 'autonomous': Hermes decides, executes, verifies (3/3 proof), and reports without asking human.
    - 'blocked_layer2': Hard-blocked destructive/auth/billing/injection action; logged & skipped safely.
    """
    if is_risky or fix_action == "escalate_risky":
        return "blocked_layer2"
    return "autonomous"


def plan_incident_subtasks(
    component: str,
    error_type: str,
    message: str,
    primary_action: str,
    *,
    learned_steps: list[str] | None = None,
    llm_steps: list[str] | None = None,
) -> list[str]:
    """Decompose an incident into an ordered multi-step remediation workflow (max 4 steps)."""
    if primary_action == "escalate_risky":
        return ["escalate_risky"]
    if learned_steps:
        valid = [st for st in learned_steps if st in SAFE_FIX_ACTIONS]
        if valid:
            return valid[:4]
    if llm_steps:
        valid = [st for st in llm_steps if st in SAFE_FIX_ACTIONS]
        if valid:
            return valid[:4]

    hay = f"{component} {error_type} {message}".lower()
    comp = str(component or "").strip().lower()

    if comp in ("health", "system_health", "degraded") or ("degraded" in hay and "health" in hay):
        return ["reset_db_pool", "refresh_warehouse_safe", "retry_forwarding_audit"]

    if primary_action == "purge_database_blobs":
        return ["purge_database_blobs", "release_server_ram"]

    if primary_action == "release_server_ram":
        return ["release_server_ram", "reset_db_pool"]

    if primary_action == "refresh_warehouse_safe":
        return ["reset_db_pool", "refresh_warehouse_safe"]

    if primary_action == "reset_db_pool" and any(k in hay for k in ("warehouse", "etl", "forward")):
        steps = ["reset_db_pool"]
        if "warehouse" in hay or "etl" in hay:
            steps.append("refresh_warehouse_safe")
        if "forward" in hay:
            steps.append("retry_forwarding_audit")
        return steps

    return [primary_action if primary_action in SAFE_FIX_ACTIONS else "retry_forwarding_audit"]
