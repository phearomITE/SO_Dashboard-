"""Build communes-1652-distance.json for the Performance -> 1652 Communes Distance sub-page.

Computes for all 1,652 Cambodia communes using the exact geometric center point (area-weighted
polygon centroid) from D:/Plan_SO/Commune_Boundary.kml:
- Region (R1-R8 from Commune_Boundary.kml)
- Dealer (all 65 Dealers from Commune_Boundary.kml)
- District Code & District (English, aligned with Commune Priority1 & Commune_Boundary.kml)
- Commune Code & Commune (English, aligned with Commune Priority1 & Commune_Boundary.kml)
- Status ("First Priority" | "Second Priority" | "Normal" from Commune Priority1)
- From CMFB to Commune (km, from Factory 11.49108, 104.897841 to commune boundary center)
- From Dealer to Commune (km, from d:/Plan_SO/Location_all 65 Dealer.csv to commune boundary center)
- Google Maps Route CMFB & Google Maps Route Dealer (driving directions URLs to commune center)
"""

from __future__ import annotations

import csv
import json
import math
import re
import time
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
import openpyxl

ROOT = Path(__file__).resolve().parent.parent
COMMUNE_BOUNDARY_KML = Path(r"D:\Plan_SO\Commune_Boundary.kml")
COMMUNE_PRIORITY_XLSX = ROOT / "data" / "Commune Priority.xlsx"
DEALERS_CSV = Path(r"d:\Plan_SO\Location_all 65 Dealer.csv")

CMFB_LAT = 11.49108
CMFB_LON = 104.897841

OUT_PATHS = [
    ROOT / "app" / "static" / "communes-1652-distance.json",
    ROOT / "cloudflare_worker" / "public" / "static" / "communes-1652-distance.json",
]

KML_NS = {"k": "http://www.opengis.net/kml/2.2"}


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0088
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return round(2 * r * math.asin(math.sqrt(min(1.0, a))), 2)


def gmaps_route_url(lat1: float, lon1: float, lat2: float, lon2: float) -> str:
    return (
        f"https://www.google.com/maps/dir/?api=1"
        f"&origin={lat1:.6f},{lon1:.6f}"
        f"&destination={lat2:.6f},{lon2:.6f}"
        f"&travelmode=driving"
    )


def osrm_table_distances_km(
    origin_lat: float,
    origin_lon: float,
    dests: list[tuple[float, float]],
    batch_size: int = 75,
) -> list[float | None]:
    """Query OSRM /table/v1/driving for real road driving distances (km) from one origin to many destinations."""
    results: list[float | None] = [None] * len(dests)
    for start in range(0, len(dests), batch_size):
        chunk = dests[start : start + batch_size]
        coords = [f"{origin_lon:.6f},{origin_lat:.6f}"] + [f"{lon:.6f},{lat:.6f}" for lat, lon in chunk]
        dst_indices = ";".join(str(i) for i in range(1, len(chunk) + 1))
        url = (
            f"https://router.project-osrm.org/table/v1/driving/{';'.join(coords)}"
            f"?sources=0&destinations={dst_indices}&annotations=distance"
        )
        ok = False
        for attempt in range(3):
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "SO-Alert-Dashboard/1.0"})
                with urllib.request.urlopen(req, timeout=25) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                dists = (data.get("distances") or [[]])[0]
                for i, meters in enumerate(dists):
                    if meters is not None:
                        results[start + i] = round(float(meters) / 1000.0, 2)
                ok = True
                break
            except Exception as exc:
                if attempt == 2:
                    print(f"  [warn] OSRM table batch {start} failed: {exc}")
                time.sleep(0.8 * (attempt + 1))
        if ok:
            time.sleep(0.12)
    return results


def norm_code(raw: str) -> str:
    s = re.sub(r"\D+", "", str(raw or "").strip())
    return s.lstrip("0") or "0" if s else ""


