"""Layer 6 — Production Security Shield Middleware (Brute-Force + SQLi/XSS/Path-Traversal Auto-Block).

Autonomously protects FastAPI endpoints on Render without human intervention:
- Detects SQLi / XSS / path-traversal attack payloads in URLs and query parameters -> 403 Blocked.
- Tracks failed auth (401/403) per client IP in a 5-minute sliding window; auto-bans offending IP
  for 30 minutes after 8 failed attempts -> 429 Too Many Requests.
- Sends a rate-limited bilingual EN/KM alert to Hermes Detect Error topic on new IP blocks.
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
from collections import defaultdict
from typing import Any
from urllib.parse import unquote

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import JSONResponse

log = logging.getLogger("hermes.security")

ATTACK_PAYLOAD_PATTERNS = (
    re.compile(r"(?:union\s+all\s+select|union\s+select|;\s*drop\s+table|\bor\s+1\s*=\s*1\b)", re.IGNORECASE),
    re.compile(r"<\s*script\b|javascript\s*:|onerror\s*=|onload\s*=", re.IGNORECASE),
    re.compile(r"\.\./\.\./|/etc/passwd|/proc/self/environ", re.IGNORECASE),
)

BRUTE_FORCE_WINDOW_SECONDS = 300.0   # 5 minutes
BRUTE_FORCE_MAX_FAILURES = 8         # 8 failed auth hits -> auto-block
BLOCK_DURATION_SECONDS = 1800.0      # 30 minutes
SECURITY_ALERT_COOLDOWN = 600.0      # 10 minutes per IP


class SecurityShieldState:
    """In-memory bounded security tracker (zero DB overhead on hot HTTP paths)."""

    def __init__(self) -> None:
        self.failures: dict[str, list[float]] = defaultdict(list)
        self.blocked_until: dict[str, float] = {}
        self.blocked_reason: dict[str, str] = {}
        self.last_alerted: dict[str, float] = {}
        self.total_blocked_requests: int = 0
        self.total_sqli_xss_blocked: int = 0
        self.total_bruteforce_bans: int = 0

    def reset(self) -> None:
        self.failures.clear()
        self.blocked_until.clear()
        self.blocked_reason.clear()
        self.last_alerted.clear()
        self.total_blocked_requests = 0
        self.total_sqli_xss_blocked = 0
        self.total_bruteforce_bans = 0

    def _prune(self, now_m: float) -> None:
        for ip, until in list(self.blocked_until.items()):
            if until <= now_m:
                self.blocked_until.pop(ip, None)
                self.blocked_reason.pop(ip, None)
        if len(self.failures) > 500:
            cutoff = now_m - BRUTE_FORCE_WINDOW_SECONDS
            for ip in list(self.failures.keys()):
                self.failures[ip] = [t for t in self.failures[ip] if t >= cutoff]
                if not self.failures[ip]:
                    self.failures.pop(ip, None)

    def is_blocked(self, ip: str, now_m: float | None = None) -> tuple[bool, int, str]:
        now = time.monotonic() if now_m is None else now_m
        self._prune(now)
        until = self.blocked_until.get(ip, 0.0)
        if until > now:
            return True, int(until - now), self.blocked_reason.get(ip, "security_policy")
        return False, 0, ""

    def block_ip(self, ip: str, reason: str, duration: float = BLOCK_DURATION_SECONDS, now_m: float | None = None) -> bool:
        now = time.monotonic() if now_m is None else now_m
        already = self.blocked_until.get(ip, 0.0) > now
        self.blocked_until[ip] = now + duration
        self.blocked_reason[ip] = reason
        if not already:
            self.total_bruteforce_bans += 1
        return not already

    def record_auth_failure(self, ip: str, now_m: float | None = None) -> tuple[bool, int]:
        now = time.monotonic() if now_m is None else now_m
        cutoff = now - BRUTE_FORCE_WINDOW_SECONDS
        hist = [t for t in self.failures.get(ip, []) if t >= cutoff]
        hist.append(now)
        self.failures[ip] = hist
        if len(hist) >= BRUTE_FORCE_MAX_FAILURES:
            newly_banned = self.block_ip(ip, f"brute_force_auth ({len(hist)} failures/5m)", now_m=now)
            return newly_banned, len(hist)
        return False, len(hist)

    def should_alert(self, ip: str, now_m: float | None = None) -> bool:
        now = time.monotonic() if now_m is None else now_m
        if now - self.last_alerted.get(ip, 0.0) >= SECURITY_ALERT_COOLDOWN:
            self.last_alerted[ip] = now
            return True
        return False

    def snapshot(self) -> dict[str, Any]:
        now = time.monotonic()
        self._prune(now)
        return {
            "active_blocked_ips": len(self.blocked_until),
            "total_blocked_requests": self.total_blocked_requests,
            "total_sqli_xss_blocked": self.total_sqli_xss_blocked,
            "total_bruteforce_bans": self.total_bruteforce_bans,
        }


SHIELD = SecurityShieldState()


def detect_attack_payload(path: str, query: str) -> str | None:
    """Return attack category if path or query contains SQLi/XSS/Path-Traversal patterns."""
    combined = unquote(f"{path or ''}?{query or ''}")
    if ATTACK_PAYLOAD_PATTERNS[0].search(combined):
        return "SQL_INJECTION"
    if ATTACK_PAYLOAD_PATTERNS[1].search(combined):
        return "XSS_PAYLOAD"
    if ATTACK_PAYLOAD_PATTERNS[2].search(combined):
        return "PATH_TRAVERSAL"
    return None


def _client_ip(request) -> str:
    xff = request.headers.get("x-forwarded-for", "")
    if xff:
        return xff.split(",")[0].strip()[:64]
    if request.client and request.client.host:
        return str(request.client.host)[:64]
    return "unknown"


def _schedule_security_alert(ip: str, reason: str, path: str) -> None:
    if not SHIELD.should_alert(ip):
        return

    async def _send() -> None:
        try:
            from app import db
            from app.hermes_agent import send_detect_error_message

            ts = db.now().strftime("%H:%M ICT")
            await send_detect_error_message(
                f"🛡️ Hermes Security Shield Blocked Threat ({ts})\n"
                f"🛡️ ប្រព័ន្ធការពារសុវត្ថិភាព Hermes បានទប់ស្កាត់ការវាយប្រហារ ({ts})\n\n"
                f"• IP: {ip}\n"
                f"• Threat / ប្រភេទ: {reason}\n"
                f"• Target / ទីតាំង: {path[:120]}\n"
                f"• Action / វិធានការ: Auto-blocked for 30 min (Autonomous Layer-1 Defense)"
            )
        except Exception as exc:
            log.debug("Security alert dispatch skipped: %s", exc)

    try:
        asyncio.get_running_loop().create_task(_send())
    except RuntimeError:
        pass


class SecurityShieldMiddleware(BaseHTTPMiddleware):
    """Lightweight autonomous WAF + brute-force shield for FastAPI."""

    async def dispatch(self, request, call_next):
        path = request.url.path or ""
        # Skip health probe and static assets for zero latency impact
        if path == "/health" or path.startswith("/assets/"):
            return await call_next(request)

        ip = _client_ip(request)
        blocked, wait_sec, reason = SHIELD.is_blocked(ip)
        if blocked:
            SHIELD.total_blocked_requests += 1
            return JSONResponse(
                status_code=429,
                content={"detail": f"Temporarily blocked by security shield ({reason}). Retry in {wait_sec}s."},
            )

        attack = detect_attack_payload(path, request.url.query or "")
        if attack:
            SHIELD.total_blocked_requests += 1
            SHIELD.total_sqli_xss_blocked += 1
            SHIELD.block_ip(ip, attack)
            _schedule_security_alert(ip, attack, path)
            return JSONResponse(status_code=403, content={"detail": "Blocked malicious request payload."})

        response = await call_next(request)
        if response.status_code in (401, 403) and (path.startswith("/api/v1/admin") or path.startswith("/api/v1/auth")):
            newly_banned, fail_cnt = SHIELD.record_auth_failure(ip)
            if newly_banned:
                _schedule_security_alert(ip, f"BRUTE_FORCE_AUTH ({fail_cnt} failures/5m)", path)
        return response
