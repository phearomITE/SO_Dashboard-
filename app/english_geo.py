"""Lightweight, zero-Shapely Cambodia English location resolver (Province, District, Commune, Village)."""
from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from functools import lru_cache
from pathlib import Path
from typing import Any

import openpyxl

from app.config import DATA

CAMBODIA_BOUNDS = (9.80, 14.75, 102.30, 107.70)

_KH_PREFIX_RE = re.compile(
    r"^\s*(?:ខេត្ត|រាជធានី|ស្រុក|ក្រុង|ខណ្ឌ|ឃុំ|សង្កាត់|ភូមិ)\s*"
)

_KH_CONSONANTS = {
    "ក": "k", "ខ": "kh", "គ": "k", "ឃ": "kh", "ង": "ng",
    "ច": "ch", "ឆ": "chh", "ជ": "ch", "ឈ": "chh", "ញ": "nh",
    "ដ": "d", "ឋ": "th", "ឌ": "d", "ឍ": "th", "ណ": "n",
    "ត": "t", "ថ": "th", "ទ": "t", "ធ": "th", "ន": "n",
    "ប": "b", "ផ": "ph", "ព": "p", "ភ": "ph", "ម": "m",
    "យ": "y", "រ": "r", "ល": "l", "វ": "v", "ស": "s",
    "ហ": "h", "ឡ": "l", "អ": "a",
    "ឥ": "e", "ឦ": "ei", "ឧ": "o", "ឩ": "ou", "ឪ": "ov",
    "ឫ": "rue", "ឬ": "rue", "ឭ": "lue", "ឮ": "lue", "ឯ": "ae", "ឱ": "ao", "ឲ": "ao",
}

_KH_VOWELS = {
    "ា": "a", "ិ": "i", "ី": "ei", "ឹ": "oe", "ឺ": "oeu",
    "ុ": "u", "ូ": "ou", "ួ": "uo", "ើ": "aeu", "ឿ": "oea",
    "ៀ": "ie", "េ": "e", "ែ": "ae", "ៃ": "ai", "ោ": "ao", "ៅ": "au",
    "ំ": "m", "ះ": "h", "ៈ": "a", "៉": "", "៊": "", "់": "",
    "៌": "", "៍": "", "៎": "", "៏": "", "័": "a", "៑": "", "្": "",
}

_KH_DIGITS = {
    "០": "0", "១": "1", "២": "2", "៣": "3", "៤": "4",
    "៥": "5", "៦": "6", "៧": "7", "៨": "8", "៩": "9",
}


def _in_cambodia(lat: Any, lon: Any) -> bool:
    try:
        la, lo = float(lat), float(lon)
    except (TypeError, ValueError):
        return False
    south, north, west, east = CAMBODIA_BOUNDS
    return south <= la <= north and west <= lo <= east


def _norm_kh_key(value: str) -> str:
    txt = str(value or "").strip()
    if "[" in txt and "]" in txt:
        m = re.search(r"\[([^\]]+)\]", txt)
        if m:
            txt = m.group(1).strip()
    txt = txt.replace("ឬ", "ឫ").replace("ឮ", "ឭ").replace("\u200b", "").replace("\ufeff", "")
    txt = _KH_PREFIX_RE.sub("", txt)
    return re.sub(r"\s+", "", txt).casefold()


