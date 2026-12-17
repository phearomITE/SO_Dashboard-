"""Build communes-1652-distance.json for the Performance -> 1652 Communes Distance sub-page.

Computes for all 1,652 Cambodia communes:
- Region (canonical R1-R8)
- Dealer (all 65 Dealers)
- District Code & District
- Commune Code & Commune
- Status ("Priority 516" vs "Normal")
- From CMFB to Commune (km, from Factory 11.49108, 104.897841)
- From Dealer to Commune (km, from d:/Plan_SO/Location_all 65 Dealer.csv)
"""

from __future__ import annotations

import csv
import json
import math
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COMMUNES_JSON = ROOT / "app" / "static" / "cambodia-communes.json"
PRIORITY_516_JSON = ROOT / "app" / "static" / "commune-priority-516.json"
DEALERS_CSV = Path(r"d:\Plan_SO\Location_all 65 Dealer.csv")

CMFB_LAT = 11.49108
CMFB_LON = 104.897841

OUT_PATHS = [
    ROOT / "app" / "static" / "communes-1652-distance.json",
    ROOT / "cloudflare_worker" / "public" / "static" / "communes-1652-distance.json",
]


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
    dealers = load_65_dealers(DEALERS_CSV)

    # Canonical Region (R1-R8) per dealer from Priority 516 dataset (most up-to-date)
    canonical_reg_by_dealer: dict[str, str] = {}
    priority_codes: set[str] = set()
    for it in p516.get("items", []):
        c = norm_code(it.get("com_code", ""))
        if c:
            priority_codes.add(c)
        dlr = str(it.get("dealer", "")).strip().upper()
        reg = str(it.get("region", "")).strip().upper()
        if dlr and reg:
            canonical_reg_by_dealer[dlr] = reg

    rows = []
    missing_dealer_coords = set()
    for cm in communes:
        com_code = str(cm.get("c", "")).strip()
        dist_code = com_code[:4] if len(com_code) >= 4 else com_code
        district = str(cm.get("d", "")).strip()
        commune = str(cm.get("n", "")).strip()
        province = str(cm.get("p", "")).strip()
        dealer = str(cm.get("dl", "")).strip().upper()
        region = canonical_reg_by_dealer.get(dealer) or dealers.get(dealer, {}).get("region") or ""
        is_p516 = norm_code(com_code) in priority_codes
        status = "Priority 516" if is_p516 else "Normal"

        ct = cm.get("ct") or []
        lat = float(ct[0]) if len(ct) >= 2 else None
        lon = float(ct[1]) if len(ct) >= 2 else None

        cmfb_km = haversine_km(CMFB_LAT, CMFB_LON, lat, lon) if (lat is not None and lon is not None) else None

        d_info = dealers.get(dealer)
        if d_info and lat is not None and lon is not None:
            dealer_km = haversine_km(d_info["lat"], d_info["lon"], lat, lon)
        else:
            dealer_km = None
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
            "status": status,
            "cmfb_km": cmfb_km,
            "dealer_km": dealer_km,
        })

    rows.sort(key=lambda r: (
        int(r["region"][1:]) if re.match(r"^R\d+$", r["region"]) else 99,
        r["dealer"],
        r["district_code"],
        r["commune_code"],
    ))

    payload = {
        "factory": {"name": "CMFB", "lat": CMFB_LAT, "lon": CMFB_LON},
        "dealers_count": len(dealers),
        "total": len(rows),
        "priority_516": sum(1 for r in rows if r["status"] == "Priority 516"),
        "normal": sum(1 for r in rows if r["status"] != "Priority 516"),
        "items": rows,
    }

    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    for p in OUT_PATHS:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
        print(f"Wrote {p} ({len(text):,} bytes)")

    print(
        f"Total: {payload['total']} | Priority 516: {payload['priority_516']} | "
        f"Normal: {payload['normal']} | Dealers loaded: {len(dealers)} | Missing dealer coords: {missing_dealer_coords}"
    )


if __name__ == "__main__":
    main()
