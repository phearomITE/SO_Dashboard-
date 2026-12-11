"""Production DDoS, HTTP Flood & WAF Security Shield Middleware for FastAPI."""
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

log = logging.getLogger("so_dashboard.security")

ATTACK_PAYLOAD_PATTERNS = (
    re.compile(r"(?:union\s+all\s+select|union\s+select|;\s*drop\s+table|\bor\s+1\s*=\s*1\b|sleep\(\s*\d+)", re.IGNORECASE),
    re.compile(r"<\s*script\b|javascript\s*:|onerror\s*=|onload\s*=", re.IGNORECASE),
    re.compile(r"(?:\.\./\.\.|/etc/passwd|/proc/self/environ|/\.env|/\.git|/wp-admin|/wp-login\.php|/phpmyadmin)", re.IGNORECASE),
)
SCANNER_UA_PATTERN = re.compile(
    r"(?:sqlmap|nikto|nessus|masscan|zgrab|nuclei|acunetix|havij|dirbuster|gobuster|wpscan)",
    re.IGNORECASE,
)

RATE_WINDOW_SECONDS = 60.0
BRUTE_FORCE_WINDOW_SECONDS = 300.0
BRUTE_FORCE_MAX_FAILURES = 8
BLOCK_DURATION_SECONDS = 900.0      # 15 minutes
SECURITY_ALERT_COOLDOWN = 600.0     # 10 minutes per IP


class SecurityShieldState:
    """In-memory bounded security & DDoS tracker (zero DB overhead on hot HTTP paths)."""

    def __init__(self) -> None:
        self.failures: dict[str, list[float]] = defaultdict(list)
        self.req_windows: dict[str, tuple[float, int]] = {}
        self.blocked_until: dict[str, float] = {}
        self.blocked_reason: dict[str, str] = {}
        self.last_alerted: dict[str, float] = {}
        self.total_blocked_requests: int = 0
        self.total_sqli_xss_blocked: int = 0
        self.total_bruteforce_bans: int = 0
        self.total_ddos_bans: int = 0

    def reset(self) -> None:
        self.failures.clear()
        self.req_windows.clear()
        self.blocked_until.clear()
        self.blocked_reason.clear()
        self.last_alerted.clear()
        self.total_blocked_requests = 0
        self.total_sqli_xss_blocked = 0
        self.total_bruteforce_bans = 0
        self.total_ddos_bans = 0

    def _prune(self, now_m: float) -> None:
        for ip, until in list(self.blocked_until.items()):
            if until <= now_m:
                self.blocked_until.pop(ip, None)
                self.blocked_reason.pop(ip, None)
        if len(self.req_windows) > 4000:
            for k, (ts, _) in list(self.req_windows.items()):
                if now_m - ts > RATE_WINDOW_SECONDS:
                    self.req_windows.pop(k, None)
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
            if "flood" in reason:
                self.total_ddos_bans += 1
            else:
                self.total_bruteforce_bans += 1
        return not already

    def check_rate(self, ip: str, bucket: str, limit: int, now_m: float | None = None) -> int:
        now = time.monotonic() if now_m is None else now_m
        key = f"{ip}:{bucket}"
        ts, count = self.req_windows.get(key, (now, 0))
        if now - ts > RATE_WINDOW_SECONDS:
            ts, count = now, 0
        count += 1
        self.req_windows[key] = (ts, count)
        return count if count > limit else 0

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
            "total_ddos_bans": self.total_ddos_bans,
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
    cf_ip = request.headers.get("cf-connecting-ip", "")
    if cf_ip:
        return cf_ip.strip()[:64]
    xff = request.headers.get("x-forwarded-for", "")
    if xff:
        return xff.split(",")[0].strip()[:64]
    if request.client and request.client.host:
        return str(request.client.host)[:64]
    return "unknown"


def _schedule_security_alert(ip: str, reason: str, path: str) -> None:
    if not SHIELD.should_alert(ip):
        return
    log.warning("Security shield blocked IP=%s reason=%s path=%s", ip, reason, path[:120])


