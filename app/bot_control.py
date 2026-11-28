"""Persistent global pause switch for automatic bot behaviour.

The Telegram process, commands, ingestion, geocoding, warehouse refreshes and
API remain available while automation is paused. Only unsolicited alerts,
questions and acknowledgements are muted. Report forwarding stays active.
"""
from datetime import date,datetime,timedelta
from app.db import state,put,now

STATE_KEY='bot_automation_v1'
WORKING_DAYS_KEY='working_days_v1'
KHMER_HOLIDAYS_KEY='khmer_holidays_v1'
KHMER_HOLIDAYS_CUSTOM_KEY='khmer_holidays_custom_v1'
WEEKDAY_KEYS=('mon','tue','wed','thu','fri','sat','sun')
DEFAULT_WORKING_DAYS={day:idx<5 for idx,day in enumerate(WEEKDAY_KEYS)}

# Official Cambodia Public Holidays & Khmer Lunar Calendar Holidays (2026: 21, 2027: 22; 43 total)
DEFAULT_CAMBODIA_HOLIDAYS: dict[str, str] = {
    # 2026 (21 holidays — Official Announcement: Chinese New Year Feb 17–19 substitutes Jan 7, May 5 & Sep 24)
    "2026-01-01": "International New Year Day",
    "2026-02-17": "Chinese New Year (Day 1 — Substitute from 07 Jan Victory Day)",
    "2026-02-18": "Chinese New Year (Day 2 — Substitute from 05 May Royal Ploughing)",
    "2026-02-19": "Chinese New Year (Day 3 — Substitute from 24 Sep Constitution Day)",
    "2026-03-08": "International Women's Day",
    "2026-04-14": "Khmer New Year Days (Day 1)",
    "2026-04-15": "Khmer New Year Days (Day 2)",
    "2026-04-16": "Khmer New Year Days (Day 3)",
    "2026-05-01": "International Labor Day and Visak Bochea Ceremony",
    "2026-05-14": "King Norodom Sihamoni's Birthday",
    "2026-06-18": "Queen Norodom Monineath Sihanouk's Birthday",
    "2026-10-10": "Pchum Ben Days (Day 1)",
    "2026-10-11": "Pchum Ben Days (Day 2)",
    "2026-10-12": "Pchum Ben Days (Day 3)",
    "2026-10-15": "Commemoration Day of Former King Norodom Sihanouk",
    "2026-10-29": "King Norodom Sihamoni's Coronation Day",
    "2026-11-09": "Independence Day",
    "2026-11-23": "Water Festival Day (Day 1)",
    "2026-11-24": "Water Festival Day (Day 2)",
    "2026-11-25": "Water Festival Day (Day 3)",
    "2026-12-29": "Peace Day Cambodia",
    # 2027 (22 holidays)
    "2027-01-01": "International New Year's Day",
    "2027-01-07": "Victory Day over Genocide",
    "2027-03-08": "International Women's Day",
    "2027-04-14": "Khmer New Year (Day 1)",
    "2027-04-15": "Khmer New Year (Day 2)",
    "2027-04-16": "Khmer New Year (Day 3)",
    "2027-05-01": "International Labour Day",
    "2027-05-14": "King Norodom Sihamoni's Birthday",
    "2027-05-20": "Visak Bochea Day",
    "2027-05-24": "Royal Ploughing Ceremony",
    "2027-06-18": "Queen Mother's Birthday",
    "2027-09-24": "Constitution Day",
    "2027-09-29": "Pchum Ben Festival (Day 1)",
    "2027-09-30": "Pchum Ben Festival (Day 2)",
    "2027-10-01": "Pchum Ben Festival (Day 3)",
    "2027-10-15": "Commemoration Day of King Father",
    "2027-10-29": "King's Coronation Day",
    "2027-11-09": "National Independence Day",
    "2027-11-13": "Water Festival / Bon Om Touk (Day 1)",
    "2027-11-14": "Water Festival / Bon Om Touk (Day 2)",
    "2027-11-15": "Water Festival / Bon Om Touk (Day 3)",
    "2027-12-29": "Peace Day in Cambodia",
}
COVERED_HOLIDAY_YEARS = {2026, 2027}