@lru_cache(maxsize=1)
def load_english_location_master() -> dict[str, Any]:
    by_commune_code: dict[str, dict[str, str]] = {}
    by_district_code: dict[str, dict[str, str]] = {}
    by_province_code: dict[str, str] = {
        "01": "Banteay Meanchey", "02": "Battambang", "03": "Kampong Cham",
        "04": "Kampong Chhnang", "05": "Kampong Speu", "06": "Kampong Thom",
        "07": "Kampot", "08": "Kandal", "09": "Koh Kong", "10": "Kratie",
        "11": "Mondulkiri", "12": "Phnom Penh", "13": "Preah Vihear",
        "14": "Prey Veng", "15": "Pursat", "16": "Ratanakiri",
        "17": "Siem Reap", "18": "Preah Sihanouk", "19": "Stung Treng",
        "20": "Svay Rieng", "21": "Takeo", "22": "Oddar Meanchey",
        "23": "Kep", "24": "Pailin", "25": "Tboung Khmum",
    }
    for k, v in list(by_province_code.items()):
        by_province_code[k.lstrip("0")] = v
    kh_to_en: dict[str, str] = {}
    by_dealer: dict[str, dict[str, str]] = {}
    commune_to_entry: dict[str, dict[str, str]] = {}

    loc_path = DATA / "Location_All.xlsx"
    if loc_path.exists():
        try:
            wb = openpyxl.load_workbook(loc_path, read_only=True, data_only=True)
            try:
                ws = wb.active
                for row in ws.iter_rows(min_row=2, max_col=13, values_only=True):
                    if not row or len(row) < 10:
                        continue
                    c_raw, p_raw, p_en, p_kh, d_raw, d_en, d_kh, c2_raw, c_en, c_kh = row[:10]
                    dlr = str(row[11] or "").strip().upper() if len(row) > 11 else ""
                    p_en_s = str(p_en or "").strip()
                    d_en_s = str(d_en or "").strip()
                    c_en_s = str(c_en or "").strip()
                    if not (p_en_s and d_en_s and c_en_s):
                        continue
                    p_code = str(int(p_raw)) if isinstance(p_raw, (int, float)) else str(p_raw or "").strip()
                    d_code = str(int(d_raw)) if isinstance(d_raw, (int, float)) else str(d_raw or "").strip()
                    c_val = c2_raw if c2_raw is not None else c_raw
                    c_code = str(int(c_val)) if isinstance(c_val, (int, float)) else str(c_val or "").strip()

                    p_code2 = p_code.zfill(2) if p_code.isdigit() else p_code
                    d_code4 = d_code.zfill(4) if d_code.isdigit() else d_code
                    c_code6 = c_code.zfill(6) if c_code.isdigit() else c_code

                    entry = {
                        "province": p_en_s,
                        "district": d_en_s,
                        "commune": c_en_s,
                        "province_code": p_code2,
                        "district_code": d_code4,
                        "commune_code": c_code6,
                    }
                    if c_code6:
                        by_commune_code[c_code6] = entry
                        by_commune_code[c_code6.lstrip("0")] = entry
                    if d_code4:
                        by_district_code[d_code4] = {
                            "province": p_en_s, "district": d_en_s,
                            "district_code": d_code4, "province_code": p_code2,
                        }
                        by_district_code[d_code4.lstrip("0")] = by_district_code[d_code4]
                    if p_code2:
                        by_province_code[p_code2] = p_en_s
                        by_province_code[p_code2.lstrip("0")] = p_en_s
                    if dlr and dlr not in by_dealer:
                        by_dealer[dlr] = entry
                    commune_to_entry.setdefault((p_en_s.casefold(), c_en_s.casefold()), entry)
                    commune_to_entry.setdefault(("", c_en_s.casefold()), entry)

                    for kh_val, en_val in ((p_kh, p_en_s), (d_kh, d_en_s), (c_kh, c_en_s)):
                        if kh_val:
                            raw_k = str(kh_val).strip().replace("ឬ", "ឫ").replace("ឮ", "ឭ")
                            kh_to_en[raw_k] = en_val
                            norm_k = _norm_kh_key(raw_k)
                            if norm_k:
                                kh_to_en[norm_k] = en_val
            finally:
                wb.close()
        except Exception:
            pass
    return {
        "by_commune_code": by_commune_code,
        "by_district_code": by_district_code,
        "by_province_code": by_province_code,
        "kh_to_en": kh_to_en,
        "by_dealer": by_dealer,
        "commune_to_entry": commune_to_entry,
    }


