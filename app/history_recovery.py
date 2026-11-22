"""Telethon-based Telegram group history recovery (manual + automatic 23:00 ICT daily backfill).

Silently backfills missed GPS check-in pins, outlet forms, and report photos across
all R1-R8 Execution groups without duplicating existing events or sending alerts.
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
from datetime import date, datetime, time as dt_time, timezone
from types import SimpleNamespace
from typing import Any

import httpx
from sqlalchemy import select

from app import db
from app.alerts import central_chat_id, central_topic_id
from app.config import CENTRAL_ALERT_CHAT_ID, TOKEN, TZ
from app.db import Event, Group, Roster, put, state
from app.english_geo import normalize_checkin_geo
from app.imports import DEALER_REGIONS
from app.rules import is_form, link_visits, normalized_person_name, person

log = logging.getLogger(__name__)

CONFIG_KEY = "telethon_recovery_config_v1"
LAST_RUN_KEY = "history_recovery_last_v1"
AUTO_RECOVERY_TIME = "23:00"
AUTO_FROM_TIME = "06:00"
AUTO_TO_TIME = "23:00"

_CAMBODIA_BOUNDS = (9.80, 14.75, 102.30, 107.70)
_RECOVERY_LOCK: asyncio.Lock | None = None
_PENDING_LOGINS: dict[str, dict[str, Any]] = {}


def _get_lock() -> asyncio.Lock:
    global _RECOVERY_LOCK
    if _RECOVERY_LOCK is None:
        _RECOVERY_LOCK = asyncio.Lock()
    return _RECOVERY_LOCK


def _in_cambodia(lat: float, lon: float) -> bool:
    s, n, w, e = _CAMBODIA_BOUNDS
    return s <= lat <= n and w <= lon <= e


def _coords_from_text(text: str) -> tuple[float, float] | None:
    raw = str(text or "")
    for url in re.findall(r"https?://\S+", raw):
        m = re.search(r"[?&](?:q|ll)=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)", url)
        if m:
            lat, lon = float(m.group(1)), float(m.group(2))
            if -90 <= lat <= 90 and -180 <= lon <= 180:
                return lat, lon
    m = re.search(r"(?<![\d.])(-?\d{1,2}\.\d{4,})\s*,\s*(-?\d{1,3}\.\d{4,})(?![\d.])", raw)
    if m:
        lat, lon = float(m.group(1)), float(m.group(2))
        if -90 <= lat <= 90 and -180 <= lon <= 180:
            return lat, lon
    return None


def _parse_hhmm(value: str, fallback: dt_time) -> dt_time:
    raw = str(value or "").strip()
    m = re.fullmatch(r"(\d{1,2}):(\d{2})", raw)
    if not m:
        return fallback
    hh, mm = int(m.group(1)), int(m.group(2))
    if 0 <= hh <= 23 and 0 <= mm <= 59:
        return dt_time(hh, mm)
    return fallback


def get_recovery_config(s=None) -> dict[str, Any]:
    """Return effective Telethon recovery config (env vars take precedence over DB state)."""
    saved = state(s, CONFIG_KEY, {}) if s is not None else {}
    env_api_id = (os.getenv("TELETHON_API_ID") or os.getenv("TELEGRAM_API_ID") or "").strip()
    env_api_hash = (os.getenv("TELETHON_API_HASH") or os.getenv("TELEGRAM_API_HASH") or "").strip()
    env_session = (os.getenv("TELETHON_STRING_SESSION") or os.getenv("TELEGRAM_STRING_SESSION") or "").strip()

    api_id = env_api_id or str(saved.get("api_id") or "").strip()
    api_hash = env_api_hash or str(saved.get("api_hash") or "").strip()
    string_session = env_session or str(saved.get("string_session") or "").strip()
    auto_enabled = bool(saved.get("auto_enabled", True))
    auto_time = str(saved.get("auto_time") or AUTO_RECOVERY_TIME).strip() or AUTO_RECOVERY_TIME

    return {
        "api_id": api_id,
        "api_hash": api_hash,
        "string_session": string_session,
        "has_api_id": bool(api_id and api_id.isdigit()),
        "has_api_hash": bool(api_hash),
        "has_string_session": bool(string_session),
        "configured": bool(api_id and api_id.isdigit() and api_hash and string_session),
        "auto_enabled": auto_enabled,
        "auto_time": auto_time,
    }


def save_recovery_config(
    s,
    *,
    auto_enabled: bool | None = None,
    api_id: str | None = None,
    api_hash: str | None = None,
    string_session: str | None = None,
    changed_by: str = "",
) -> dict[str, Any]:
    saved = dict(state(s, CONFIG_KEY, {}) or {})
    if auto_enabled is not None:
        saved["auto_enabled"] = bool(auto_enabled)
    if api_id is not None and str(api_id).strip():
        val = str(api_id).strip()
        if not val.isdigit():
            raise ValueError("TELETHON_API_ID must be numeric.")
        saved["api_id"] = val
    if api_hash is not None and str(api_hash).strip():
        saved["api_hash"] = str(api_hash).strip()
    if string_session is not None:
        saved["string_session"] = str(string_session).strip()
    saved["auto_time"] = saved.get("auto_time") or AUTO_RECOVERY_TIME
    saved["updated_by"] = str(changed_by or "")
    saved["updated_at"] = db.now().isoformat()
    put(s, CONFIG_KEY, saved)
    return get_recovery_config(s)


def get_recovery_status(s) -> dict[str, Any]:
    cfg = get_recovery_config(s)
    last_run = state(s, LAST_RUN_KEY, {}) or None
    return {
        "configured": cfg["configured"],
        "has_api_id": cfg["has_api_id"],
        "has_api_hash": cfg["has_api_hash"],
        "has_string_session": cfg["has_string_session"],
        "api_id": cfg["api_id"] if cfg["has_api_id"] else "",
        "auto_enabled": cfg["auto_enabled"],
        "auto_time": cfg["auto_time"],
        "last_run": last_run,
    }


async def start_telethon_login(phone: str, api_id: str = "", api_hash: str = "") -> dict[str, Any]:
    """Step 1: Send a Telegram login verification code to the admin's phone number."""
    from telethon import TelegramClient
    from telethon.network.connection.tcpabridged import ConnectionTcpAbridged
    from telethon.sessions import StringSession

    phone_clean = re.sub(r"[^\d+]", "", str(phone or "").strip())
    if not phone_clean:
        raise ValueError("Phone number is required (e.g. +85512345678).")
    with db.session() as s:
        cfg = get_recovery_config(s)
    eff_api_id = str(api_id or cfg["api_id"] or "").strip()
    eff_api_hash = str(api_hash or cfg["api_hash"] or "").strip()
    if not eff_api_id.isdigit() or not eff_api_hash:
        raise ValueError("TELETHON_API_ID and TELETHON_API_HASH are required first.")

    client = TelegramClient(
        StringSession(),
        int(eff_api_id),
        eff_api_hash,
        connection=ConnectionTcpAbridged,
        connection_retries=2,
        retry_delay=1,
    )
    await client.connect()
    try:
        sent = await client.send_code_request(phone_clean)
        temp_session = client.session.save()
        _PENDING_LOGINS[phone_clean] = {
            "phone_code_hash": sent.phone_code_hash,
            "temp_session": temp_session,
            "api_id": eff_api_id,
            "api_hash": eff_api_hash,
        }
    finally:
        await client.disconnect()
    return {"ok": True, "phone": phone_clean, "message": "Verification code sent to your Telegram app."}