def ring_area_and_centroid(pts: list[tuple[float, float]]) -> tuple[float, float, float]:
    """Return (abs_area, centroid_lon, centroid_lat) for a polygon ring [(lon, lat), ...]."""
    if len(pts) < 3:
        if not pts:
            return 0.0, 0.0, 0.0
        return 0.0, sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts)

    if pts[0] != pts[-1]:
        pts = pts + [pts[0]]

    cross_sum = 0.0
    cx_sum = 0.0
    cy_sum = 0.0
    for i in range(len(pts) - 1):
        x0, y0 = pts[i]
        x1, y1 = pts[i + 1]
        cross = x0 * y1 - x1 * y0
        cross_sum += cross
        cx_sum += (x0 + x1) * cross
        cy_sum += (y0 + y1) * cross

    area = 0.5 * cross_sum
    if abs(area) < 1e-12:
        uniq = pts[:-1]
        return 0.0, sum(p[0] for p in uniq) / len(uniq), sum(p[1] for p in uniq) / len(uniq)
    return abs(area), cx_sum / (6.0 * area), cy_sum / (6.0 * area)


def placemark_boundary_center(pm: ET.Element) -> tuple[float | None, float | None]:
    """Compute area-weighted geometric center (lat, lon) across all outer rings of a Placemark."""
    total_area = 0.0
    weighted_lon = 0.0
    weighted_lat = 0.0
    fallback_pts: list[tuple[float, float]] = []

    for coords_el in pm.findall(".//k:outerBoundaryIs/k:LinearRing/k:coordinates", KML_NS):
        raw = (coords_el.text or "").strip()
        if not raw:
            continue
        pts: list[tuple[float, float]] = []
        for token in raw.split():
            parts = token.split(",")
            if len(parts) >= 2:
                try:
                    lon = float(parts[0])
                    lat = float(parts[1])
                    pts.append((lon, lat))
                except ValueError:
                    continue
        if not pts:
            continue
        fallback_pts.extend(pts)
        area, clon, clat = ring_area_and_centroid(pts)
        if area > 0:
            total_area += area
            weighted_lon += clon * area
            weighted_lat += clat * area

    if total_area > 0:
        return round(weighted_lat / total_area, 6), round(weighted_lon / total_area, 6)
    if fallback_pts:
        return (
            round(sum(p[1] for p in fallback_pts) / len(fallback_pts), 6),
            round(sum(p[0] for p in fallback_pts) / len(fallback_pts), 6),
        )
    return None, None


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


