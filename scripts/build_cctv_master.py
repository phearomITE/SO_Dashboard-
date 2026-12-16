"""Build cctv-master.json (from Master Data of CCTV(12.2026).xlsx)
and cctv-attendance-seed.json (from Daily Attendance Report on 02.December.2026.xlsx).

Outputs are written to both app/static/ and cloudflare_worker/public/static/.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import re
from pathlib import Path
from typing import Any

import openpyxl

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
MASTER_XLSX = DATA_DIR / "Master Data of CCTV(12.2026).xlsx"
DAILY_XLSX = DATA_DIR / "Daily Attendance Report on 02.December.2026.xlsx"
COMMUNES_JSON = ROOT / "app" / "static" / "cambodia-communes.json"

OUT_DIRS = [
    ROOT / "app" / "static",
    ROOT / "cloudflare_worker" / "public" / "static",
]


def parse_lat_lon(raw: Any) -> tuple[float | None, float | None]:
    s = str(raw or "").strip()
    if not s:
        return None, None
    nums = re.findall(r"-?\d+(?:\.\d+)?", s)
    if len(nums) < 2:
        return None, None
    lat, lon = float(nums[0]), float(nums[1])
    if lat > 90 or (lat > 50 and lon < 50):
        lat, lon = lon, lat
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return None, None
    return round(lat, 6), round(lon, 6)


def point_in_flat_ring(lon: float, lat: float, ring: list[float]) -> bool:
    inside = False
    n = len(ring) // 2
    if n < 3:
        return False
    j = n - 1
    for i in range(n):
        xi, yi = ring[2 * i], ring[2 * i + 1]
        xj, yj = ring[2 * j], ring[2 * j + 1]
        if ((yi > lat) != (yj > lat)) and (lon < (xj - xi) * (lat - yi) / (yj - yi + 1e-15) + xi):
            inside = not inside
        j = i
    return inside


class CommuneLookup:
    def __init__(self, communes_path: Path):
        self.communes = json.loads(communes_path.read_text(encoding="utf-8"))
        self.cache: dict[tuple[float, float], tuple[str, str, str]] = {}

    def resolve(self, lat: float | None, lon: float | None) -> tuple[str, str, str]:
        if lat is None or lon is None:
            return "", "", ""
        key = (round(lat, 5), round(lon, 5))
        if key in self.cache:
            return self.cache[key]

        # 1) Exact point-in-polygon check
        for cm in self.communes:
            b = cm.get("b")
            if b and len(b) == 4:
                if not (b[0] <= lon <= b[2] and b[1] <= lat <= b[3]):
                    continue
            for ring in cm.get("r") or []:
                if point_in_flat_ring(lon, lat, ring):
                    res = (cm.get("p", ""), cm.get("d", ""), cm.get("n", ""))
                    self.cache[key] = res
                    return res

        # 2) Nearest centroid fallback (within ~15 km)
        best = None
        best_dist = float("inf")
        for cm in self.communes:
            ct = cm.get("ct")
            if not ct or len(ct) < 2:
                continue
            dlat = lat - ct[0]
            dlon = lon - ct[1]
            dist = math.hypot(dlat, dlon)
            if dist < best_dist:
                best_dist = dist
                best = cm
        if best and best_dist <= 0.15:
            res = (best.get("p", ""), best.get("d", ""), best.get("n", ""))
        else:
            res = ("", "", "")
        self.cache[key] = res
        return res


def fmt_date_str(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, (dt.datetime, dt.date)):
        return val.strftime("%Y-%m-%d")
    s = str(val).strip()
    if not s or s.upper() == "N/A":
        return s
    m = re.match(r"^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$", s)
    if m:
        return f"{m.group(3)}-{int(m.group(2)):02d}-{int(m.group(1)):02d}"
    return s


def fmt_master_date(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, (dt.datetime, dt.date)):
        return val.strftime("%d.%m.%Y")
    return str(val).strip()


def build_master(lookup: CommuneLookup) -> dict[str, Any]:
    wb = openpyxl.load_workbook(MASTER_XLSX, data_only=True)
    ws = wb["Master"]
    headers = [str(ws.cell(1, c).value or "").strip().lower() for c in range(1, ws.max_column + 1)]

    def col_idx(candidates: list[str]) -> int:
        for cand in candidates:
            for idx, h in enumerate(headers):
                if h == cand:
                    return idx + 1
        for cand in candidates:
            for idx, h in enumerate(headers):
                if cand in h:
                    return idx + 1
        return -1

    c_sno = col_idx(["s no.", "s no", "no."])
    c_rep = col_idx(["reporting date"])
    c_bu = col_idx(["bu"])
    c_loc_class = col_idx(["location classification"])
    c_loc = col_idx(["location"])
    c_sub = col_idx(["sub-location", "sub location"])
    c_phys = col_idx(["physical location"])
    c_asset = col_idx(["asset code"])
    c_cam_type = col_idx(["camera type"])
    c_brand = col_idx(["cctv brand", "brand"])
    c_qty = col_idx(["qty", "quantity"])
    c_dev = col_idx(["device type"])
    c_insp_date = col_idx(["inspection date"])
    c_insp_by = col_idx(["inspected by"])
    c_status = col_idx(["status"])
    c_map = col_idx(["map", "gps", "coordinates"])
    c_rem = col_idx(["remarks", "remark"])

    def get(row: int, col: int) -> Any:
        return ws.cell(row, col).value if col > 0 else None

    items = []
    for r in range(2, ws.max_row + 1):
        bu = str(get(r, c_bu) or "").strip()
        sub = str(get(r, c_sub) or "").strip()
        asset = str(get(r, c_asset) or "").strip()
        if not asset and not bu and not sub:
            continue
        map_raw = str(get(r, c_map) or "").strip()
        lat, lon = parse_lat_lon(map_raw)
        prov, dist, comm = lookup.resolve(lat, lon)
        qty_raw = get(r, c_qty)
        try:
            qty = int(float(qty_raw)) if qty_raw is not None else 1
        except (TypeError, ValueError):
            qty = 1
        # Master baseline: all cameras start as Working; daily Detail uploads mark Not Working cameras
        status = "Working"
        items.append({
            "sno": str(get(r, c_sno) or "").strip(),
            "reporting_date": fmt_master_date(get(r, c_rep)),
            "bu": bu,
            "location_class": str(get(r, c_loc_class) or "").strip(),
            "location": str(get(r, c_loc) or "").strip(),
            "sub_location": sub,
            "physical_location": str(get(r, c_phys) or "").strip(),
            "asset_code": asset,
            "camera_type": str(get(r, c_cam_type) or "").strip(),
            "brand": str(get(r, c_brand) or "").strip(),
            "qty": qty if qty > 0 else 1,
            "device_type": str(get(r, c_dev) or "").strip(),
            "inspection_date": fmt_master_date(get(r, c_insp_date)),
            "inspected_by": str(get(r, c_insp_by) or "").strip(),
            "status": status,
            "map_raw": map_raw,
            "lat": lat,
            "lon": lon,
            "remarks": str(get(r, c_rem) or "").strip(),
            "province": prov,
            "district": dist,
            "commune": comm,
        })

    return {
        "updated_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": MASTER_XLSX.name,
        "total": len(items),
        "items": items,
    }


def build_daily_seed(master_total: int) -> dict[str, Any]:
    wb = openpyxl.load_workbook(DAILY_XLSX, data_only=True)

    # 1) Parse Total Camera All BU sheet if present
    bu_summary = []
    total_cameras = 0
    total_working = 0
    total_not_working = 0
    if "Total Camera All BU" in wb.sheetnames:
        ws_sum = wb["Total Camera All BU"]
        for r in range(4, ws_sum.max_row + 1):
            no_val = ws_sum.cell(r, 2).value
            cc = str(ws_sum.cell(r, 3).value or "").strip()
            qty = ws_sum.cell(r, 4).value
            wrk = ws_sum.cell(r, 5).value
            nw = ws_sum.cell(r, 6).value
            if not cc:
                continue
            if "total" in cc.lower():
                total_cameras = int(qty or 0)
                total_working = int(wrk or 0)
                total_not_working = int(nw or 0)
                continue
            if no_val is not None:
                bu_summary.append({
                    "bu": cc,
                    "total": int(qty or 0),
                    "working": int(wrk or 0),
                    "not_working": int(nw or 0),
                })

    # 2) Parse Detail sheet
    ws_det = wb["Detail"]
    details = []
    last_cc = ""
    last_bu = ""
    report_date = ""
    reporter = ""

    for r in range(5, ws_det.max_row + 1):
        no_val = ws_det.cell(r, 2).value
        dt_val = ws_det.cell(r, 3).value
        cc_val = ws_det.cell(r, 4).value
        bu_val = ws_det.cell(r, 5).value
        loc_val = ws_det.cell(r, 6).value
        code_val = ws_det.cell(r, 7).value
        brand_val = ws_det.cell(r, 8).value
        nw_val = ws_det.cell(r, 9).value
        broken_val = ws_det.cell(r, 10).value
        check_val = ws_det.cell(r, 11).value
        period_val = ws_det.cell(r, 12).value
        comp_val = ws_det.cell(r, 13).value
        status_val = ws_det.cell(r, 14).value
        prob_val = ws_det.cell(r, 15).value
        resp_val = ws_det.cell(r, 16).value
        fix_val = ws_det.cell(r, 17).value

        # Detect footer row
        if isinstance(no_val, str) and no_val.strip().lower() in {"date", "total", "all bus"}:
            if isinstance(prob_val, str) and "reporter" in prob_val.lower():
                reporter = prob_val.split(":", 1)[-1].strip()
            continue

        # Only accept numeric row numbers
        try:
            row_no = int(float(no_val))
        except (TypeError, ValueError):
            continue

        code_s = str(code_val or "").strip()
        if not code_s or code_s.lower() in {"before repair", "total"}:
            continue

        if cc_val is not None and str(cc_val).strip():
            last_cc = str(cc_val).strip()
        if bu_val is not None and str(bu_val).strip():
            last_bu = str(bu_val).strip()

        date_iso = fmt_date_str(dt_val)
        if date_iso and not report_date:
            report_date = date_iso

        try:
            nw_num = int(float(nw_val)) if nw_val is not None else 1
        except (TypeError, ValueError):
            nw_num = 1

        try:
            period_num = int(float(period_val)) if period_val is not None else 0
        except (TypeError, ValueError):
            period_num = 0

        details.append({
            "no": row_no,
            "date": date_iso or report_date,
            "company_code": last_cc,
            "name_of_bu": last_bu,
            "location": str(loc_val or "").strip(),
            "code_no": code_s,
            "brand": str(brand_val or "").strip(),
            "not_working": nw_num,
            "broken_day": fmt_date_str(broken_val),
            "check_day": fmt_date_str(check_val),
            "repair_period": period_num,
            "complete_date": fmt_date_str(comp_val),
            "status_text": str(status_val or "").strip(),
            "problem": str(prob_val or "").strip(),
            "responsible": str(resp_val or "").strip(),
            "fix_repair": str(fix_val or "").strip(),
        })

    if not report_date:
        report_date = "2026-12-02"
    detail_nw_sum = sum(d["not_working"] for d in details)
    total_cameras = master_total if master_total > 0 else max(total_cameras, detail_nw_sum)
    total_not_working = detail_nw_sum
    total_working = max(0, total_cameras - total_not_working)

    now_iso = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    report = {
        "id": f"{report_date}_morning",
        "date": report_date,
        "shift": "morning",
        "source": DAILY_XLSX.name,
        "uploaded_at": now_iso,
        "reporter": reporter,
        "total_cameras": total_cameras,
        "working": total_working,
        "not_working": total_not_working,
        "detail_not_working": len(details),
        "bu_summary": bu_summary,
        "details": details,
    }

    return {
        "updated_at": now_iso,
        "reports": [report],
    }


def main() -> None:
    lookup = CommuneLookup(COMMUNES_JSON)
    master = build_master(lookup)
    seed = build_daily_seed(master["total"])

    for out_dir in OUT_DIRS:
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "cctv-master.json").write_text(
            json.dumps(master, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        (out_dir / "cctv-attendance-seed.json").write_text(
            json.dumps(seed, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        print(f"Wrote {out_dir / 'cctv-master.json'} ({master['total']} cameras)")
        print(
            f"Wrote {out_dir / 'cctv-attendance-seed.json'} "
            f"({len(seed['reports'])} report, {len(seed['reports'][0]['details'])} detail issues)"
        )

    geocoded = sum(1 for x in master["items"] if x["province"])
    print(f"Master geocoded: {geocoded}/{master['total']} cameras with province/district/commune")


if __name__ == "__main__":
    main()
