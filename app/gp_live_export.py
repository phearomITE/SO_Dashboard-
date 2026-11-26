"""Instant Report GP workbook generator backed directly by live PostgreSQL data (no Telegram scraping)."""
from __future__ import annotations

import gc
import re
import time
from collections import defaultdict
from copy import copy
from datetime import date, datetime, timedelta
from pathlib import Path

_GP_STRUCTURED_CACHE: dict[tuple[str, str], tuple[float, dict]] = {}
_GP_CACHE_TTL_SECONDS = 60.0

from openpyxl import Workbook, load_workbook
from openpyxl.cell.cell import MergedCell
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from app import db
from app.db import Event, Group, Leave, Roster, SilverVisit
from app.english_geo import normalize_checkin_geo
from app.gp_legacy.banner_tracker.groups import DEALER_TO_REGION, normalized_dealer
from app.gp_legacy.banner_tracker.outlet_visit import (
    _alias_pattern,
    _binary_quantity,
    _normalize as _norm_gp_text,
    normalize_outlet_type,
)
from app.imports import DEALER_REGIONS
from app.miss_report import EXCLUDED_CHAT_IDS, _is_test_group
from app.rules import is_form, is_morning_talk, link_visits

# Canonical 65-dealer -> region map (overrides legacy GP typos like PPT3: R5 -> R4)
CANONICAL_DEALER_TO_REGION: dict[str, str] = {**DEALER_TO_REGION, **DEALER_REGIONS}
FIRST_DEALER_BY_REGION: dict[str, str] = {}
for _dlr, _reg in sorted(CANONICAL_DEALER_TO_REGION.items(), key=lambda item: (item[1], item[0])):
    FIRST_DEALER_BY_REGION.setdefault(_reg, _dlr)

OUTLET_TYPES = ("WS", "Retail", "DS", "ON")
REPORT_METRICS = [
    ("emergency_outlet", "Emergency Outlet", 13),
    ("attacking_stock", "Attacking Stock Outlet", 17),
    ("tour_program_outlet", "Tour Program Outlet", 21),
    ("key_wholesale", "Key Wholesale", 25),
    ("water", "Water", 29),
    ("c_cola", "C-Cola", 33),
    ("ize_pet_300ml", "Ize PET 300mL", 37),
    ("ize_pet_1500ml", "Ize PET 1500mL", 41),
]

THIN_BORDER = Border(
    left=Side(style="thin", color="B7B7B7"),
    right=Side(style="thin", color="B7B7B7"),
    top=Side(style="thin", color="B7B7B7"),
    bottom=Side(style="thin", color="B7B7B7"),
)


def _norm_outlet_type(value: str | None) -> str:
    norm = normalize_outlet_type(str(value or ""))
    if norm in OUTLET_TYPES:
        return norm
    raw = str(value or "").strip().upper()
    if raw in ("WS", "WHOLESALE", "W/S"):
        return "WS"
    if raw in ("DS", "DISTRIBUTOR", "D/S", "DRINK SHOP"):
        return "DS"
    if raw in ("ON", "ON-PREMISE", "ON PREMISE", "HORECA", "O/N"):
        return "ON"
    return "Retail"


_LEAKED_LABEL_PREFIXES = (
    "attacking stock", "tour program", "key wholesale", "emergency outlet",
    "water", "c-cola", "c cola", "ize pet", "product display", "remark",
    "program", "posm", "banner", "outlet type", "outlet name", "dealer", "phone",
)

_METRIC_ALIASES: dict[str, list[str]] = {
    "emergency_outlet": ["Emergency Outlet", "EmergencyOutlet", "Emergency Outle"],
    "attacking_stock": ["Attacking Stock Outlet", "AttackingStockOutlet", "Attacking Stock", "AttackingStock"],
    "tour_program_outlet": ["Tour Program Outlet", "TourProgramOutlet", "Tour Program", "TourProgram"],
    "key_wholesale": ["Key Wholesale", "KeyWholesale"],
    "water": ["Water"],
    "c_cola": ["C-Cola", "C Cola", "C.Cola", "CCola"],
    "ize_pet_300ml": ["Ize PET 300mL", "IzePET300mL", "IZE PET 300 ml", "Ize 300mL", "Ize 300 ml"],
    "ize_pet_1500ml": ["Ize PET 1500mL", "IzePET1500mL", "IZE PET 1500 ml", "Ize PET 1.5L", "Ize 1500mL", "Ize 1.5L"],
}


def _metric_qty(value: object) -> int:
    """Binary outlet-count conversion (0 or 1) matching GP Execution Purchase outlet By SKU."""
    text_val = str(value or "").strip().strip("*").strip()
    if not text_val:
        return 0
    low = text_val.casefold()
    if low in ("-", "—", "–", "no", "n", "o", "none", "nil", "null", "n/a", "na", "false", "អត់"):
        return 0
    # Allow wrapped 'Outlet: No' / 'Outlet\:No' / 'Outlet: 1' via _binary_quantity,
    # while blocking leaked labels from adjacent fields.
    if any(low.startswith(prefix) for prefix in _LEAKED_LABEL_PREFIXES):
        return 0
    if (":" in text_val or "៖" in text_val or "：" in text_val) and not re.match(r"(?i)^\s*outlet\s*\\?\s*[:៖：=\-]", text_val):
        return 0
    qty, _status = _binary_quantity(text_val)
    return int(qty)


def _extract_gp_line(text_val: str, aliases: list[str]) -> str:
    norm = _norm_gp_text(text_val)
    if not norm:
        return ""
    names = "|".join(_alias_pattern(a) for a in sorted(aliases, key=len, reverse=True))
    m = re.search(
        rf"(?im)^[ \t]*(?:[-–—•·▪▫*]+[ \t]*)?\*?[ \t]*(?:{names})[ \t\\]*(?:[:៖：=\-][ \t\\]*)?(.*?)[ \t]*$",
        norm,
    )
    return m.group(1).strip().strip("*").strip() if m else ""


def _parse_form_fields(text_val: str) -> dict[str, str]:
    fields: dict[str, str] = {}
    for line in str(text_val or "").splitlines():
        m = re.match(r"^\s*(?:[-–—•·▪▫*]+\s*)?\*?\s*([^:៖：=\-]+)[:៖：=\-](.*)$", line)
        if m:
            k = " ".join(m[1].casefold().split())
            fields.setdefault(k, m[2].strip().strip("*").strip())
    # Enrich with flexible GP alias extraction so variations like 'C.Cola', 'Ize PET 300 ml', 'Outlet Type' never miss
    ot_val = _extract_gp_line(text_val, ["Outlet Type", "OutletType", "Type"])
    if ot_val:
        fields.setdefault("outlet type", ot_val)
    dlr_val = _extract_gp_line(text_val, ["Dealer"])
    if dlr_val:
        fields.setdefault("dealer", dlr_val)
    for mkey, aliases in _METRIC_ALIASES.items():
        extracted = _extract_gp_line(text_val, aliases)
        if extracted:
            fields[mkey] = extracted
    return fields


def _has_form_content(text_val: str) -> bool:
    txt = str(text_val or "").strip()
    if not txt or is_morning_talk(txt):
        return False
    if is_form(txt):
        return True
    parsed = _parse_form_fields(txt)
    return any(k in parsed for k in ("outlet type", "dealer", *_METRIC_ALIASES.keys()))


