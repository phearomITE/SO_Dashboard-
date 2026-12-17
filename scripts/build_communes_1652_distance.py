"""Build communes-1652-distance.json for the Performance -> 1652 Communes Distance sub-page.

Computes for all 1,652 Cambodia communes:
- Region (canonical R1-R8)
- Dealer (all 65 Dealers)
- District Code & District (from Commune Priority1 / Beer Perf. by Commune)
- Commune Code & Commune (from Commune Priority1 / Beer Perf. by Commune)
- Status ("First Priority" | "Second Priority" | "Normal" from Commune Priority1)
- From CMFB to Commune (km, from Factory 11.49108, 104.897841)
- From Dealer to Commune (km, from d:/Plan_SO/Location_all 65 Dealer.csv)
- Google Maps Route CMFB & Google Maps Route Dealer (driving directions URLs)
"""

from __future__ import annotations

import csv
import json
import math
import re
from pathlib import Path
import openpyxl

ROOT = Path(__file__).resolve().parent.parent
COMMUNES_JSON = ROOT / "app" / "static" / "cambodia-communes.json"
PRIORITY_516_JSON = ROOT / "app" / "static" / "commune-priority-516.json"
COMMUNE_PRIORITY_XLSX = ROOT / "data" / "Commune Priority.xlsx"
DEALERS_CSV = Path(r"d:\Plan_SO\Location_all 65 Dealer.csv")

CMFB_LAT = 11.49108
CMFB_LON = 104.897841

OUT_PATHS = [
    ROOT / "app" / "static" / "communes-1652-distance.json",
    ROOT / "cloudflare_worker" / "public" / "static" / "communes-1652-distance.json",
]


def gmaps_route_url(lat1: float, lon1: float, lat2: float, lon2: float) -> str:
    return (
        f"https://www.google.com/maps/dir/?api=1"
        f"&origin={lat1:.6f},{lon1:.6f}"
        f"&destination={lat2:.6f},{lon2:.6f}"
        f"&travelmode=driving"
    )


def load_commune_priority_excel(xlsx_path: Path) -> dict[str, dict]:
    """Load authoritative District Code, District, Commune Code, Commune, Grade, Status
    from sheet 'Beer Perf. by Commune' of Commune Priority1 / Commune Priority.xlsx."""
    out: dict[str, dict] = {}
    if not xlsx_path.exists():
        raise FileNotFoundError(f"Missing Commune Priority workbook: {xlsx_path}")
    wb = openpyxl.load_workbook(xlsx_path, read_only=True, data_only=True)
    sheet_name = "Beer Perf. by Commune" if "Beer Perf. by Commune" in wb.sheetnames else wb.sheetnames[-1]
    ws = wb[sheet_name]
    for row in ws.iter_rows(min_row=4, values_only=True):
        if not row or len(row) < 7 or row[3] is None:
            continue
        prov = str(row[0] or "").strip()
        dist_code_raw = row[1]
        dist_code = str(int(dist_code_raw)) if isinstance(dist_code_raw, (int, float)) else str(dist_code_raw or "").strip()
        dist_name = str(row[2] or "").strip()
        com_code_raw = row[3]
        com_code = str(int(com_code_raw)) if isinstance(com_code_raw, (int, float)) else str(com_code_raw or "").strip()
        com_name = str(row[4] or "").strip()
        grade = str(row[5] or "").strip()
        status = str(row[6] or "").strip() or "Normal"
        key = norm_code(com_code)
        if key:
            out[key] = {
                "province": prov,
                "district_code": dist_code,
                "district": dist_name,
                "commune_code": com_code,
                "commune": com_name,
                "grade": grade,
                "status": status,
            }
    wb.close()
    return out


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0088
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return round(2 * r * math.asin(math.sqrt(min(1.0, a))), 2)


def norm_code(raw: str) -> str:
    s = re.sub(r"\D+", "", str(raw or "").strip())
    return s.lstrip("0") or "0" if s else ""


def load_65_dealers(csv_path: Path) -> dict[str, dict]:
    dealers: dict[str, dict] = {}
    with csv_path.open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.reader(f)
        header = next(reader, None)
        cur_name = ""
        cur_lat = None
        cur_lon = None
        cur_reg = ""
        for row in reader:
            if not row:
                continue
            wkt = (row[0] or "").strip()
            if wkt.startswith("POINT"):
                name = (row[1] or "").strip().upper()
                m = re.search(r"POINT\s*\(\s*([-\d.]+)\s+([-\d.]+)\s*\)", wkt)
                if name and m:
                    lon, lat = float(m.group(1)), float(m.group(2))
                    cur_name, cur_lat, cur_lon, cur_reg = name, lat, lon, ""
                    dealers[name] = {"dealer": name, "lat": lat, "lon": lon, "region": ""}
            elif wkt.startswith("Region:") and cur_name:
                m_reg = re.search(r"Region:\s*(R\d+)", wkt, re.I)
                if m_reg:
                    dealers[cur_name]["region"] = m_reg.group(1).upper()
                if len(row) >= 5 and row[2] and row[3]:
                    try:
                        dealers[cur_name]["lat"] = float(row[2])
                        dealers[cur_name]["lon"] = float(row[3])
                    except ValueError:
                        pass
                if len(row) >= 5 and row[4] and re.match(r"^R\d+$", row[4].strip(), re.I):
                    dealers[cur_name]["region"] = row[4].strip().upper()
    return dealers