def _apply_security_headers(response):
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault("Permissions-Policy", "geolocation=(), microphone=(), camera=(), payment=()")
    return response


class SecurityShieldMiddleware(BaseHTTPMiddleware):
    """Lightweight DDoS rate-limiter, WAF, and brute-force shield for FastAPI."""

    async def dispatch(self, request, call_next):
        method = request.method.upper()
        if method in ("TRACE", "TRACK", "CONNECT"):
            return JSONResponse(status_code=405, content={"detail": "Method not allowed."})

        path = request.url.path or ""
        if path == "/health" or path.startswith("/telegram/webhook"):
            return _apply_security_headers(await call_next(request))

        content_len = request.headers.get("content-length")
        if content_len and content_len.isdigit():
            max_bytes = 50 * 1024 * 1024 if path.startswith("/api/v1/admin/plans") else 15 * 1024 * 1024
            if int(content_len) > max_bytes:
                return _apply_security_headers(JSONResponse(status_code=413, content={"detail": "Payload too large."}))

        ip = _client_ip(request)
        blocked, wait_sec, reason = SHIELD.is_blocked(ip)
        if blocked:
            SHIELD.total_blocked_requests += 1
            return _apply_security_headers(
                JSONResponse(
                    status_code=429,
                    headers={"Retry-After": str(max(1, wait_sec))},
                    content={"detail": f"Temporarily blocked by DDoS/Security Shield ({reason}). Retry in {wait_sec}s."},
                )
            )

        ua = request.headers.get("user-agent", "")
        if SCANNER_UA_PATTERN.search(ua):
            SHIELD.total_blocked_requests += 1
            SHIELD.block_ip(ip, "scanner_bot")
            _schedule_security_alert(ip, "SCANNER_BOT", path)
            return _apply_security_headers(JSONResponse(status_code=403, content={"detail": "Forbidden."}))

        attack = detect_attack_payload(path, request.url.query or "")
        if attack:
            SHIELD.total_blocked_requests += 1
            SHIELD.total_sqli_xss_blocked += 1
            SHIELD.block_ip(ip, attack)
            _schedule_security_alert(ip, attack, path)
            return _apply_security_headers(JSONResponse(status_code=403, content={"detail": "Blocked malicious request payload."}))

        if SHIELD.check_rate(ip, "all", 320):
            SHIELD.total_blocked_requests += 1
            SHIELD.block_ip(ip, "http_flood (>320/60s)")
            _schedule_security_alert(ip, "HTTP_FLOOD", path)
            return _apply_security_headers(
                JSONResponse(status_code=429, headers={"Retry-After": "900"}, content={"detail": "Rate limit exceeded."})
            )
        if path.startswith("/api/v1/auth/") and SHIELD.check_rate(ip, "auth", 25):
            SHIELD.total_blocked_requests += 1
            SHIELD.block_ip(ip, "auth_flood (>25/60s)")
            _schedule_security_alert(ip, "AUTH_FLOOD", path)
            return _apply_security_headers(
                JSONResponse(status_code=429, headers={"Retry-After": "900"}, content={"detail": "Too many sign-in attempts."})
            )
        if path.startswith("/api/v1/") and SHIELD.check_rate(ip, "api", 150):
            SHIELD.total_blocked_requests += 1
            SHIELD.block_ip(ip, "api_flood (>150/60s)")
            _schedule_security_alert(ip, "API_FLOOD", path)
            return _apply_security_headers(
                JSONResponse(status_code=429, headers={"Retry-After": "900"}, content={"detail": "API rate limit exceeded."})
            )

        response = await call_next(request)
        if response.status_code in (401, 403) and (path.startswith("/api/v1/admin") or path.startswith("/api/v1/auth")):
            newly_banned, fail_cnt = SHIELD.record_auth_failure(ip)
            if newly_banned:
                _schedule_security_alert(ip, f"BRUTE_FORCE_AUTH ({fail_cnt} failures/5m)", path)
        return _apply_security_headers(response)