def _collect_day_visits(conn: Session, target_day: date) -> list[dict]:
    """Collect deduplicated GPS check-in visits for target_day from live events and SilverVisit."""
    excluded_chats = set(EXCLUDED_CHAT_IDS)
    group_by_id: dict[int, Group] = {}
    for g in conn.scalars(select(Group)).all():
        group_by_id[int(g.id)] = g
        if _is_test_group(g.title, g.code):
            excluded_chats.add(int(g.id))

    roster_by_uid: dict[int, Roster] = {}
    roster_by_emp: dict[str, Roster] = {}
    for r in conn.scalars(select(Roster).where(Roster.active == 1)).all():
        if r.uid:
            roster_by_uid.setdefault(int(r.uid), r)
        if r.employee:
            roster_by_emp.setdefault(str(r.employee).strip(), r)

    seen_event_ids: set[int] = set()
    seen_pin_ids: set[int] = set()
    seen_visit_signatures: set[tuple[int, str, int, int]] = set()
    visits: list[dict] = []

    day_start = datetime.combine(target_day, datetime.min.time())
    day_end = day_start + timedelta(days=1)
    live_events = conn.scalars(
        select(Event).where(Event.at >= day_start, Event.at < day_end).order_by(Event.at, Event.mid)
    ).all()

    if live_events:
        events_by_chat: dict[int, list[Event]] = defaultdict(list)
        for e in live_events:
            events_by_chat[int(e.chat or 0)].append(e)

        for chat_id, chat_events in events_by_chat.items():
            grp = group_by_id.get(chat_id)
            if chat_id in excluded_chats or (grp and _is_test_group(grp.title, grp.code)):
                continue
            chat_text_events = [
                e for e in chat_events
                if e.kind in ("form", "photo") and _has_form_content((e.data or {}).get("text") or "")
            ]

            for item in link_visits(chat_events):
                ev = item["event"]
                pin = item["pin"]
                if not pin:
                    continue
                pin_data = pin.data if isinstance(pin.data, dict) else {}
                try:
                    lat = float(pin_data.get("lat"))
                    lon = float(pin_data.get("lon"))
                except (TypeError, ValueError):
                    continue
                if not (9.80 <= lat <= 14.75 and 102.30 <= lon <= 107.70):
                    continue
                seen_pin_ids.add(int(pin.id))
                for sub_ev in item.get("events", [ev]):
                    seen_event_ids.add(int(sub_ev.id))

                r_obj = roster_by_uid.get(int(ev.uid or pin.uid or 0))
                pjson = (ev.data or {}).get("person") or pin_data.get("person") or {}
                pos = str((r_obj.position if r_obj else pjson.get("position")) or "SO").strip().upper()
                if pos in ("HEAD OF SALES", "AREA SALES MANAGER"):
                    continue

                form_text = str(item.get("text") or "")
                if not _has_form_content(form_text):
                    near_unused = [
                        f for f in chat_text_events
                        if f.uid == (ev.uid or pin.uid) and int(f.id) not in seen_event_ids
                        and abs((f.at - pin.at).total_seconds()) <= 1800
                    ]
                    if near_unused:
                        best_f = min(near_unused, key=lambda f: abs((f.at - pin.at).total_seconds()))
                        seen_event_ids.add(int(best_f.id))
                        form_text = str((best_f.data or {}).get("text") or "")

                fields = _parse_form_fields(form_text)
                grp_dlr = grp.code.split("-", 1)[1].strip() if (grp and grp.code and "-" in grp.code) else ""
                dlr = normalized_dealer((r_obj.dealer if r_obj else "") or fields.get("dealer", "") or pjson.get("dealer", "") or grp_dlr)
                reg = str((r_obj.region if r_obj else "") or pjson.get("region", "") or "").strip().upper()
                if dlr in CANONICAL_DEALER_TO_REGION:
                    reg = CANONICAL_DEALER_TO_REGION[dlr]
                if not reg and grp and grp.code and "-" in grp.code:
                    reg = grp.code.split("-", 1)[0].strip().upper()
                if reg and dlr not in CANONICAL_DEALER_TO_REGION:
                    dlr = FIRST_DEALER_BY_REGION.get(reg, dlr)

                geo = pin_data.get("geo") if isinstance(pin_data.get("geo"), dict) else {}
                ngeo = normalize_checkin_geo(
                    lat=lat,
                    lon=lon,
                    province=geo.get("province", ""),
                    district=geo.get("district", ""),
                    commune=geo.get("commune", ""),
                    commune_code=geo.get("commune_code", ""),
                    dealer=dlr,
                )
                actor = str((r_obj.employee if r_obj else "") or pin.uid or ev.uid or "").strip()
                seen_visit_signatures.add((chat_id, actor, int(round(lat * 1000)), int(round(lon * 1000))))
                visits.append({
                    "actor": actor,
                    "region": reg,
                    "dealer": dlr,
                    "district": ngeo["district"] or str(geo.get("district") or "").strip(),
                    "commune": ngeo["commune_code"] or ngeo["commune"] or str(geo.get("commune_code") or geo.get("commune") or "").strip(),
                    "outlet_type": _norm_outlet_type(fields.get("outlet type")),
                    "emergency_outlet": _metric_qty(fields.get("emergency_outlet") or fields.get("emergency outlet")),
                    "attacking_stock": _metric_qty(fields.get("attacking_stock") or fields.get("attacking stock outlet") or fields.get("attacking stock")),
                    "tour_program_outlet": _metric_qty(fields.get("tour_program_outlet") or fields.get("tour program outlet") or fields.get("tour program")),
                    "key_wholesale": _metric_qty(fields.get("key_wholesale") or fields.get("key wholesale")),
                    "water": _metric_qty(fields.get("water")),
                    "c_cola": _metric_qty(fields.get("c_cola") or fields.get("c-cola") or fields.get("c cola")),
                    "ize_pet_300ml": _metric_qty(fields.get("ize_pet_300ml") or fields.get("ize pet 300ml")),
                    "ize_pet_1500ml": _metric_qty(fields.get("ize_pet_1500ml") or fields.get("ize pet 1500ml")),
                })

            # Also include any remaining 24h location check-in pins (>5 min from form or standalone)
            for pin in chat_events:
                if pin.kind != "pin" or int(pin.id) in seen_pin_ids:
                    continue
                pin_data = pin.data if isinstance(pin.data, dict) else {}
                try:
                    lat = float(pin_data.get("lat"))
                    lon = float(pin_data.get("lon"))
                except (TypeError, ValueError):
                    continue
                if not (9.80 <= lat <= 14.75 and 102.30 <= lon <= 107.70):
                    continue
                seen_pin_ids.add(int(pin.id))
                r_obj = roster_by_uid.get(int(pin.uid or 0))
                pjson = pin_data.get("person") if isinstance(pin_data.get("person"), dict) else {}
                pos = str((r_obj.position if r_obj else pjson.get("position")) or "SO").strip().upper()
                if pos in ("HEAD OF SALES", "AREA SALES MANAGER"):
                    continue

                near_forms = [
                    f for f in chat_text_events
                    if f.uid == pin.uid and int(f.id) not in seen_event_ids
                    and abs((f.at - pin.at).total_seconds()) <= 1800
                ]
                if not near_forms:
                    near_forms = [
                        f for f in chat_text_events
                        if f.uid == pin.uid and abs((f.at - pin.at).total_seconds()) <= 900
                    ]
                fields: dict[str, str] = {}
                if near_forms:
                    best_f = min(near_forms, key=lambda f: abs((f.at - pin.at).total_seconds()))
                    seen_event_ids.add(int(best_f.id))
                    fields = _parse_form_fields((best_f.data or {}).get("text") or "")

                grp_dlr = grp.code.split("-", 1)[1].strip() if (grp and grp.code and "-" in grp.code) else ""
                dlr = normalized_dealer((r_obj.dealer if r_obj else "") or fields.get("dealer", "") or pjson.get("dealer", "") or grp_dlr)
                reg = str((r_obj.region if r_obj else "") or pjson.get("region", "") or "").strip().upper()
                if dlr in CANONICAL_DEALER_TO_REGION:
                    reg = CANONICAL_DEALER_TO_REGION[dlr]
                if not reg and grp and grp.code and "-" in grp.code:
                    reg = grp.code.split("-", 1)[0].strip().upper()
                if reg and dlr not in CANONICAL_DEALER_TO_REGION:
                    dlr = FIRST_DEALER_BY_REGION.get(reg, dlr)

                geo = pin_data.get("geo") if isinstance(pin_data.get("geo"), dict) else {}
                ngeo = normalize_checkin_geo(
                    lat=lat,
                    lon=lon,
                    province=geo.get("province", ""),
                    district=geo.get("district", ""),
                    commune=geo.get("commune", ""),
                    commune_code=geo.get("commune_code", ""),
                    dealer=dlr,
                )
                actor = str((r_obj.employee if r_obj else "") or pin.uid or "").strip()
                seen_visit_signatures.add((chat_id, actor, int(round(lat * 1000)), int(round(lon * 1000))))
                visits.append({
                    "actor": actor,
                    "region": reg,
                    "dealer": dlr,
                    "district": ngeo["district"] or str(geo.get("district") or "").strip(),
                    "commune": ngeo["commune_code"] or ngeo["commune"] or str(geo.get("commune_code") or geo.get("commune") or "").strip(),
                    "outlet_type": _norm_outlet_type(fields.get("outlet type")),
                    "emergency_outlet": _metric_qty(fields.get("emergency_outlet") or fields.get("emergency outlet")),
                    "attacking_stock": _metric_qty(fields.get("attacking_stock") or fields.get("attacking stock outlet") or fields.get("attacking stock")),
                    "tour_program_outlet": _metric_qty(fields.get("tour_program_outlet") or fields.get("tour program outlet") or fields.get("tour program")),
                    "key_wholesale": _metric_qty(fields.get("key_wholesale") or fields.get("key wholesale")),
                    "water": _metric_qty(fields.get("water")),
                    "c_cola": _metric_qty(fields.get("c_cola") or fields.get("c-cola") or fields.get("c cola")),
                    "ize_pet_300ml": _metric_qty(fields.get("ize_pet_300ml") or fields.get("ize pet 300ml")),
                    "ize_pet_1500ml": _metric_qty(fields.get("ize_pet_1500ml") or fields.get("ize pet 1500ml")),
                })

    # Include any valid GPS-pinned SilverVisit rows not already present in live_events (e.g. historical days or unit tests)
    silver_rows = conn.scalars(
        select(SilverVisit).where(SilverVisit.report_date == target_day)
    ).all()
    for v in silver_rows:
        chat_id = int(v.chat_id or 0)
        if chat_id in excluded_chats or _is_test_group(v.group_name):
            continue
        pos = str(v.position or "SO").strip().upper()
        if pos not in ("SO", "SS"):
            continue
        try:
            v_lat = float(v.latitude)
            v_lon = float(v.longitude)
        except (TypeError, ValueError):
            # Never count unpinned Morning Talk or unpinned photo rows as outlet visits
            continue
        if not (9.80 <= v_lat <= 14.75 and 102.30 <= v_lon <= 107.70):
            continue
        if v.source_event_id and (int(v.source_event_id) in seen_event_ids or int(v.source_event_id) in seen_pin_ids):
            continue
        r_obj = roster_by_emp.get(str(v.employee_id or "").strip()) or roster_by_uid.get(int(v.telegram_id or 0))
        actor = str((r_obj.employee if r_obj else "") or v.employee_id or v.telegram_id or "").strip()
        sig = (chat_id, actor, int(round(v_lat * 1000)), int(round(v_lon * 1000)))
        if sig in seen_visit_signatures:
            continue
        seen_visit_signatures.add(sig)
        if v.source_event_id:
            seen_event_ids.add(int(v.source_event_id))

        raw_fields = _parse_form_fields(getattr(v, "raw_text", "") or "")
        reg = str((r_obj.region if r_obj else "") or v.region or "").strip().upper()
        dlr = normalized_dealer((r_obj.dealer if r_obj else "") or v.dealer or raw_fields.get("dealer", ""))
        if dlr in CANONICAL_DEALER_TO_REGION:
            reg = CANONICAL_DEALER_TO_REGION[dlr]
        if reg and dlr not in CANONICAL_DEALER_TO_REGION:
            dlr = FIRST_DEALER_BY_REGION.get(reg, dlr)

        ngeo = normalize_checkin_geo(
            lat=v_lat,
            lon=v_lon,
            province=getattr(v, "actual_province", ""),
            district=getattr(v, "actual_district", ""),
            commune=getattr(v, "actual_commune", ""),
            commune_code=getattr(v, "actual_commune_code", ""),
            dealer=dlr,
        )
        visits.append({
            "actor": actor,
            "region": reg,
            "dealer": dlr,
            "district": ngeo["district"] or str(v.actual_district or "").strip(),
            "commune": ngeo["commune_code"] or ngeo["commune"] or str(getattr(v, "actual_commune_code", None) or v.actual_commune or "").strip(),
            "outlet_type": _norm_outlet_type(v.outlet_type or raw_fields.get("outlet type")),
            "emergency_outlet": max(_metric_qty(v.emergency_outlet), _metric_qty(raw_fields.get("emergency_outlet"))),
            "attacking_stock": max(_metric_qty(v.attacking_stock), _metric_qty(raw_fields.get("attacking_stock"))),
            "tour_program_outlet": max(_metric_qty(v.tour_program_outlet), _metric_qty(raw_fields.get("tour_program_outlet"))),
            "key_wholesale": max(_metric_qty(v.key_wholesale), _metric_qty(raw_fields.get("key_wholesale"))),
            "water": max(_metric_qty(v.water), _metric_qty(raw_fields.get("water"))),
            "c_cola": max(_metric_qty(v.c_cola), _metric_qty(raw_fields.get("c_cola"))),
            "ize_pet_300ml": max(_metric_qty(v.ize_pet_300ml), _metric_qty(raw_fields.get("ize_pet_300ml"))),
            "ize_pet_1500ml": max(_metric_qty(v.ize_pet_1500ml), _metric_qty(raw_fields.get("ize_pet_1500ml"))),
        })
    return visits