def main() -> None:
    communes = json.loads(COMMUNES_JSON.read_text(encoding="utf-8"))
    p516 = json.loads(PRIORITY_516_JSON.read_text(encoding="utf-8"))
    priority_excel = load_commune_priority_excel(COMMUNE_PRIORITY_XLSX)
    dealers = load_65_dealers(DEALERS_CSV)

    # Canonical Region (R1-R8) per dealer from Priority 516 dataset (most up-to-date)
    canonical_reg_by_dealer: dict[str, str] = {}
    for it in p516.get("items", []):
        dlr = str(it.get("dealer", "")).strip().upper()
        reg = str(it.get("region", "")).strip().upper()
        if dlr and reg:
            canonical_reg_by_dealer[dlr] = reg

    rows = []
    missing_dealer_coords = set()
    for cm in communes:
        raw_com_code = str(cm.get("c", "")).strip()
        key = norm_code(raw_com_code)
        xls = priority_excel.get(key)

        if xls:
            dist_code = xls["district_code"]
            district = xls["district"]
            com_code = xls["commune_code"]
            commune = xls["commune"]
            province = xls["province"] or str(cm.get("p", "")).strip()
            grade = xls["grade"]
            status = xls["status"]
        else:
            com_code = raw_com_code.lstrip("0") or raw_com_code
            dist_code = (raw_com_code[:4].lstrip("0") or raw_com_code[:4]) if len(raw_com_code) >= 4 else com_code
            district = str(cm.get("d", "")).strip()
            commune = str(cm.get("n", "")).strip()
            province = str(cm.get("p", "")).strip()
            grade = ""
            status = "Normal"

        dealer = str(cm.get("dl", "")).strip().upper()
        region = canonical_reg_by_dealer.get(dealer) or dealers.get(dealer, {}).get("region") or ""

        ct = cm.get("ct") or []
        lat = float(ct[0]) if len(ct) >= 2 else None
        lon = float(ct[1]) if len(ct) >= 2 else None

        cmfb_km = haversine_km(CMFB_LAT, CMFB_LON, lat, lon) if (lat is not None and lon is not None) else None
        cmfb_route = gmaps_route_url(CMFB_LAT, CMFB_LON, lat, lon) if (lat is not None and lon is not None) else ""

        d_info = dealers.get(dealer)
        if d_info and lat is not None and lon is not None:
            dealer_km = haversine_km(d_info["lat"], d_info["lon"], lat, lon)
            dealer_route = gmaps_route_url(d_info["lat"], d_info["lon"], lat, lon)
        else:
            dealer_km = None
            dealer_route = ""
            if dealer:
                missing_dealer_coords.add(dealer)

        rows.append({
            "region": region,
            "dealer": dealer,
            "province": province,
            "district_code": dist_code,
            "district": district,
            "commune_code": com_code,
            "commune": commune,
            "grade": grade,
            "status": status,
            "cmfb_km": cmfb_km,
            "dealer_km": dealer_km,
            "cmfb_route_url": cmfb_route,
            "dealer_route_url": dealer_route,
        })

    rows.sort(key=lambda r: (
        int(r["region"][1:]) if re.match(r"^R\d+$", r["region"]) else 99,
        r["dealer"],
        int(r["district_code"]) if r["district_code"].isdigit() else 999999,
        int(r["commune_code"]) if r["commune_code"].isdigit() else 99999999,
    ))

    first_n = sum(1 for r in rows if r["status"] == "First Priority")
    second_n = sum(1 for r in rows if r["status"] == "Second Priority")
    normal_n = sum(1 for r in rows if r["status"] not in ("First Priority", "Second Priority"))

    payload = {
        "factory": {"name": "CMFB", "lat": CMFB_LAT, "lon": CMFB_LON},
        "dealers_count": len(dealers),
        "total": len(rows),
        "first_priority": first_n,
        "second_priority": second_n,
        "normal": normal_n,
        "items": rows,
    }

    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    for p in OUT_PATHS:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
        print(f"Wrote {p} ({len(text):,} bytes)")

    missing_routes = sum(1 for r in rows if not r["cmfb_route_url"] or not r["dealer_route_url"])
    print(
        f"Total: {payload['total']} | First Priority: {first_n} | Second Priority: {second_n} | "
        f"Normal: {normal_n} | Dealers: {len(dealers)} | Missing dealer coords: {missing_dealer_coords} | "
        f"Missing routes: {missing_routes}"
    )


if __name__ == "__main__":
    main()
