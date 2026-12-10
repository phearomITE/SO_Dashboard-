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
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.request import Request, urlopen

from dotenv import load_dotenv
from telethon import TelegramClient
from telethon.sessions import StringSession

ICT = timezone(timedelta(hours=7))
CAMBODIA_BOUNDS = (9.80, 14.75, 102.30, 107.70)
BASE_URL = "https://so-dashboard.so-alert-bot.workers.dev"

FORM_HINTS = (
    "outlet", "customer", "shop", "dealer", "phone", "tel", "order",
    "case", "carton", "stock", "banner", "parasol", "cooler", "visicooler",
    "អតិថិជន", "ហាង", "ដេប៉ូ", "លេខទូរស័ព្ទ", "កម្ម៉ង់", "ស្តុក",
)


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


def http_json(url: str, payload: dict | None = None, timeout: int = 30) -> Any:
    headers = {"User-Agent": "SO-Telethon-Recovery/1.0"}
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = Request(url, data=data, headers=headers, method="POST" if data is not None else "GET")
    with urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


class CommuneLocator:
    """Fast offline point-in-polygon reverse geocoder using app/static/cambodia-communes.json."""

    def __init__(self, path: Path):
        self.items: list[tuple[tuple[float, float, float, float], dict[str, Any], list[list[list[float]]]]] = []
        if not path.exists():
            return
        raw = json.loads(path.read_text(encoding="utf-8"))
        features = raw.get("features") if isinstance(raw, dict) else raw
        if not isinstance(features, list):
            return
        for f in features:
            props = f.get("properties") or f
            geom = f.get("geometry") or {}
            gtype = geom.get("type")
            coords = geom.get("coordinates") or []
            rings_list: list[list[list[float]]] = []
            if gtype == "Polygon" and coords:
                rings_list.append(coords[0])
            elif gtype == "MultiPolygon" and coords:
                for poly in coords:
                    if poly:
                        rings_list.append(poly[0])
            if not rings_list:
                continue
            minx = miny = 999.0
            maxx = maxy = -999.0
            for ring in rings_list:
                for pt in ring:
                    x, y = float(pt[0]), float(pt[1])
                    if x < minx:
                        minx = x
                    if x > maxx:
                        maxx = x
                    if y < miny:
                        miny = y
                    if y > maxy:
                        maxy = y
            meta = {
                "province": str(props.get("province") or props.get("ADM1_EN") or props.get("PROVINCE") or "").strip(),
                "district": str(props.get("district") or props.get("ADM2_EN") or props.get("DISTRICT") or "").strip(),
                "commune": str(props.get("commune") or props.get("ADM3_EN") or props.get("COMMUNE") or props.get("name") or "").strip(),
                "village": "",
                "commune_code": str(props.get("commune_code") or props.get("ADM3_PCODE") or props.get("code") or "").strip(),
            }
            self.items.append(((minx, miny, maxx, maxy), meta, rings_list))

    @staticmethod
    def _pip(x: float, y: float, ring: list[list[float]]) -> bool:
        inside = False
        n = len(ring)
        j = n - 1
        for i in range(n):
            xi, yi = float(ring[i][0]), float(ring[i][1])
            xj, yj = float(ring[j][0]), float(ring[j][1])
            if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / ((yj - yi) or 1e-12) + xi):
                inside = not inside
            j = i
        return inside

    def locate(self, lat: float, lon: float) -> dict[str, Any]:
        for (minx, miny, maxx, maxy), meta, rings_list in self.items:
            if minx <= lon <= maxx and miny <= lat <= maxy:
                for ring in rings_list:
                    if self._pip(lon, lat, ring):
                        return dict(meta)
        return {"province": "", "district": "", "commune": "", "village": "", "commune_code": ""}