def _safe_write(sheet, coord_or_row, col_or_val, val=None):
    if val is None and isinstance(coord_or_row, str):
        cell = sheet[coord_or_row]
        if not isinstance(cell, MergedCell):
            cell.value = col_or_val
    else:
        cell = sheet.cell(coord_or_row, col_or_val)
        if not isinstance(cell, MergedCell):
            cell.value = val


def _setup_headers(sheet, row1_label: str, is_dealer: bool, day: date) -> None:
    from openpyxl.utils import get_column_letter

    # Unmerge any stale merges so header & data cells are safely writable
    for rng in list(sheet.merged_cells.ranges):
        sheet.unmerge_cells(str(rng))

    # Clear header block B2:AR9 cleanly
    for r in range(2, 10):
        for c in range(2, 46):
            cell = sheet.cell(r, c)
            cell.value = None
            cell.fill = PatternFill(fill_type=None)
            cell.border = THIN_BORDER if r >= 5 else Border()

    _safe_write(sheet, "B2", "Region:R1 to R8")
    _safe_write(sheet, "B3", f"Date:{day:%d.%m.%Y}")
    _safe_write(sheet, "B4", "#Dealer:65")
    for coord in ("B2", "B3", "B4"):
        sheet[coord].font = Font(name="Calibri", size=11, bold=True, color="000000")

    _safe_write(sheet, "B5", "Daily Sales Report by Dealer" if is_dealer else "Daily Sales Report")
    _safe_write(sheet, "AS5", "REMARK")
    _safe_write(sheet, "B6", row1_label)
    if is_dealer:
        _safe_write(sheet, "C6", "DEALER")
    _safe_write(sheet, "D6", "Sales Team")
    _safe_write(sheet, "I6", "Location")
    _safe_write(sheet, "I7", "Actual Visit Location")
    _safe_write(sheet, "K7", "# Outlets Visit\nBased on Report")
    _safe_write(sheet, "L7", "Average #\nof Outlets Visit")
    _safe_write(sheet, "M6", "Execution")
    _safe_write(sheet, "M7", "Purchase outlet By SKU")

    # Apply exact merges matching the approved Daily Sales Report layout
    sheet.merge_cells("B5:AR5")
    sheet.merge_cells("AS5:AS9")
    if is_dealer:
        sheet.merge_cells("B6:B9")
        sheet.merge_cells("C6:C9")
    else:
        sheet.merge_cells("B6:C9")
    sheet.merge_cells("D6:H7")
    sheet.merge_cells("I6:L6")
    sheet.merge_cells("I7:J7")
    sheet.merge_cells("K7:K9")
    sheet.merge_cells("L7:L9")
    sheet.merge_cells("M6:AR6")
    sheet.merge_cells("M7:AR7")
    for col_let in ("D", "E", "F", "G", "H", "I", "J"):
        sheet.merge_cells(f"{col_let}8:{col_let}9")
    for _key, _label, start_col in REPORT_METRICS:
        sheet.merge_cells(start_row=8, start_column=start_col, end_row=8, end_column=start_col + 3)

    center = Alignment(horizontal="center", vertical="center", wrap_text=True)

    # Row 5: Title blue banner + Peach REMARK
    for col in range(2, 45):
        c = sheet.cell(5, col)
        c.fill = PatternFill("solid", fgColor="D9E2F3")
        c.border = THIN_BORDER
    sheet["B5"].font = Font(name="Calibri", size=18, bold=True, italic=True, color="FF0000")
    sheet["B5"].alignment = center

    for r in range(5, 10):
        c = sheet.cell(r, 45)
        c.fill = PatternFill("solid", fgColor="FCE4D6")
        c.border = THIN_BORDER
    sheet["AS5"].font = Font(name="Calibri", size=10, bold=True, color="000000")
    sheet["AS5"].alignment = center

    # Gray section headers: I6:L6, M6:AR6, M7:AR7
    for r, c1, c2 in [(6, 9, 12), (6, 13, 44), (7, 13, 44)]:
        for c in range(c1, c2 + 1):
            sheet.cell(r, c).fill = PatternFill("solid", fgColor="E7E6E6")

    for coord, sz, italic in [
        ("B6", 13, False), ("C6", 13, False), ("D6", 13, False),
        ("I6", 13, False), ("I7", 11, False), ("K7", 10, False), ("L7", 10, False),
        ("M6", 16, True), ("M7", 14, True),
    ]:
        cell = sheet[coord]
        cell.font = Font(name="Calibri", size=sz, bold=True, italic=italic, color="000000")
        cell.alignment = center

    for col, title in [(4, "Total All SO"), (5, "SO"), (6, "SS"), (7, "AL"), (8, "Active"), (9, "District"), (10, "Commune")]:
        c = sheet.cell(8, col)
        c.value = title
        c.font = Font(name="Calibri", size=11 if col == 4 else 12, bold=True, color="FF0000" if col == 7 else ("00B050" if col == 8 else "000000"))
        c.alignment = center
        c.fill = PatternFill("solid", fgColor="FFFFFF")

    for idx, (_key, label, start_col) in enumerate(REPORT_METRICS):
        color = "00B0F0" if idx < 4 else "FF0000"
        h_cell = sheet.cell(8, start_col)
        h_cell.value = label
        h_cell.fill = PatternFill("solid", fgColor="FFFFFF")
        h_cell.font = Font(name="Calibri", size=11, bold=True, color=color)
        h_cell.alignment = center
        for i, ot in enumerate(OUTLET_TYPES):
            sub = sheet.cell(9, start_col + i)
            sub.value = ot
            sub.fill = PatternFill("solid", fgColor="FFFFFF")
            sub.font = Font(name="Calibri", size=10, bold=True, color="000000")
            sub.alignment = center

    # Row heights & column widths so nothing clips in Excel or Dashboard preview
    sheet.row_dimensions[5].height = 30
    sheet.row_dimensions[6].height = 24
    sheet.row_dimensions[7].height = 34
    sheet.row_dimensions[8].height = 22
    sheet.row_dimensions[9].height = 20
    widths = {2: 14, 3: 11, 4: 13, 5: 9, 6: 9, 7: 9, 8: 10, 9: 11, 10: 11, 11: 15, 12: 15, 45: 18}
    for col in range(13, 45):
        widths[col] = 7.5
    for col_idx, w in widths.items():
        sheet.column_dimensions[get_column_letter(col_idx)].width = w


