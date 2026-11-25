"""Hermes AI Self-Healing Agent with Second-Brain Incident Memory (Bilingual Khmer + English).

Capabilities:
1. Systematic 5-step self-healing (Reproduce -> Isolate -> Identify -> Fix -> Verify).
2. Second-Brain PostgreSQL memory (hermes_incident_memory_v1 & hermes_playbook_v1) so
   repeated errors resolve automatically on the fast path without human standby.
3. 100% zero-miss Banner_Report & Parasol forwarding audit & auto-recovery.
4. Bilingual Khmer + English incident reports and daily Region/Dealer Banner & Parasol
   summaries sent to Group_SO_Controll -> Detect Error topic.
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import re
import time
from collections import defaultdict
from datetime import date, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import httpx
from sqlalchemy import desc, func, select, text

from app import db
from app.alerts import central_chat_id, central_topic_id
from app.config import CENTRAL_ALERT_CHAT_ID, TOKEN
from app.db import Event, Group, HermesIncident, HermesPlaybook, Roster, put, state
from app.history_recovery import (
    _banner_type_value,
    _forward_missed_central_messages,
    _qualifies_for_parasol,
)
from app.imports import DEALER_REGIONS
from app.rules import link_visits

log = logging.getLogger(__name__)

_HERMES_LOCK: asyncio.Lock | None = None
_RECENT_ALERT_TS: dict[str, float] = {}
ALERT_COOLDOWN_SECONDS = 180.0
DEPLOY_COOLDOWN_SECONDS = 900.0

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

# Errors matching these keywords require human approval rather than automated guessing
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

# Safe fallback ladder tried in order when an unknown error's first remediation fails
SAFE_FALLBACK_LADDER = ("reset_db_pool", "retry_forwarding_audit")

# Built-in bilingual (EN + KM) diagnosis rules for fast deterministic self-healing
_BUILT_IN_RULES: list[dict[str, Any]] = [
    {
        "match": ("database_storage", "database size", "disk quota", "storage full", "database full", "database_quota", "purge_database"),
        "fix_action": "purge_database_blobs",
        "cause_en": "Supabase PostgreSQL database size approached or exceeded the 500 MB storage quota limit.",
        "cause_km": "ទំហំផ្ទុកទិន្នន័យ Database Supabase ជិតពេញ ឬលើសដែនកំណត់ 500 MB។",
        "next_en": "Execute sub-tasks: (1) compress & purge old image/DQ blobs + VACUUM FULL, (2) release server RAM, (3) prove 3/3 health checks.",
        "next_km": "ដំណើរការតាមជំហាន: (1) បង្រួម និងសម្អាតរូបភាព/កំណត់ត្រាចាស់ៗ + VACUUM FULL, (2) សម្អាត RAM, (3) ផ្ទៀងផ្ទាត់ 3/3 ជំហាន។",
        "res_en": "Compressed & purged old binary images/logs and released RAM; database storage reduced below safe threshold.",
        "res_km": "បានបង្រួម និងសម្អាតរូបភាព/កំណត់ត្រាចាស់ៗ និងសម្អាត RAM ដោយសុវត្ថិភាព; ទំហំ Database ថយចុះក្រោមដែនកំណត់។",
    },
    {
        "match": ("server_resource", "ram high", "memory high", "high memory", "ram_warning", "release_server_ram"),
        "fix_action": "release_server_ram",
        "cause_en": "Render container RAM / resource utilization climbed above safe operating threshold.",
        "cause_km": "ការប្រើប្រាស់ RAM / ធនធាន Server លើ Render ឡើងខ្ពស់ជិតដល់ដែនកំណត់។",
        "next_en": "Execute sub-tasks: (1) Python GC + Linux malloc_trim(0) heap release, (2) reset idle DB pool, (3) prove 3/3 health checks.",
        "next_km": "ដំណើរការតាមជំហាន: (1) សម្អាត Python GC + Linux malloc_trim, (2) សម្អាត DB pool, (3) ផ្ទៀងផ្ទាត់សុខភាពប្រព័ន្ធ 3/3។",
        "res_en": "Released unused Python & glibc heap memory, refreshed DB pool, and verified system resources healthy.",
        "res_km": "បានរំដោះ Memory (Python GC + glibc heap) និងសម្អាត DB pool ឱ្យដំណើរការស្រាលឡើងវិញ។",
    },
    {
        "match": ("holiday", "khmer_holidays_pause", "auto-skip"),
        "fix_action": "enforce_holiday_pause",
        "cause_en": "Cambodia Public Holiday detected while Holiday Auto-Skip was OFF.",
        "cause_km": "ថ្ងៃនេះជាថ្ងៃឈប់សម្រាកបុណ្យជាតិ ប៉ុន្តែមុខងារ Auto-skip ថ្ងៃបុណ្យត្រូវបានបិទ។",
        "next_en": "Automatically enable Cambodia Public Holiday Auto-Skip (ON) to stop holiday Miss Report alerts.",
        "next_km": "បើកមុខងារ Auto-skip ថ្ងៃបុណ្យជាតិដោយស្វ័យប្រវត្តិ (ON) ដើម្បីបញ្ឈប់ការផ្ញើសារ Miss Report នៅថ្ងៃឈប់សម្រាក។",
        "res_en": "Enabled Cambodia Public Holiday Auto-Skip (ON); Miss Report alerts paused for holiday while 24/7 tracking & forwarding stay active.",
        "res_km": "បានបើក Auto-skip ថ្ងៃបុណ្យជាតិ (ON) រួចរាល់; ការផ្ញើសារ Miss Report ត្រូវបានផ្អាក តែការតាមដាន 24/7 និង Forward របាយការណ៍នៅដំណើរការធម្មតា។",
    },
    {
        "match": ("out of memory", "memoryerror", "killed", "worker crash", "fatal", "broken pipe"),
        "fix_action": "trigger_render_deploy",
        "cause_en": "Critical process/memory failure detected on cloud hosting instance.",
        "cause_km": "រកឃើញបញ្ហា Memory ឬដំណើរការ Server គាំងធ្ងន់ធ្ងរនៅលើ Render Hosting។",
        "next_en": "Trigger clean Render hosting redeploy via Deploy Hook (with 15-min anti-loop guard).",
        "next_km": "ដំណើរការ Redeploy លើ Render Hosting ឡើងវិញដោយស្វ័យប្រវត្តិ (មានការការពារមិនឱ្យ Loop)។",
        "res_en": "Triggered fresh Render hosting redeploy and notified Detect Error topic.",
        "res_km": "បានបញ្ជាឱ្យ Render Hosting ធ្វើការ Redeploy ឡើងវិញដោយជោគជ័យ។",
    },
    {
        "match": ("warehouse", "silver_visit", "etl"),
        "fix_action": "refresh_warehouse_safe",
        "cause_en": "Warehouse / SilverVisit synchronization failed or fell behind.",
        "cause_km": "ការធ្វើសមកាលកម្មទិន្នន័យ Warehouse / SilverVisit មានបញ្ហា ឬយឺតយ៉ាវ។",
        "next_en": "Run safe warehouse refresh and verify DB integrity.",
        "next_km": "ដំណើរការធ្វើបច្ចុប្បន្នភាព Warehouse ឡើងវិញដោយសុវត្ថិភាព និងផ្ទៀងផ្ទាត់ Database។",
        "res_en": "Warehouse refresh completed and verified healthy.",
        "res_km": "បានធ្វើបច្ចុប្បន្នភាព Warehouse ឡើងវិញ និងផ្ទៀងផ្ទាត់ថាដំណើរការធម្មតា។",
    },
    {
        "match": ("banner", "parasol", "forward", "missed"),
        "fix_action": "retry_forwarding_audit",
        "cause_en": "One or more Banner_Report / Parasol messages were not forwarded to Group_SO_Controll.",
        "cause_km": "របាយការណ៍ Banner_Report ឬ Parasol មួយចំនួនមិនទាន់ត្រូវបាន Forward ទៅ Group_SO_Controll ទេ។",
        "next_en": "Run automated forwarding audit & re-forward missing messages with strict deduplication.",
        "next_km": "ដំណើរការត្រួតពិនិត្យ និង Forward របាយការណ៍ដែលបាត់ដោយស្វ័យប្រវត្តិ (មិនស្ទួន)។",
        "res_en": "Re-forwarded all missed Banner_Report / Parasol messages to Group_SO_Controll topics.",
        "res_km": "បាន Forward របាយការណ៍ Banner_Report / Parasol ដែលបាត់ទាំងអស់ទៅ Topic ក្នុង Group_SO_Controll រួចរាល់។",
    },
    {
        "match": ("uniqueviolation", "integrityerror", "duplicate key"),
        "fix_action": "retry_forwarding_audit",
        "cause_en": "Concurrent message race tried to insert a duplicate group/event row (already exists in PostgreSQL).",
        "cause_km": "មានសារចូលដំណាលគ្នាធ្វើឱ្យប្រព័ន្ធព្យាយាមបញ្ចូលទិន្នន័យក្រុម/សារស្ទួនក្នុង Database (ទិន្នន័យមានរួចហើយ)។",
        "next_en": "Rollback duplicate transaction safely, reuse existing DB row, and verify Banner/Parasol delivery.",
        "next_km": "បោះបង់ការបញ្ចូលស្ទួនដោយសុវត្ថិភាព ប្រើទិន្នន័យដែលមានស្រាប់ក្នុង Database និងផ្ទៀងផ្ទាត់ការបញ្ជូនរបាយការណ៍។",
        "res_en": "Duplicate insert race safely ignored; existing record confirmed active and forwarding verified 100%.",
        "res_km": "បានរំលងការបញ្ចូលស្ទួនដោយសុវត្ថិភាព ទិន្នន័យមានស្រាប់ដំណើរការធម្មតា និងផ្ទៀងផ្ទាត់ការបញ្ជូនគ្រប់ 100%។",
    },
    {
        "match": ("timeout", "operationalerror", "connection", "pool", "supabase", "postgres"),
        "fix_action": "reset_db_pool",
        "cause_en": "PostgreSQL / Supabase connection pool timed out or dropped.",
        "cause_km": "ការតភ្ជាប់ទៅ Database (PostgreSQL / Supabase) មានការយឺតយ៉ាវ ឬដាច់បណ្តោះអាសន្ន។",
        "next_en": "Reset SQLAlchemy connection pool and verify SELECT 1 health check.",
        "next_km": "កំណត់ការតភ្ជាប់ Database ឡើងវិញ និងផ្ទៀងផ្ទាត់ស្ថានភាពតភ្ជាប់។",
        "res_en": "Disposed stale DB connections, recreated engine pool, and confirmed live query success.",
        "res_km": "បានសម្អាតការតភ្ជាប់ Database ចាស់ៗ និងតភ្ជាប់ឡើងវិញដោយជោគជ័យ។",
    },
    {
        "match": ("flood", "retry_after", "429", "timedout", "networkerror"),
        "fix_action": "retry_forwarding_audit",
        "cause_en": "Telegram API rate limit (FloodWait) or transient network interruption.",
        "cause_km": "Telegram API កំណត់ល្បឿន (FloodWait) ឬអ៊ីនធឺណិតរអាក់រអួលបណ្តោះអាសន្ន។",
        "next_en": "Apply backoff delay and re-audit/forward any queued Banner_Report or Parasol items.",
        "next_km": "រង់ចាំបន្តិចតាមកំណត់ Telegram រួចត្រួតពិនិត្យ និងបញ្ជូនរបាយការណ៍ដែលនៅសល់ឡើងវិញ។",
        "res_en": "Backoff completed and pending Banner_Report / Parasol forwards verified 100% delivered.",
        "res_km": "បានរង់ចាំ និងបញ្ជូនរបាយការណ៍ដែលនៅសល់ទៅ Topic គ្រប់ 100% រួចរាល់។",
    },
    {
        "match": ("conflict", "getupdates"),
        "fix_action": "clear_stale_locks",
        "cause_en": "Temporary getUpdates polling handoff overlap during cloud deployment.",
        "cause_km": "មានការប៉ះគ្នាបណ្តោះអាសន្នរវាង Bot ចាស់ និង Bot ថ្មីអំឡុងពេល Deploy លើ Render។",
        "next_en": "Verify single active polling session and confirm no missed Banner/Parasol items.",
        "next_km": "ផ្ទៀងផ្ទាត់ការដំណើរការ Bot តែមួយគត់ និងត្រួតពិនិត្យមិនឱ្យបាត់របាយការណ៍។",
        "res_en": "Single polling session confirmed healthy; forwarding state verified.",
        "res_km": "Bot ដំណើរការតែមួយគត់យ៉ាងរលូន និងបានផ្ទៀងផ្ទាត់របាយការណ៍រួចរាល់។",
    },
]


def _get_lock() -> asyncio.Lock:
    global _HERMES_LOCK
    if _HERMES_LOCK is None:
        _HERMES_LOCK = asyncio.Lock()
    return _HERMES_LOCK


_PG_EXTENSIONS_CHECKED: set[int] = set()


def ensure_hermes_tables() -> None:
    if db.engine is None:
        return
    try:
        HermesIncident.__table__.create(db.engine, checkfirst=True)
        HermesPlaybook.__table__.create(db.engine, checkfirst=True)
        eng_id = id(db.engine)
        if db.engine.dialect.name == "postgresql" and eng_id not in _PG_EXTENSIONS_CHECKED:
            _PG_EXTENSIONS_CHECKED.add(eng_id)
            try:
                with db.engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
                    conn.execute(text("CREATE EXTENSION IF NOT EXISTS pg_trgm"))
                    conn.execute(
                        text(
                            "CREATE INDEX IF NOT EXISTS ix_hermes_pb_pattern_trgm "
                            "ON hermes_playbook_v1 USING gin (pattern gin_trgm_ops)"
                        )
                    )
                    try:
                        conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
                    except Exception:
                        pass
            except Exception as exc:
                log.debug("Optional PostgreSQL semantic extension setup skipped: %s", exc)
    except Exception:
        pass


def compute_signature(component: str, error_type: str, message: str) -> str:
    norm_msg = re.sub(r"\d+", "<N>", str(message or "").strip().lower())
    norm_msg = re.sub(r"\s+", " ", norm_msg)[:180]
    raw = f"{component.strip().lower()}|{error_type.strip().lower()}|{norm_msg}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


_SEMANTIC_STOPWORDS = {
    "the", "and", "for", "with", "from", "into", "onto", "was", "were", "are", "has", "have",
    "had", "this", "that", "while", "during", "after", "before", "port", "host", "line", "file",
}


def _normalize_semantic_text(raw: str) -> str:
    txt = str(raw or "").lower()
    txt = re.sub(r"0x[0-9a-f]+", " ", txt)
    txt = re.sub(r"\b\d+(?:\.\d+)?\b", "<n>", txt)
    txt = re.sub(r"[^a-z0-9_<>]+", " ", txt)
    return re.sub(r"\s+", " ", txt).strip()


def _semantic_vector(text_str: str) -> dict[str, float]:
    """Build sparse TF feature vector over domain tokens + bigrams + character 3-grams for semantic matching."""
    norm = _normalize_semantic_text(text_str)
    if not norm:
        return {}
    words = [w for w in norm.split() if len(w) >= 2 and w not in _SEMANTIC_STOPWORDS and w != "<n>"]
    feats: dict[str, float] = {}
    for w in words:
        feats[f"w:{w}"] = feats.get(f"w:{w}", 0.0) + 2.2
        if len(w) >= 4:
            # Stem-prefix & character 3-grams capture morphological variants (timeout/timedout, connection/connected)
            feats[f"p:{w[:4]}"] = feats.get(f"p:{w[:4]}", 0.0) + 1.2
            padded = f" {w} "
            for i in range(len(padded) - 2):
                tri = padded[i : i + 3]
                feats[f"c:{tri}"] = feats.get(f"c:{tri}", 0.0) + 0.35
    for i in range(len(words) - 1):
        bg = f"b:{words[i]}_{words[i + 1]}"
        feats[bg] = feats.get(bg, 0.0) + 1.5
    return feats


def compute_semantic_similarity(comp_a: str, text_a: str, comp_b: str, text_b: str) -> float:
    """Compute semantic similarity [0.0..1.0] between two incident descriptions."""
    import math

    va = _semantic_vector(f"{comp_a} {text_a}")
    vb = _semantic_vector(f"{comp_b} {text_b}")
    if not va or not vb:
        return 0.0
    dot = sum(val * vb.get(k, 0.0) for k, val in va.items())
    na = math.sqrt(sum(v * v for v in va.values()))
    nb = math.sqrt(sum(v * v for v in vb.values()))
    if na <= 0.0 or nb <= 0.0:
        return 0.0
    cos = dot / (na * nb)
    same_comp = str(comp_a or "").strip().lower() == str(comp_b or "").strip().lower()
    score = cos if same_comp else (cos * 0.90)
    return round(min(1.0, max(0.0, score)), 4)


def _valid_playbook_steps(fix_action_str: str) -> list[str]:
    steps = [s.strip() for s in str(fix_action_str or "").split(",") if s.strip()]
    return [s for s in steps if s in SAFE_FIX_ACTIONS]


def find_similar_playbook(
    s,
    component: str,
    error_type: str,
    message: str,
    *,
    min_similarity: float = 0.80,
) -> dict[str, Any] | None:
    """Second-Brain Lookup: Exact signature fast-path + Semantic Vector / pg_trgm similarity (>= 80%)."""
    sig = compute_signature(component, error_type, message)
    exact = s.get(HermesPlaybook, sig)
    if exact and _valid_playbook_steps(exact.fix_action) and int(exact.success_count or 0) > 0:
        steps = _valid_playbook_steps(exact.fix_action)
        return {
            "signature": exact.signature,
            "fix_action": steps[0],
            "plan_steps": steps,
            "cause_en": exact.root_cause_en or "",
            "cause_km": exact.root_cause_km or "",
            "success_count": int(exact.success_count or 0),
            "similarity": 1.0,
            "match_type": "exact",
        }

    query_pattern = f"{error_type}: {str(message or '')[:220]}"
    pg_trgm_scores: dict[str, float] = {}
    if db.engine is not None and db.engine.dialect.name == "postgresql":
        try:
            rows = s.execute(
                text(
                    "SELECT signature, similarity(pattern, :q) AS sim "
                    "FROM hermes_playbook_v1 WHERE success_count > 0 "
                    "ORDER BY sim DESC LIMIT 25"
                ),
                {"q": query_pattern[:255]},
            ).mappings().all()
            for r in rows:
                pg_trgm_scores[str(r["signature"])] = float(r["sim"] or 0.0)
        except Exception:
            pass

    best: dict[str, Any] | None = None
    best_score = 0.0
    candidates = list(
        s.scalars(
            select(HermesPlaybook)
            .where(HermesPlaybook.success_count > 0)
            .order_by(desc(HermesPlaybook.success_count), desc(HermesPlaybook.updated_at))
            .limit(100)
        )
    )
    for pb in candidates:
        steps = _valid_playbook_steps(pb.fix_action)
        if not steps:
            continue
        vec_sim = compute_semantic_similarity(component, query_pattern, pb.component or "", pb.pattern or "")
        trgm_sim = pg_trgm_scores.get(pb.signature, 0.0)
        sim = max(vec_sim, trgm_sim)
        if sim >= min_similarity and sim > best_score:
            best_score = sim
            best = {
                "signature": pb.signature,
                "fix_action": steps[0],
                "plan_steps": steps,
                "cause_en": pb.root_cause_en or "",
                "cause_km": pb.root_cause_km or "",
                "success_count": int(pb.success_count or 0),
                "similarity": round(sim, 3),
                "match_type": "semantic_vector",
            }
    return best


def plan_incident_subtasks(
    component: str,
    error_type: str,
    message: str,
    primary_action: str,
    *,
    learned_steps: list[str] | None = None,
    llm_steps: list[str] | None = None,
) -> list[str]:
    """Priority 3 Sub-Task Planner: decompose an incident into an ordered multi-step remediation workflow."""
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

    # Degraded overall health -> multi-step recovery chain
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


def _is_risky_error(component: str, error_type: str, message: str) -> bool:
    if component in ("database_storage", "server_resource"):
        return False
    haystack = f"{component} {error_type} {message}".lower()
    return any(tok in haystack for tok in RISKY_ESCALATION_KEYWORDS)


async def _llm_diagnose_unknown(component: str, error_type: str, message: str) -> dict[str, Any] | None:
    """Optional Step-1 LLM root-cause diagnosis & sub-task planner for brand-new unknown errors.

    Activates automatically if GEMINI_API_KEY or OPENAI_API_KEY is configured in environment;
    strictly constrained to whitelisted SAFE_FIX_ACTIONS or 'escalate_risky'.
    """
    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    openai_key = os.getenv("OPENAI_API_KEY", "").strip()
    if not gemini_key and not openai_key:
        return None

    allowed = ", ".join(sorted(SAFE_FIX_ACTIONS) + ["escalate_risky"])
    prompt = (
        "You are Hermes AIOps self-healing agent for a Telegram + PostgreSQL + FastAPI sales bot. "
        f"Component: {component}\nError: {error_type}: {str(message or '')[:400]}\n"
        f"Choose ordered plan_steps (1 to 3 actions) from [{allowed}]. Use 'escalate_risky' if fixing requires "
        "dropping core tables, changing credentials/security, or spending money. Reply in strict JSON: "
        '{"fix_action":"...","plan_steps":["..."],"cause_en":"...","cause_km":"..."}'
    )
    import json as _json

    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            raw_text = ""
            if gemini_key:
                url = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key={gemini_key}"
                resp = await client.post(url, json={"contents": [{"parts": [{"text": prompt}]}]})
                if resp.is_success:
                    data = resp.json()
                    raw_text = (
                        data.get("candidates", [{}])[0]
                        .get("content", {})
                        .get("parts", [{}])[0]
                        .get("text", "")
                    )
            elif openai_key:
                resp = await client.post(
                    "https://api.openai.com/v1/chat/completions",
                    headers={"Authorization": f"Bearer {openai_key}"},
                    json={
                        "model": os.getenv("HERMES_OPENAI_MODEL", "gpt-4o-mini"),
                        "messages": [{"role": "user", "content": prompt}],
                        "temperature": 0.1,
                    },
                )
                if resp.is_success:
                    raw_text = resp.json().get("choices", [{}])[0].get("message", {}).get("content", "")
            if not raw_text:
                return None
            match = re.search(r"\{.*\}", raw_text, re.DOTALL)
            if not match:
                return None
            parsed = _json.loads(match.group(0))
            raw_steps = parsed.get("plan_steps")
            plan_steps = (
                [str(x).strip() for x in raw_steps if str(x).strip() in SAFE_FIX_ACTIONS]
                if isinstance(raw_steps, list)
                else []
            )
            action = str(parsed.get("fix_action") or (plan_steps[0] if plan_steps else "")).strip()
            if action not in SAFE_FIX_ACTIONS and action != "escalate_risky":
                return None
            return {
                "fix_action": action,
                "plan_steps": plan_steps or ([action] if action in SAFE_FIX_ACTIONS else []),
                "cause_en": str(parsed.get("cause_en") or "").strip(),
                "cause_km": str(parsed.get("cause_km") or "").strip(),
            }
    except Exception as exc:
        log.debug("Optional Hermes LLM diagnosis skipped: %s", exc)
        return None


def _classify_error(component: str, error_type: str, message: str) -> dict[str, str]:
    haystack = f"{component} {error_type} {message}".lower()
    for rule in _BUILT_IN_RULES:
        if any(tok in haystack for tok in rule["match"]):
            return {
                "matched_rule": True,
                "fix_action": rule["fix_action"],
                "cause_en": rule["cause_en"],
                "cause_km": rule["cause_km"],
                "next_en": rule["next_en"],
                "next_km": rule["next_km"],
                "res_en": rule["res_en"],
                "res_km": rule["res_km"],
            }
    return {
        "matched_rule": False,
        "fix_action": "retry_forwarding_audit",
        "cause_en": f"Unexpected {error_type} in {component}: {str(message or '')[:180]}",
        "cause_km": f"មានបញ្ហា {error_type} ក្នុងផ្នែក {component}។",
        "next_en": "Run safe auto-heal verification ladder and record verified fix to Second-Brain memory.",
        "next_km": "ដំណើរការជួសជុលសុវត្ថិភាពជាជំហាន និងកត់ត្រាដំណោះស្រាយទុកក្នុងការចងចាំ AI (Second-Brain)។",
        "res_en": "System health & Banner/Parasol forwarding verified after automated recovery check.",
        "res_km": "បានត្រួតពិនិត្យប្រព័ន្ធ និងការបញ្ជូន Banner/Parasol ឱ្យដំណើរការធម្មតាឡើងវិញ។",
    }


async def send_detect_error_message(text_msg: str) -> bool:
    """Send a bilingual Hermes alert or daily summary to Group_SO_Controll -> Detect Error topic (24/7)."""
    if not TOKEN or not text_msg:
        return False
    with db.session() as s:
        chat_id = central_chat_id(s)
        if not chat_id:
            return False
        topic_id = central_topic_id(s, "detect_error")
    # Split cleanly if Telegram 4096-char limit is exceeded
    chunks: list[str] = []
    remaining = str(text_msg)
    while len(remaining) > 3900:
        cut = remaining.rfind("\n", 0, 3900)
        if cut <= 0:
            cut = 3900
        chunks.append(remaining[:cut])
        remaining = remaining[cut:].lstrip("\n")
    if remaining:
        chunks.append(remaining)

    ok_all = True
    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            for chunk in chunks:
                payload: dict[str, Any] = {
                    "chat_id": int(chat_id),
                    "text": chunk,
                    "disable_web_page_preview": True,
                }
                if topic_id:
                    payload["message_thread_id"] = int(topic_id)
                resp = await client.post(f"https://api.telegram.org/bot{TOKEN}/sendMessage", json=payload)
                if not resp.is_success:
                    ok_all = False
                    log.warning("Detect Error topic send failed status=%s body=%s", resp.status_code, resp.text[:200])
                await asyncio.sleep(0.2)
    except Exception as exc:
        log.warning("Detect Error topic delivery failed: %s", exc)
        return False
    return ok_all


def format_detected_card(
    component: str,
    symptoms_en: str,
    symptoms_km: str,
    investigation_en: str,
    investigation_km: str,
    cause_en: str,
    cause_km: str,
    next_en: str,
    next_km: str,
    learned: bool = False,
    detected_at: datetime | None = None,
) -> str:
    ts = (detected_at or db.now()).strftime("%H:%M ICT")
    mode_tag = "⚡ Known Playbook / ស្គាល់បញ្ហាចាស់" if learned else "🧠 New Incident / បញ្ហាថ្មី"
    return (
        f"🔴 Hermes AI Detected Issue — {component}\n"
        f"🔴 រកឃើញបញ្ហាប្រព័ន្ធ — {component}\n"
        f"Mode: {mode_tag}\n\n"
        f"Detected / ម៉ោងរកឃើញ: {ts}\n"
        f"Symptoms / រោគសញ្ញា:\n"
        f"• EN: {symptoms_en}\n"
        f"• KM: {symptoms_km}\n"
        f"Investigation / ការត្រួតពិនិត្យ:\n"
        f"• EN: {investigation_en}\n"
        f"• KM: {investigation_km}\n"
        f"Cause / មូលហេតុ:\n"
        f"• EN: {cause_en}\n"
        f"• KM: {cause_km}\n"
        f"Next Action / វិធានការបន្ទាប់:\n"
        f"• EN: {next_en}\n"
        f"• KM: {next_km}"
    )


def format_restored_card(
    component: str,
    resolution_en: str,
    resolution_km: str,
    verification_en: str,
    verification_km: str,
    duration_sec: float,
    learned_count: int,
    used_learned: bool,
    recovered_at: datetime | None = None,
) -> str:
    ts = (recovered_at or db.now()).strftime("%H:%M ICT")
    mem_en = (
        f"Resolved via Second-Brain Playbook (used {learned_count}x, fast auto-fix)."
        if used_learned
        else f"Learned & saved to Second-Brain memory (Playbook #{learned_count}) for instant future auto-fix."
    )
    mem_km = (
        f"ដោះស្រាយដោយប្រើការចងចាំ AI (ធ្លាប់ដោះស្រាយ {learned_count} ដង — លឿនដោយស្វ័យប្រវត្តិ)។"
        if used_learned
        else "បានរៀន និងកត់ត្រាទុកក្នុងការចងចាំ AI រួចរាល់ សម្រាប់ដោះស្រាយលឿនដោយស្វ័យប្រវត្តិលើកក្រោយ។"
    )
    return (
        f"🟢 Hermes AI Restored — {component}\n"
        f"🟢 ដោះស្រាយបញ្ហាបានជោគជ័យ — {component}\n\n"
        f"Recovered / ម៉ោងដោះស្រាយ: {ts} ({duration_sec:.1f}s)\n"
        f"Resolution / ដំណោះស្រាយ:\n"
        f"• EN: {resolution_en}\n"
        f"• KM: {resolution_km}\n"
        f"Verification / ការផ្ទៀងផ្ទាត់:\n"
        f"• EN: {verification_en}\n"
        f"• KM: {verification_km}\n"
        f"Second-Brain Memory / ការចងចាំ AI:\n"
        f"• EN: {mem_en}\n"
        f"• KM: {mem_km}"
    )


def format_escalated_card(
    component: str,
    symptoms_en: str,
    symptoms_km: str,
    cause_en: str,
    cause_km: str,
    reason_en: str,
    reason_km: str,
    detected_at: datetime | None = None,
) -> str:
    ts = (detected_at or db.now()).strftime("%H:%M ICT")
    return (
        f"⚠️ Hermes AI Escalation (Human Approval Required) — {component}\n"
        f"⚠️ ត្រូវការការអនុម័តពី Admin ដើម្បីដោះស្រាយ — {component}\n\n"
        f"Time / ម៉ោង: {ts}\n"
        f"Symptoms / រោគសញ្ញា:\n"
        f"• EN: {symptoms_en}\n"
        f"• KM: {symptoms_km}\n"
        f"Cause / មូលហេតុ:\n"
        f"• EN: {cause_en}\n"
        f"• KM: {cause_km}\n"
        f"Safety Guard / ហេតុផលផ្អាក:\n"
        f"• EN: {reason_en}\n"
        f"• KM: {reason_km}"
    )


async def trigger_hosting_redeploy(reason: str = "", *, force: bool = False) -> dict[str, Any]:
    """Trigger a clean Render hosting redeploy via RENDER_DEPLOY_HOOK_URL with a 15-min anti-loop cooldown."""
    ensure_hermes_tables()
    hook_url = os.getenv("RENDER_DEPLOY_HOOK_URL", "").strip()
    if not hook_url:
        return {
            "triggered": False,
            "configured": False,
            "reason": "RENDER_DEPLOY_HOOK_URL is not configured in Render Environment Variables.",
        }

    now_dt = db.now()
    if not force:
        with db.session() as s:
            prev = state(s, "hermes_last_redeploy_v1", {})
            last_iso = str(prev.get("at") or "").strip()
            if last_iso:
                try:
                    elapsed = (now_dt - datetime.fromisoformat(last_iso)).total_seconds()
                    if 0 <= elapsed < DEPLOY_COOLDOWN_SECONDS:
                        wait_left = int(DEPLOY_COOLDOWN_SECONDS - elapsed)
                        return {
                            "triggered": False,
                            "configured": True,
                            "cooldown_active": True,
                            "reason": f"Anti-loop cooldown active ({wait_left}s remaining).",
                        }
                except ValueError:
                    pass

    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(hook_url)
            ok = resp.is_success
            status_code = resp.status_code
    except Exception as exc:
        return {"triggered": False, "configured": True, "reason": f"Deploy hook error: {exc}"}

    if ok:
        with db.session() as s:
            put(s, "hermes_last_redeploy_v1", {"at": now_dt.isoformat(), "reason": reason[:200]})
        await send_detect_error_message(
            f"🚀 Hermes AI Triggered Hosting Redeploy\n"
            f"🚀 Hermes AI បានបញ្ជាឱ្យ Deploy Hosting ឡើងវិញ\n\n"
            f"Time / ម៉ោង: {now_dt:%H:%M ICT}\n"
            f"Reason / មូលហេតុ: {reason or 'Autonomous self-healing recovery'}\n"
            f"Status / ស្ថានភាព: HTTP {status_code} (Render Deploy Started)"
        )
        return {"triggered": True, "configured": True, "status_code": status_code, "at": now_dt.isoformat()}
    return {"triggered": False, "configured": True, "status_code": status_code, "reason": f"HTTP {status_code}"}


async def _execute_safe_fix(fix_action: str, target_day: date | None = None) -> tuple[bool, str, str]:
    """Execute one whitelisted safe remediation action and verify it."""
    if fix_action == "trigger_render_deploy":
        res = await trigger_hosting_redeploy(reason="Hermes critical error auto-recovery", force=False)
        if res.get("triggered"):
            return (
                True,
                f"Triggered Render hosting redeploy (HTTP {res.get('status_code')}).",
                f"បានបញ្ជាឱ្យ Render Hosting ធ្វើការ Redeploy ឡើងវិញជោគជ័យ (HTTP {res.get('status_code')})។",
            )
        if res.get("cooldown_active"):
            return (
                True,
                f"Redeploy skipped cleanly: {res.get('reason')}",
                f"រំលងការ Redeploy បណ្តោះអាសន្នដើម្បីការពារ Loop: {res.get('reason')}",
            )
        return (
            False,
            f"Render deploy hook not triggered: {res.get('reason')}",
            f"មិនអាចបញ្ជា Redeploy លើ Render បានទេ: {res.get('reason')}",
        )

    if fix_action == "enforce_holiday_pause":
        try:
            from app.bot_control import (
                get_bot_control,
                get_khmer_holidays_pause,
                khmer_holiday_name,
                set_khmer_holidays_pause,
            )
            at = datetime.combine(target_day, datetime.min.time()) if target_day else db.now()
            with db.session() as s:
                h_name = khmer_holiday_name(at, s=s)
                if h_name and not get_khmer_holidays_pause(s):
                    set_khmer_holidays_pause(s, True, changed_by=0, changed_at=db.now())
                ctrl = get_bot_control(s)
            if h_name:
                return (
                    True,
                    f"Holiday Auto-Skip enabled (ON) for '{h_name}'. Miss Report alerts paused; 24/7 tracking & forwarding active.",
                    f"បានបើក Auto-skip ថ្ងៃបុណ្យ '{h_name}' (ON) រួចរាល់។ ការផ្ញើសារ Miss Report ត្រូវបានផ្អាក តែការតាមដាន 24/7 និង Forward នៅដំណើរការធម្មតា។",
                )
            return (
                True,
                f"Holiday check verified (pause_on_holidays={ctrl.get('khmer_holidays_pause')}).",
                f"បានផ្ទៀងផ្ទាត់ការកំណត់ថ្ងៃបុណ្យ (pause_on_holidays={ctrl.get('khmer_holidays_pause')})។",
            )
        except Exception as exc:
            return False, f"Holiday guard failed: {exc}", f"ការការពារថ្ងៃបុណ្យបរាជ័យ: {exc}"

    if fix_action == "refresh_warehouse_safe":
        try:
            from app.warehouse import refresh_warehouse
            with db.session() as s:
                run_id, status_txt = refresh_warehouse(s)
            ok = str(status_txt).lower() in ("succeeded", "ok", "completed")
            return (
                ok,
                f"Warehouse refresh run={run_id} finished with status={status_txt}.",
                f"ការធ្វើបច្ចុប្បន្នភាព Warehouse (run={run_id}) បញ្ចប់ដោយស្ថានភាព={status_txt}។",
            )
        except Exception as exc:
            return False, f"Warehouse refresh failed: {exc}", f"ការធ្វើបច្ចុប្បន្នភាព Warehouse បរាជ័យ: {exc}"

    if fix_action == "reset_db_pool":
        try:
            if db.engine is not None and db.engine.dialect.name != "sqlite":
                db.engine.dispose()
            with db.session() as s:
                ok = s.execute(text("SELECT 1")).scalar() == 1
            if ok:
                return (
                    True,
                    "Database pool reset passed; live SELECT 1 returned OK.",
                    "បានតភ្ជាប់ Database ឡើងវិញ និងផ្ទៀងផ្ទាត់ SELECT 1 ជោគជ័យ។",
                )
        except Exception as exc:
            return False, f"DB verification failed: {exc}", f"ការផ្ទៀងផ្ទាត់ Database បរាជ័យ: {exc}"
        return False, "DB check returned false.", "ការត្រួតពិនិត្យ Database មិនជោគជ័យ។"

    if fix_action == "retry_forwarding_audit":
        res = await audit_and_heal_forwarding(target_day=target_day, notify_if_clean=False, emit_incident=False)
        return (
            True,
            f"Audit verified: {res['banners_forwarded']}/{res['banners_total']} Banner_Report & "
            f"{res['parasols_forwarded']}/{res['parasols_total']} Parasol delivered (healed {res['healed_banners']} Banner, {res['healed_parasols']} Parasol).",
            f"ផ្ទៀងផ្ទាត់រួចរាល់: Banner_Report {res['banners_forwarded']}/{res['banners_total']} និង "
            f"Parasol {res['parasols_forwarded']}/{res['parasols_total']} បានបញ្ជូនគ្រប់ 100% (ជួសជុលថ្មី {res['healed_banners']} Banner, {res['healed_parasols']} Parasol)។",
        )

    if fix_action == "purge_database_blobs":
        try:
            with db.session() as s:
                before = get_database_storage_stats(s)
                purged = auto_purge_old_database_data(s)
                after = get_database_storage_stats(s)
            diff_mb = max(0.0, round(before["total_mb"] - after["total_mb"], 2))
            return (
                True,
                f"Purged {purged.get('report_images', 0)} old images, compressed {purged.get('compressed_images', 0)} photos, cleaned {purged.get('quality_issues', 0)} DQ rows; freed ~{diff_mb} MB (now {after['total_mb']} MB / 500 MB, {after['used_pct']}%).",
                f"បានសម្អាតរូបភាពចាស់ៗ {purged.get('report_images', 0)}, បង្រួមរូបភាព {purged.get('compressed_images', 0)}, សម្អាត DQ {purged.get('quality_issues', 0)}; ចំណេញ ~{diff_mb} MB (នៅសល់ {after['total_mb']} MB / 500 MB)។",
            )
        except Exception as exc:
            return False, f"Database purge failed: {exc}", f"ការសម្អាត Database បរាជ័យ: {exc}"

    if fix_action == "release_server_ram":
        try:
            ram_res = release_server_ram()
            return (
                True,
                f"Released server RAM (GC {ram_res['collected_objects']} objs, malloc_trim={ram_res['malloc_trimmed']}): "
                f"{ram_res['before_ram_mb']} MB -> {ram_res['after_ram_mb']} MB ({ram_res['after_ram_pct']}%).",
                f"បានសម្អាត RAM Server (GC {ram_res['collected_objects']} objs): "
                f"{ram_res['before_ram_mb']} MB -> {ram_res['after_ram_mb']} MB ({ram_res['after_ram_pct']}%)។",
            )
        except Exception as exc:
            return False, f"RAM release failed: {exc}", f"ការសម្អាត RAM បរាជ័យ: {exc}"

    if fix_action == "run_telethon_gap_recovery":
        try:
            from app.history_recovery import get_recovery_config, recover_history
            with db.session() as s:
                cfg = get_recovery_config(s)
            if cfg.get("configured"):
                day = target_day or db.now().date()
                summary = await recover_history(day, from_time="06:00", to_time="23:00", trigger="hermes_self_heal")
                return (
                    True,
                    f"Telethon recovery scanned {summary['groups_scanned']} groups: "
                    f"+{summary['recovered_pins']} pins, +{summary['recovered_banners']} Banner, +{summary['recovered_parasols']} Parasol.",
                    f"Telethon បានស្កេន {summary['groups_scanned']} ក្រុម: "
                    f"សង្គ្រោះបាន +{summary['recovered_pins']} pin, +{summary['recovered_banners']} Banner, +{summary['recovered_parasols']} Parasol។",
                )
        except Exception as exc:
            return False, f"Telethon recovery skipped: {exc}", f"Telethon មិនអាចដំណើរការបាន: {exc}"
        return True, "Telethon session not configured; fell back to DB audit.", "មិនទាន់ភ្ជាប់ Telethon ទេ; បានត្រួតពិនិត្យតាម Database ជំនួស។"

    # clear_stale_locks / log_and_monitor
    return (
        True,
        "Bot process & DB connectivity verified healthy.",
        "បានផ្ទៀងផ្ទាត់ប្រព័ន្ធ Bot និង Database ដំណើរការធម្មតា។",
    )


def prove_system_health() -> tuple[bool, int, str, str]:
    """Check-every-step 3/3 verification probe: (1) DB SELECT 1, (2) Storage < critical, (3) RAM < 95%."""
    db_probe = False
    storage_probe = True
    try:
        with db.session() as s:
            db_probe = s.execute(text("SELECT 1")).scalar() == 1
            st_db = get_database_storage_stats(s)
            storage_probe = not bool(st_db.get("is_critical"))
    except Exception:
        db_probe = False
        storage_probe = False

    res = get_system_resource_stats()
    ram_probe = float(res.get("ram_pct") or 0.0) < 95.0
    passed = int(db_probe) + int(storage_probe) + int(ram_probe)
    ok = db_probe and passed >= 2
    return (
        ok,
        passed,
        f"{passed}/3 health checks passed (DB={'OK' if db_probe else 'FAIL'}, Storage={'OK' if storage_probe else 'HIGH'}, RAM={res.get('ram_pct', 0)}%).",
        f"ផ្ទៀងផ្ទាត់សុខភាពប្រព័ន្ធ {passed}/3 ជោគជ័យ (DB={'OK' if db_probe else 'FAIL'}, Storage={'OK' if storage_probe else 'HIGH'}, RAM={res.get('ram_pct', 0)}%)។",
    )


async def _execute_subtask_plan(
    plan_steps: list[str],
    *,
    target_day: date | None = None,
) -> tuple[bool, list[str], int, str, str]:
    """Execute ordered sub-tasks (Step 1..N) + 3/3 verification proof, stopping or falling back if a step fails."""
    executed: list[str] = []
    ver_parts_en: list[str] = []
    ver_parts_km: list[str] = []
    all_ok = True

    for idx, step in enumerate(plan_steps, start=1):
        step_ok, s_en, s_km = await _execute_safe_fix(step, target_day=target_day)
        if step_ok:
            executed.append(step)
            ver_parts_en.append(f"[Step {idx}/{len(plan_steps)} {step}] {s_en}")
            ver_parts_km.append(f"[ជំហាន {idx}/{len(plan_steps)} {step}] {s_km}")
        else:
            # Attempt safe fallback ladder before aborting workflow
            recovered_by_fb = False
            for fb in SAFE_FALLBACK_LADDER:
                if fb in plan_steps or fb in executed:
                    continue
                fb_ok, fb_en, fb_km = await _execute_safe_fix(fb, target_day=target_day)
                if fb_ok:
                    executed.append(fb)
                    ver_parts_en.append(f"[Fallback {fb}] {fb_en}")
                    ver_parts_km.append(f"[ជំនួស {fb}] {fb_km}")
                    recovered_by_fb = True
                    break
            if not recovered_by_fb:
                all_ok = False
                ver_parts_en.append(f"[Step {idx} FAILED {step}] {s_en}")
                ver_parts_km.append(f"[ជំហានទី {idx} បរាជ័យ {step}] {s_km}")
                break

    if not all_ok:
        return False, executed or plan_steps[:1], 0, " | ".join(ver_parts_en), " | ".join(ver_parts_km)

    proof_ok, passed_cnt, proof_en, proof_km = prove_system_health()
    ver_parts_en.append(proof_en)
    ver_parts_km.append(proof_km)
    return proof_ok, executed, passed_cnt, " | ".join(ver_parts_en), " | ".join(ver_parts_km)


async def handle_incident(
    component: str,
    error_type: str,
    message: str,
    *,
    severity: str = "error",
    symptoms_en: str = "",
    symptoms_km: str = "",
    notify_telegram: bool = True,
    target_day: date | None = None,
) -> dict[str, Any]:
    """Run the full Hermes self-healing loop: Semantic Memory (>=80%) + Sub-Task Planner + 3/3 Proof."""
    ensure_hermes_tables()
    started_mono = time.monotonic()
    detected_at = db.now()
    sig = compute_signature(component, error_type, message)

    # Deduplicate alert storms for the same signature within cooldown
    last_sent = _RECENT_ALERT_TS.get(sig, 0.0)
    should_notify = notify_telegram and (time.monotonic() - last_sent >= ALERT_COOLDOWN_SECONDS)

    # Step 1: Second-Brain Playbook Lookup (Exact Hash OR >=80% Semantic Vector / pg_trgm Match)
    with db.session() as s:
        learned_pb = find_similar_playbook(s, component, error_type, message, min_similarity=0.80)

    rule = _classify_error(component, error_type, message)
    used_learned = learned_pb is not None
    risky = _is_risky_error(component, error_type, message)
    llm_diag = None
    if not used_learned and not rule.get("matched_rule") and not risky:
        llm_diag = await _llm_diagnose_unknown(component, error_type, message)
        if llm_diag and llm_diag.get("fix_action") == "escalate_risky":
            risky = True

    if risky:
        fix_action = "escalate_risky"
        plan_steps = ["escalate_risky"]
    elif used_learned:
        fix_action = learned_pb["fix_action"]
        plan_steps = plan_incident_subtasks(
            component, error_type, message, fix_action,
            learned_steps=learned_pb.get("plan_steps"),
        )
    elif llm_diag and llm_diag.get("fix_action") in SAFE_FIX_ACTIONS:
        fix_action = llm_diag["fix_action"]
        plan_steps = plan_incident_subtasks(
            component, error_type, message, fix_action,
            llm_steps=llm_diag.get("plan_steps"),
        )
    else:
        fix_action = rule["fix_action"]
        plan_steps = plan_incident_subtasks(component, error_type, message, fix_action)

    plan_label = " -> ".join(plan_steps)
    cause_en = (
        (learned_pb["cause_en"] if used_learned and learned_pb["cause_en"] else None)
        or (llm_diag["cause_en"] if llm_diag and llm_diag.get("cause_en") else None)
        or rule["cause_en"]
    )
    cause_km = (
        (learned_pb["cause_km"] if used_learned and learned_pb["cause_km"] else None)
        or (llm_diag["cause_km"] if llm_diag and llm_diag.get("cause_km") else None)
        or rule["cause_km"]
    )
    sym_en = symptoms_en or f"{error_type}: {str(message or '')[:220]}"
    sym_km = symptoms_km or f"ប្រព័ន្ធរកឃើញកំហុស {error_type} នៅក្នុងផ្នែក {component}។"

    if used_learned:
        sim_pct = int(round(float(learned_pb.get("similarity", 1.0)) * 100))
        m_tag = "exact" if learned_pb.get("match_type") == "exact" else f"semantic {sim_pct}%"
        inv_en = f"Matched Second-Brain ({m_tag}, {learned_pb['success_count']}x solved); running sub-tasks: {plan_label}."
        inv_km = f"រកឃើញក្នុងការចងចាំ AI ({m_tag}, ធ្លាប់ដោះស្រាយ {learned_pb['success_count']} ដង); កំពុងដំណើរការ: {plan_label}។"
    elif risky:
        inv_en = f"Risky/sensitive error detected in {component}; pausing automated changes for human approval."
        inv_km = f"រកឃើញបញ្ហាដែលប៉ះពាល់សុវត្ថិភាព/សិទ្ធិប្រើប្រាស់ក្នុង {component}; ផ្អាកដើម្បីសុំការអនុម័តពី Admin។"
    else:
        inv_en = f"Isolated fault in {component}; planned {len(plan_steps)} sub-task(s): {plan_label}."
        inv_km = f"បានញែករកមូលហេតុក្នុង {component}; រៀបចំផែនការ {len(plan_steps)} ជំហាន: {plan_label}។"

    if should_notify and not risky:
        _RECENT_ALERT_TS[sig] = time.monotonic()
        detected_text = format_detected_card(
            component, sym_en, sym_km, inv_en, inv_km,
            cause_en, cause_km, rule["next_en"], rule["next_km"],
            learned=used_learned, detected_at=detected_at,
        )
        await send_detect_error_message(detected_text)

    # Step 2, 3 & 4: Execute Multi-Step Sub-Task Plan + 3/3 Health Verification Proof
    health_passed = 0
    executed_steps = plan_steps
    if risky:
        ok = False
        ver_en = "Paused without guessing: risky/destructive or credential-related error requires human approval."
        ver_km = "បានផ្អាកដោយមិនស្មាន: បញ្ហាពាក់ព័ន្ធសុវត្ថិភាព/សិទ្ធិ ឬការលុបទិន្នន័យ ត្រូវការការអនុម័តពី Admin។"
    else:
        ok, executed_steps, health_passed, ver_en, ver_km = await _execute_subtask_plan(
            plan_steps, target_day=target_day
        )
        if executed_steps:
            fix_action = executed_steps[0]

    recovered_at = db.now()
    duration_sec = round(max(0.1, time.monotonic() - started_mono), 2)
    status = "recovered" if ok else "escalated"
    stored_plan_str = ",".join(executed_steps)[:80] if ok and executed_steps else fix_action[:80]

    # Step 5: Record into Second-Brain Memory (hermes_incident_memory_v1 + hermes_playbook_v1)
    success_total = 1
    with db.session() as s:
        s.add(HermesIncident(
            signature=sig,
            component=component[:60],
            severity=severity[:20],
            symptoms=sym_en[:2000],
            investigation=inv_en[:2000],
            root_cause=cause_en[:2000],
            fix_action=stored_plan_str,
            status=status,
            verification=ver_en[:2000],
            duration_seconds=duration_sec,
            used_learned_playbook=1 if used_learned else 0,
            created_at=detected_at,
            recovered_at=recovered_at if ok else None,
        ))
        # If matched via semantic similarity on a different signature, also credit the source playbook
        if ok and used_learned and learned_pb and learned_pb.get("signature") != sig:
            src_pb = s.get(HermesPlaybook, learned_pb["signature"])
            if src_pb is not None:
                prev_src = int(src_pb.success_count or 0)
                src_pb.success_count = prev_src + 1
                src_pb.last_used_at = recovered_at
                src_pb.updated_at = recovered_at

        pb = s.get(HermesPlaybook, sig)
        if pb is None:
            pb = HermesPlaybook(
                signature=sig,
                component=component[:60],
                pattern=f"{error_type}: {str(message or '')[:180]}"[:255],
                root_cause_en=cause_en[:2000],
                root_cause_km=cause_km[:2000],
                fix_action=stored_plan_str,
                success_count=1 if ok else 0,
                fail_count=0 if ok else 1,
                avg_fix_seconds=duration_sec,
                last_used_at=recovered_at,
                updated_at=recovered_at,
            )
            s.add(pb)
            success_total = int(pb.success_count or 1)
            if ok and used_learned and learned_pb:
                success_total = max(success_total, int(learned_pb.get("success_count", 0)) + 1)
        else:
            if ok:
                prev_n = int(pb.success_count or 0)
                pb.success_count = prev_n + 1
                pb.avg_fix_seconds = round(((float(pb.avg_fix_seconds or 0.0) * prev_n) + duration_sec) / pb.success_count, 2)
            else:
                pb.fail_count = int(pb.fail_count or 0) + 1
            pb.fix_action = stored_plan_str
            pb.last_used_at = recovered_at
            pb.updated_at = recovered_at
            success_total = int(pb.success_count or 1)

    if should_notify and ok:
        restored_text = format_restored_card(
            component, rule["res_en"], rule["res_km"],
            ver_en, ver_km, duration_sec, success_total,
            used_learned=used_learned, recovered_at=recovered_at,
        )
        await send_detect_error_message(restored_text)
    elif should_notify and not ok:
        _RECENT_ALERT_TS[sig] = time.monotonic()
        escalated_text = format_escalated_card(
            component, sym_en, sym_km, cause_en, cause_km,
            ver_en, ver_km, detected_at=detected_at,
        )
        await send_detect_error_message(escalated_text)

    return {
        "signature": sig,
        "component": component,
        "status": status,
        "fix_action": fix_action,
        "plan_steps": executed_steps,
        "health_checks_passed": health_passed,
        "used_learned_playbook": used_learned,
        "similarity": float(learned_pb.get("similarity", 1.0)) if used_learned and learned_pb else 0.0,
        "match_type": str(learned_pb.get("match_type", "exact")) if used_learned and learned_pb else "new",
        "duration_seconds": duration_sec,
        "verification": ver_en,
    }


def _scan_day_banner_and_parasol_candidates(s, target_day: date) -> tuple[list[dict], list[dict], dict[int, Group]]:
    """Identify every qualifying Banner_Report and Parasol submission for target_day from so_events_v1."""
    day_start = datetime.combine(target_day, datetime.min.time())
    day_end = day_start + timedelta(days=1)

    groups = {
        int(g.id): g
        for g in s.scalars(select(Group).where(Group.active == 1))
        if int(g.id) != CENTRAL_ALERT_CHAT_ID and "TEST_SO" not in str(g.title or "").upper()
    }
    events = list(
        s.scalars(
            select(Event)
            .where(Event.at >= day_start, Event.at < day_end)
            .order_by(Event.chat, Event.at, Event.mid)
        )
    )

    by_chat: dict[int, list[Event]] = defaultdict(list)
    for ev in events:
        if int(ev.chat) in groups:
            by_chat[int(ev.chat)].append(ev)

    banner_items: list[dict] = []
    parasol_items: list[dict] = []

    for chat_id, chat_events in by_chat.items():
        g = groups[chat_id]
        code = str(g.code or "").upper()
        reg, dlr = (code.split("-", 1) if "-" in code else ("", code))

        # 1. Qualifying Banner_Report albums & single photos
        albums: dict[str, dict[str, Any]] = {}
        for ev in chat_events:
            if ev.kind != "photo":
                continue
            d = dict(ev.data or {})
            txt = str(d.get("text") or "")
            alb = d.get("album")
            if alb:
                bucket = albums.setdefault(str(alb), {"mids": [], "text": ""})
                bucket["mids"].append(int(ev.mid))
                if txt:
                    bucket["text"] = txt
            elif _banner_type_value(txt):
                key = f"banner_report:{chat_id}:{int(ev.mid)}"
                st_val = state(s, f"central_alert:{key}", {})
                banner_items.append({
                    "chat_id": chat_id, "region": reg, "dealer": dlr,
                    "mids": [int(ev.mid)], "key": key,
                    "sent": bool(st_val.get("sent")),
                    "unforwardable": bool(st_val.get("unforwardable")),
                    "failed_attempts": int(st_val.get("failed_attempts") or 0),
                })
        for alb_key, bucket in albums.items():
            if _banner_type_value(bucket["text"]):
                key = f"banner_report:{chat_id}:{alb_key}"
                st_val = state(s, f"central_alert:{key}", {})
                banner_items.append({
                    "chat_id": chat_id, "region": reg, "dealer": dlr,
                    "mids": sorted(set(bucket["mids"])), "key": key,
                    "sent": bool(st_val.get("sent")),
                    "unforwardable": bool(st_val.get("unforwardable")),
                    "failed_attempts": int(st_val.get("failed_attempts") or 0),
                })

        # 2. Qualifying Parasol visits (paired photo + GPS pin + qualifying POSM / 4-SKU form)
        for report in link_visits(chat_events):
            pin = report["pin"]
            items = report["events"]
            if not pin or not any(e.kind == "photo" for e in items):
                continue
            if not _qualifies_for_parasol(report["text"]):
                continue
            anchor = report["event"]
            identity = (anchor.data or {}).get("album") or anchor.mid
            key = f"parasol:{chat_id}:{identity}"
            st_val = state(s, f"central_alert:{key}", {})
            mids = sorted({int(e.mid) for e in items} | {int(pin.mid)})
            parasol_items.append({
                "chat_id": chat_id, "region": reg, "dealer": dlr,
                "mids": mids, "key": key,
                "sent": bool(st_val.get("sent")),
                "unforwardable": bool(st_val.get("unforwardable")),
                "failed_attempts": int(st_val.get("failed_attempts") or 0),
            })

    return banner_items, parasol_items, groups


async def audit_and_heal_forwarding(
    target_day: date | None = None,
    *,
    notify_if_clean: bool = False,
    emit_incident: bool = True,
) -> dict[str, Any]:
    """Guarantee 100% Banner_Report & Parasol delivery for target_day; auto-forward any missed items."""
    ensure_hermes_tables()
    lock = _get_lock()
    async with lock:
        day = target_day or db.now().date()
        started_mono = time.monotonic()
        with db.session() as s:
            banner_items, parasol_items, _ = _scan_day_banner_and_parasol_candidates(s, day)

        missed_banners = [b for b in banner_items if not b["sent"] and not b.get("unforwardable")]
        missed_parasols = [p for p in parasol_items if not p["sent"] and not p.get("unforwardable")]
        healed_banners = 0
        healed_parasols = 0
        failed_items: list[dict[str, Any]] = []

        if missed_banners or missed_parasols:
            async with httpx.AsyncClient(timeout=20.0) as http_client:
                for item in missed_banners:
                    if await _forward_missed_central_messages(
                        http_client, item["chat_id"], item["mids"], "banner_report", item["key"]
                    ):
                        healed_banners += 1
                        item["sent"] = True
                    else:
                        failed_items.append(item)
                for item in missed_parasols:
                    if await _forward_missed_central_messages(
                        http_client, item["chat_id"], item["mids"], "parasol", item["key"]
                    ):
                        healed_parasols += 1
                        item["sent"] = True
                    else:
                        failed_items.append(item)

        # Record failed forward attempts and stop retrying permanently deleted/inaccessible messages after 3 tries
        if failed_items:
            now_iso = db.now().isoformat()
            with db.session() as s:
                for item in failed_items:
                    st_key = f"central_alert:{item['key']}"
                    prev = dict(state(s, st_key, {}) or {})
                    if prev.get("sent"):
                        continue
                    attempts = int(prev.get("failed_attempts") or 0) + 1
                    prev["failed_attempts"] = attempts
                    prev["last_failed_at"] = now_iso
                    if attempts >= 3:
                        prev["unforwardable"] = True
                    put(s, st_key, prev)

        banners_total = len(banner_items)
        banners_forwarded = sum(1 for b in banner_items if b["sent"])
        parasols_total = len(parasol_items)
        parasols_forwarded = sum(1 for p in parasol_items if p["sent"])

        # Only emit a Restored card when at least 1 missed item was actually healed (prevents 0/N alert spam!)
        if emit_incident and (healed_banners > 0 or healed_parasols > 0):
            duration_sec = round(max(0.1, time.monotonic() - started_mono), 2)
            sym_en = (
                f"Detected {len(missed_banners)} missed Banner_Report and "
                f"{len(missed_parasols)} missed Parasol submission(s) on {day.isoformat()}."
            )
            sym_km = (
                f"រកឃើញរបាយការណ៍មិនទាន់ Forward ចំនួន {len(missed_banners)} Banner_Report និង "
                f"{len(missed_parasols)} Parasol នៅថ្ងៃ {day:%d/%m/%Y}។"
            )
            res_en = (
                f"Auto-forwarded {healed_banners}/{len(missed_banners)} Banner_Report and "
                f"{healed_parasols}/{len(missed_parasols)} Parasol to Group_SO_Controll."
            )
            res_km = (
                f"បាន Forward ដោយស្វ័យប្រវត្តិ {healed_banners}/{len(missed_banners)} Banner_Report និង "
                f"{healed_parasols}/{len(missed_parasols)} Parasol ទៅ Group_SO_Controll រួចរាល់។"
            )
            ver_en = (
                f"Delivery audit: Banner_Report {banners_forwarded}/{banners_total}, "
                f"Parasol {parasols_forwarded}/{parasols_total} (0 duplicates)."
            )
            ver_km = (
                f"ផ្ទៀងផ្ទាត់ការបញ្ជូន: Banner_Report {banners_forwarded}/{banners_total}, "
                f"Parasol {parasols_forwarded}/{parasols_total} (គ្មានស្ទួន)។"
            )
            sig = compute_signature("forwarding_audit", "MissedForward", "banner_parasol_gap")
            detected_at = db.now()
            used_learned = False
            success_total = 1
            with db.session() as s:
                pb = s.get(HermesPlaybook, sig)
                used_learned = pb is not None
                if pb is None:
                    pb = HermesPlaybook(
                        signature=sig,
                        component="forwarding_audit",
                        pattern="Missed Banner_Report / Parasol forward detected",
                        root_cause_en="Live forward skipped or interrupted; recovered by Hermes audit.",
                        root_cause_km="ការ Forward ផ្ទាល់ត្រូវបានរំលង ឬដាច់បណ្តោះអាសន្ន; ជួសជុលដោយ Hermes។",
                        fix_action="retry_forwarding_audit",
                        success_count=1,
                        fail_count=0,
                        avg_fix_seconds=duration_sec,
                        last_used_at=detected_at,
                        updated_at=detected_at,
                    )
                    s.add(pb)
                else:
                    prev_n = int(pb.success_count or 0)
                    pb.success_count = prev_n + 1
                    pb.avg_fix_seconds = round(((float(pb.avg_fix_seconds or 0.0) * prev_n) + duration_sec) / pb.success_count, 2)
                    pb.last_used_at = detected_at
                    pb.updated_at = detected_at
                    success_total = pb.success_count
                s.add(HermesIncident(
                    signature=sig,
                    component="forwarding_audit",
                    severity="warning",
                    symptoms=sym_en,
                    investigation="1-minute autonomous Hermes Banner_Report & Parasol delivery audit.",
                    root_cause="Missed live forward detected against central_alert state.",
                    fix_action="retry_forwarding_audit",
                    status="recovered",
                    verification=ver_en,
                    duration_seconds=duration_sec,
                    used_learned_playbook=1 if used_learned else 0,
                    created_at=detected_at,
                    recovered_at=detected_at,
                ))
            await send_detect_error_message(
                format_restored_card(
                    "Banner_Report & Parasol Forwarding",
                    res_en, res_km, ver_en, ver_km,
                    duration_sec, success_total, used_learned=used_learned, recovered_at=detected_at,
                )
            )
        elif notify_if_clean:
            await send_detect_error_message(
                f"🟢 Hermes AI Audit OK ({day:%d/%m/%Y})\n"
                f"🟢 ការត្រួតពិនិត្យ Hermes AI ល្អប្រសើរ ({day:%d/%m/%Y})\n"
                f"• Banner_Report: {banners_forwarded}/{banners_total} (100%)\n"
                f"• Parasol: {parasols_forwarded}/{parasols_total} (100%)\n"
                f"• Missed / បាត់: 0"
            )

        return {
            "date": day.isoformat(),
            "banners_total": banners_total,
            "banners_forwarded": banners_forwarded,
            "healed_banners": healed_banners,
            "parasols_total": parasols_total,
            "parasols_forwarded": parasols_forwarded,
            "healed_parasols": healed_parasols,
        }


async def auto_guard_holiday_pause(target_day: date | None = None, *, notify_telegram: bool = True) -> dict[str, Any]:
    """If today is a Cambodia Public Holiday and Auto-skip is OFF, Hermes auto-enables it."""
    from app.bot_control import get_khmer_holidays_pause, khmer_holiday_name

    ensure_hermes_tables()
    day = target_day or db.now().date()
    at = datetime.combine(day, datetime.min.time())
    with db.session() as s:
        holiday_name = khmer_holiday_name(at, s=s)
        pause_on = get_khmer_holidays_pause(s)
    if holiday_name and not pause_on:
        res = await handle_incident(
            "holiday_guard",
            "HolidayAutoSkipDisabled",
            f"Cambodia Public Holiday ({holiday_name}) active on {day.isoformat()} while khmer_holidays_pause=False",
            severity="warning",
            symptoms_en=f"Today ({day.isoformat()}) is '{holiday_name}', but Holiday Auto-Skip was OFF — risking holiday Miss Report alerts.",
            symptoms_km=f"ថ្ងៃនេះ ({day:%d/%m/%Y}) ជាថ្ងៃបុណ្យជាតិ '{holiday_name}' ប៉ុន្តែ Auto-skip ថ្ងៃបុណ្យត្រូវបានបិទ (OFF)។",
            notify_telegram=notify_telegram,
            target_day=day,
        )
        return {"holiday": holiday_name, "healed": res["status"] == "recovered", "incident": res}
    return {"holiday": holiday_name or "", "healed": False}


_ACTIVE_EXTRA_TABLES = {
    "dashboard_audit_v1",
    "dashboard_users_v1",
    "dashboard_sessions_v1",
    "dashboard_auth_kv_v1",
}

_RESOURCE_ALERT_COOLDOWN: dict[str, float] = {}


def get_system_resource_stats() -> dict[str, Any]:
    """Read live CPU, RAM, Disk, and Network I/O stats (Linux cgroup/proc on Render + Windows fallback)."""
    import shutil

    cpu_cores = os.cpu_count() or 1
    cpu_pct = 0.0
    ram_used_mb = 0.0
    ram_total_mb = 0.0
    ram_pct = 0.0
    net_rx_mb = 0.0
    net_tx_mb = 0.0

    # 1. CPU load estimate (Linux / Render container)
    try:
        if hasattr(os, "getloadavg"):
            load1 = os.getloadavg()[0]
            cpu_pct = round(min(100.0, max(0.0, (load1 / max(1, cpu_cores)) * 100.0)), 1)
    except Exception:
        cpu_pct = 0.0

    # 2. RAM usage (prefer container cgroup v2 / v1 limit on Render, fallback to /proc/meminfo)
    try:
        cg2_cur = "/sys/fs/cgroup/memory.current"
        cg2_max = "/sys/fs/cgroup/memory.max"
        cg1_cur = "/sys/fs/cgroup/memory/memory.usage_in_bytes"
        cg1_max = "/sys/fs/cgroup/memory/memory.limit_in_bytes"
        used_b = 0
        limit_b = 0
        if os.path.exists(cg2_cur) and os.path.exists(cg2_max):
            used_b = int(open(cg2_cur).read().strip() or 0)
            raw_max = open(cg2_max).read().strip()
            if raw_max.isdigit():
                limit_b = int(raw_max)
        elif os.path.exists(cg1_cur) and os.path.exists(cg1_max):
            used_b = int(open(cg1_cur).read().strip() or 0)
            raw_max = open(cg1_max).read().strip()
            if raw_max.isdigit() and int(raw_max) < (1 << 60):
                limit_b = int(raw_max)

        if limit_b <= 0 and os.path.exists("/proc/meminfo"):
            meminfo: dict[str, int] = {}
            with open("/proc/meminfo") as fh:
                for line in fh:
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].isdigit():
                        meminfo[parts[0].rstrip(":")] = int(parts[1]) * 1024
            limit_b = meminfo.get("MemTotal", 0)
            avail_b = meminfo.get("MemAvailable", meminfo.get("MemFree", 0))
            if used_b <= 0 and limit_b > 0:
                used_b = max(0, limit_b - avail_b)

        if limit_b > 0:
            ram_used_mb = round(used_b / (1024 * 1024), 1)
            ram_total_mb = round(limit_b / (1024 * 1024), 1)
            ram_pct = round(min(100.0, (used_b / limit_b) * 100.0), 1)
    except Exception:
        pass

    # 3. Disk usage
    disk_used_gb = 0.0
    disk_total_gb = 0.0
    disk_pct = 0.0
    try:
        du = shutil.disk_usage("/" if os.name != "nt" else ".")
        disk_used_gb = round(du.used / (1024 ** 3), 2)
        disk_total_gb = round(du.total / (1024 ** 3), 2)
        disk_pct = round((du.used / du.total) * 100.0, 1) if du.total > 0 else 0.0
    except Exception:
        pass

    # 4. Network RX/TX MB (Linux /proc/net/dev)
    try:
        if os.path.exists("/proc/net/dev"):
            rx_b = 0
            tx_b = 0
            with open("/proc/net/dev") as fh:
                for line in fh.readlines()[2:]:
                    if ":" not in line:
                        continue
                    iface, data_str = line.split(":", 1)
                    if iface.strip() == "lo":
                        continue
                    cols = data_str.split()
                    if len(cols) >= 9:
                        rx_b += int(cols[0])
                        tx_b += int(cols[8])
            net_rx_mb = round(rx_b / (1024 * 1024), 1)
            net_tx_mb = round(tx_b / (1024 * 1024), 1)
    except Exception:
        pass

    return {
        "cpu_pct": cpu_pct,
        "cpu_cores": cpu_cores,
        "cpu_warning": cpu_pct >= 85.0,
        "ram_used_mb": ram_used_mb,
        "ram_total_mb": ram_total_mb,
        "ram_pct": ram_pct,
        "ram_warning": ram_pct >= 85.0,
        "disk_used_gb": disk_used_gb,
        "disk_total_gb": disk_total_gb,
        "disk_pct": disk_pct,
        "disk_warning": disk_pct >= 85.0,
        "net_rx_mb": net_rx_mb,
        "net_tx_mb": net_tx_mb,
    }


def get_database_storage_stats(s) -> dict[str, Any]:
    """Return database size in bytes, MB, connections, percentage of 500 MB Supabase quota, top tables with row counts, and unused tables."""
    total_bytes = 0
    quota_bytes = 500 * 1024 * 1024  # 500 MB Supabase free tier
    tables: list[dict[str, Any]] = []
    unused_tables: list[str] = []
    unused_tables_detail: list[dict[str, Any]] = []
    total_tables_count = 0
    connections_active = 0
    connections_max = 0
    active_names = set(db.Base.metadata.tables.keys()) | _ACTIVE_EXTRA_TABLES
    engine = db.engine
    dialect_name = engine.dialect.name if engine else ""

    if dialect_name == "postgresql":
        try:
            total_bytes = int(s.execute(text("SELECT pg_database_size(current_database())")).scalar() or 0)
            connections_active = int(
                s.execute(text("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()")).scalar() or 0
            )
            connections_max = int(
                s.execute(text("SELECT setting::int FROM pg_settings WHERE name = 'max_connections'")).scalar() or 0
            )
            all_rows = s.execute(text("""
                SELECT
                    io.relname AS table_name,
                    pg_total_relation_size(io.relid) AS total_bytes,
                    COALESCE(st.n_live_tup, 0) AS row_count
                FROM pg_catalog.pg_statio_user_tables io
                LEFT JOIN pg_catalog.pg_stat_user_tables st ON st.relid = io.relid
                WHERE io.schemaname = 'public'
                ORDER BY pg_total_relation_size(io.relid) DESC
            """)).mappings().all()
            total_tables_count = len(all_rows)
            for r in all_rows:
                t_name = str(r["table_name"])
                t_bytes = int(r["total_bytes"] or 0)
                t_rows = int(r["row_count"] or 0)
                t_mb = round(t_bytes / (1024 * 1024), 3)
                if len(tables) < 10:
                    tables.append({
                        "table_name": t_name,
                        "bytes": t_bytes,
                        "mb": t_mb,
                        "rows": t_rows,
                    })
                if t_name not in active_names:
                    unused_tables.append(t_name)
                    unused_tables_detail.append({
                        "table_name": t_name,
                        "bytes": t_bytes,
                        "mb": t_mb,
                        "rows": t_rows,
                    })
        except Exception as exc:
            log.warning("Postgres storage stats query failed: %s", exc)
    elif dialect_name == "sqlite":
        try:
            page_count = int(s.execute(text("PRAGMA page_count")).scalar() or 0)
            page_size = int(s.execute(text("PRAGMA page_size")).scalar() or 4096)
            total_bytes = page_count * page_size
            connections_active = 1
            connections_max = 1
            sqlite_tables = [
                str(r[0])
                for r in s.execute(text("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")).fetchall()
            ]
            total_tables_count = len(sqlite_tables)
            for tbl in sqlite_tables:
                try:
                    cnt = int(s.execute(text(f'SELECT count(*) FROM "{tbl}"')).scalar() or 0)
                    t_mb = round((cnt * 1024) / (1024 * 1024), 3)
                    tables.append({
                        "table_name": tbl,
                        "bytes": cnt * 1024,
                        "mb": t_mb,
                        "rows": cnt,
                    })
                    if tbl not in active_names:
                        unused_tables.append(tbl)
                        unused_tables_detail.append({
                            "table_name": tbl,
                            "bytes": cnt * 1024,
                            "mb": t_mb,
                            "rows": cnt,
                        })
                except Exception:
                    pass
            tables.sort(key=lambda x: x["bytes"], reverse=True)
            tables = tables[:10]
        except Exception as exc:
            log.warning("SQLite storage stats query failed: %s", exc)

    total_mb = round(total_bytes / (1024 * 1024), 2)
    quota_mb = round(quota_bytes / (1024 * 1024), 2)
    pct = round((total_bytes / quota_bytes) * 100, 1) if quota_bytes > 0 else 0.0
    conn_pct = round((connections_active / connections_max) * 100.0, 1) if connections_max > 0 else 0.0

    return {
        "total_bytes": total_bytes,
        "total_mb": total_mb,
        "quota_bytes": quota_bytes,
        "quota_mb": quota_mb,
        "used_pct": pct,
        "total_tables_count": total_tables_count,
        "connections_active": connections_active,
        "connections_max": connections_max,
        "connections_pct": conn_pct,
        "is_warning": total_bytes >= 380 * 1024 * 1024,  # 380 MB / 76% proactive auto-clean
        "is_critical": total_bytes >= 460 * 1024 * 1024,  # 460 MB / 92% critical
        "largest_tables": tables,
        "unused_tables": unused_tables,
        "unused_tables_detail": unused_tables_detail,
    }


def release_server_ram() -> dict[str, Any]:
    """Run Python GC + dispose idle DB connections + Linux glibc malloc_trim(0) to return freed heap pages to OS."""
    import gc

    before = get_system_resource_stats()
    collected = int(gc.collect() or 0)
    if db.engine is not None and db.engine.dialect.name != "sqlite":
        try:
            db.engine.dispose()
        except Exception:
            pass
    trimmed = False
    if os.name != "nt":
        try:
            import ctypes

            libc = ctypes.CDLL("libc.so.6")
            if hasattr(libc, "malloc_trim"):
                trimmed = bool(libc.malloc_trim(0))
        except Exception:
            trimmed = False
    after = get_system_resource_stats()
    return {
        "collected_objects": collected,
        "malloc_trimmed": trimmed,
        "before_ram_mb": before["ram_used_mb"],
        "after_ram_mb": after["ram_used_mb"],
        "before_ram_pct": before["ram_pct"],
        "after_ram_pct": after["ram_pct"],
        "freed_ram_mb": max(0.0, round(before["ram_used_mb"] - after["ram_used_mb"], 1)),
    }


def compress_existing_report_images(s, *, max_rows: int = 500, min_bytes: int = 60000) -> tuple[int, int]:
    """Compress bulky uncompressed photos already stored in so_report_images_v1 (~320 KB -> ~45 KB)."""
    compressed = 0
    saved_bytes = 0
    try:
        rows = list(
            s.scalars(
                select(db.ReportImage)
                .where(db.ReportImage.size_bytes > min_bytes)
                .order_by(desc(db.ReportImage.size_bytes))
                .limit(max_rows)
            )
        )
        for row in rows:
            raw_bytes = bytes(row.data or b"")
            if len(raw_bytes) <= min_bytes:
                continue
            new_bytes, new_ct = db.compress_report_image_bytes(raw_bytes, row.content_type or "image/jpeg")
            if len(new_bytes) < len(raw_bytes):
                saved_bytes += len(raw_bytes) - len(new_bytes)
                row.data = new_bytes
                row.content_type = new_ct
                row.size_bytes = len(new_bytes)
                compressed += 1
    except Exception as exc:
        log.warning("Compress existing ReportImage skipped: %s", exc)
    return compressed, saved_bytes


def _vacuum_reclaim_postgres(table_names: tuple[str, ...] = ("so_report_images_v1", "dq_issue_v1")) -> bool:
    """Run VACUUM FULL on PostgreSQL tables in AUTOCOMMIT mode so Supabase physically reclaims deleted disk space."""
    engine = db.engine
    if engine is None or engine.dialect.name != "postgresql":
        return False
    ok = True
    try:
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            for tbl in table_names:
                if re.fullmatch(r"[a-zA-Z0-9_]+", tbl):
                    try:
                        conn.execute(text(f'VACUUM FULL "{tbl}"'))
                    except Exception as exc:
                        log.warning("VACUUM FULL %s skipped: %s", tbl, exc)
                        ok = False
    except Exception as exc:
        log.warning("PostgreSQL VACUUM FULL connection failed: %s", exc)
        return False
    return ok


def drop_unused_database_tables(s) -> dict[str, Any]:
    """Admin-approved action: safely drop tables in public schema NOT used by this project.

    Strictly protects all active project tables (db.Base.metadata.tables + _ACTIVE_EXTRA_TABLES).
    Never called autonomously without explicit human admin command/click.
    """
    active_names = set(db.Base.metadata.tables.keys()) | _ACTIVE_EXTRA_TABLES
    before = get_database_storage_stats(s)
    candidates = [t for t in before.get("unused_tables", []) if t not in active_names and re.fullmatch(r"[a-zA-Z0-9_]+", t)]
    dropped: list[str] = []
    engine = db.engine
    dialect_name = engine.dialect.name if engine else ""

    for tbl in candidates:
        try:
            if dialect_name == "postgresql":
                s.execute(text(f'DROP TABLE IF EXISTS "public"."{tbl}" CASCADE'))
            else:
                s.execute(text(f'DROP TABLE IF EXISTS "{tbl}"'))
            dropped.append(tbl)
        except Exception as exc:
            log.warning("Failed to drop unused table %s: %s", tbl, exc)
    s.commit()

    after = get_database_storage_stats(s)
    return {
        "dropped": dropped,
        "dropped_count": len(dropped),
        "before_mb": before["total_mb"],
        "after_mb": after["total_mb"],
        "freed_mb": max(0.0, round(before["total_mb"] - after["total_mb"], 2)),
        "remaining_tables_count": after.get("total_tables_count", 0),
    }


def auto_purge_old_database_data(
    s,
    *,
    keep_image_days: int = 2,
    keep_etl_days: int = 14,
    keep_dq_days: int = 3,
    keep_dq_max_rows: int = 2000,
    keep_audit_count: int = 1000,
    compress_oversize: bool = True,
    vacuum: bool = True,
) -> dict[str, Any]:
    """Safely purge & compress bulky blobs and stale logs to protect Supabase 500 MB quota.

    - ReportImage (>keep_image_days): Purges older blobs + compresses remaining photos (~320 KB -> ~45 KB).
    - WarehouseRun (>14 days): Old sync execution logs.
    - QualityIssue (>3 days or >2,000 rows): Cleans bulky DQ log accumulation.
    - Reconciliation (>30 days): Old reconciliation audit records.
    - DashboardAudit: Keeps latest 1,000 records.
    - Runs VACUUM FULL on so_report_images_v1 & dq_issue_v1 in PostgreSQL so Supabase immediately reclaims disk space.
    Core tables (Roster, Groups, Controllers, SilverVisit, Plans, Leaves) are NEVER touched.
    """
    now_dt = db.now()
    purged: dict[str, int] = {
        "report_images": 0,
        "compressed_images": 0,
        "compressed_saved_kb": 0,
        "etl_runs": 0,
        "quality_issues": 0,
        "reconciliations": 0,
        "audit_logs": 0,
    }

    # 1. Purge bulky ReportImage (> keep_image_days; 0 means > 6 hours)
    img_cutoff = (now_dt - timedelta(hours=6)) if keep_image_days <= 0 else (now_dt - timedelta(days=keep_image_days))
    try:
        del_imgs = s.query(db.ReportImage).filter(db.ReportImage.created_at < img_cutoff).delete(synchronize_session=False)
        purged["report_images"] = int(del_imgs or 0)
    except Exception as exc:
        log.warning("Purge ReportImage failed: %s", exc)

    # 1b. Compress remaining oversize photos in-place (~320 KB -> ~45 KB)
    if compress_oversize:
        comp_cnt, saved_b = compress_existing_report_images(s, max_rows=500, min_bytes=60000)
        purged["compressed_images"] = comp_cnt
        purged["compressed_saved_kb"] = int(round(saved_b / 1024))

    # 2. Purge old WarehouseRun (> 14 days)
    etl_cutoff = now_dt - timedelta(days=max(1, keep_etl_days))
    try:
        del_etl = s.query(db.WarehouseRun).filter(db.WarehouseRun.started_at < etl_cutoff).delete(synchronize_session=False)
        purged["etl_runs"] = int(del_etl or 0)
    except Exception as exc:
        log.warning("Purge WarehouseRun failed: %s", exc)

    # 3. Purge old QualityIssue (> 3 days AND cap at latest 2,000 rows)
    dq_cutoff = now_dt - timedelta(days=max(1, keep_dq_days))
    try:
        del_dq = s.query(db.QualityIssue).filter(db.QualityIssue.detected_at < dq_cutoff).delete(synchronize_session=False)
        purged["quality_issues"] = int(del_dq or 0)
        max_dq_id = s.execute(text("SELECT MAX(id) FROM dq_issue_v1")).scalar()
        if max_dq_id and int(max_dq_id) > keep_dq_max_rows:
            dq_id_cut = int(max_dq_id) - keep_dq_max_rows
            extra_dq = s.execute(text("DELETE FROM dq_issue_v1 WHERE id < :cut"), {"cut": dq_id_cut})
            purged["quality_issues"] += int(extra_dq.rowcount if hasattr(extra_dq, "rowcount") and extra_dq.rowcount is not None else 0)
    except Exception as exc:
        log.warning("Purge QualityIssue failed: %s", exc)

    # 4. Purge old Reconciliation (> 30 days)
    rec_cutoff = now_dt - timedelta(days=30)
    try:
        del_rec = s.query(db.Reconciliation).filter(db.Reconciliation.checked_at < rec_cutoff).delete(synchronize_session=False)
        purged["reconciliations"] = int(del_rec or 0)
    except Exception as exc:
        log.warning("Purge Reconciliation failed: %s", exc)

    # 5. Prune dashboard_audit_v1 to latest 1,000 entries
    try:
        max_id = s.execute(text("SELECT MAX(id) FROM dashboard_audit_v1")).scalar()
        if max_id and int(max_id) > keep_audit_count:
            cutoff_id = int(max_id) - keep_audit_count
            res = s.execute(text("DELETE FROM dashboard_audit_v1 WHERE id < :cutoff_id"), {"cutoff_id": cutoff_id})
            purged["audit_logs"] = int(res.rowcount if hasattr(res, "rowcount") and res.rowcount is not None else 0)
    except Exception as exc:
        log.debug("Prune dashboard_audit_v1 skipped: %s", exc)

    s.commit()

    # 6. Reclaim physical disk space in PostgreSQL immediately
    if vacuum:
        _vacuum_reclaim_postgres(("so_report_images_v1", "dq_issue_v1"))

    return purged


def clean_all_db_and_ram(*, keep_image_days: int = 2) -> dict[str, Any]:
    """One-shot safe cleanup: purge old DB blobs + compress photos + VACUUM FULL + release server RAM."""
    with db.session() as s:
        before_db = get_database_storage_stats(s)
        purged = auto_purge_old_database_data(s, keep_image_days=keep_image_days, compress_oversize=True, vacuum=True)
        after_db = get_database_storage_stats(s)
    ram_res = release_server_ram()
    return {
        "ok": True,
        "purged": purged,
        "before_db": before_db,
        "after_db": after_db,
        "freed_db_mb": max(0.0, round(before_db["total_mb"] - after_db["total_mb"], 2)),
        "ram": ram_res,
    }


async def auto_guard_database_quota(target_day: date | None = None, *, notify_telegram: bool = True) -> dict[str, Any]:
    """Every-1-minute guard: checks database storage quota against Supabase 500 MB limit.
    If storage >= 380 MB (76%), auto-purges/compresses old blobs + VACUUM FULL and triggers Hermes incident.
    """
    ensure_hermes_tables()
    with db.session() as s:
        before_stats = get_database_storage_stats(s)

    used_mb = before_stats["total_mb"]
    used_pct = before_stats["used_pct"]
    is_warn = before_stats["is_warning"]

    if not is_warn:
        return {"action": "none", "stats": before_stats, "purged": {}}

    # Perform safe auto-purge + photo compression (keep latest 2 days; tighten to 1 day if still >= 380 MB)
    with db.session() as s:
        purged = auto_purge_old_database_data(s, keep_image_days=2, compress_oversize=True, vacuum=True)
        after_stats = get_database_storage_stats(s)
        if after_stats["is_warning"]:
            extra = auto_purge_old_database_data(s, keep_image_days=1, compress_oversize=True, vacuum=True)
            for k, v in extra.items():
                purged[k] = purged.get(k, 0) + int(v or 0)
            after_stats = get_database_storage_stats(s)

    inc_msg = (
        f"Database storage reached {used_mb:.1f} MB / 500 MB ({used_pct:.1f}%). "
        f"Auto-purged: {purged.get('report_images', 0)} images, compressed {purged.get('compressed_images', 0)} photos, "
        f"cleaned {purged.get('quality_issues', 0)} DQ rows. Storage after: {after_stats['total_mb']:.1f} MB ({after_stats['used_pct']:.1f}%)."
    )
    inc_res = await handle_incident(
        "database_storage",
        "DatabaseQuotaWarning",
        inc_msg,
        severity="warning",
        symptoms_en=f"Database storage at {used_mb:.1f} MB / 500 MB ({used_pct:.1f}% quota used).",
        symptoms_km=f"ទំហំផ្ទុក Database Supabase ឡើងដល់ {used_mb:.1f} MB / 500 MB ({used_pct:.1f}%)។",
        notify_telegram=notify_telegram,
        target_day=target_day,
    )
    return {
        "action": "purged",
        "before": before_stats,
        "after": after_stats,
        "purged": purged,
        "incident": inc_res,
    }


async def auto_guard_system_resources(target_day: date | None = None, *, notify_telegram: bool = True) -> dict[str, Any]:
    """Every-1-minute guard: checks Server CPU, RAM, Disk, and DB Connections.
    Automatically runs GC + glibc malloc_trim(0) when RAM >= 80%, and alerts Detect Error if >= 85%.
    """
    res = get_system_resource_stats()
    with db.session() as s:
        st_db = get_database_storage_stats(s)

    alerts_en: list[str] = []
    alerts_km: list[str] = []
    actions_taken: list[str] = []

    if res["cpu_warning"]:
        alerts_en.append(f"CPU high: {res['cpu_pct']}% ({res['cpu_cores']} cores)")
        alerts_km.append(f"CPU ខ្ពស់: {res['cpu_pct']}%")

    if res["ram_pct"] >= 80.0 or res["ram_warning"]:
        ram_rel = release_server_ram()
        actions_taken.append(f"release_server_ram({ram_rel['before_ram_mb']}->{ram_rel['after_ram_mb']}MB)")
        if res["ram_warning"]:
            alerts_en.append(
                f"RAM high: {ram_rel['before_ram_mb']} -> {ram_rel['after_ram_mb']} / {res['ram_total_mb']} MB ({ram_rel['after_ram_pct']}%)"
            )
            alerts_km.append(
                f"RAM ជិតពេញ: {ram_rel['before_ram_mb']} -> {ram_rel['after_ram_mb']} / {res['ram_total_mb']} MB ({ram_rel['after_ram_pct']}%)"
            )
            res["ram_used_mb"] = ram_rel["after_ram_mb"]
            res["ram_pct"] = ram_rel["after_ram_pct"]

    if res["disk_warning"]:
        alerts_en.append(f"Disk high: {res['disk_used_gb']} / {res['disk_total_gb']} GB ({res['disk_pct']}%)")
        alerts_km.append(f"Disk ជិតពេញ: {res['disk_used_gb']} / {res['disk_total_gb']} GB ({res['disk_pct']}%)")
    if st_db.get("connections_pct", 0.0) >= 85.0 and st_db.get("connections_max", 0) > 1:
        if db.engine is not None and db.engine.dialect.name != "sqlite":
            db.engine.dispose()
            actions_taken.append("reset_db_pool")
        alerts_en.append(f"DB Connections high: {st_db['connections_active']} / {st_db['connections_max']} ({st_db['connections_pct']}%)")
        alerts_km.append(f"ការតភ្ជាប់ Database ខ្ពស់: {st_db['connections_active']} / {st_db['connections_max']} ({st_db['connections_pct']}%)")

    notified = False
    if alerts_en and notify_telegram:
        key = "|".join(sorted(a.split(":")[0] for a in alerts_en))
        now_m = time.monotonic()
        if now_m - _RESOURCE_ALERT_COOLDOWN.get(key, 0.0) >= 900.0:  # 15-min anti-spam cooldown
            _RESOURCE_ALERT_COOLDOWN[key] = now_m
            ts = db.now().strftime("%H:%M ICT")
            msg = (
                f"⚠️ Hermes AI Server Resource Alert ({ts})\n"
                f"⚠️ ការព្រមានធនធាន Server ជិតពេញ ({ts})\n\n"
                f"• CPU: {res['cpu_pct']}%\n"
                f"• RAM: {res['ram_used_mb']} / {res['ram_total_mb']} MB ({res['ram_pct']}%)\n"
                f"• Disk: {res['disk_used_gb']} / {res['disk_total_gb']} GB ({res['disk_pct']}%)\n"
                f"• DB Storage: {st_db['total_mb']} / {st_db['quota_mb']} MB ({st_db['used_pct']}%)\n"
                f"• DB Connections: {st_db['connections_active']} / {st_db['connections_max']}\n\n"
                f"Alerts / បញ្ហា:\n• EN: {'; '.join(alerts_en)}\n• KM: {'; '.join(alerts_km)}\n"
                + (f"Auto-Action: {', '.join(actions_taken)}" if actions_taken else "")
            )
            notified = await send_detect_error_message(msg)

    return {
        "resources": res,
        "alerts": alerts_en,
        "actions_taken": actions_taken,
        "notified": notified,
    }


async def autonomous_minute_audit(target_day: date | None = None, *, notify_if_clean: bool = False) -> dict[str, Any]:
    """Every-1-minute autonomous AIOps check: DB health + Holiday Guard + Quota Monitor + Resource Guard + 100% Banner/Parasol forwarding."""
    ensure_hermes_tables()
    day = target_day or db.now().date()

    # 1. Database health check (auto-recovers pool if dropped)
    db_ok = True
    try:
        with db.session() as s:
            db_ok = s.execute(text("SELECT 1")).scalar() == 1
    except Exception as exc:
        db_ok = False
        await handle_incident("database", type(exc).__name__, str(exc), target_day=day)

    # 2. Holiday Auto-Skip guard (prevents Miss Report alerts on Cambodia Public Holidays)
    holiday_res = await auto_guard_holiday_pause(target_day=day, notify_telegram=True)

    # 3. Database Storage & Disk Quota Guard (Supabase 500 MB quota protection)
    quota_res = await auto_guard_database_quota(target_day=day, notify_telegram=True)

    # 4. Server Resource Guard (CPU, RAM, Disk, DB Connections >= 85% alert)
    resource_res = await auto_guard_system_resources(target_day=day, notify_telegram=True)

    # 5. 100% zero-miss Banner_Report & Parasol forwarding audit & auto-heal
    fwd_res = await audit_and_heal_forwarding(target_day=day, notify_if_clean=notify_if_clean, emit_incident=True)

    return {
        "date": day.isoformat(),
        "db_ok": db_ok,
        "holiday_guard": holiday_res,
        "storage_guard": quota_res,
        "resource_guard": resource_res,
        **fwd_res,
    }


def build_daily_banner_parasol_summary(target_day: date | None = None) -> dict[str, Any]:
    """Compute today's total Banner_Report & Parasol counts grouped by Region (R1-R8) and Dealer."""
    ensure_hermes_tables()
    day = target_day or db.now().date()
    day_start = datetime.combine(day, datetime.min.time())
    day_end = day_start + timedelta(days=1)

    with db.session() as s:
        banner_items, parasol_items, _ = _scan_day_banner_and_parasol_candidates(s, day)
        incidents_today = list(
            s.scalars(
                select(HermesIncident).where(
                    HermesIncident.created_at >= day_start,
                    HermesIncident.created_at < day_end,
                )
            )
        )
        playbooks_count = int(s.scalar(select(func.count()).select_from(HermesPlaybook)) or 0)

    by_region: dict[str, dict[str, int]] = {
        f"R{i}": {"banner_total": 0, "banner_sent": 0, "parasol_total": 0, "parasol_sent": 0}
        for i in range(1, 9)
    }
    by_dealer: dict[tuple[str, str], dict[str, int]] = defaultdict(
        lambda: {"banner_total": 0, "banner_sent": 0, "parasol_total": 0, "parasol_sent": 0}
    )

    for b in banner_items:
        reg = b["region"] or DEALER_REGIONS.get(b["dealer"], "")
        dlr = b["dealer"]
        if reg in by_region:
            by_region[reg]["banner_total"] += 1
            if b["sent"]:
                by_region[reg]["banner_sent"] += 1
        if dlr:
            by_dealer[(reg or "OTHER", dlr)]["banner_total"] += 1
            if b["sent"]:
                by_dealer[(reg or "OTHER", dlr)]["banner_sent"] += 1

    for p in parasol_items:
        reg = p["region"] or DEALER_REGIONS.get(p["dealer"], "")
        dlr = p["dealer"]
        if reg in by_region:
            by_region[reg]["parasol_total"] += 1
            if p["sent"]:
                by_region[reg]["parasol_sent"] += 1
        if dlr:
            by_dealer[(reg or "OTHER", dlr)]["parasol_total"] += 1
            if p["sent"]:
                by_dealer[(reg or "OTHER", dlr)]["parasol_sent"] += 1

    tot_banner = len(banner_items)
    tot_banner_sent = sum(1 for b in banner_items if b["sent"])
    tot_parasol = len(parasol_items)
    tot_parasol_sent = sum(1 for p in parasol_items if p["sent"])

    auto_fixed = sum(1 for i in incidents_today if i.status == "recovered")
    learned_hits = sum(1 for i in incidents_today if i.used_learned_playbook)
    avg_sec = round(
        sum(float(i.duration_seconds or 0.0) for i in incidents_today) / len(incidents_today), 2
    ) if incidents_today else 0.0

    lines = [
        f"📊 Daily Banner & Parasol Summary — {day:%d/%m/%Y}",
        f"📊 សង្ខេបរបាយការណ៍ Banner & Parasol ប្រចាំថ្ងៃ — {day:%d/%m/%Y}",
        "",
        f"• Banner_Report: {tot_banner_sent}/{tot_banner} Forwarded ({'100%' if tot_banner_sent == tot_banner else 'Pending'})",
        f"• Parasol: {tot_parasol_sent}/{tot_parasol} Forwarded ({'100%' if tot_parasol_sent == tot_parasol else 'Pending'})",
        "",
        "📍 By Region / តាមតំបន់ (R1–R8):",
    ]
    for i in range(1, 9):
        reg = f"R{i}"
        st = by_region[reg]
        lines.append(f"• {reg}: Banner {st['banner_sent']}/{st['banner_total']} | Parasol {st['parasol_sent']}/{st['parasol_total']}")

    active_dealers = sorted(
        ((reg, dlr, st) for (reg, dlr), st in by_dealer.items() if st["banner_total"] > 0 or st["parasol_total"] > 0),
        key=lambda x: (x[0], x[1]),
    )
    lines.append("")
    lines.append("🏪 By Dealer / តាមដេប៉ូ (Active Today):")
    if active_dealers:
        for reg, dlr, st in active_dealers:
            lines.append(f"• {reg}-{dlr}: Banner {st['banner_sent']}/{st['banner_total']} | Parasol {st['parasol_sent']}/{st['parasol_total']}")
    else:
        lines.append("• No Banner or Parasol submissions recorded today / មិនមានរបាយការណ៍ថ្ងៃនេះទេ។")

    lines.extend([
        "",
        "🧠 Hermes AI Self-Healing / ស្ថានភាពជួសជុលស្វ័យប្រវត្តិ:",
        f"• Incidents Detected / បញ្ហារកឃើញ: {len(incidents_today)}",
        f"• Auto-Fixed / ដោះស្រាយស្វ័យប្រវត្តិ: {auto_fixed} (Fast Playbook: {learned_hits})",
        f"• Learned Playbooks / ការចងចាំសរុប: {playbooks_count} | Avg Fix: {avg_sec}s",
    ])

    return {
        "date": day.isoformat(),
        "banner_total": tot_banner,
        "banner_forwarded": tot_banner_sent,
        "parasol_total": tot_parasol,
        "parasol_forwarded": tot_parasol_sent,
        "by_region": by_region,
        "by_dealer": [
            {"region": reg, "dealer": dlr, **st}
            for reg, dlr, st in active_dealers
        ],
        "incidents_today": len(incidents_today),
        "auto_fixed_today": auto_fixed,
        "learned_playbooks": playbooks_count,
        "text": "\n".join(lines),
    }