def load_65_dealers(csv_path: Path) -> dict[str, dict]:
    dealers: dict[str, dict] = {}
    with csv_path.open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.reader(f)
        next(reader, None)
        cur_name = ""
        for row in reader:
            if not row:
                continue
            wkt = (row[0] or "").strip()
            if wkt.startswith("POINT"):
                name = (row[1] or "").strip().upper()
                m = re.search(r"POINT\s*\(\s*([-\d.]+)\s+([-\d.]+)\s*\)", wkt)
                if name and m:
                    lon, lat = float(m.group(1)), float(m.group(2))
                    cur_name = name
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
    if not COMMUNE_BOUNDARY_KML.exists():
        raise FileNotFoundError(f"Missing KML boundary file: {COMMUNE_BOUNDARY_KML}")

    priority_excel = load_commune_priority_excel(COMMUNE_PRIORITY_XLSX)
    dealers = load_65_dealers(DEALERS_CSV)
    root = ET.fromstring(COMMUNE_BOUNDARY_KML.read_text(encoding="utf-8"))

    rows = []
    missing_dealer_coords = set()
    missing_centers = 0

    for pm in root.findall(".//k:Placemark", KML_NS):
        sd = {el.attrib.get("name", ""): (el.text or "").strip() for el in pm.findall(".//k:SimpleData", KML_NS)}
        raw_com_code = sd.get("COM_CODE", "")
        key = norm_code(raw_com_code)
        xls = priority_excel.get(key)

        region = sd.get("REGION", "").upper()
        dealer = sd.get("DEALER", "").upper()

        if xls:
            dist_code = xls["district_code"]
            district = xls["district"]
            com_code = xls["commune_code"]
            commune = xls["commune"]
            province = xls["province"] or sd.get("PRO_NAME", "")
            grade = xls["grade"]
            status = xls["status"]
        else:
            com_code = raw_com_code.lstrip("0") or raw_com_code
            raw_dis_code = sd.get("DIS_CODE", "")
            dist_code = raw_dis_code.lstrip("0") or raw_dis_code
            district = sd.get("DIS_NAME", "")
            commune = sd.get("COM_NAME", "")
            province = sd.get("PRO_NAME", "")
            grade = ""
            status = "Normal"

        lat, lon = placemark_boundary_center(pm)
        if lat is None or lon is None:
            missing_centers += 1

        cmfb_air_km = haversine_km(CMFB_LAT, CMFB_LON, lat, lon) if (lat is not None and lon is not None) else None
        cmfb_route = gmaps_route_url(CMFB_LAT, CMFB_LON, lat, lon) if (lat is not None and lon is not None) else ""

        d_info = dealers.get(dealer)
        if d_info and lat is not None and lon is not None:
            dealer_air_km = haversine_km(d_info["lat"], d_info["lon"], lat, lon)
            dealer_route = gmaps_route_url(d_info["lat"], d_info["lon"], lat, lon)
        else:
            dealer_air_km = None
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
            "center_lat": lat,
            "center_lon": lon,
            "cmfb_km": cmfb_air_km,
            "dealer_km": dealer_air_km,
            "cmfb_route_url": cmfb_route,
            "dealer_route_url": dealer_route,
        })

    # Compute REAL road driving distances via OSRM /table/v1/driving
    print("Querying OSRM road distances: CMFB -> 1,652 communes...")
    valid_idx = [i for i, r in enumerate(rows) if r["center_lat"] is not None and r["center_lon"] is not None]
    cmfb_dests = [(rows[i]["center_lat"], rows[i]["center_lon"]) for i in valid_idx]
    cmfb_road = osrm_table_distances_km(CMFB_LAT, CMFB_LON, cmfb_dests)
    cmfb_road_ok = 0
    for idx, km in zip(valid_idx, cmfb_road):
        if km is not None:
            rows[idx]["cmfb_km"] = km
            cmfb_road_ok += 1

    print("Querying OSRM road distances: 65 Dealers -> assigned communes...")
    by_dealer: dict[str, list[int]] = {}
    for i, r in enumerate(rows):
        if r["dealer"] and r["center_lat"] is not None and r["center_lon"] is not None:
            by_dealer.setdefault(r["dealer"], []).append(i)
    dealer_road_ok = 0
    for dlr, idxs in sorted(by_dealer.items()):
        d_info = dealers.get(dlr)
        if not d_info:
            continue
        dests = [(rows[i]["center_lat"], rows[i]["center_lon"]) for i in idxs]
        dlr_road = osrm_table_distances_km(d_info["lat"], d_info["lon"], dests)
        for idx, km in zip(idxs, dlr_road):
            if km is not None:
                rows[idx]["dealer_km"] = km
                dealer_road_ok += 1
    print(f"OSRM road distances computed: CMFB {cmfb_road_ok}/{len(rows)} | Dealer {dealer_road_ok}/{len(rows)}")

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
        "source": "Commune_Boundary.kml (area-weighted polygon centroid) + Commune Priority1 + Location_all 65 Dealer.csv",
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
    avg_cmfb = round(sum(r["cmfb_km"] for r in rows if r["cmfb_km"] is not None) / len(rows), 2)
    avg_dlr = round(sum(r["dealer_km"] for r in rows if r["dealer_km"] is not None) / len(rows), 2)
    print(
        f"Total: {payload['total']} | First Priority: {first_n} | Second Priority: {second_n} | "
        f"Normal: {normal_n} | Dealers: {len(dealers)} | Missing centers: {missing_centers} | "
        f"Missing dealer coords: {missing_dealer_coords} | Missing routes: {missing_routes} | "
        f"Avg CMFB: {avg_cmfb} km | Avg Dealer: {avg_dlr} km"
    )


if __name__ == "__main__":
    main()