def _collect_range_visits(conn: Session, start_day: date, end_day: date) -> list[dict]:
    visits: list[dict] = []
    cur = start_day
    while cur <= end_day:
        visits.extend(_collect_day_visits(conn, cur))
        cur += timedelta(days=1)
    return visits


def _is_ready_gp_template(wb) -> bool:
    """Return True when the loaded workbook already has the full 2-sheet GP template design."""
    if "Report GP" not in wb.sheetnames or "Report with Dealer" not in wb.sheetnames:
        return False
    report = wb["Report GP"]
    dealer_ws = wb["Report with Dealer"]
    for sheet in (report, dealer_ws):
        if str(sheet.cell(8, 4).value or "").strip().lower() != "total all so":
            return False
        for col in (13, 17, 21, 25, 29, 33, 37, 41):
            if [str(sheet.cell(9, col + i).value or "").strip() for i in range(4)] != list(OUTLET_TYPES):
                return False
    dealers = [dealer_ws.cell(r, 3).value for r in range(10, 75)]
    if len(set(dealers)) != 65 or not all(dealers):
        return False
    return True


def _write_gp_workbook_for_day(conn: Session, target_day: date, template_path: Path, output_path: Path, end_day: date | None = None) -> None:
    win_end = end_day or target_day
    visits = _collect_day_visits(conn, target_day) if win_end == target_day else _collect_range_visits(conn, target_day, win_end)

    roster_rows = conn.scalars(select(Roster).where(Roster.active == 1)).all()
    day_start = datetime.combine(target_day, datetime.min.time())
    day_end = datetime.combine(win_end + timedelta(days=1), datetime.min.time())
    leave_rows = conn.scalars(
        select(Leave).where(Leave.start < day_end, Leave.end > day_start)
    ).all()
    al_emps = {str(lv.employee or "").strip() for lv in leave_rows if lv.employee}
    al_uids = {int(lv.uid) for lv in leave_rows if lv.uid}

    reg_so: dict[str, int] = defaultdict(int)
    reg_ss: dict[str, int] = defaultdict(int)
    reg_al: dict[str, int] = defaultdict(int)
    dlr_so: dict[str, int] = defaultdict(int)
    dlr_ss: dict[str, int] = defaultdict(int)
    dlr_al: dict[str, int] = defaultdict(int)

    for r in roster_rows:
        pos = str(r.position or "SO").strip().upper()
        if pos not in ("SO", "SS"):
            continue
        reg = str(r.region or "").strip().upper()
        dlr = normalized_dealer(r.dealer)
        if dlr in CANONICAL_DEALER_TO_REGION:
            reg = CANONICAL_DEALER_TO_REGION[dlr]
        on_al = (str(r.employee or "").strip() in al_emps) or (r.uid and int(r.uid) in al_uids)
        if pos == "SO":
            reg_so[reg] += 1
            if dlr:
                dlr_so[dlr] += 1
        else:
            reg_ss[reg] += 1
            if dlr:
                dlr_ss[dlr] += 1
        if on_al:
            reg_al[reg] += 1
            if dlr:
                dlr_al[dlr] += 1

    # Aggregate visits by dealer first, then roll up each Region (R1..R8) directly
    # from its canonical dealers so both sheets ('Report GP' and 'Report with Dealer')
    # reconcile 100% with each other and with the live Report GP dashboard.
    dlr_visits: dict[str, int] = defaultdict(int)
    dlr_actors: dict[str, set[str]] = defaultdict(set)
    dlr_districts: dict[str, set[str]] = defaultdict(set)
    dlr_communes: dict[str, set[str]] = defaultdict(set)
    dlr_metrics: dict[tuple[str, str, str], float] = defaultdict(float)

    for v in visits:
        dlr = v["dealer"]
        ot = v["outlet_type"]
        actor = str(v.get("actor") or "").strip()
        if dlr:
            dlr_visits[dlr] += 1
            if actor:
                dlr_actors[dlr].add(actor)
            if v["district"]:
                dlr_districts[dlr].add(v["district"])
            if v["commune"]:
                dlr_communes[dlr].add(v["commune"])
            for mkey, _, _ in REPORT_METRICS:
                dlr_metrics[(dlr, mkey, ot)] += float(v[mkey])

    from app.performance_analytics import is_auto_al_active
    auto_al = is_auto_al_active(win_end)
    dlr_active: dict[str, int] = {}
    dlr_total_all_so: dict[str, int] = {}
    for dlr in CANONICAL_DEALER_TO_REGION:
        outlets = dlr_visits[dlr]
        dlr_total_all_so[dlr] = dlr_so[dlr] + dlr_ss[dlr]
        dlr_active[dlr] = len(dlr_actors[dlr]) or (1 if outlets > 0 else 0)
        # Business rule: at/after 16:00 PM ICT (or past dates), SO/SS not Active = AL
        if auto_al:
            dlr_al[dlr] = max(0, dlr_total_all_so[dlr] - dlr_active[dlr])

    reg_total_all_so: dict[str, int] = defaultdict(int)
    reg_so_rollup: dict[str, int] = defaultdict(int)
    reg_ss_rollup: dict[str, int] = defaultdict(int)
    reg_al_rollup: dict[str, int] = defaultdict(int)
    reg_active: dict[str, int] = defaultdict(int)
    reg_district_cnt: dict[str, int] = defaultdict(int)
    reg_commune_cnt: dict[str, int] = defaultdict(int)
    reg_visits: dict[str, int] = defaultdict(int)
    reg_metrics: dict[tuple[str, str, str], float] = defaultdict(float)

    for dlr, reg in CANONICAL_DEALER_TO_REGION.items():
        reg_so_rollup[reg] += dlr_so[dlr]
        reg_ss_rollup[reg] += dlr_ss[dlr]
        reg_al_rollup[reg] += dlr_al[dlr]
        reg_active[reg] += dlr_active[dlr]
        reg_district_cnt[reg] += len(dlr_districts[dlr])
        reg_commune_cnt[reg] += len(dlr_communes[dlr])
        reg_visits[reg] += dlr_visits[dlr]
        for mkey, _, _ in REPORT_METRICS:
            for ot in OUTLET_TYPES:
                reg_metrics[(reg, mkey, ot)] += dlr_metrics[(dlr, mkey, ot)]
    for reg in set(CANONICAL_DEALER_TO_REGION.values()):
        reg_total_all_so[reg] = reg_so_rollup[reg] + reg_ss_rollup[reg]
        if auto_al:
            reg_al_rollup[reg] = max(0, reg_total_all_so[reg] - reg_active[reg])

    tot_districts = sum(reg_district_cnt.values())
    tot_communes = sum(reg_commune_cnt.values())

    date_label = f"Date:{target_day:%d.%m.%Y}" if win_end == target_day else f"Date:{target_day:%d.%m.%Y} - {win_end:%d.%m.%Y}"
    bundled_tpl = Path(__file__).resolve().parent / "templates" / "Simple-Report GP.xlsx"

    wb = None
    if template_path and Path(template_path).exists():
        try:
            candidate_wb = load_workbook(template_path)
            if _is_ready_gp_template(candidate_wb):
                wb = candidate_wb
            else:
                candidate_wb.close()
        except Exception:
            wb = None
    if wb is None and bundled_tpl.exists():
        try:
            candidate_wb = load_workbook(bundled_tpl)
            if _is_ready_gp_template(candidate_wb):
                wb = candidate_wb
            else:
                candidate_wb.close()
        except Exception:
            wb = None

    if wb is not None and _is_ready_gp_template(wb):
        # Preserve 100% of the uploaded/bundled template's exact design, styles, merges, widths & heights.
        for title in list(wb.sheetnames):
            if title not in ("Report GP", "Report with Dealer"):
                del wb[title]
        report = wb["Report GP"]
        dealer_ws = wb["Report with Dealer"]
        _safe_write(report, "B3", date_label)
        _safe_write(dealer_ws, "B3", date_label)

        # Populate Report GP (R1..R8 in rows 10..17, Grand Total in row 18)
        for idx in range(8):
            row_num = 10 + idx
            reg = str(report.cell(row_num, 2).value or f"R{idx + 1}").strip().upper()
            _safe_write(report, row_num, 4, f"=E{row_num}+F{row_num}")
            _safe_write(report, row_num, 5, reg_so_rollup[reg])
            _safe_write(report, row_num, 6, reg_ss_rollup[reg])
            _safe_write(report, row_num, 7, f"=MAX(0,D{row_num}-H{row_num})")
            _safe_write(report, row_num, 8, reg_active[reg])
            _safe_write(report, row_num, 9, reg_district_cnt[reg])
            _safe_write(report, row_num, 10, reg_commune_cnt[reg])
            _safe_write(report, row_num, 11, reg_visits[reg])
            _safe_write(report, row_num, 12, f"=IFERROR(K{row_num}/H{row_num},0)")
            report.cell(row_num, 12).number_format = "0"
            for mkey, _, start_col in REPORT_METRICS:
                for i, ot in enumerate(OUTLET_TYPES):
                    val = reg_metrics[(reg, mkey, ot)]
                    _safe_write(report, row_num, start_col + i, int(val) if val == int(val) else round(val, 2))
        _safe_write(report, 18, 4, "=SUM(D10:D17)")
        _safe_write(report, 18, 5, "=SUM(E10:E17)")
        _safe_write(report, 18, 6, "=SUM(F10:F17)")
        _safe_write(report, 18, 7, "=SUM(G10:G17)")
        _safe_write(report, 18, 8, "=SUM(H10:H17)")
        _safe_write(report, 18, 9, tot_districts)
        _safe_write(report, 18, 10, tot_communes)
        _safe_write(report, 18, 11, "=SUM(K10:K17)")
        _safe_write(report, 18, 12, "=SUM(L10:L17)")
        report.cell(18, 12).number_format = "0"

        # Populate Report with Dealer (65 dealers in rows 10..74, Grand Total in row 75)
        for row_num in range(10, 75):
            dlr = normalized_dealer(dealer_ws.cell(row_num, 3).value)
            if dlr in CANONICAL_DEALER_TO_REGION:
                _safe_write(dealer_ws, row_num, 2, CANONICAL_DEALER_TO_REGION[dlr])
            _safe_write(dealer_ws, row_num, 4, f"=E{row_num}+F{row_num}")
            _safe_write(dealer_ws, row_num, 5, dlr_so[dlr])
            _safe_write(dealer_ws, row_num, 6, dlr_ss[dlr])
            _safe_write(dealer_ws, row_num, 7, f"=MAX(0,D{row_num}-H{row_num})")
            _safe_write(dealer_ws, row_num, 8, dlr_active.get(dlr, 0))
            _safe_write(dealer_ws, row_num, 9, len(dlr_districts[dlr]))
            _safe_write(dealer_ws, row_num, 10, len(dlr_communes[dlr]))
            _safe_write(dealer_ws, row_num, 11, dlr_visits[dlr])
            _safe_write(dealer_ws, row_num, 12, f"=IFERROR(K{row_num}/H{row_num},0)")
            dealer_ws.cell(row_num, 12).number_format = "0"
            for mkey, _, start_col in REPORT_METRICS:
                for i, ot in enumerate(OUTLET_TYPES):
                    val = dlr_metrics[(dlr, mkey, ot)]
                    _safe_write(dealer_ws, row_num, start_col + i, int(val) if val == int(val) else round(val, 2))
        _safe_write(dealer_ws, 75, 4, "=SUM(D10:D74)")
        _safe_write(dealer_ws, 75, 5, "=SUM(E10:E74)")
        _safe_write(dealer_ws, 75, 6, "=SUM(F10:F74)")
        _safe_write(dealer_ws, 75, 7, "=SUM(G10:G74)")
        _safe_write(dealer_ws, 75, 8, "=SUM(H10:H74)")
        _safe_write(dealer_ws, 75, 9, tot_districts)
        _safe_write(dealer_ws, 75, 10, tot_communes)
        _safe_write(dealer_ws, 75, 11, "=SUM(K10:K74)")
        _safe_write(dealer_ws, 75, 12, "=SUM(L10:L74)")
        dealer_ws.cell(75, 12).number_format = "0"

        output_path.parent.mkdir(parents=True, exist_ok=True)
        wb.save(output_path)
        wb.close()
        return

    wb = Workbook()
    wb.active.title = "Report GP"

    report = wb["Report GP"]
    _setup_headers(report, "REGION", False, target_day)

    center_align = Alignment(horizontal="center", vertical="center")
    # Clear & write R1..R8 (rows 10..17)
    for idx in range(8):
        row_num = 10 + idx
        reg = f"R{idx + 1}"
        report.cell(row_num, 2, reg)
        report.merge_cells(start_row=row_num, start_column=2, end_row=row_num, end_column=3)
        report.cell(row_num, 4, f"=E{row_num}+F{row_num}")
        report.cell(row_num, 5, reg_so_rollup[reg])
        report.cell(row_num, 6, reg_ss_rollup[reg])
        report.cell(row_num, 7, f"=MAX(0,D{row_num}-H{row_num})")
        report.cell(row_num, 8, reg_active[reg])
        report.cell(row_num, 9, reg_district_cnt[reg])
        report.cell(row_num, 10, reg_commune_cnt[reg])
        report.cell(row_num, 11, reg_visits[reg])
        report.cell(row_num, 12, f"=IFERROR(K{row_num}/H{row_num},0)")
        for mkey, _, start_col in REPORT_METRICS:
            for i, ot in enumerate(OUTLET_TYPES):
                val = reg_metrics[(reg, mkey, ot)]
                report.cell(row_num, start_col + i, int(val) if val == int(val) else round(val, 2))
        for col in range(2, 46):
            cell = report.cell(row_num, col)
            cell.border = THIN_BORDER
            cell.fill = PatternFill("solid", fgColor="FFFFFF")
            cell.font = Font(name="Calibri", size=10, bold=(col in (2, 4)), color="FF0000" if col == 7 else "000000")
            cell.alignment = center_align
            if col == 12:
                cell.number_format = "0"

    # Grand total row 18
    report.cell(18, 2, "Grand Total")
    report.merge_cells("B18:C18")
    for col in (4, 5, 6, 7, 8):
        col_let = report.cell(10, col).column_letter
        report.cell(18, col, f"=SUM({col_let}10:{col_let}17)")
    report.cell(18, 9, tot_districts)
    report.cell(18, 10, tot_communes)
    report.cell(18, 11, "=SUM(K10:K17)")
    report.cell(18, 12, "=SUM(L10:L17)")
    for col in range(13, 45):
        col_let = report.cell(10, col).column_letter
        report.cell(18, col, f"=SUM({col_let}10:{col_let}17)")
    for col in range(2, 46):
        cell = report.cell(18, col)
        cell.border = THIN_BORDER
        cell.fill = PatternFill("solid", fgColor="70AD47" if col == 8 else "FFE699")
        cell.font = Font(name="Calibri", size=10, bold=True, color="FF0000" if col == 7 else "000000")
        cell.alignment = center_align
        if col == 12:
            cell.number_format = "0"

    # Create 'Report with Dealer' sheet (65 dealers rows 10..74, total row 75)
    dealer_ws = wb.copy_worksheet(report)
    dealer_ws.title = "Report with Dealer"
    _setup_headers(dealer_ws, "REGION", True, target_day)

    ordered_dealers = sorted(CANONICAL_DEALER_TO_REGION.items(), key=lambda item: (item[1], item[0]))
    for idx, (dlr, reg) in enumerate(ordered_dealers):
        row_num = 10 + idx
        dealer_ws.cell(row_num, 2, reg)
        dealer_ws.cell(row_num, 3, dlr)
        dealer_ws.cell(row_num, 4, f"=E{row_num}+F{row_num}")
        dealer_ws.cell(row_num, 5, dlr_so[dlr])
        dealer_ws.cell(row_num, 6, dlr_ss[dlr])
        dealer_ws.cell(row_num, 7, f"=MAX(0,D{row_num}-H{row_num})")
        dealer_ws.cell(row_num, 8, dlr_active.get(dlr, 0))
        dealer_ws.cell(row_num, 9, len(dlr_districts[dlr]))
        dealer_ws.cell(row_num, 10, len(dlr_communes[dlr]))
        dealer_ws.cell(row_num, 11, dlr_visits[dlr])
        dealer_ws.cell(row_num, 12, f"=IFERROR(K{row_num}/H{row_num},0)")
        for mkey, _, start_col in REPORT_METRICS:
            for i, ot in enumerate(OUTLET_TYPES):
                val = dlr_metrics[(dlr, mkey, ot)]
                dealer_ws.cell(row_num, start_col + i, int(val) if val == int(val) else round(val, 2))
        for col in range(2, 46):
            cell = dealer_ws.cell(row_num, col)
            cell.border = THIN_BORDER
            cell.fill = PatternFill("solid", fgColor="FFFFFF")
            cell.font = Font(name="Calibri", size=10, bold=(col in (2, 3, 4)), color="FF0000" if col == 7 else "000000")
            cell.alignment = center_align
            if col == 12:
                cell.number_format = "0"

    total_row = 75
    dealer_ws.cell(total_row, 2, "Grand Total")
    dealer_ws.merge_cells(f"B{total_row}:C{total_row}")
    for col in (4, 5, 6, 7, 8):
        col_let = dealer_ws.cell(10, col).column_letter
        dealer_ws.cell(total_row, col, f"=SUM({col_let}10:{col_let}74)")
    dealer_ws.cell(total_row, 9, tot_districts)
    dealer_ws.cell(total_row, 10, tot_communes)
    dealer_ws.cell(total_row, 11, "=SUM(K10:K74)")
    dealer_ws.cell(total_row, 12, "=SUM(L10:L74)")
    for col in range(13, 45):
        col_let = dealer_ws.cell(10, col).column_letter
        dealer_ws.cell(total_row, col, f"=SUM({col_let}10:{col_let}74)")
    for col in range(2, 46):
        cell = dealer_ws.cell(total_row, col)
        cell.border = THIN_BORDER
        cell.fill = PatternFill("solid", fgColor="70AD47" if col == 8 else "FFE699")
        cell.font = Font(name="Calibri", size=10, bold=True, color="FF0000" if col == 7 else "000000")
        cell.alignment = center_align
        if col == 12:
            cell.number_format = "0"

    output_path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(output_path)
    wb.close()


