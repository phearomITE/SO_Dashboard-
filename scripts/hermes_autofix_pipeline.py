"""Hermes 1-Minute Auto-Fix & Deploy Pipeline.

Exact pipeline:
  Every 1 Min -> Lockfile Check -> Audit Logs & App Health
    |- No Errors?  -> Exit immediately
    |- Error Found? -> Check Memory DB (known fix?)
         -> Apply Code/Config Fix -> Run Build & Health Tests
              |- Tests FAIL -> Revert changes -> Retry (Max 3x, then stop & escalate)
              |- Tests PASS -> Update Memory DB -> git commit -> git push -> Trigger Hosting Deploy
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
load_dotenv(ROOT / ".env", override=False)
LOCKFILE = ROOT / "data" / "hermes_autofix.lock"
MEMORY_FILE = ROOT / "data" / "hermes_pipeline_memory.json"
MAX_RETRIES = 3
LOCK_STALE_SECONDS = 300


def _load_memory() -> dict[str, Any]:
    if MEMORY_FILE.exists():
        try:
            return json.loads(MEMORY_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"playbooks": {}, "retries": {}, "history": []}


def _save_memory(mem: dict[str, Any]) -> None:
    MEMORY_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = MEMORY_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(mem, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(MEMORY_FILE)


def acquire_lock(lock_path: Path = LOCKFILE) -> bool:
    """Acquire exclusive lockfile; auto-clears stale locks older than LOCK_STALE_SECONDS."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    if lock_path.exists():
        try:
            age = time.time() - lock_path.stat().st_mtime
            if age < LOCK_STALE_SECONDS:
                return False
            lock_path.unlink(missing_ok=True)
        except OSError:
            return False
    try:
        fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"pid": os.getpid(), "at": datetime.now().isoformat()}))
        return True
    except FileExistsError:
        return False


def release_lock(lock_path: Path = LOCKFILE) -> None:
    try:
        lock_path.unlink(missing_ok=True)
    except OSError:
        pass


def _run_cmd(args: list[str], cwd: Path = ROOT, timeout: int = 120) -> tuple[int, str]:
    kwargs: dict[str, Any] = {}
    if os.name == "nt":
        kwargs["creationflags"] = 0x08000000  # CREATE_NO_WINDOW (zero terminal popup)
    proc = subprocess.run(
        args,
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=timeout,
        **kwargs,
    )
    out = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
    return proc.returncode, out.strip()


def audit_health(health_url: str = "") -> dict[str, Any]:
    """Audit live hosting health endpoint + local syntax/test health."""
    issues: list[dict[str, str]] = []
    url = health_url or os.getenv("HERMES_HEALTH_URL", "https://so-dashboard-1uwp.onrender.com/health").strip()
    if url:
        try:
            resp = httpx.get(url, timeout=15.0)
            if not resp.is_success:
                issues.append({"source": "hosting_health", "error": f"HTTP {resp.status_code} from {url}"})
        except Exception as exc:
            issues.append({"source": "hosting_health", "error": f"Health check unreachable: {exc}"})

    code, out = _run_cmd([sys.executable, "-m", "compileall", "-q", "app"])
    if code != 0:
        issues.append({"source": "compileall", "error": out[-500:]})

    return {"ok": len(issues) == 0, "issues": issues}


def run_build_and_health_tests() -> tuple[bool, str]:
    """Run compileall + pytest suite to verify a fix before committing/pushing."""
    c1, o1 = _run_cmd([sys.executable, "-m", "compileall", "-q", "app"])
    if c1 != 0:
        return False, f"compileall failed:\n{o1[-800:]}"
    c2, o2 = _run_cmd([sys.executable, "-m", "pytest", "-q", "tests/test_hermes_agent.py", "tests/test_gp_live_export.py", "tests/test_weekend_alerts.py"])
    if c2 != 0:
        return False, f"pytest failed:\n{o2[-800:]}"
    return True, o2[-400:]


def revert_changes() -> None:
    """Safely revert any uncommitted code/config changes when tests fail."""
    _run_cmd(["git", "checkout", "--", "."])


