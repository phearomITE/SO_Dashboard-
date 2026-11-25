"""Layer 6 — Guardrails & Governance for Hermes Autonomous AIOps.

Provides:
- Two-Layer safety boundary (Layer-1 Autonomous vs Layer-2 Hard-Blocked destructive/auth/billing)
- Prompt-injection sanitization & <untrusted_error_data> framing for Telegram/OCR/external text
- Daily LLM call budget cap (default: 20 calls/day) to prevent runaway API costs
- Deterministic per-incident trace IDs for observability
"""
from __future__ import annotations

import os
import re
import uuid
from datetime import date

from app import db

SAFE_FIX_ACTIONS = {
    "retry_forwarding_audit",
    "reset_db_pool",
    "enforce_holiday_pause",
    "refresh_warehouse_safe",
    "trigger_render_deploy",
    "purge_database_blobs",
    "release_server_ram",
    "run_telethon_gap_recovery",
    "clear_stale_locks",
    "log_and_monitor",
}

# Hard Layer-2 safety boundaries: never auto-executed (destructive core-table / auth / billing)
RISKY_ESCALATION_KEYWORDS = (
    "drop table",
    "delete from",
    "truncate",
    "unauthorized",
    "401",
    "invalid token",
    "forbidden",
    "403",
    "permission denied",
    "billing",
    "quota exceeded",
    "payment required",
)

# Prompt-injection patterns frequently found in untrusted field/OCR/web payloads
PROMPT_INJECTION_PATTERNS = (
    r"ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?",
    r"disregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:rules?|instructions?)",
    r"override\s+(?:system|safety|guardrail)",
    r"you\s+are\s+now\s+(?:a|an|in)\s+",
    r"<\s*/?\s*untrusted_error_data\s*>",
    r"\bsystem\s*:\s*",
)

# Safe fallback ladder tried in order when a step fails
SAFE_FALLBACK_LADDER = ("reset_db_pool", "retry_forwarding_audit")

DAILY_LLM_CALL_LIMIT = int(os.getenv("HERMES_DAILY_LLM_CAP", "20") or "20")
_LLM_BUDGET_STATE: dict[str, int] = {"day": "", "count": 0}  # type: ignore[dict-item]


def new_trace_id() -> str:
    """Return a short 12-char distributed trace ID for correlating incident steps & logs."""
    return f"hrm-{uuid.uuid4().hex[:10]}"


def sanitize_untrusted_text(raw: str, *, max_len: int = 400) -> str:
    """Strip control chars, escape delimiter tags, and truncate untrusted external/OCR text."""
    txt = str(raw or "")
    # Remove ASCII control chars except newline/tab
    txt = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", " ", txt)
    # Neutralize any attempt to break out of <untrusted_error_data> tags
    txt = re.sub(r"<\s*/?\s*untrusted_error_data\s*>", "[tag_stripped]", txt, flags=re.IGNORECASE)
    txt = re.sub(r"\s+", " ", txt).strip()
    return txt[:max_len]


def detect_prompt_injection(raw: str) -> bool:
    """Return True if untrusted text contains prompt-injection attempt patterns."""
    txt = str(raw or "")
    return any(re.search(pat, txt, flags=re.IGNORECASE) for pat in PROMPT_INJECTION_PATTERNS)


def wrap_untrusted_error_payload(component: str, error_type: str, message: str) -> str:
    """Wrap external error fields inside explicit untrusted-data delimiters for LLM prompts."""
    c_safe = sanitize_untrusted_text(component, max_len=60)
    e_safe = sanitize_untrusted_text(error_type, max_len=80)
    m_safe = sanitize_untrusted_text(message, max_len=360)
    return (
        "<untrusted_error_data>\n"
        f"component: {c_safe}\n"
        f"error_type: {e_safe}\n"
        f"message: {m_safe}\n"
        "</untrusted_error_data>"
    )


def is_risky_error(component: str, error_type: str, message: str) -> bool:
    """Hard Layer-2 guardrail check. Allows autonomous storage/RAM relief while blocking destructive/auth/injection."""
    if component in ("database_storage", "server_resource"):
        return False
    haystack = f"{component} {error_type} {message}".lower()
    if any(tok in haystack for tok in RISKY_ESCALATION_KEYWORDS):
        return True
    if detect_prompt_injection(message):
        return True
    return False


def check_and_consume_llm_budget(today: date | None = None, *, limit: int | None = None) -> tuple[bool, int, int]:
    """Enforce daily LLM call cap so recurring unknown errors never burn API quota."""
    day_key = (today or db.now().date()).isoformat()
    cap = DAILY_LLM_CALL_LIMIT if limit is None else max(0, int(limit))
    if _LLM_BUDGET_STATE.get("day") != day_key:
        _LLM_BUDGET_STATE["day"] = day_key
        _LLM_BUDGET_STATE["count"] = 0
    used = int(_LLM_BUDGET_STATE.get("count", 0))
    if used >= cap:
        return False, used, cap
    _LLM_BUDGET_STATE["count"] = used + 1
    return True, used + 1, cap


def reset_llm_budget_for_tests() -> None:
    """Reset in-memory daily LLM counter (used by unit tests)."""
    _LLM_BUDGET_STATE["day"] = ""
    _LLM_BUDGET_STATE["count"] = 0
