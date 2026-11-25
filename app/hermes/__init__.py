"""Hermes 7-Layer Autonomous AIOps Package.

Layers:
1. Interface & Perception  -> app/bot.py, app/admin_api.py, HermesAgentCard.jsx
2. Brain & Planning        -> app/hermes/planner.py
3. Memory & Knowledge      -> app/hermes/memory.py
4. Tools & Action Registry -> app/hermes/tools.py
5. Orchestration & Runtime -> app/hermes_agent.py (100% backward-compatible facade)
6. Guardrails & Governance -> app/hermes/guardrails.py
7. Observability & Evals   -> trace IDs, 3/3 health proof, tests/test_hermes_agent.py
"""
from app.hermes.guardrails import (
    DAILY_LLM_CALL_LIMIT,
    RISKY_ESCALATION_KEYWORDS,
    SAFE_FALLBACK_LADDER,
    SAFE_FIX_ACTIONS,
    check_and_consume_llm_budget,
    detect_prompt_injection,
    is_risky_error,
    new_trace_id,
    reset_llm_budget_for_tests,
    sanitize_untrusted_text,
    wrap_untrusted_error_payload,
)
from app.hermes.memory import (
    compute_semantic_similarity,
    compute_signature,
    find_similar_playbook,
)
from app.hermes.planner import (
    decide_autonomy_tier,
    plan_incident_subtasks,
)
from app.hermes.canary import (
    get_last_canary_result,
    run_canary_if_due,
    run_e2e_canary,
)
from app.hermes.security import (
    SHIELD,
    SecurityShieldMiddleware,
    detect_attack_payload,
)
from app.hermes.tools import (
    TOOL_REGISTRY,
    ToolSpec,
    get_tool_spec,
    list_tools_by_mode,
)

__all__ = [
    "DAILY_LLM_CALL_LIMIT",
    "RISKY_ESCALATION_KEYWORDS",
    "SAFE_FALLBACK_LADDER",
    "SAFE_FIX_ACTIONS",
    "TOOL_REGISTRY",
    "ToolSpec",
    "check_and_consume_llm_budget",
    "compute_semantic_similarity",
    "compute_signature",
    "decide_autonomy_tier",
    "detect_prompt_injection",
    "find_similar_playbook",
    "get_tool_spec",
    "is_risky_error",
    "list_tools_by_mode",
    "new_trace_id",
    "plan_incident_subtasks",
    "reset_llm_budget_for_tests",
    "sanitize_untrusted_text",
    "wrap_untrusted_error_payload",
]