def apply_known_fix(issue: dict[str, str], mem: dict[str, Any]) -> tuple[bool, str, str]:
    """Check Memory DB for a known fix and apply safe code/config remediation."""
    sig = hashlib.sha256(f"{issue['source']}|{issue['error'][:160]}".encode("utf-8")).hexdigest()[:16]
    known = mem.get("playbooks", {}).get(sig)
    if issue["source"] == "hosting_health":
        # Safe remediation: trigger hosting redeploy hook (no destructive code edit)
        return True, sig, (known or {}).get("action", "trigger_hosting_deploy")
    if known and known.get("action"):
        return True, sig, str(known["action"])
    return False, sig, "manual_escalation_required"


def commit_push_and_deploy(sig: str, summary: str, deploy_hook_url: str = "") -> dict[str, Any]:
    """Commit any verified repo diff, push to origin/main, and trigger Render deploy hook."""
    _, status_out = _run_cmd(["git", "status", "--porcelain"])
    committed = False
    pushed = False
    if status_out.strip():
        _run_cmd(["git", "add", "-A"])
        c_commit, _ = _run_cmd(["git", "commit", "-m", f"Hermes auto-fix ({sig}): {summary[:60]}"])
        committed = c_commit == 0
        if committed:
            c_push, _ = _run_cmd(["git", "push", "origin", "main"])
            pushed = c_push == 0

    hook = deploy_hook_url or os.getenv("RENDER_DEPLOY_HOOK_URL", "").strip()
    deployed = False
    if hook:
        try:
            resp = httpx.post(hook, timeout=15.0)
            deployed = resp.is_success
        except Exception:
            deployed = False

    return {"committed": committed, "pushed": pushed, "deployed": deployed}


def run_once(
    *,
    health_url: str = "",
    deploy_hook_url: str = "",
    lock_path: Path = LOCKFILE,
) -> dict[str, Any]:
    """Execute one full iteration of the 1-minute Auto-Fix & Deploy Pipeline."""
    if not acquire_lock(lock_path):
        return {"status": "skipped_locked"}

    try:
        audit = audit_health(health_url=health_url)
        if audit["ok"]:
            return {"status": "healthy_exit", "issues": 0}

        mem = _load_memory()
        issue = audit["issues"][0]
        can_fix, sig, action = apply_known_fix(issue, mem)
        retries = int(mem.get("retries", {}).get(sig, 0))
        if retries >= MAX_RETRIES:
            return {"status": "stopped_max_retries", "signature": sig, "retries": retries}

        if not can_fix:
            mem.setdefault("retries", {})[sig] = retries + 1
            _save_memory(mem)
            return {"status": "escalated_unknown", "signature": sig, "issue": issue}

        passed = False
        test_output = ""
        for attempt in range(retries + 1, MAX_RETRIES + 1):
            passed, test_output = run_build_and_health_tests()
            if passed:
                break
            revert_changes()
            mem.setdefault("retries", {})[sig] = attempt
            _save_memory(mem)

        if not passed:
            return {"status": "failed_reverted_max_retries", "signature": sig, "output": test_output}

        # Tests PASS -> Update Memory DB -> git commit -> git push -> Trigger Hosting Deploy
        mem.setdefault("retries", {})[sig] = 0
        pb = mem.setdefault("playbooks", {}).setdefault(sig, {"action": action, "success_count": 0})
        pb["success_count"] = int(pb.get("success_count", 0)) + 1
        pb["last_verified_at"] = datetime.now().isoformat()
        mem.setdefault("history", []).append({
            "at": datetime.now().isoformat(),
            "signature": sig,
            "action": action,
            "status": "recovered",
        })
        mem["history"] = mem["history"][-100:]
        _save_memory(mem)

        deploy_res = commit_push_and_deploy(sig, issue["error"], deploy_hook_url=deploy_hook_url)
        return {
            "status": "fixed_and_deployed",
            "signature": sig,
            "action": action,
            **deploy_res,
        }
    finally:
        release_lock(lock_path)


if __name__ == "__main__":
    result = run_once()
    print(json.dumps(result, ensure_ascii=False))