async def run_recovery(day_str: str, from_hm: str, to_hm: str, base_url: str, out_path: Path | None, do_upload: bool) -> None:
    load_dotenv(".env")
    api_id = int(os.environ["TELETHON_API_ID"])
    api_hash = os.environ["TELETHON_API_HASH"]
    string_session = os.environ["TELETHON_STRING_SESSION"]

    start_dt = datetime.strptime(f"{day_str} {from_hm}:00", "%Y-%m-%d %H:%M:%S").replace(tzinfo=ICT)
    end_dt = datetime.strptime(f"{day_str} {to_hm}:59", "%Y-%m-%d %H:%M:%S").replace(tzinfo=ICT)

    print(f"[1/4] Fetching active groups, roster, dealers from {base_url} ...")
    tg_resp = http_json(f"{base_url}/api/v1/admin/telegram")
    roster_resp = http_json(f"{base_url}/api/v1/admin/roster")
    dealers_resp = http_json(f"{base_url}/api/v1/admin/dealers")

    groups = [g for g in (tg_resp.get("groups") or []) if g.get("active", True) and g.get("chat_id")]
    roster_by_uid: dict[int, dict[str, Any]] = {}
    for r in (roster_resp.get("items") or roster_resp.get("roster") or []):
        uid = int(r.get("uid") or r.get("telegram_id") or 0)
        if uid:
            roster_by_uid[uid] = {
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
    print(f"      Loaded {len(groups)} groups, {len(roster_by_uid)} roster UIDs, {len(locator.items)} communes.")

    print(f"[2/4] Connecting to Telegram via Telethon ({day_str} {from_hm}..{to_hm} ICT) ...")
    client = TelegramClient(StringSession(string_session), api_id, api_hash)
    await client.connect()
    if not await client.is_user_authorized():
        raise RuntimeError("Telethon session is not authorized.")

    # Pre-populate entity cache from dialogs so -100... channel IDs resolve reliably
    dialogs = await client.get_dialogs(limit=500)
    entity_by_id: dict[int, Any] = {}
    for dlg in dialogs:
        entity_by_id[int(dlg.id)] = dlg.entity

    recovered: list[dict[str, Any]] = []
    stats = {"groups_scanned": 0, "groups_skipped": 0, "pins": 0, "photos": 0, "forms": 0}
    last_pin_by_actor: dict[tuple[int, int], tuple[float, float]] = {}

    for g in groups:
        chat_id = int(g["chat_id"])
        code = str(g.get("code") or "").strip()
        entity = entity_by_id.get(chat_id)
        if entity is None:
            try:
                entity = await client.get_entity(chat_id)
            except Exception:
                stats["groups_skipped"] += 1
                continue
        stats["groups_scanned"] += 1

        group_msgs = []
        try:
            async for msg in client.iter_messages(entity, offset_date=end_dt + timedelta(minutes=1), limit=2000):
                if not msg or not msg.date:
                    continue
                mdt = msg.date.astimezone(ICT)
                if mdt < start_dt:
                    break
                if mdt > end_dt:
                    continue
                group_msgs.append((mdt, msg))
        except Exception as exc:
            print(f"      [warn] {code} ({chat_id}): {exc}")
            continue

        # Process chronologically so route distances are accurate
        group_msgs.sort(key=lambda pair: (pair[0], pair[1].id))
        for mdt, msg in group_msgs:
            sender_id = int(msg.sender_id or 0)
            if sender_id <= 0:
                continue
            text = str(msg.message or "").strip()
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

            has_photo = bool(msg.photo)
            kind = None
            if coords is not None:
                kind = "pin"
            elif has_photo and text:
                kind = "photo"
            elif is_form_text(text):
                kind = "form"
            else:
                continue

            p = dict(roster_by_uid.get(sender_id) or {})
            if not p:
                reg, dlr = ("", "")
                if "-" in code:
                    parts = code.split("-", 1)
                    reg, dlr = parts[0].strip().upper(), parts[1].strip().upper()
                p = {
                    "uid": sender_id,
                    "employee": "",
                    "name": "",
                    "username": "",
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
            }
            if kind == "pin" and coords is not None:
                lat, lon = coords
                data["lat"] = lat
                data["lon"] = lon
                data["pin_source"] = pin_source
                data["geo"] = locator.locate(lat, lon)
                prev = last_pin_by_actor.get((chat_id, sender_id))
                last_pin_by_actor[(chat_id, sender_id)] = (lat, lon)
                if prev is not None:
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

            recovered.append(
                {
                    "chat": chat_id,
                    "mid": int(msg.id),
                    "uid": sender_id,
                    "at": mdt.strftime("%Y-%m-%d %H:%M:%S"),
                    "kind": kind,
                    "data": data,
                }
            )

    await client.disconnect()
    print(f"[3/4] Scan complete: {stats} | Total events={len(recovered)}")

    if out_path:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps({"date": day_str, "from": from_hm, "to": to_hm, "stats": stats, "events": recovered}, ensure_ascii=False), encoding="utf-8")
        print(f"      Saved to {out_path}")

    if do_upload and recovered:
        print(f"[4/4] Uploading {len(recovered)} events in batches of 50 to {base_url}/api/v1/admin/history-recovery/backfill ...")
        total_inserted = 0
        for i in range(0, len(recovered), 50):
            batch = recovered[i : i + 50]
            resp = http_json(f"{base_url}/api/v1/admin/history-recovery/backfill", {"events": batch})
            total_inserted += int(resp.get("inserted") or 0)
            if (i // 50) % 10 == 0 or i + 50 >= len(recovered):
                print(f"      Batch {i + len(batch)}/{len(recovered)} -> inserted={total_inserted}")
        print(f"DONE! Total newly inserted into D1: {total_inserted}")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--date", required=True, help="YYYY-MM-DD (Cambodia ICT)")
    p.add_argument("--from", dest="from_hm", default="10:30")
    p.add_argument("--to", dest="to_hm", default="23:59")
    p.add_argument("--base-url", default=BASE_URL)
    p.add_argument("--out", default="")
    p.add_argument("--upload", action="store_true")
    args = p.parse_args()
    out_path = Path(args.out) if args.out else None
    asyncio.run(run_recovery(args.date, args.from_hm, args.to_hm, args.base_url, out_path, args.upload))


if __name__ == "__main__":
    main()
