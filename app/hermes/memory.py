"""Layer 3 — Memory & Knowledge (Exact Hash + Semantic Vector / pg_trgm >= 80%)."""
from __future__ import annotations

import hashlib
import math
import re
from typing import Any

from sqlalchemy import desc, select, text

from app import db
from app.db import HermesPlaybook
from app.hermes.guardrails import SAFE_FIX_ACTIONS

_SEMANTIC_STOPWORDS = {
    "the", "and", "for", "with", "from", "into", "onto", "was", "were", "are", "has", "have",
    "had", "this", "that", "while", "during", "after", "before", "port", "host", "line", "file",
}


def compute_signature(component: str, error_type: str, message: str) -> str:
    norm_msg = re.sub(r"\d+", "<N>", str(message or "").strip().lower())
    norm_msg = re.sub(r"\s+", " ", norm_msg)[:180]
    raw = f"{component.strip().lower()}|{error_type.strip().lower()}|{norm_msg}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def _normalize_semantic_text(raw: str) -> str:
    txt = str(raw or "").lower()
    txt = re.sub(r"0x[0-9a-f]+", " ", txt)
    txt = re.sub(r"\b\d+(?:\.\d+)?\b", "<n>", txt)
    txt = re.sub(r"[^a-z0-9_<>]+", " ", txt)
    return re.sub(r"\s+", " ", txt).strip()


def _semantic_vector(text_str: str) -> dict[str, float]:
    """Build sparse TF feature vector over domain tokens + bigrams + character 3-grams."""
    norm = _normalize_semantic_text(text_str)
    if not norm:
        return {}
    words = [w for w in norm.split() if len(w) >= 2 and w not in _SEMANTIC_STOPWORDS and w != "<n>"]
    feats: dict[str, float] = {}
    for w in words:
        feats[f"w:{w}"] = feats.get(f"w:{w}", 0.0) + 2.2
        if len(w) >= 4:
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
    """Compute cosine semantic similarity [0.0..1.0] between two incident descriptions."""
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