async def complete_telethon_login(phone: str, code: str, password: str = "", changed_by: str = "") -> dict[str, Any]:
    """Step 2: Verify Telegram OTP code (+ optional 2FA password) and save StringSession to DB."""
    from telethon import TelegramClient
    from telethon.errors import SessionPasswordNeededError
    from telethon.network.connection.tcpabridged import ConnectionTcpAbridged
    from telethon.sessions import StringSession

    phone_clean = re.sub(r"[^\d+]", "", str(phone or "").strip())
    code_clean = re.sub(r"\s+", "", str(code or "").strip())
    pending = _PENDING_LOGINS.get(phone_clean)
    if not pending:
        raise ValueError("No pending login code for this phone. Click 'Send Code' first.")
    if not code_clean:
        raise ValueError("Enter the verification code sent to your Telegram app.")

    client = TelegramClient(
        StringSession(pending["temp_session"]),
        int(pending["api_id"]),
        pending["api_hash"],
        connection=ConnectionTcpAbridged,
        connection_retries=2,
        retry_delay=1,
    )
    await client.connect()
    try:
        try:
            await client.sign_in(
                phone=phone_clean,
                code=code_clean,
                phone_code_hash=pending["phone_code_hash"],
            )
        except SessionPasswordNeededError:
            if not password:
                raise ValueError("Two-step verification password is required for this Telegram account.")
            await client.sign_in(password=password)
        final_session = client.session.save()
    finally:
        await client.disconnect()

    _PENDING_LOGINS.pop(phone_clean, None)
    with db.session() as s:
        save_recovery_config(
            s,
            api_id=pending["api_id"],
            api_hash=pending["api_hash"],
            string_session=final_session,
            changed_by=changed_by,
        )
        status = get_recovery_status(s)
    return {"ok": True, "status": status}