def export_live_gp_reports(start_date: str, end_date: str, template_path: Path, output_dir: Path) -> list[Path]:
    """Generate daily Report GP workbooks from live PostgreSQL data without Telegram scraping."""
    start = date.fromisoformat(start_date)
    end = date.fromisoformat(end_date)
    if end < start:
        raise ValueError("GP end date must be on or after start date.")
    days = (end - start).days + 1
    if days > 31:
        raise ValueError("Choose a date range of 31 days or fewer.")
    output_dir.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []
    with Session(db.engine) as conn:
        for offset in range(days):
            day = start + timedelta(days=offset)
            out_path = output_dir / f"report_gp_{day.isoformat()}.xlsx"
            _write_gp_workbook_for_day(conn, day, template_path, out_path)
            paths.append(out_path)
    return paths


def _write_gp_workbook_from_structured(payload: dict, template_path: Path, output_path: Path) -> Path:
    """Write the 2-sheet Report GP workbook directly from cached structured totals (~0.2s, <2 MB RAM)."""
    target_day = date.fromisoformat(payload["start"])
    win_end = date.fromisoformat(payload["end"])
    date_label = (
        f"Date:{target_day:%d.%m.%Y}"
        if win_end == target_day
        else f"Date:{target_day:%d.%m.%Y} - {win_end:%d.%m.%Y}"
    )
    reg_map = {str(r["region"]).upper(): r for r in payload.get("regions") or []}
    dlr_map = {normalized_dealer(d["dealer"]): d for d in payload.get("dealers") or []}
    tot_districts = int((payload.get("region_total") or {}).get("district") or 0)
    tot_communes = int((payload.get("region_total") or {}).get("commune") or 0)

    bundled_tpl = Path(__file__).resolve().parent / "templates" / "Simple-Report GP.xlsx"
    wb = None
    for cand in (template_path, bundled_tpl):
        if cand and Path(cand).exists():
            try:
                candidate_wb = load_workbook(cand)
                if _is_ready_gp_template(candidate_wb):
                    wb = candidate_wb
                    break
                candidate_wb.close()
            except Exception:
                wb = None

    if wb is None:
        # Fallback to full builder if template is unavailable
        with Session(db.engine) as conn:
            _write_gp_workbook_for_day(conn, target_day, template_path, output_path, end_day=win_end)
        return output_path

    for title in list(wb.sheetnames):
        if title not in ("Report GP", "Report with Dealer"):
            del wb[title]
    report = wb["Report GP"]
    dealer_ws = wb["Report with Dealer"]
    _safe_write(report, "B3", date_label)
    _safe_write(dealer_ws, "B3", date_label)

    empty_row = {"total_all_so": 0, "so": 0, "ss": 0, "al": 0, "active": 0, "district": 0, "commune": 0, "outlets": 0, "metrics": {}}
    for idx in range(8):
        row_num = 10 + idx
        reg = str(report.cell(row_num, 2).value or f"R{idx + 1}").strip().upper()
        r = reg_map.get(reg, empty_row)
        _safe_write(report, row_num, 4, f"=E{row_num}+F{row_num}")
        _safe_write(report, row_num, 5, int(r["so"]))
        _safe_write(report, row_num, 6, int(r["ss"]))
        _safe_write(report, row_num, 7, f"=MAX(0,D{row_num}-H{row_num})")
        _safe_write(report, row_num, 8, int(r["active"]))
        _safe_write(report, row_num, 9, int(r["district"]))
        _safe_write(report, row_num, 10, int(r["commune"]))
        _safe_write(report, row_num, 11, int(r["outlets"]))
        _safe_write(report, row_num, 12, f"=IFERROR(K{row_num}/H{row_num},0)")
        report.cell(row_num, 12).number_format = "0"
        m = r.get("metrics") or {}
        for mkey, _, start_col in REPORT_METRICS:
            for i, ot in enumerate(OUTLET_TYPES):
                _safe_write(report, row_num, start_col + i, int(m.get(f"{mkey}:{ot}") or 0))
    _safe_write(report, 18, 4, "=SUM(D10:D17)")
    _safe_write(report, 18, 5, "=SUM(E10:E17)")
    _safe_write(report, 18, 6, "=SUM(F10:F17)")
    _safe_write(report, 18, 7, "=SUM(G10:G17)")
    _safe_write(report, 18, 8, "=SUM(H10:H17)")
    _safe_write(report, 18, 9, tot_districts)
    _safe_write(report, 18, 10, tot_communes)
    _safe_write(report, 18, 11, "=SUM(K10:K17)")
    _safe_write(report, 18, 12, "=SUM(L10:L17)")
    report.cell(18, 12).number_format = "0"

    for row_num in range(10, 75):
        dlr = normalized_dealer(dealer_ws.cell(row_num, 3).value)
        if dlr in CANONICAL_DEALER_TO_REGION:
            _safe_write(dealer_ws, row_num, 2, CANONICAL_DEALER_TO_REGION[dlr])
        d = dlr_map.get(dlr, empty_row)
        _safe_write(dealer_ws, row_num, 4, f"=E{row_num}+F{row_num}")
        _safe_write(dealer_ws, row_num, 5, int(d["so"]))
        _safe_write(dealer_ws, row_num, 6, int(d["ss"]))
        _safe_write(dealer_ws, row_num, 7, f"=MAX(0,D{row_num}-H{row_num})")
        _safe_write(dealer_ws, row_num, 8, int(d["active"]))
        _safe_write(dealer_ws, row_num, 9, int(d["district"]))
        _safe_write(dealer_ws, row_num, 10, int(d["commune"]))
        _safe_write(dealer_ws, row_num, 11, int(d["outlets"]))
        _safe_write(dealer_ws, row_num, 12, f"=IFERROR(K{row_num}/H{row_num},0)")
        dealer_ws.cell(row_num, 12).number_format = "0"
        m = d.get("metrics") or {}
        for mkey, _, start_col in REPORT_METRICS:
            for i, ot in enumerate(OUTLET_TYPES):
                _safe_write(dealer_ws, row_num, start_col + i, int(m.get(f"{mkey}:{ot}") or 0))
    _safe_write(dealer_ws, 75, 4, "=SUM(D10:D74)")
    _safe_write(dealer_ws, 75, 5, "=SUM(E10:E74)")
    _safe_write(dealer_ws, 75, 6, "=SUM(F10:F74)")
    _safe_write(dealer_ws, 75, 7, "=SUM(G10:G74)")
    _safe_write(dealer_ws, 75, 8, "=SUM(H10:H74)")
    _safe_write(dealer_ws, 75, 9, tot_districts)
    _safe_write(dealer_ws, 75, 10, tot_communes)
    _safe_write(dealer_ws, 75, 11, "=SUM(K10:K74)")
    _safe_write(dealer_ws, 75, 12, "=SUM(L10:L74)")
    dealer_ws.cell(75, 12).number_format = "0"

    output_path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(output_path)
    wb.close()
    gc.collect()
    return output_path