# Fixed-date fallback for years outside 2026–2027
FIXED_KHMER_HOLIDAYS: dict[tuple[int, int], str] = {
    (1, 1): "International New Year's Day",
    (1, 7): "Victory Day over Genocide",
    (3, 8): "International Women's Day",
    (4, 14): "Khmer New Year (Day 1)",
    (4, 15): "Khmer New Year (Day 2)",
    (4, 16): "Khmer New Year (Day 3)",
    (5, 1): "International Labour Day",
    (5, 14): "King Norodom Sihamoni's Birthday",
    (6, 18): "Queen Mother's Birthday",
    (9, 24): "Constitution Day",
    (10, 15): "Commemoration Day of King Father",
    (10, 29): "King's Coronation Day",
    (11, 9): "National Independence Day",
    (12, 29): "Peace Day in Cambodia",
}

LUNAR_KHMER_HOLIDAYS_BY_YEAR: dict[int, dict[tuple[int, int], str]] = {
    2025: {
        (2, 12): "Meak Bochea Day",
        (5, 11): "Visak Bochea Day",
        (5, 15): "Royal Ploughing Ceremony",
        (9, 21): "Pchum Ben Festival (Day 1)",
        (9, 22): "Pchum Ben Festival (Day 2)",
        (9, 23): "Pchum Ben Festival (Day 3)",
        (11, 4): "Water Festival / Bon Om Touk (Day 1)",
        (11, 5): "Water Festival / Bon Om Touk (Day 2)",
        (11, 6): "Water Festival / Bon Om Touk (Day 3)",
    },
}

def _holiday_overrides(s=None) -> tuple[dict[str, str], set[str]]:
    saved = state(s, KHMER_HOLIDAYS_CUSTOM_KEY, {}) if s is not None else {}
    raw_added = saved.get("added") or {}
    added = {str(k).strip(): str(v).strip() for k, v in raw_added.items() if str(k).strip() and str(v).strip()}
    removed = {str(x).strip() for x in (saved.get("removed") or []) if str(x).strip()}
    return added, removed

def get_holiday_map(s=None) -> dict[str, str]:
    """Return all configured Cambodia public holidays mapped by YYYY-MM-DD."""
    added, removed = _holiday_overrides(s)
    merged: dict[str, str] = {
        iso: title for iso, title in DEFAULT_CAMBODIA_HOLIDAYS.items() if iso not in removed
    }
    for iso, title in added.items():
        if iso not in removed:
            merged[iso] = title
    return merged

def khmer_holiday_name(at=None, s=None) -> str | None:
    """Return the Cambodia public holiday name for the given Cambodia date, or None."""
    current = at or now()
    d = current.date() if isinstance(current, datetime) else current
    iso = d.isoformat()
    _, removed = _holiday_overrides(s)
    if iso in removed:
        return None
    holiday_map = get_holiday_map(s)
    if iso in holiday_map:
        return holiday_map[iso]
    if d.year in COVERED_HOLIDAY_YEARS:
        return None
    key = (d.month, d.day)
    if key in FIXED_KHMER_HOLIDAYS:
        return FIXED_KHMER_HOLIDAYS[key]
    return LUNAR_KHMER_HOLIDAYS_BY_YEAR.get(d.year, {}).get(key)

def get_khmer_holidays_pause(s) -> bool:
    saved = state(s, KHMER_HOLIDAYS_KEY, {})
    return bool(saved.get("pause_on_holidays", True))

def set_khmer_holidays_pause(s, pause_on_holidays: bool, changed_by=None, changed_at=None) -> bool:
    payload = {"pause_on_holidays": bool(pause_on_holidays)}
    if changed_by is not None:
        payload["changed_by"] = int(changed_by)
    if changed_at is not None:
        payload["changed_at"] = changed_at.isoformat()
    put(s, KHMER_HOLIDAYS_KEY, payload)
    return bool(pause_on_holidays)


def list_khmer_holidays(s=None, year: int | None = None) -> list[dict]:
    """Return chronological list of Cambodia Public Holidays (all years or filtered by year)."""
    current = now()
    today_d = current.date()
    holiday_map = get_holiday_map(s)
    weekday_full = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
    items: list[dict] = []
    for iso, title in sorted(holiday_map.items()):
        try:
            d = date.fromisoformat(iso)
        except ValueError:
            continue
        if year is not None and d.year != int(year):
            continue
        items.append({
            "date": iso,
            "year": d.year,
            "weekday": weekday_full[d.weekday()],
            "display_date": f"{iso} ({weekday_full[d.weekday()]})",
            "name": title,
            "is_today": d == today_d,
            "is_weekend": d.weekday() in (5, 6),
        })
    return items