def _infer_group_code(title: str) -> str:
    title_upper = str(title or "").upper()
    if "TEST_SO" in title_upper:
        return ""
    matches = set(re.findall(r"(?<![A-Z0-9])(R[1-8])\s*[-_]\s*([A-Z0-9]+)(?![A-Z0-9])", title_upper))
    codes = [f"{reg}-{dlr}" for reg, dlr in matches if DEALER_REGIONS.get(dlr) == reg]
    return codes[0] if len(codes) == 1 else ""


def _resolve_roster_member(s, group: Group, uid: int, full_name: str, username: str, allow_auto_join: bool):
    candidates = list(s.scalars(select(Roster).where(Roster.uid == uid, Roster.active == 1)))
    candidates.sort(key=lambda row: (row.source != "excel", str(row.employee or "").startswith("manual:")))
    r = candidates[0] if candidates else None
    if not r and group.code and "-" in str(group.code):
        _, t_dlr = str(group.code).split("-", 1)
        sender_norm = normalized_person_name(full_name)
        if sender_norm:
            dealer_rows = list(s.scalars(select(Roster).where(Roster.active == 1, Roster.dealer == t_dlr)))
            matches = [row for row in dealer_rows if normalized_person_name(row.name) == sender_norm]
            if not matches:
                matches = [
                    row for row in dealer_rows
                    if len(normalized_person_name(row.name)) >= 5
                    and (
                        sender_norm.startswith(normalized_person_name(row.name) + " ")
                        or normalized_person_name(row.name) in sender_norm
                    )
                ]
            if len(matches) == 1:
                r = matches[0]
    if not r and allow_auto_join and group.code and "-" in str(group.code):
        t_reg, t_dlr = str(group.code).split("-", 1)
        if DEALER_REGIONS.get(t_dlr) == t_reg:
            provisional_id = f"manual:{uid}"
            r = s.scalar(select(Roster).where(Roster.employee == provisional_id, Roster.uid == uid))
            if r:
                r.active = 1
                r.name = full_name or r.name
                r.username = username or r.username or ""
                r.region = t_reg
                r.dealer = t_dlr
                r.position = "SO"
                r.source = "manual"
            else:
                collision = s.scalar(select(Roster.id).where(Roster.employee == provisional_id))
                if not collision:
                    r = Roster(
                        employee=provisional_id,
                        uid=uid,
                        name=full_name or str(uid),
                        username=username or "",
                        region=t_reg,
                        dealer=t_dlr,
                        position="SO",
                        active=1,
                        source="manual",
                    )
                    s.add(r)
                    s.flush()
    return r


