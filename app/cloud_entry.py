"""Single-container cloud entrypoint running both the FastAPI dashboard and Telegram bot."""
import logging
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.request

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("cloud_entry")

DEFAULT_RENDER_URL = "https://so-dashboard-nl69.onrender.com"


def _truthy(value: str) -> bool:
    return (value or "").strip().lower() in {"1", "true", "yes", "on"}


def _external_health_url() -> str:
    base = (
        os.getenv("RENDER_EXTERNAL_URL")
        or os.getenv("PUBLIC_DASHBOARD_URL")
        or DEFAULT_RENDER_URL
    ).strip().rstrip("/")
    return f"{base}/health" if base else ""


def _ping_url(url: str, timeout: float = 10.0) -> None:
    if not url:
        return
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "SO-Alert-Bot-KeepAlive/24x7",
            "Cache-Control": "no-cache",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        resp.read(64)


def _keep_alive_worker(port: str, stop_event: threading.Event) -> None:
    """Ping both local and public Render /health endpoints every 3 minutes 24/7.

    Render Free web services spin down after 15 minutes without inbound external
    HTTPS traffic. Sending an external HTTPS request through Render's public URL
    every 180 seconds keeps both the dashboard and the Telegram bot subprocess
    awake 24/7 so commands (/start, /status, /al, etc.) respond immediately.
    """
    local_url = f"http://127.0.0.1:{port}/health"
    external_url = _external_health_url()
    # Initial warmup delay while uvicorn binds the port
    if stop_event.wait(25.0):
        return
    while not stop_event.is_set():
        for target in (local_url, external_url):
            if not target:
                continue
            try:
                _ping_url(target, timeout=10.0)
            except Exception as exc:
                log.debug("Keep-alive ping to %s skipped: %s", target, exc)
        if stop_event.wait(180.0):
            return


def main() -> int:
    port = str(os.getenv("PORT") or os.getenv("DASHBOARD_PORT") or "8001").strip()
    run_bot = _truthy(os.getenv("RUN_BOT_IN_WEB", "true"))
    token = (os.getenv("TELEGRAM_BOT_TOKEN") or "").strip()

    web_cmd = [
        sys.executable, "-m", "uvicorn", "app.dashboard:app",
        "--host", "0.0.0.0", "--port", port, "--workers", "1",
    ]
    log.info("Starting dashboard HTTP server on 0.0.0.0:%s", port)
    web_proc = subprocess.Popen(web_cmd)
    bot_proc = None
    bot_backoff = 3
    web_ready = False
    is_render = bool(os.getenv("RENDER") or os.getenv("RENDER_EXTERNAL_URL"))
    local_health_url = f"http://127.0.0.1:{port}/health"
    next_bot_start = 0.0
    stopping = False
    stop_event = threading.Event()

    keep_alive_thread = threading.Thread(
        target=_keep_alive_worker,
        args=(port, stop_event),
        name="render-keep-alive-24x7",
        daemon=True,
    )
    keep_alive_thread.start()

    def _shutdown(signum, _frame):
        nonlocal stopping
        stopping = True
        stop_event.set()
        log.info("Received signal %s; shutting down dashboard and bot", signum)
        for proc in (bot_proc, web_proc):
            if proc and proc.poll() is None:
                proc.terminate()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    if run_bot and not token:
        log.warning("TELEGRAM_BOT_TOKEN is not set; running dashboard only.")
        run_bot = False

    try:
        while not stopping:
            web_code = web_proc.poll()
            if web_code is not None:
                log.error("Dashboard web server exited with code %s", web_code)
                if bot_proc and bot_proc.poll() is None:
                    bot_proc.terminate()
                    bot_proc.wait(timeout=10)
                return web_code

            if run_bot:
                if not web_ready:
                    try:
                        _ping_url(local_health_url, timeout=1.5)
                        web_ready = True
                        # Wait briefly after web health is ready on Render so the
                        # rolling deploy sends SIGTERM to the previous container
                        # before the new container starts Telegram getUpdates.
                        grace = 8.0 if is_render else 0.5
                        next_bot_start = time.monotonic() + grace
                        log.info("Dashboard HTTP ready; starting Telegram bot in %.1fs to avoid deploy getUpdates conflict", grace)
                    except Exception:
                        pass
                elif bot_proc is None:
                    if time.monotonic() >= next_bot_start:
                        log.info("Starting Telegram bot subprocess (app.main)")
                        bot_proc = subprocess.Popen([sys.executable, "-m", "app.main"])
                        bot_backoff = 3
                else:
                    bot_code = bot_proc.poll()
                    if bot_code is not None:
                        log.warning("Telegram bot exited with code %s; restarting in %ss", bot_code, bot_backoff)
                        bot_proc = None
                        next_bot_start = time.monotonic() + bot_backoff
                        bot_backoff = min(bot_backoff * 2, 30)

            time.sleep(1.0)
    finally:
        stop_event.set()
        for proc in (bot_proc, web_proc):
            if proc and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