def export_live_gp_summary(start_date: str, end_date: str, template_path: Path, output_path: Path) -> Path:
    """Generate one combined live Report GP workbook for start_date..end_date (instant via cached structured summary)."""
    payload = build_live_gp_structured(start_date, end_date)
    return _write_gp_workbook_from_structured(payload, template_path, output_path)


def build_live_gp_structured(start_date: str, end_date: str) -> dict:
    """Return structured live Report GP data (regions R1-R8, 65 dealers, KPIs) with integer Average."""
    start = date.fromisoformat(start_date)
    end = date.fromisoformat(end_date)
    if end < start:
        end = start
    if (end - start).days > 31:
        start = end - timedelta(days=31)

    use_cache = (
        db.engine is not None
        and getattr(getattr(db.engine, "dialect", None), "name", "") != "sqlite"
    )
    cache_key = (start.isoformat(), end.isoformat())
    if use_cache:
        cached = _GP_STRUCTURED_CACHE.get(cache_key)
        if cached and (time.monotonic() - cached[0]) < _GP_CACHE_TTL_SECONDS:
            return cached[1]

    with Session(db.engine) as conn:
        visits = _collect_day_visits(conn, start) if end == start else _collect_range_visits(conn, start, end)
        roster_rows = conn.scalars(select(Roster).where(Roster.active == 1)).all()
        day_start = datetime.combine(start, datetime.min.time())
        day_end = datetime.combine(end + timedelta(days=1), datetime.min.time())
        leave_rows = conn.scalars(
            select(Leave).where(Leave.start < day_end, Leave.end > day_start)
        ).all()

    al_emps = {str(lv.employee or "").strip() for lv in leave_rows if lv.employee}
    al_uids = {int(lv.uid) for lv in leave_rows if lv.uid}

    reg_so: dict[str, int] = defaultdict(int)
    reg_ss: dict[str, int] = defaultdict(int)
    reg_al: dict[str, int] = defaultdict(int)
    dlr_so: dict[str, int] = defaultdict(int)
    dlr_ss: dict[str, int] = defaultdict(int)
    dlr_al: dict[str, int] = defaultdict(int)

    for r in roster_rows:
        pos = str(r.position or "SO").strip().upper()
        if pos not in ("SO", "SS"):
            continue
        reg = str(r.region or "").strip().upper()
        dlr = normalized_dealer(r.dealer)
        if dlr in CANONICAL_DEALER_TO_REGION:
            reg = CANONICAL_DEALER_TO_REGION[dlr]
        on_al = (str(r.employee or "").strip() in al_emps) or (r.uid and int(r.uid) in al_uids)
        if pos == "SO":
            reg_so[reg] += 1
            if dlr:
                dlr_so[dlr] += 1
        else:
            reg_ss[reg] += 1
            if dlr:
                dlr_ss[dlr] += 1
        if on_al:
            reg_al[reg] += 1
            if dlr:
                dlr_al[dlr] += 1

    reg_visits: dict[str, int] = defaultdict(int)
    reg_districts: dict[str, set[str]] = defaultdict(set)
    reg_communes: dict[str, set[str]] = defaultdict(set)
    reg_actors: dict[str, set[str]] = defaultdict(set)
    reg_metrics: dict[tuple[str, str, str], int] = defaultdict(int)

    dlr_visits: dict[str, int] = defaultdict(int)
    dlr_districts: dict[str, set[str]] = defaultdict(set)
    dlr_communes: dict[str, set[str]] = defaultdict(set)
    dlr_actors: dict[str, set[str]] = defaultdict(set)
    dlr_metrics: dict[tuple[str, str, str], int] = defaultdict(int)

    all_districts: set[str] = set()
    all_communes: set[str] = set()
    all_actors: set[str] = set()

    for v in visits:
        reg = v["region"]
        dlr = v["dealer"]
        ot = v["outlet_type"]
        actor = str(v.get("actor") or "").strip()
        if reg:
            reg_visits[reg] += 1
            if actor:
                reg_actors[reg].add(actor)
                all_actors.add(actor)
            if v["district"]:
                reg_districts[reg].add(v["district"])
                all_districts.add(v["district"])
            if v["commune"]:
                reg_communes[reg].add(v["commune"])
                all_communes.add(v["commune"])
            for mkey, _, _ in REPORT_METRICS:
                reg_metrics[(reg, mkey, ot)] += int(v[mkey])
        if dlr:
            dlr_visits[dlr] += 1
            if actor:
                dlr_actors[dlr].add(actor)
            if v["district"]:
                dlr_districts[dlr].add(v["district"])
            if v["commune"]:
                dlr_communes[dlr].add(v["commune"])
            for mkey, _, _ in REPORT_METRICS:
                dlr_metrics[(dlr, mkey, ot)] += int(v[mkey])

    metric_groups = [
        {"key": mkey, "label": label, "outlet_types": list(OUTLET_TYPES)}
        for mkey, label, _ in REPORT_METRICS
    ]

    ordered_dealers = sorted(CANONICAL_DEALER_TO_REGION.items(), key=lambda item: (item[1], item[0]))
    dealers_out = []
    dealers_by_region: dict[str, list[dict]] = defaultdict(list)
    from app.performance_analytics import is_auto_al_active
    auto_al = is_auto_al_active(end)
    for dlr, reg in ordered_dealers:
        so = dlr_so[dlr]
        ss = dlr_ss[dlr]
        total_all_so = so + ss
        outlets = dlr_visits[dlr]
        active = len(dlr_actors[dlr]) or (1 if outlets > 0 else 0)
        # Business rule: at/after 16:00 PM ICT (or past dates), SO/SS not Active = AL
        al = max(0, total_all_so - active) if auto_al else dlr_al[dlr]
        avg_int = max(1, int(round(outlets / active))) if (outlets > 0 and active > 0) else 0
        m_vals = {
            f"{mkey}:{ot}": int(dlr_metrics[(dlr, mkey, ot)])
            for mkey, _, _ in REPORT_METRICS
            for ot in OUTLET_TYPES
        }
        row_obj = {
            "region": reg,
            "dealer": dlr,
            "total_all_so": total_all_so,
            "so": so,
            "ss": ss,
            "al": al,
            "active": active,
            "district": len(dlr_districts[dlr]),
            "commune": len(dlr_communes[dlr]),
            "outlets": outlets,
            "avg_outlets": avg_int,
            "metrics": m_vals,
        }
        dealers_out.append(row_obj)
        dealers_by_region[reg].append(row_obj)

    # Roll up each Region row directly from its Dealer rows so:
    # 1) Every Region row equals the exact sum of its Dealer rows
    # 2) Both tables' Grand Total rows equal the exact vertical sum of every column
    # 3) Both tables' Grand Total rows are 100% identical
    regions_out = []
    tot_so = tot_ss = tot_active = tot_districts = tot_communes = tot_outlets = tot_sku = 0
    tot_metrics: dict[str, int] = defaultdict(int)
    for idx in range(1, 9):
        reg = f"R{idx}"
        r_dealers = dealers_by_region.get(reg, [])
        so = sum(d["so"] for d in r_dealers)
        ss = sum(d["ss"] for d in r_dealers)
        total_all_so = so + ss
        active = sum(d["active"] for d in r_dealers)
        al = max(0, total_all_so - active) if auto_al else sum(d["al"] for d in r_dealers)
        districts = sum(d["district"] for d in r_dealers)
        communes = sum(d["commune"] for d in r_dealers)
        outlets = sum(d["outlets"] for d in r_dealers)
        avg_int = max(1, int(round(outlets / active))) if (outlets > 0 and active > 0) else 0
        m_vals: dict[str, int] = {}
        for mkey, _, _ in REPORT_METRICS:
            for ot in OUTLET_TYPES:
                k = f"{mkey}:{ot}"
                val = sum(d["metrics"][k] for d in r_dealers)
                m_vals[k] = val
                tot_metrics[k] += val
                tot_sku += val
        tot_so += so
        tot_ss += ss
        tot_active += active
        tot_districts += districts
        tot_communes += communes
        tot_outlets += outlets
        regions_out.append({
            "region": reg,
            "total_all_so": total_all_so,
            "so": so,
            "ss": ss,
            "al": al,
            "active": active,
            "district": districts,
            "commune": communes,
            "outlets": outlets,
            "avg_outlets": avg_int,
            "metrics": m_vals,
        })

    tot_all_so = tot_so + tot_ss
    tot_al = max(0, tot_all_so - tot_active) if auto_al else sum(r["al"] for r in regions_out)
    region_avg_sum = sum(int(r.get("avg_outlets") or 0) for r in regions_out)
    dealer_avg_sum = sum(int(d.get("avg_outlets") or 0) for d in dealers_out)
    result = {
        "start": start.isoformat(),
        "end": end.isoformat(),
        "dealer_count": len(ordered_dealers),
        "metric_groups": metric_groups,
        "summary": {
            "sales_team": tot_all_so,
            "total_all_so": tot_all_so,
            "so": tot_so,
            "ss": tot_ss,
            "al": tot_al,
            "active": tot_active,
            "districts": tot_districts,
            "communes": tot_communes,
            "outlets": tot_outlets,
            "avg_outlets": region_avg_sum,
            "sku_executions": tot_sku,
            "dealer_count": len(ordered_dealers),
        },
        "regions": regions_out,
        "region_total": {
            "region": "Grand Total",
            "total_all_so": tot_all_so,
            "so": tot_so,
            "ss": tot_ss,
            "al": tot_al,
            "active": tot_active,
            "district": tot_districts,
            "commune": tot_communes,
            "outlets": tot_outlets,
            "avg_outlets": region_avg_sum,
            "metrics": dict(tot_metrics),
        },
        "dealer_total": {
            "region": "Grand Total",
            "dealer": "",
            "total_all_so": tot_all_so,
            "so": tot_so,
            "ss": tot_ss,
            "al": tot_al,
            "active": tot_active,
            "district": tot_districts,
            "commune": tot_communes,
            "outlets": tot_outlets,
            "avg_outlets": dealer_avg_sum,
            "metrics": dict(tot_metrics),
        },
        "dealers": dealers_out,
    }
    if use_cache:
        if len(_GP_STRUCTURED_CACHE) >= 8:
            oldest = min(_GP_STRUCTURED_CACHE.items(), key=lambda kv: kv[1][0])[0]
            _GP_STRUCTURED_CACHE.pop(oldest, None)
        _GP_STRUCTURED_CACHE[cache_key] = (time.monotonic(), result)
    gc.collect()
    return result
