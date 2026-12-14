"""Recover missed Telegram group check-ins/reports via Telethon for Cloudflare D1.

Usage:
    py -3.12 scripts/recover_d1_from_telethon.py --date 2026-12-09 --from 10:30 --to 23:59 --out recovered.json
    py -3.12 scripts/recover_d1_from_telethon.py --date 2026-12-09 --from 10:30 --to 23:59 --upload
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import re
import shutil
import time
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from dotenv import load_dotenv
from telethon import TelegramClient
from telethon.sessions import StringSession

from forwarded_visit import capture_stamp, forwarded_photo, hidden_forward_id

ICT = timezone(timedelta(hours=7))
CAMBODIA_BOUNDS = (9.80, 14.75, 102.30, 107.70)
BASE_URL = "https://so-dashboard.so-alert-bot.workers.dev"

FORM_HINTS = (
    "outlet", "customer", "shop", "dealer", "phone", "tel", "order",
    "case", "carton", "stock", "banner", "parasol", "cooler", "visicooler",
    "អតិថិជន", "ហាង", "ដេប៉ូ", "លេខទូរស័ព្ទ", "កម្ម៉ង់", "ស្តុក",
)
EXCLUDED_CHAT_IDS = {-1004303041907, -1003887339884}
REMOVED_TELEGRAM_IDS = {477167813, 424220108, 831220255, 7166364893}


def in_cambodia(lat: float, lon: float) -> bool:
    return CAMBODIA_BOUNDS[0] <= lat <= CAMBODIA_BOUNDS[1] and CAMBODIA_BOUNDS[2] <= lon <= CAMBODIA_BOUNDS[3]


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    rad = math.radians
    dlat = rad(lat2 - lat1)
    dlon = rad(lon2 - lon1)
    a = math.sin(dlat / 2) ** 2 + math.cos(rad(lat1)) * math.cos(rad(lat2)) * math.sin(dlon / 2) ** 2
    return 6371.0 * 2.0 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def coords_from_text(text: str) -> tuple[float, float] | None:
    raw = str(text or "")
    for url in re.findall(r"https?://\S+", raw):
        m = re.search(r"[?&](?:q|ll)=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)", url)
        if m:
            lat, lon = float(m.group(1)), float(m.group(2))
            if in_cambodia(lat, lon):
                return lat, lon
    m = re.search(r"(?<![\d.])(-?\d{1,2}\.\d{4,})\s*,\s*(-?\d{1,3}\.\d{4,})(?![\d.])", raw)
    if m:
        lat, lon = float(m.group(1)), float(m.group(2))
        if in_cambodia(lat, lon):
            return lat, lon
    return None


def is_form_text(text: str) -> bool:
    t = str(text or "").strip().lower()
    if len(t) < 12:
        return False
    hits = sum(1 for h in FORM_HINTS if h in t)
    return hits >= 2 or ("\n" in t and hits >= 1)


def outlet_from_form(text: str) -> str:
    match = re.search(r"^\s*outlet\s+name\s*[:៖]\s*([^\r\n]+)", text, re.IGNORECASE | re.MULTILINE)
    return match[1].strip() if match else ""


def http_json(url: str, payload: dict | None = None, timeout: int = 30, bearer: str = "") -> Any:
    headers = {"User-Agent": "SO-Telethon-Recovery/1.0"}
    if bearer:
        headers["Authorization"] = f"Bearer {bearer}"
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = Request(url, data=data, headers=headers, method="POST" if data is not None else "GET")
    for attempt in range(4):
        try:
            with urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except HTTPError as exc:
            if exc.code not in {408, 429, 500, 502, 503, 504} or attempt == 3:
                raise
            # Retry transient failures. A daily quota requires a later scheduled run.
            if exc.code == 503 and "daily limit" in exc.read(2048).decode("utf-8", errors="replace"):
                raise
            retry_after = exc.headers.get("Retry-After", "")
            delay = int(retry_after) if retry_after.isdecimal() else 2 ** (attempt + 1)
            if delay > 120:
                raise
        except (TimeoutError, URLError):
            if attempt == 3:
                raise
            delay = 2 ** (attempt + 1)
        time.sleep(delay)


class CommuneLocator:
    """Fast offline point-in-polygon reverse geocoder using app/static/cambodia-communes.json."""

    def __init__(self, path: Path):
        self.items: list[tuple[tuple[float, float, float, float], dict[str, Any], list[list[float]]]] = []
        if not path.exists():
            return
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, list):
            return
        for item in raw:
            b = item.get("b")
            rings = item.get("r")
            if not b or len(b) != 4 or not rings:
                continue
            meta = {
                "province": str(item.get("p") or "").strip(),
                "district": str(item.get("d") or "").strip(),
                "commune": str(item.get("n") or "").strip(),
                "village": "",
                "commune_code": str(item.get("c") or "").strip(),
            }
            self.items.append(((float(b[0]), float(b[1]), float(b[2]), float(b[3])), meta, rings))

    @staticmethod
    def _pip_flat(x: float, y: float, flat: list[float]) -> bool:
        inside = False
        n = len(flat) // 2
        if n < 3:
            return False
        j = n - 1
        for i in range(n):
            xi, yi = flat[i * 2], flat[i * 2 + 1]
            xj, yj = flat[j * 2], flat[j * 2 + 1]
            if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / ((yj - yi) or 1e-12) + xi):
                inside = not inside
            j = i
        return inside

    def locate(self, lat: float, lon: float) -> dict[str, Any]:
        for (minx, miny, maxx, maxy), meta, rings in self.items:
            if minx <= lon <= maxx and miny <= lat <= maxy:
                for flat in rings:
                    if self._pip_flat(lon, lat, flat):
                        return dict(meta)
        return {"province": "", "district": "", "commune": "", "village": "", "commune_code": ""}


async def run_recovery(day_str: str, from_hm: str, to_hm: str, base_url: str, out_path: Path | None,
                       do_upload: bool, group_code: str = "") -> None:
    load_dotenv(".env")
    required = ("TELETHON_API_ID", "TELETHON_API_HASH", "TELETHON_STRING_SESSION")
    missing = [key for key in required if not os.environ.get(key, "").strip()]
    if missing:
        raise RuntimeError(f"Missing Telethon configuration: {', '.join(missing)}")
    api_id, api_hash, string_session = (os.environ[key].strip() for key in required)

    start_dt = datetime.strptime(f"{day_str} {from_hm}:00", "%Y-%m-%d %H:%M:%S").replace(tzinfo=ICT)
    end_dt = datetime.strptime(f"{day_str} {to_hm}:00", "%Y-%m-%d %H:%M:%S").replace(tzinfo=ICT) + timedelta(minutes=1)
    if start_dt >= end_dt:
        raise ValueError("Recovery start time must be at or before the end time.")

    if do_upload and os.getenv("ACTIONS_ID_TOKEN_REQUEST_URL") and base_url == BASE_URL:
        backfill_url = f"{base_url}/api/v1/admin/history-recovery/backfill"
        # Check workflow identity before downloading Telegram photos.
        send_backfill(backfill_url, {"events": [{"data": {"forwarded_at": "probe"}}]}, workflow_token(backfill_url))

    print(f"[1/4] Fetching active groups, roster, dealers from {base_url} ...")
    tg_resp = http_json(f"{base_url}/api/v1/admin/telegram")
    roster_resp = http_json(f"{base_url}/api/v1/admin/roster")
    dealers_resp = http_json(f"{base_url}/api/v1/admin/dealers")

    groups = []
    for group in tg_resp.get("groups") or []:
        code = str(group.get("code") or "").strip().upper()
        title = str(group.get("title") or "").strip().lower()
        chat_id = int(group.get("chat_id") or 0)
        if (group.get("active", True) and chat_id and chat_id not in EXCLUDED_CHAT_IDS and (not group_code or code == group_code)
                and title != "test_so" and code != "R9" and not code.startswith("R9-")):
            groups.append(group)
    if not groups:
        raise RuntimeError("Telegram group configuration is unavailable. Recovery can retry when D1 is ready.")
    horeca_groups = any(g.get("channel") == "horeca" for g in groups)
    rosters = {"gt": roster_resp}
    if horeca_groups:
        try:
            rosters["horeca"] = http_json(f"{base_url}/api/v1/admin/roster?channel=horeca")
        except (TimeoutError, URLError) as exc:
            print(f"      [warn] HORECA roster unavailable ({exc}); recovering GPS pins with Telegram identities.")
    roster_by_channel: dict[str, dict[int, dict[str, Any]]] = {}
    for channel, roster in rosters.items():
        roster_by_channel[channel] = {}
        for r in (roster.get("items") or roster.get("roster") or []):
            uid = int(r.get("uid") or r.get("telegram_id") or 0)
            if not uid or (channel == "horeca" and r.get("active") is False):
                continue
            roster_by_channel[channel][uid] = {
                "uid": uid,
                "employee": str(r.get("employee") or r.get("employee_id") or "").strip(),
                "name": str(r.get("name") or r.get("real_name") or "").strip(),
                "username": str(r.get("username") or "").strip(),
                "region": str(r.get("region") or "").strip(),
                "dealer": str(r.get("dealer") or "").strip(),
                "position": str(r.get("position") or "SO").strip() or "SO",
            }
    dealer_coords: dict[str, tuple[float, float]] = {}
    for d in (dealers_resp.get("items") or []):
        reg = str(d.get("region") or "").strip().upper()
        dlr = str(d.get("dealer") or "").strip().upper()
        lat, lon = d.get("latitude") or d.get("lat"), d.get("longitude") or d.get("lon")
        if dlr and lat is not None and lon is not None:
            dealer_coords[f"{reg}-{dlr}"] = (float(lat), float(lon))
            dealer_coords[dlr] = (float(lat), float(lon))

    locator = CommuneLocator(Path("app/static/cambodia-communes.json"))
    print(f"      Loaded {len(groups)} groups, {sum(map(len, roster_by_channel.values()))} roster UIDs, {len(locator.items)} communes.")

    print(f"[2/4] Connecting to Telegram via Telethon ({day_str} {from_hm}..{to_hm} ICT) ...")
    client = TelegramClient(StringSession(string_session), int(api_id), api_hash)
    await client.connect()
    if not await client.is_user_authorized():
        raise RuntimeError("Telethon session is not authorized.")

    # Pre-populate entity cache from dialogs so -100... channel IDs resolve reliably
    dialogs = await client.get_dialogs(limit=500)
    entity_by_id: dict[int, Any] = {}
    for dlg in dialogs:
        entity_by_id[int(dlg.id)] = dlg.entity

    recovered: list[dict[str, Any]] = []
    stats = {"groups_scanned": 0, "groups_skipped": 0, "pins": 0, "photos": 0, "forms": 0,
             "forwarded": 0, "photo_stamps": 0, "pins_from_photo_stamp": 0}
    last_pin_by_actor: dict[tuple[int, int, str], tuple[float, float]] = {}
    has_tesseract = shutil.which("tesseract") is not None
    original_senders = {}

    for g in groups:
        chat_id = int(g["chat_id"])
        code = str(g.get("code") or "").strip()
        channel = "horeca" if g.get("channel") == "horeca" else "gt"
        entity = entity_by_id.get(chat_id)
        if entity is None:
            try:
                entity = await client.get_entity(chat_id)
            except Exception:
                stats["groups_skipped"] += 1
                print(f"      [warn] {code or chat_id}: session cannot access this chat")
                continue

        group_msgs = []
        try:
            async for msg in client.iter_messages(entity, offset_date=end_dt):
                if not msg or not msg.date:
                    continue
                mdt = msg.date.astimezone(ICT)
                if mdt < start_dt:
                    break
                if mdt >= end_dt:
                    continue
                group_msgs.append((mdt, msg))
        except Exception as exc:
            stats["groups_skipped"] += 1
            print(f"      [warn] {code} ({chat_id}): {exc}")
            continue
        stats["groups_scanned"] += 1

        # Process chronologically so route distances are accurate
        group_msgs.sort(key=lambda pair: (pair[0], pair[1].id))
        forwarded_photos: dict[int, list[dict]] = {}
        forwarded_pins = []
        for mdt, msg in group_msgs:
            sender_id = int(msg.sender_id or 0)
            if sender_id <= 0 or sender_id in REMOVED_TELEGRAM_IDS or getattr(msg.sender, "bot", False):
                continue
            text = str(msg.message or "").strip()
            origin = msg.fwd_from
            original_at = mdt
            original_name = ""
            original_username = ""
            if origin:
                original_at = origin.date.astimezone(ICT) if origin.date else mdt
                sender_id = int(getattr(origin.from_id, "user_id", 0) or 0)
                if sender_id in REMOVED_TELEGRAM_IDS or original_at > mdt:
                    continue
                if sender_id:
                    roster_person = roster_by_channel.get(channel, {}).get(sender_id)
                    if not roster_person and sender_id not in original_senders:
                        try:
                            author = await msg.forward.get_sender() if msg.forward else None
                        except (ValueError, OSError):
                            author = None
                        original_senders[sender_id] = author
                    author = original_senders.get(sender_id)
                    if getattr(author, "bot", False):
                        continue
                    original_name = " ".join(filter(None, (getattr(author, "first_name", ""), getattr(author, "last_name", ""))))
                    original_username = getattr(author, "username", "") or ""
                elif origin.from_name:
                    original_name = origin.from_name.strip()
                    if not original_name:
                        continue
                    sender_id = hidden_forward_id(chat_id, original_name)
                else:
                    continue
            geo_media = getattr(msg, "geo", None)
            coords: tuple[float, float] | None = None
            pin_source = ""
            if geo_media is not None and hasattr(geo_media, "lat") and hasattr(geo_media, "long"):
                lat, lon = float(geo_media.lat), float(geo_media.long)
                if in_cambodia(lat, lon):
                    coords = (lat, lon)
                    pin_source = "telegram_location"
            if coords is None and text:
                c = coords_from_text(text)
                if c:
                    coords = c
                    pin_source = "explicit_coordinates"

            has_photo = bool(msg.photo or str(getattr(msg.document, "mime_type", "")).startswith("image/"))
            kind = None
            if coords is not None:
                kind = "pin"
            elif origin and has_photo:
                kind = "photo"
            elif channel == "horeca":
                continue
            elif has_photo and text:
                kind = "photo"
            elif is_form_text(text):
                kind = "form"
            else:
                continue

            p = dict(roster_by_channel.get(channel, {}).get(sender_id) or {})
            if not p:
                reg, dlr = ("", "")
                if channel == "horeca":
                    reg = str(g.get("region") or "").strip().upper()
                    dlr = str(g.get("dealer") or "").strip().upper()
                elif "-" in code:
                    parts = code.split("-", 1)
                    reg, dlr = parts[0].strip().upper(), parts[1].strip().upper()
                p = {
                    "uid": sender_id,
                    "employee": "",
                    "name": original_name,
                    "username": original_username,
                    "region": reg,
                    "dealer": dlr,
                    "position": "SO",
                }

            data: dict[str, Any] = {
                "text": text,
                "person": p,
                "reply": msg.reply_to_msg_id if msg.reply_to_msg_id else None,
                "album": str(msg.grouped_id) if msg.grouped_id else None,
                "recovered_by": "telethon_backfill",
                "sales_channel": channel,
            }
            if channel == "horeca":
                data["telegram_group_title"] = str(g.get("title") or getattr(entity, "title", ""))
            event_at = original_at
            if origin:
                data.update(forwarded_at=mdt.strftime("%Y-%m-%d %H:%M:%S"),
                            original_at=original_at.strftime("%Y-%m-%d %H:%M:%S"), visit_time_source="telegram_original")
                if kind == "photo":
                    captured = await capture_stamp(client, msg, original_at, mdt) if has_tesseract else None
                    if captured:
                        stats["photo_stamps"] += 1
                        event_at = captured
                        data["visit_time_source"] = "photo_stamp"
                    forwarded_photos.setdefault(sender_id, []).append({
                        "mid": int(msg.id), "source_mid": origin.saved_from_msg_id,
                        "at": event_at, "original": original_at,
                        "stamp": captured, "outlet": outlet_from_form(text),
                    })
                    if channel == "horeca":
                        continue
            if kind == "pin" and coords is not None:
                lat, lon = coords
                data["lat"] = lat
                data["lon"] = lon
                data["pin_source"] = pin_source
                data["geo"] = locator.locate(lat, lon)
                scope = (chat_id, sender_id, event_at.date().isoformat())
                prev = last_pin_by_actor.get(scope)
                if not origin:
                    last_pin_by_actor[scope] = (lat, lon)
                if origin:
                    forwarded_pins.append({"uid": sender_id, "reply": msg.reply_to_msg_id,
                                           "original": original_at, "delivered": mdt})
                elif prev is not None:
                    hv = haversine_km(prev[0], prev[1], lat, lon)
                    km = max(0.01, round(hv if hv < 0.1 else hv * 1.18, 2))
                    data["route"] = {"kind": "outlet_to_outlet", "distance_km": km}
                else:
                    dk = f"{p.get('region', '').upper()}-{p.get('dealer', '').upper()}"
                    dc = dealer_coords.get(dk) or dealer_coords.get(p.get("dealer", "").upper())
                    if dc:
                        hv = haversine_km(dc[0], dc[1], lat, lon)
                        km = max(0.01, round(hv if hv < 0.1 else hv * 1.18, 2))
                        data["route"] = {
                            "kind": "dealer_to_first",
                            "distance_km": km,
                            "origin_lat": dc[0],
                            "origin_lon": dc[1],
                        }
                stats["pins"] += 1
            elif kind == "photo":
                stats["photos"] += 1
            else:
                stats["forms"] += 1

            event = {
                "chat": chat_id, "mid": int(msg.id), "uid": sender_id,
                "at": event_at.strftime("%Y-%m-%d %H:%M:%S"), "kind": kind, "data": data,
            }
            if origin:
                stats["forwarded"] += 1
                if kind == "pin":
                    forwarded_pins[-1]["event"] = event
            recovered.append(event)
        for pin in forwarded_pins:
            photo = forwarded_photo(pin, forwarded_photos.get(pin["uid"], []))
            if photo:
                data = pin["event"]["data"]
                if channel != "horeca":
                    data["reply"] = photo["mid"]
                if photo["outlet"]:
                    data["outlet_name"] = photo["outlet"]
                if photo["stamp"] and photo["at"] <= pin["delivered"]:
                    pin["event"]["at"] = photo["at"].strftime("%Y-%m-%d %H:%M:%S")
                    data["visit_time_source"] = "photo_stamp"
                    stats["pins_from_photo_stamp"] += 1

    await client.disconnect()
    print(f"[3/4] Scan complete: {stats} | Total events={len(recovered)}")
    if not stats["groups_scanned"]:
        raise RuntimeError("Telethon could not read any configured reporting groups.")

    if out_path:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        temp_path = out_path.with_suffix(out_path.suffix + ".tmp")
        temp_path.write_text(json.dumps({"date": day_str, "from": from_hm, "to": to_hm, "stats": stats, "events": recovered}, ensure_ascii=False), encoding="utf-8")
        temp_path.replace(out_path)
        print(f"      Saved to {out_path}")

    if do_upload and recovered:
        upload_events(recovered, base_url)


def workflow_token(audience: str) -> str:
    url = os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"]
    separator = "&" if "?" in url else "?"
    return http_json(url + separator + urlencode({"audience": audience}),
                     bearer=os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"])["value"]


def send_backfill(url: str, payload: dict, bearer: str = "") -> Any:
    try:
        return http_json(url, payload, bearer=bearer)
    except HTTPError as exc:
        if exc.code == 403 and bearer:
            try:
                detail = json.loads(exc.read(4096)).get("detail", "")
            except (ValueError, AttributeError):
                detail = ""
            if "require the recovery workflow" in detail:
                raise RuntimeError(detail[:200]) from None
        raise


def upload_events(events: list[dict[str, Any]], base_url: str) -> int:
    # First trigger Cloudflare KV queue replay (non-fatal if endpoint not yet deployed)
    try:
        kv_resp = http_json(f"{base_url}/api/v1/admin/history-recovery/replay-kv", {})
        print(f"[KV Replay] {kv_resp}")
    except Exception as exc:
        print(f"[KV Replay] Deferred: {exc}")
    print(f"[4/4] Uploading {len(events)} events in batches of 50 to {base_url}/api/v1/admin/history-recovery/backfill ...")
    total_inserted = 0
    total_forwarded = 0
    backfill_url = f"{base_url}/api/v1/admin/history-recovery/backfill"
    oidc_url = os.getenv("ACTIONS_ID_TOKEN_REQUEST_URL", "")
    oidc_token = os.getenv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "")
    bearer, expires = "", 0.0
    for i in range(0, len(events), 50):
        batch = events[i : i + 50]
        has_forwarded = any(ev["data"].get("forwarded_at") for ev in batch)
        if has_forwarded and oidc_url and oidc_token and base_url == BASE_URL:
            if time.monotonic() >= expires:
                bearer = workflow_token(backfill_url)
                expires = time.monotonic() + 180
        elif has_forwarded:
            # Local recovery can still insert missing records using Telegram origin metadata.
            batch = [{**ev, "data": {k: v for k, v in ev["data"].items() if k != "forwarded_at"}} for ev in batch]
        payload = {"events": batch}
        if i + len(batch) == len(events):
            payload.update(complete=True, received=len(events))
        resp = send_backfill(backfill_url, payload, bearer=bearer if has_forwarded else "")
        if not resp.get("ok") or resp.get("total") != len(batch):
            raise RuntimeError(f"Backfill did not acknowledge all {len(batch)} events at offset {i}.")
        total_inserted += int(resp.get("inserted") or 0)
        total_forwarded += int(resp.get("forwarded_written") or 0)
        if (i // 50) % 10 == 0 or i + 50 >= len(events):
            print(f"      Batch {i + len(batch)}/{len(events)} -> inserted={total_inserted}")
    print(f"DONE! Total newly inserted into D1: {total_inserted}")
    print(f"Forwarded records inserted or corrected: {total_forwarded}")
    return total_inserted


def run_command(args: argparse.Namespace, parser: argparse.ArgumentParser) -> None:
    if args.upload_file:
        payload = json.loads(Path(args.upload_file).read_text(encoding="utf-8"))
        upload_events(payload["events"], args.base_url)
        return
    if not args.date:
        parser.error("--date is required unless --upload-file is provided")
    target_day = resolve_target_date(args.date)
    if not args.spool_dir:
        if args.catch_up_days:
            parser.error("--catch-up-days needs --spool-dir")
        asyncio.run(run_recovery(target_day, args.from_hm, args.to_hm, args.base_url,
                                 Path(args.out) if args.out else None, args.upload, args.group_code))
        return
    if not args.upload or args.out:
        parser.error("--spool-dir needs --upload and replaces --out")
    if args.group_code:
        parser.error("--group-code applies to a one-time scan without --spool-dir")
    spool = Path(args.spool_dir)
    full_day = (args.from_hm, args.to_hm) == ("00:00", "23:59")
    if args.catch_up_days and (not full_day or args.date != "yesterday"):
        parser.error("--catch-up-days needs --date yesterday and a full-day time range")
    completed = spool / "completed"
    completed.mkdir(parents=True, exist_ok=True)
    replayed = set()
    for pending in sorted(spool.glob("pending-*.json")):
        print(f"Retrying {pending.name}")
        payload = json.loads(pending.read_text(encoding="utf-8"))
        upload_events(payload["events"], args.base_url)
        scope = (payload["date"], payload["from"], payload["to"])
        replayed.add(scope)
        if scope[1:] == ("00:00", "23:59"):
            (completed / scope[0]).touch()
        pending.unlink()

    latest = datetime.strptime(target_day, "%Y-%m-%d")
    days = [(latest - timedelta(days=i)).date().isoformat() for i in reversed(range(args.catch_up_days or 1))]
    for day in days:
        if (day, args.from_hm, args.to_hm) in replayed or (args.catch_up_days and (completed / day).exists()):
            continue
        out_path = spool / f"pending-{day}.json"
        asyncio.run(run_recovery(day, args.from_hm, args.to_hm, args.base_url, out_path, True))
        if full_day:
            (completed / day).touch()
        out_path.unlink(missing_ok=True)


def resolve_target_date(raw_date: str) -> str:
    val = str(raw_date or "").strip().lower()
    now_ict = datetime.now(ICT)
    if val in ("yesterday", "prev"):
        return (now_ict - timedelta(days=1)).strftime("%Y-%m-%d")
    if val == "today":
        return now_ict.strftime("%Y-%m-%d")
    return str(raw_date).strip()


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--date", default="", help="YYYY-MM-DD, 'yesterday', or 'today' (Cambodia ICT)")
    p.add_argument("--from", dest="from_hm", default="06:00")
    p.add_argument("--to", dest="to_hm", default="23:59")
    p.add_argument("--group-code", default="", type=lambda value: value.strip().upper(), help="Recover one configured reporting group")
    p.add_argument("--base-url", default=BASE_URL)
    p.add_argument("--out", default="")
    p.add_argument("--upload", action="store_true")
    p.add_argument("--upload-file", default="", help="Upload previously saved JSON file directly")
    p.add_argument("--spool-dir", default="", help="Save pending uploads here and retry them on the next run")
    p.add_argument("--catch-up-days", type=int, choices=range(1, 8), help="Check this many recent days and retry any without a completed recovery")
    p.add_argument("--log-file", default="", help="Optional log file path (appends output)")
    args = p.parse_args()
    if args.log_file:
        lp = Path(args.log_file)
        lp.parent.mkdir(parents=True, exist_ok=True)
        with lp.open("a", encoding="utf-8", buffering=1) as log, redirect_stdout(log), redirect_stderr(log):
            print(f"\n=== Telethon Auto-Recovery Run: {datetime.now(ICT).strftime('%Y-%m-%d %H:%M:%S ICT')} ===")
            try:
                run_command(args, p)
            except Exception:
                import traceback
                traceback.print_exc()
                raise SystemExit(1) from None
    else:
        run_command(args, p)


if __name__ == "__main__":
    main()