def _banner_type_value(text: str) -> str:
    """Return a non-empty Banner Type value (exact same rule as live bot)."""
    match = re.search(
        r"(?im)^[ \t]*\*?[ \t]*banner[ \t]*type[ \t]*[:：][ \t]*([^\r\n]*)",
        str(text or "").replace("\u200b", ""),
    )
    if not match:
        return ""
    value = match.group(1).strip().strip(".,;|-_* ")
    compact = re.sub(r"[\s._-]+", "", value).casefold()
    if compact in {"", "0", "no", "none", "na", "n/a", "nil"}:
        return ""
    return value


def _qualifies_for_parasol(text: str) -> bool:
    """Exact same Parasol qualification rule as app/parasol.py."""
    cleaned = str(text or "").replace("\u200b", "")
    if not is_form(cleaned):
        return False
    fields: dict[str, str] = {}
    for line in cleaned.splitlines():
        match = re.match(r"^\s*\*?\s*([^:៖：]+)[:៖：](.*)$", line)
        if match:
            name = " ".join(match[1].casefold().split())
            fields.setdefault(name, match[2].strip().strip("*").strip())
    if fields.get("posm"):
        return True
    water = fields.get("water")
    ccola = fields.get("c-cola") or fields.get("c cola") or fields.get("ccola")
    cbed = fields.get("cb ed") or fields.get("ed") or fields.get("cb-ed")
    exprez = fields.get("exprez") or fields.get("express")
    return bool(water and ccola and cbed and exprez)


async def _forward_missed_central_messages(
    http_client: httpx.AsyncClient,
    source_chat_id: int,
    message_ids: list[int],
    category: str,
    key: str,
) -> bool:
    """Forward missed Banner_Report or Parasol message(s) once to Group_SO_Controll via Bot API."""
    if not TOKEN:
        return False
    mids = sorted({int(mid) for mid in message_ids if mid})
    if not mids:
        return False
    unique = f"central_alert:{key}"
    with db.session() as s:
        if state(s, unique, {}).get("sent"):
            return False
        target_chat = central_chat_id(s)
        if not target_chat:
            return False
        topic_id = central_topic_id(s, category)
    if category == "parasol" and not topic_id:
        return False
    payload: dict[str, Any] = {
        "chat_id": int(target_chat),
        "from_chat_id": int(source_chat_id),
        "message_ids": mids,
    }
    if topic_id:
        payload["message_thread_id"] = int(topic_id)
    try:
        resp = await http_client.post(f"https://api.telegram.org/bot{TOKEN}/forwardMessages", json=payload)
        body = resp.json() if resp.content else {}
        if not resp.is_success or not body.get("ok"):
            log.warning(
                "Recovered %s forward skipped chat=%s key=%s status=%s desc=%s",
                category, source_chat_id, key, resp.status_code, body.get("description"),
            )
            return False
        delivered = body.get("result") or []
        delivered_ids = [item.get("message_id") for item in delivered if isinstance(item, dict) and item.get("message_id")]
        with db.session() as s:
            put(s, unique, {
                "sent": True,
                "at": db.now().isoformat(),
                "message_ids": delivered_ids,
                "source_chat_id": int(source_chat_id),
                "source_message_ids": mids,
                "chat_id": int(target_chat),
                "category": category,
                "topic_id": int(topic_id or 0),
                "delivery_mode": "recovered_forwarded",
            })
        await asyncio.sleep(0.35)
        return True
    except Exception as exc:
        log.warning("Recovered %s forward failed chat=%s key=%s: %s", category, source_chat_id, key, exc)
        return False


