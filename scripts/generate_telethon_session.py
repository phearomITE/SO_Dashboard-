"""Generate a Telethon StringSession for Render History Recovery in one step.

Usage:
    python scripts/generate_telethon_session.py
"""
import asyncio
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_TOPIC_DEPS = ROOT / ".venv" / "topic-deps"
if _TOPIC_DEPS.exists() and str(_TOPIC_DEPS) not in sys.path:
    sys.path.insert(0, str(_TOPIC_DEPS))

from dotenv import load_dotenv
from telethon import TelegramClient
from telethon.sessions import StringSession

load_dotenv(ROOT / ".env", encoding="utf-8-sig")


async def main() -> None:
    api_id_raw = (os.getenv("TELETHON_API_ID") or os.getenv("TELEGRAM_API_ID") or "").strip()
    api_hash = (os.getenv("TELETHON_API_HASH") or os.getenv("TELEGRAM_API_HASH") or "").strip()
    if not api_id_raw:
        api_id_raw = input("Enter TELETHON_API_ID: ").strip()
    if not api_hash:
        api_hash = input("Enter TELETHON_API_HASH: ").strip()
    api_id = int(api_id_raw)

    async with TelegramClient(StringSession(), api_id, api_hash) as client:
        session_str = client.session.save()

    print("\n" + "=" * 68)
    print("Copy these 3 lines into Render -> Environment Variables:")
    print("=" * 68)
    print(f"TELETHON_API_ID={api_id}")
    print(f"TELETHON_API_HASH={api_hash}")
    print(f"TELETHON_STRING_SESSION={session_str}")
    print("=" * 68 + "\n")


if __name__ == "__main__":
    asyncio.run(main())