def upsert_khmer_holiday(s, iso_date: str, name: str, old_date: str | None = None, changed_by=None, changed_at=None) -> list[dict]:
    """Add or update a Cambodia public holiday persistently and return the updated list."""
    parsed = date.fromisoformat(str(iso_date).strip())
    iso = parsed.isoformat()
    clean_name = " ".join(str(name or "").split()).strip()
    if not clean_name:
        raise ValueError("Holiday name is required.")
    added, removed = _holiday_overrides(s)
    if old_date:
        old_iso = date.fromisoformat(str(old_date).strip()).isoformat()
        if old_iso != iso:
            added.pop(old_iso, None)
            if old_iso in DEFAULT_CAMBODIA_HOLIDAYS:
                removed.add(old_iso)
    removed.discard(iso)
    added[iso] = clean_name
    payload = {
        "added": dict(sorted(added.items())),
        "removed": sorted(removed),
    }
    if changed_by is not None:
        payload["changed_by"] = int(changed_by)
    if changed_at is not None:
        payload["changed_at"] = changed_at.isoformat()
    put(s, KHMER_HOLIDAYS_CUSTOM_KEY, payload)
    return list_khmer_holidays(s)


def delete_khmer_holiday(s, iso_date: str, changed_by=None, changed_at=None) -> list[dict]:
    """Remove a Cambodia public holiday persistently and return the updated list."""
    iso = date.fromisoformat(str(iso_date).strip()).isoformat()
    added, removed = _holiday_overrides(s)
    added.pop(iso, None)
    if iso in DEFAULT_CAMBODIA_HOLIDAYS:
        removed.add(iso)
    payload = {
        "added": dict(sorted(added.items())),
        "removed": sorted(removed),
    }
    if changed_by is not None:
        payload["changed_by"] = int(changed_by)
    if changed_at is not None:
        payload["changed_at"] = changed_at.isoformat()
    put(s, KHMER_HOLIDAYS_CUSTOM_KEY, payload)
    return list_khmer_holidays(s)


def list_bot_rules() -> list[dict]:
    """Return the complete catalog of active operational rules for the Setting page."""
    return [
        {
            "id": "tracking_24_7",
            "title": "24h/7 Dashboard Check-In & Data Tracking (00:00 AM – 00:00 AM, Mon–Sun & Holidays)",
            "schedule": "24 Hours / 7 Days (Always Active)",
            "detail": "Every GPS location pin, photo report, and form sent by SO/SS in all 65 Execution groups is tracked 24h/7 and updates Live Map Check In, Performance, Plan Sale / Actual Plan, and Report GP (live 10s).",
        },
        {
            "id": "parasol_topic",
            "title": "Parasol Topic Forwarding (Group_SO_Controll → Parasol)",
            "schedule": "24 Hours / 7 Days (Always Active)",
            "detail": "Forwards report photos + GPS location to the Parasol topic whenever POSM: has any value (1, parasol, 1 parasol, parasol 1, etc.) OR when POSM: is blank and all 4 fields (Water:, C-Cola:, CB ED:/ED:, Exprez:) are filled.",
        },
        {
            "id": "banner_topic",
            "title": "Banner Report Topic Forwarding (Group_SO_Controll → Banner Report)",
            "schedule": "24 Hours / 7 Days (Always Active)",
            "detail": "Forwards report photos + caption to the Banner Report topic whenever Banner Type: has a non-empty value.",
        },
        {
            "id": "morning_talk_al",
            "title": "Morning Talk & User AL Topic Forwarding (Group_SO_Controll → Morning Talk & User AL)",
            "schedule": "24 Hours / 7 Days (Always Active)",
            "detail": "Mirrors Morning Talk attendance reports, auto-detects full-day/half-day Annual Leave (AL), pauses Missing Report alerts for employees on AL, and supports Cancel AL from the dashboard.",
        },
        {
            "id": "working_time_alerts",
            "title": "Missing Report Alert Check Interval (08:00–11:45 & 13:00–16:45 ICT)",
            "schedule": "Active Working Time Days Only (Paused on Sat/Sun & Khmer Public Holidays)",
            "detail": "Checks completed reporting windows (every 5–60 minutes as configured) and posts combined Missing Report alerts + optional 5-minute follow-up questions only on active working days.",
        },
        {
            "id": "plan_and_road_distance",
            "title": "Wrong Plan & Road Distance Over 10 km Detection",
            "schedule": "Active Working Time Days Only (Paused on Sat/Sun & Khmer Public Holidays)",
            "detail": "Calculates OSRM road driving distance (Dealer → Outlet 1 and Outlet → Outlet) and checks actual commune against Plan_SO.xlsx in English (Province, District, Commune, Village).",
        },
        {
            "id": "late_checkin_bell",
            "title": "Late First Check-In Notification Bell (> 09:00 AM ICT)",
            "schedule": "Daily from 09:01 AM ICT",
            "detail": "Dashboard top-bar notification bell lists only SO/SS employees whose first check-in of the day occurred after 09:00 AM (09:01 AM onwards).",
        },
    ]