@lru_cache(maxsize=1)
def load_commune_centroids() -> list[tuple[float, float, str]]:
    """Load lightweight (lat, lon, commune_code) centroids (~50 KB RAM)."""
    precomputed = Path(__file__).with_name("kml_centroids.json")
    if precomputed.exists():
        try:
            import json
            raw = json.loads(precomputed.read_text(encoding="utf-8"))
            if isinstance(raw, list) and raw:
                return [(float(item[0]), float(item[1]), str(item[2])) for item in raw if len(item) >= 3]
        except Exception:
            pass
    pts: list[tuple[float, float, str]] = []
    kml_files = sorted((DATA / "boundaries").glob("*.kml"))
    ns = {"k": "http://www.opengis.net/kml/2.2"}
    for p in kml_files:
        try:
            root = ET.parse(p).getroot()
            for pm in root.findall(".//k:Placemark", ns):
                com_code = ""
                for sd in pm.findall(".//k:SimpleData", ns):
                    if sd.attrib.get("name", "").upper() in ("COM_CODE", "COMMUNE_CODE"):
                        com_code = str(sd.text or "").strip()
                        break
                if not com_code:
                    for dt in pm.findall(".//k:Data", ns):
                        if dt.attrib.get("name", "").upper() in ("COM_CODE", "COMMUNE_CODE"):
                            com_code = str(dt.findtext("k:value", default="", namespaces=ns)).strip()
                            break
                if not com_code:
                    continue
                coord_node = pm.find(".//k:outerBoundaryIs//k:coordinates", ns)
                if coord_node is None or not (coord_node.text or "").strip():
                    continue
                tokens = (coord_node.text or "").split()
                step = max(1, len(tokens) // 24)
                sampled = tokens[::step]
                lats: list[float] = []
                lons: list[float] = []
                for tok in sampled:
                    parts = tok.split(",")
                    if len(parts) >= 2:
                        try:
                            lons.append(float(parts[0]))
                            lats.append(float(parts[1]))
                        except ValueError:
                            pass
                if lats and lons:
                    pts.append((sum(lats) / len(lats), sum(lons) / len(lons), com_code))
            root.clear()
        except Exception:
            pass
    return pts


def commune_centroid(commune_code: str = "", commune: str = "") -> tuple[float, float] | None:
    """Return (lat, lon) centroid for a commune code or English commune name using the 50 KB index."""
    maps = load_english_location_master()
    code = re.sub(r"[^0-9]", "", str(commune_code or "")).lstrip("0")
    if not code and commune:
        entry = maps["commune_to_entry"].get(("", str(commune).strip().casefold()))
        if entry:
            code = str(entry.get("commune_code") or "").lstrip("0")
    if not code:
        return None
    for lat, lon, c_code in load_commune_centroids():
        if str(c_code).strip().lstrip("0") == code:
            return (lat, lon)
    return None


def nearest_commune_code(lat: Any, lon: Any) -> str:
    if not _in_cambodia(lat, lon):
        return ""
    la, lo = float(lat), float(lon)
    pts = load_commune_centroids()
    if not pts:
        return ""
    best = min(pts, key=lambda item: (item[0] - la) ** 2 + (item[1] - lo) ** 2)
    return best[2]


def to_english_location(value: str | None) -> str:
    """Convert any Cambodia location string (Province, District, Commune, Village) to English letters only."""
    raw = str(value or "").strip()
    if not raw or raw in ("-", "—", "–", "None", "null"):
        return ""
    if "[" in raw and "]" in raw and re.search(r"[\u1780-\u17ff]", raw):
        m = re.search(r"\[([^\]]+)\]", raw)
        if m:
            raw = m.group(1).strip()
    maps = load_english_location_master()
    kh_to_en = maps["kh_to_en"]
    norm_raw = raw.replace("ឬ", "ឫ").replace("ឮ", "ឭ")
    if norm_raw in kh_to_en:
        return kh_to_en[norm_raw]
    key = _norm_kh_key(norm_raw)
    if key and key in kh_to_en:
        return kh_to_en[key]
    if raw.isdigit():
        if raw in maps["by_commune_code"]:
            return maps["by_commune_code"][raw]["commune"]
        if raw in maps["by_district_code"]:
            return maps["by_district_code"][raw]["district"]
        if raw in maps["by_province_code"]:
            return maps["by_province_code"][raw]
    if not re.search(r"[\u1780-\u17ff]", raw):
        return re.sub(r"\s+", " ", raw).strip(" ,;-")
    latin_only = re.sub(r"[\u1780-\u17ff]+", " ", raw)
    latin_only = re.sub(r"\(\s*\)|\[\s*\]", " ", latin_only)
    latin_clean = re.sub(r"\s+", " ", latin_only).strip(" ,;-/()")
    if len(re.findall(r"[A-Za-z]", latin_clean)) >= 2:
        return latin_clean
    cleaned_kh = _KH_PREFIX_RE.sub("", norm_raw)
    out: list[str] = []
    for ch in cleaned_kh:
        if ch in _KH_CONSONANTS:
            out.append(_KH_CONSONANTS[ch])
        elif ch in _KH_VOWELS:
            out.append(_KH_VOWELS[ch])
        elif ch in _KH_DIGITS:
            out.append(_KH_DIGITS[ch])
        elif ch.isascii() and (ch.isalnum() or ch in " -/"):
            out.append(ch)
        elif ch.isspace():
            out.append(" ")
    return re.sub(r"\s+", " ", "".join(out)).strip().title()


def normalize_checkin_geo(
    lat: Any = None,
    lon: Any = None,
    province: str | None = "",
    district: str | None = "",
    commune: str | None = "",
    village: str | None = "",
    commune_code: str | None = "",
    district_code: str | None = "",
    dealer: str | None = "",
) -> dict[str, str]:
    """Guarantee non-empty English Province, District, Commune, and Village for any Cambodia check-in."""
    maps = load_english_location_master()
    c_code = re.sub(r"[^0-9]", "", str(commune_code or ""))
    d_code = re.sub(r"[^0-9]", "", str(district_code or ""))
    entry = None
    if c_code:
        entry = maps["by_commune_code"].get(c_code.zfill(6)) or maps["by_commune_code"].get(c_code.lstrip("0"))

    prov_en = to_english_location(province)
    dist_en = to_english_location(district)
    comm_en = to_english_location(commune)

    if not entry and comm_en:
        entry = (
            maps["commune_to_entry"].get((prov_en.casefold(), comm_en.casefold()))
            or maps["commune_to_entry"].get(("", comm_en.casefold()))
        )

    if not entry and _in_cambodia(lat, lon) and not (prov_en and dist_en and comm_en):
        near_code = nearest_commune_code(lat, lon)
        if near_code:
            entry = maps["by_commune_code"].get(near_code.zfill(6)) or maps["by_commune_code"].get(near_code.lstrip("0"))

    if entry:
        prov_en = entry["province"]
        dist_en = entry["district"]
        comm_en = entry["commune"]
        c_code = entry["commune_code"]
        d_code = entry["district_code"]
    elif d_code and not dist_en:
        d_entry = maps["by_district_code"].get(d_code.zfill(4)) or maps["by_district_code"].get(d_code.lstrip("0"))
        if d_entry:
            dist_en = d_entry["district"]
            prov_en = prov_en or d_entry["province"]

    if not (prov_en and dist_en and comm_en) and dealer:
        d_fallback = maps["by_dealer"].get(str(dealer).strip().upper())
        if d_fallback:
            prov_en = prov_en or d_fallback["province"]
            dist_en = dist_en or d_fallback["district"]
            comm_en = comm_en or d_fallback["commune"]
            c_code = c_code or d_fallback["commune_code"]

    vil_en = to_english_location(village)
    return {
        "province": prov_en,
        "district": dist_en,
        "commune": comm_en,
        "village": vil_en,
        "commune_code": c_code.zfill(6) if c_code and c_code.isdigit() else c_code,
        "district_code": d_code.zfill(4) if d_code and d_code.isdigit() else d_code,
    }