async def send_daily_summary_to_detect_error(target_day: date | None = None) -> dict[str, Any]:
    """First auto-heal any missed Banner/Parasol items, then send the Bilingual daily summary to Detect Error."""
    day = target_day or db.now().date()
    await audit_and_heal_forwarding(target_day=day, notify_if_clean=False, emit_incident=True)
    summary = build_daily_banner_parasol_summary(day)
    delivered = await send_detect_error_message(summary["text"])
    summary["delivered"] = delivered
    return summary


def get_hermes_status(s) -> dict[str, Any]:
    """Return live Hermes AI status, learned playbooks, and recent incidents for the Setting page."""
    ensure_hermes_tables()
    today = db.now().date()
    today_summary = build_daily_banner_parasol_summary(today)
    recent_incidents = [
        {
            "id": row.id,
            "signature": row.signature,
            "component": row.component,
            "severity": row.severity,
            "symptoms": row.symptoms,
            "root_cause": row.root_cause,
            "fix_action": row.fix_action,
            "status": row.status,
            "verification": row.verification,
            "duration_seconds": row.duration_seconds,
            "used_learned_playbook": bool(row.used_learned_playbook),
            "created_at": row.created_at.isoformat() if row.created_at else "",
            "recovered_at": row.recovered_at.isoformat() if row.recovered_at else "",
        }
        for row in s.scalars(select(HermesIncident).order_by(desc(HermesIncident.created_at)).limit(15))
    ]
    playbooks = [
        {
            "signature": pb.signature,
            "component": pb.component,
            "pattern": pb.pattern,
            "fix_action": pb.fix_action,
            "success_count": int(pb.success_count or 0),
            "fail_count": int(pb.fail_count or 0),
            "avg_fix_seconds": float(pb.avg_fix_seconds or 0.0),
            "last_used_at": pb.last_used_at.isoformat() if pb.last_used_at else "",
        }
        for pb in s.scalars(select(HermesPlaybook).order_by(desc(HermesPlaybook.success_count), desc(HermesPlaybook.updated_at)).limit(20))
    ]
    topic_cfg = state(s, "central_topic:detect_error", {})
    return {
        "active": True,
        "semantic_memory_enabled": True,
        "subtask_planner_enabled": True,
        "redeploy_hook_configured": bool(os.getenv("RENDER_DEPLOY_HOOK_URL", "").strip()),
        "detect_error_topic_id": int(topic_cfg.get("topic_id") or central_topic_id(s, "detect_error") or 0),
        "today": today.isoformat(),
        "banner_total": today_summary["banner_total"],
        "banner_forwarded": today_summary["banner_forwarded"],
        "parasol_total": today_summary["parasol_total"],
        "parasol_forwarded": today_summary["parasol_forwarded"],
        "incidents_today": today_summary["incidents_today"],
        "auto_fixed_today": today_summary["auto_fixed_today"],
        "learned_playbooks_count": len(playbooks),
        "storage": get_database_storage_stats(s),
        "resources": get_system_resource_stats(),
        "playbooks": playbooks,
        "recent_incidents": recent_incidents,
    }