def is_weekend(at=None):
    """Return True on Saturday (5) or Sunday (6) in Cambodia time."""
    current=at or now()
    return current.weekday() in (5,6)

def get_working_days(s):
    saved=state(s,WORKING_DAYS_KEY,{})
    return {day:bool(saved.get(day,DEFAULT_WORKING_DAYS[day])) for day in WEEKDAY_KEYS}

def set_working_days(s,changes,changed_by=None,changed_at=None):
    values=get_working_days(s)
    for day in WEEKDAY_KEYS:
        if day in changes and changes[day] is not None:
            values[day]=bool(changes[day])
    payload=dict(values)
    if changed_by is not None:payload['changed_by']=int(changed_by)
    if changed_at is not None:payload['changed_at']=changed_at.isoformat()
    put(s,WORKING_DAYS_KEY,payload)
    return values

def is_working_day(s,at=None):
    current=at or now()
    day_key=WEEKDAY_KEYS[current.weekday()]
    return get_working_days(s).get(day_key,current.weekday()<5)

def get_bot_control(s):
    saved=state(s,STATE_KEY,{})
    paused_until=saved.get('paused_until')
    current=now()
    try:pause_active=bool(paused_until and datetime.fromisoformat(paused_until)>current)
    except (TypeError,ValueError):pause_active=False
    working_days=get_working_days(s)
    working_day_active=bool(working_days.get(WEEKDAY_KEYS[current.weekday()],current.weekday()<5))
    holiday_pause_enabled=get_khmer_holidays_pause(s)
    holiday_name=khmer_holiday_name(current,s=s)
    holiday_muted=bool(holiday_pause_enabled and holiday_name)
    weekend_muted=(not working_day_active) or holiday_muted
    return {
        'enabled':bool(saved.get('enabled',True)) and not pause_active and working_day_active and not holiday_muted,
        'configured_enabled':bool(saved.get('enabled',True)),
        'paused_until':paused_until,
        'pause_active':pause_active,
        'weekend_muted':weekend_muted,
        'working_day_active':working_day_active,
        'working_days':working_days,
        'khmer_holidays_pause':holiday_pause_enabled,
        'holiday_muted':holiday_muted,
        'holiday_name':holiday_name or '',
        'changed_by':saved.get('changed_by'),
        'changed_at':saved.get('changed_at'),
    }

def automation_enabled(s):
    return get_bot_control(s)['enabled']

def set_automation(s,enabled,changed_by,changed_at):
    value={'enabled':bool(enabled),'paused_until':None,'break_hours':None,
           'changed_by':int(changed_by),'changed_at':changed_at.isoformat()}
    put(s,STATE_KEY,value)
    return value

def set_temporary_break(s,hours,changed_by,changed_at):
    """Pause unsolicited bot output and automatically resume after N hours."""
    hours=int(hours)
    if hours not in (1,2):raise ValueError('Bot break must be 1 or 2 hours.')
    paused_until=changed_at+timedelta(hours=hours)
    value={'enabled':True,'paused_until':paused_until.isoformat(),'break_hours':hours,
           'changed_by':int(changed_by),'changed_at':changed_at.isoformat()}
    put(s,STATE_KEY,value)
    return get_bot_control(s)

def bot_status_text(value):
    if value.get('pause_active'):
        until=datetime.fromisoformat(value['paused_until'])
        status='BREAK'
        detail=f'Automatic alerts, questions and acknowledgements are paused until {until:%d/%m/%Y %I:%M %p}.'
    elif value.get('holiday_muted') and value.get('configured_enabled',True):
        status='HOLIDAY MUTED'
        detail=f'Cambodia Public Holiday ({value.get("holiday_name")}): automatic alerts, questions and acknowledgements are paused.'
    elif value.get('weekend_muted') and value.get('configured_enabled',True):
        status='WEEKEND MUTED'
        detail='Saturday & Sunday: automatic alerts, questions and acknowledgements are paused.'
    else:
        status='RUNNING' if value.get('enabled',True) else 'STOPPED'
        detail=('Automatic alerts, questions and acknowledgements are active (Monday–Friday).'
                if status=='RUNNING' else
                'Automatic alerts, questions and acknowledgements are paused until /start_bot is used.')
    return (f'Bot automation: {status}\n{detail}\n'
            'Telegram commands, report forwarding, data collection and dashboard updates stay active.')