async def recover_history(
    target_date: date,
    from_time: str = AUTO_FROM_TIME,
    to_time: str = AUTO_TO_TIME,
    trigger: str = "manual",
) -> dict[str, Any]:
    """Scan all R1-R8 Telegram groups for target_date [from_time, to_time] ICT and backfill missed events."""
    from telethon import TelegramClient
    from telethon.network.connection.tcpabridged import ConnectionTcpAbridged
    from telethon.sessions import StringSession
    from telethon.utils import get_peer_id

    lock = _get_lock()
    async with lock:
        with db.session() as s:
            cfg = get_recovery_config(s)
        if not cfg["configured"]:
            raise ValueError(
                "Configure TELETHON_API_ID, TELETHON_API_HASH, and TELETHON_STRING_SESSION "
                "on the server (or sign in below) to enable history recovery."
            )

        start_t = _parse_hhmm(from_time, dt_time(6, 0))
        end_t = _parse_hhmm(to_time, dt_time(23, 0))
        start_ict = datetime.combine(target_date, start_t, tzinfo=TZ)
        end_ict = datetime.combine(target_date, end_t, tzinfo=TZ).replace(second=59)
        if end_ict < start_ict:
            raise ValueError("End time must be after start time.")
        start_utc = start_ict.astimezone(timezone.utc)
        end_utc = end_ict.astimezone(timezone.utc)

        groups_scanned = 0
        recovered_pins = 0
        recovered_forms = 0
        recovered_photos = 0
        recovered_banners = 0
        recovered_parasols = 0
        skipped_existing = 0
        errors: list[str] = []

        client = TelegramClient(
            StringSession(cfg["string_session"]),
            int(cfg["api_id"]),
            cfg["api_hash"],
            connection=ConnectionTcpAbridged,
            connection_retries=3,
            retry_delay=2,
        )
        await client.connect()
        http_client = httpx.AsyncClient(timeout=20.0)
        try:
            if not await client.is_user_authorized():
                raise ValueError("Telethon session is expired or unauthorized. Please re-authenticate.")

            with db.session() as s:
                known_groups = {
                    int(g.id): g
                    for g in s.scalars(select(Group).where(Group.active == 1))
                    if int(g.id) != CENTRAL_ALERT_CHAT_ID and "TEST_SO" not in str(g.title or "").upper()
                }

            target_dialogs = []
            async for dialog in client.iter_dialogs():
                if not (dialog.is_group or dialog.is_channel):
                    continue
                chat_id = int(get_peer_id(dialog.entity))
                if chat_id == CENTRAL_ALERT_CHAT_ID:
                    continue
                title = str(dialog.name or "")
                if "TEST_SO" in title.upper():
                    continue
                if chat_id in known_groups:
                    target_dialogs.append((chat_id, title, dialog.entity, known_groups[chat_id].code))
                else:
                    inferred = _infer_group_code(title)
                    if inferred:
                        target_dialogs.append((chat_id, title, dialog.entity, inferred))

            for chat_id, title, entity, group_code in target_dialogs:
                groups_scanned += 1
                try:
                    collected = []
                    async for msg in client.iter_messages(entity, offset_date=end_utc, reverse=False):
                        if not msg or not msg.date:
                            continue
                        msg_utc = msg.date if msg.date.tzinfo else msg.date.replace(tzinfo=timezone.utc)
                        if msg_utc < start_utc:
                            break
                        if msg_utc > end_utc:
                            continue
                        if not msg.sender_id or int(msg.sender_id) <= 0:
                            continue
                        collected.append(msg)

                    if not collected:
                        continue

                    collected.reverse()
                    with db.session() as s:
                        g = s.get(Group, chat_id)
                        if not g:
                            g = Group(id=chat_id, title=title or group_code, code=group_code, test_uids=[], active=1, topic=None)
                            s.add(g)
                            s.flush()

                        existing_mids = set(
                            s.scalars(
                                select(Event.mid).where(
                                    Event.chat == chat_id,
                                    Event.mid.in_([int(m.id) for m in collected]),
                                )
                            )
                        )

                        for msg in collected:
                            mid = int(msg.id)
                            if mid in existing_mids:
                                skipped_existing += 1
                                continue

                            text = str(msg.message or "")
                            geo_obj = getattr(msg, "geo", None)
                            text_coords = _coords_from_text(text) if geo_obj is None else None
                            has_photo = bool(getattr(msg, "photo", None))
                            if geo_obj is not None:
                                kind = "pin"
                            elif text_coords is not None:
                                kind = "pin"
                            elif has_photo:
                                kind = "photo"
                            elif is_form(text):
                                kind = "form"
                            else:
                                continue

                            uid = int(msg.sender_id)
                            sender = getattr(msg, "sender", None)
                            if sender is None:
                                try:
                                    sender = await msg.get_sender()
                                except Exception:
                                    sender = None
                            if getattr(sender, "bot", False):
                                continue
                            first_name = str(getattr(sender, "first_name", "") or "").strip()
                            last_name = str(getattr(sender, "last_name", "") or "").strip()
                            full_name = f"{first_name} {last_name}".strip() or str(uid)
                            username = str(getattr(sender, "username", "") or "").strip()

                            r = _resolve_roster_member(
                                s, g, uid, full_name, username,
                                allow_auto_join=(kind in ("pin", "form")),
                            )
                            if not r:
                                continue

                            at_ict = (
                                (msg.date if msg.date.tzinfo else msg.date.replace(tzinfo=timezone.utc))
                                .astimezone(TZ)
                                .replace(tzinfo=None)
                            )
                            reply_to = getattr(getattr(msg, "reply_to", None), "reply_to_msg_id", None)
                            album = getattr(msg, "grouped_id", None)
                            data: dict[str, Any] = {
                                "text": text,
                                "reply": int(reply_to) if reply_to else None,
                                "album": str(album) if album else None,
                                "person": person(r),
                                "recovered_by": f"telethon:{trigger}",
                            }

                            if kind == "pin":
                                if geo_obj is not None:
                                    lat, lon = float(geo_obj.lat), float(geo_obj.long)
                                    pin_source = "telegram_location"
                                else:
                                    lat, lon = text_coords
                                    pin_source = "explicit_coordinates"
                                if not _in_cambodia(lat, lon):
                                    continue
                                fast_geo = normalize_checkin_geo(lat=lat, lon=lon, dealer=r.dealer)
                                data.update(
                                    lat=lat,
                                    lon=lon,
                                    map_link=f"https://maps.google.com/maps?q={lat},{lon}",
                                    pin_source=pin_source,
                                    geo={**fast_geo, "geo_issue": ""},
                                )
                                recovered_pins += 1
                            elif kind == "photo":
                                data.update(status="OK", ocr_issue="", ocr_done=True)
                                recovered_photos += 1
                            else:
                                recovered_forms += 1

                            s.add(Event(chat=chat_id, mid=mid, uid=uid, at=at_ict, kind=kind, data=data))
                            existing_mids.add(mid)

                    # Recover missed Banner_Report & Parasol forwards to Group_SO_Controll (strict dedup)
                    banner_albums: dict[str, dict[str, Any]] = {}
                    single_banners: list[int] = []
                    parasol_events: list[SimpleNamespace] = []

                    for msg in collected:
                        mid = int(msg.id)
                        text = str(msg.message or "")
                        geo_obj = getattr(msg, "geo", None)
                        text_coords = _coords_from_text(text) if geo_obj is None else None
                        has_photo = bool(getattr(msg, "photo", None))
                        album_id = getattr(msg, "grouped_id", None)
                        reply_to = getattr(getattr(msg, "reply_to", None), "reply_to_msg_id", None)
                        at_ict = (
                            (msg.date if msg.date.tzinfo else msg.date.replace(tzinfo=timezone.utc))
                            .astimezone(TZ)
                            .replace(tzinfo=None)
                        )
                        if has_photo:
                            if album_id:
                                alb = banner_albums.setdefault(str(album_id), {"mids": [], "text": ""})
                                alb["mids"].append(mid)
                                if text:
                                    alb["text"] = text
                            elif _banner_type_value(text):
                                single_banners.append(mid)

                        p_kind = None
                        if geo_obj is not None and _in_cambodia(float(geo_obj.lat), float(geo_obj.long)):
                            p_kind = "pin"
                        elif text_coords is not None and _in_cambodia(text_coords[0], text_coords[1]):
                            p_kind = "pin"
                        elif has_photo:
                            p_kind = "photo"
                        elif is_form(text):
                            p_kind = "form"
                        if p_kind:
                            parasol_events.append(SimpleNamespace(
                                id=mid,
                                mid=mid,
                                chat=chat_id,
                                uid=int(msg.sender_id),
                                at=at_ict,
                                kind=p_kind,
                                data={
                                    "text": text,
                                    "album": str(album_id) if album_id else None,
                                    "reply": int(reply_to) if reply_to else None,
                                },
                            ))

                    for album_key, alb in banner_albums.items():
                        if _banner_type_value(alb["text"]):
                            if await _forward_missed_central_messages(
                                http_client, chat_id, alb["mids"], "banner_report",
                                f"banner_report:{chat_id}:{album_key}",
                            ):
                                recovered_banners += 1
                    for mid in single_banners:
                        if await _forward_missed_central_messages(
                            http_client, chat_id, [mid], "banner_report",
                            f"banner_report:{chat_id}:{mid}",
                        ):
                            recovered_banners += 1

                    if parasol_events:
                        for report in link_visits(parasol_events):
                            pin = report["pin"]
                            items = report["events"]
                            if not pin or not any(e.kind == "photo" for e in items):
                                continue
                            if not _qualifies_for_parasol(report["text"]):
                                continue
                            mids = sorted({int(e.mid) for e in items} | {int(pin.mid)})
                            anchor = report["event"]
                            identity = anchor.data.get("album") or anchor.mid
                            if await _forward_missed_central_messages(
                                http_client, chat_id, mids, "parasol",
                                f"parasol:{chat_id}:{identity}",
                            ):
                                recovered_parasols += 1
                except Exception as exc:
                    log.warning("History recovery skipped group %s (%s): %s", chat_id, title, exc)
                    errors.append(f"{group_code or chat_id}: {type(exc).__name__}")
        finally:
            await http_client.aclose()
            await client.disconnect()

        total_recovered = recovered_pins + recovered_forms + recovered_photos
        if total_recovered > 0:
            try:
                from app.warehouse import refresh_warehouse
                await asyncio.to_thread(lambda: _refresh_warehouse_sync(refresh_warehouse))
            except Exception:
                log.exception("Warehouse refresh after history recovery failed")

        summary = {
            "status": "Succeeded",
            "date": target_date.isoformat(),
            "from_time": start_t.strftime("%H:%M"),
            "to_time": end_t.strftime("%H:%M"),
            "trigger": trigger,
            "ran_at": db.now().isoformat(),
            "groups_scanned": groups_scanned,
            "recovered_pins": recovered_pins,
            "recovered_forms": recovered_forms,
            "recovered_photos": recovered_photos,
            "recovered_banners": recovered_banners,
            "recovered_parasols": recovered_parasols,
            "total_recovered": total_recovered,
            "skipped_existing": skipped_existing,
            "errors": errors[:10],
        }
        with db.session() as s:
            put(s, LAST_RUN_KEY, summary)
        log.info(
            "History recovery finished trigger=%s date=%s groups=%s pins=%s forms=%s photos=%s banners=%s parasols=%s skipped=%s",
            trigger, target_date.isoformat(), groups_scanned, recovered_pins, recovered_forms,
            recovered_photos, recovered_banners, recovered_parasols, skipped_existing,
        )
        return summary


def _refresh_warehouse_sync(refresh_fn) -> None:
    with db.session() as s:
        refresh_fn(s)
