import json
import asyncio
import re
import time
import xml.etree.ElementTree as ET
from functools import lru_cache
from pathlib import Path
from urllib.parse import parse_qs,urlparse
import httpx
import openpyxl
from shapely.geometry import Point,Polygon,shape
from shapely.validation import make_valid
from app.config import DATA
from app.db import Plan,Roster,state
from sqlalchemy import select
from app.config import REVERSE_GEOCODING_ENABLED,REVERSE_GEOCODING_URL,REVERSE_GEOCODING_USER_AGENT,ROUTING_ENABLED,ROUTING_URL,ROUTING_USER_AGENT,ROUTING_TIMEOUT_SECONDS
from app.english_geo import commune_centroid, normalize_checkin_geo as _fast_english_geo

_DEFAULT_DATA = DATA
_cache=None

# The project operates only in Cambodia.  A small margin is intentional so
# valid pins close to the national border are not rejected by rounding.
CAMBODIA_BOUNDS=(9.80,14.75,102.30,107.70)

def is_cambodia_coordinate(lat,lon):
    try:
        lat=float(lat);lon=float(lon)
    except (TypeError,ValueError):return False
    south,north,west,east=CAMBODIA_BOUNDS
    return south<=lat<=north and west<=lon<=east

def coordinates_from_text(text):
    """Read coordinates from Google Maps q/ll URLs or a plain lat,lon pair."""
    raw=str(text or '')
    for url in re.findall(r'https?://\S+',raw):
        try:
            query=parse_qs(urlparse(url.rstrip('.,)>')).query)
            pair=(query.get('q') or query.get('ll') or [''])[0]
            m=re.fullmatch(r'\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*',pair)
            if m:return valid_coordinates(float(m.group(1)),float(m.group(2)))
        except (ValueError,IndexError):pass
    # A plain pair must contain decimal precision on both values.  Requiring
    # this prevents report dates such as "09,10,2026" from becoming a fake
    # pin at 9,10 (Nigeria).
    m=re.search(r'(?<![\d.])(-?\d{1,2}\.\d{4,})\s*,\s*(-?\d{1,3}\.\d{4,})(?![\d.])',raw)
    return valid_coordinates(float(m.group(1)),float(m.group(2))) if m else None

def valid_coordinates(lat,lon):
    if -90 <= lat <= 90 and -180 <= lon <= 180:return lat,lon
    return None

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
def _load_english_location_master():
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
                        by_district_code[d_code4] = {"province": p_en_s, "district": d_en_s, "district_code": d_code4, "province_code": p_code2}
                        by_district_code[d_code4.lstrip("0")] = by_district_code[d_code4]
                    if p_code2:
                        by_province_code[p_code2] = p_en_s
                        by_province_code[p_code2.lstrip("0")] = p_en_s
                    if dlr and dlr not in by_dealer:
                        by_dealer[dlr] = entry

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
    }


def to_english_location(value: str | None) -> str:
    """Convert any Cambodia location string (Province, District, Commune, Village) to English letters only."""
    raw = str(value or "").strip()
    if not raw or raw in ("-", "—", "–", "None", "null"):
        return ""
    # Extract bracketed district if in 'ឃុំគារ [ស្រុកមោងឬស្សី]' format
    if "[" in raw and "]" in raw and re.search(r"[\u1780-\u17ff]", raw):
        m = re.search(r"\[([^\]]+)\]", raw)
        if m:
            raw = m.group(1).strip()
    maps = _load_english_location_master()
    kh_to_en = maps["kh_to_en"]
    norm_raw = raw.replace("ឬ", "ឫ").replace("ឮ", "ឭ")
    if norm_raw in kh_to_en:
        return kh_to_en[norm_raw]
    key = _norm_kh_key(norm_raw)
    if key and key in kh_to_en:
        return kh_to_en[key]
    # Check if numeric code was stored in district/province/commune
    if raw.isdigit():
        if raw in maps["by_commune_code"]:
            return maps["by_commune_code"][raw]["commune"]
        if raw in maps["by_district_code"]:
            return maps["by_district_code"][raw]["district"]
        if raw in maps["by_province_code"]:
            return maps["by_province_code"][raw]
    # If already purely Latin/English, clean & return
    if not re.search(r"[\u1780-\u17ff]", raw):
        return re.sub(r"\s+", " ", raw).strip(" ,;-")
    # If mixed English + Khmer (e.g. "Moung Ruessei (ស្រុកមោងឬស្សី)"), keep the English part
    latin_only = re.sub(r"[\u1780-\u17ff]+", " ", raw)
    latin_only = re.sub(r"\(\s*\)|\[\s*\]", " ", latin_only)
    latin_clean = re.sub(r"\s+", " ", latin_only).strip(" ,;-/()")
    if len(re.findall(r"[A-Za-z]", latin_clean)) >= 2:
        return latin_clean
    # Romanize pure Khmer text (e.g. Village names like 'ភូមិគារ') to English letters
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
    roman = re.sub(r"\s+", " ", "".join(out)).strip().title()
    return roman


def normalize_checkin_geo(lat=None, lon=None, province="", district="", commune="", village="", commune_code="", district_code="", dealer="") -> dict[str, str]:
    """Guarantee non-empty English Province, District, Commune, and Village for any Cambodia check-in."""
    maps = _load_english_location_master()
    c_code = re.sub(r"[^0-9]", "", str(commune_code or ""))
    d_code = re.sub(r"[^0-9]", "", str(district_code or ""))
    entry = None
    if c_code:
        entry = maps["by_commune_code"].get(c_code.zfill(6)) or maps["by_commune_code"].get(c_code.lstrip("0"))
    if entry:
        prov_en = entry["province"]
        dist_en = entry["district"]
        comm_en = entry["commune"]
        c_code = entry["commune_code"]
        d_code = entry["district_code"]
    else:
        prov_en = to_english_location(province)
        dist_en = to_english_location(district)
        comm_en = to_english_location(commune)
        if d_code and not dist_en:
            d_entry = maps["by_district_code"].get(d_code.zfill(4)) or maps["by_district_code"].get(d_code.lstrip("0"))
            if d_entry:
                dist_en = d_entry["district"]
                if not prov_en:
                    prov_en = d_entry["province"]

    if not (prov_en and dist_en and comm_en) and is_cambodia_coordinate(lat, lon):
        try:
            loc = locate(float(lat), float(lon))
            if not loc.get("geo_issue"):
                prov_en = prov_en or loc.get("province", "")
                dist_en = dist_en or loc.get("district", "")
                comm_en = comm_en or loc.get("commune", "")
                c_code = c_code or loc.get("commune_code", "")
                d_code = d_code or loc.get("district_code", "")
                village = village or loc.get("village", "")
        except Exception:
            pass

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


def online_address(payload):
    address=payload.get('address') or {}
    def pick(*keys):return next((str(address[k]).strip() for k in keys if address.get(k)), '')
    return {
        'province':to_english_location(pick('state','province','city')),
        'district':to_english_location(pick('city_district','district','county','town','municipality')),
        'commune':to_english_location(pick('suburb','quarter','municipality','town','village','neighbourhood','hamlet')),
        'village':to_english_location(pick('village','hamlet','neighbourhood','quarter')),
        'commune_code':'',
        'display_name':str(payload.get('display_name') or ''),
        'geo_source':'OpenStreetMap Nominatim',
        'geo_issue':'Online reverse geocode; no official commune boundary code',
    }

async def reverse_online(lat,lon,lock,last_request):
    if not is_cambodia_coordinate(lat,lon):return {'geo_issue':'Coordinate outside Cambodia','geo_source':'Rejected'}
    if not REVERSE_GEOCODING_ENABLED:return {'geo_issue':'Online reverse geocoding disabled'}
    async with lock:
        delay=max(0,1.05-(time.monotonic()-last_request[0]))
        if delay:await asyncio.sleep(delay)
        try:
            async with httpx.AsyncClient(timeout=15,headers={'User-Agent':REVERSE_GEOCODING_USER_AGENT}) as client:
                response=await client.get(REVERSE_GEOCODING_URL,params={'format':'jsonv2','lat':lat,'lon':lon,'zoom':18,'addressdetails':1,'accept-language':'en'})
                response.raise_for_status();payload=response.json()
            return online_address(payload)
        except (httpx.HTTPError,ValueError,TypeError) as exc:
            return {'geo_issue':f'Online reverse geocoding failed: {type(exc).__name__}'}
        finally:last_request[0]=time.monotonic()

async def road_distance_km(start_lat,start_lon,end_lat,end_lon,lock,last_request,include_geometry=False):
    """Return OSRM/OpenStreetMap driving distance, never a straight-line estimate."""
    if not is_cambodia_coordinate(start_lat,start_lon) or not is_cambodia_coordinate(end_lat,end_lon):
        return (None,'Coordinate outside Cambodia',[]) if include_geometry else (None,'Coordinate outside Cambodia')
    if not ROUTING_ENABLED:return (None,'Road routing disabled',[]) if include_geometry else (None,'Road routing disabled')
    async with lock:
        delay=max(0,1.0-(time.monotonic()-last_request[0]))
        if delay:await asyncio.sleep(delay)
        coordinates=f'{start_lon:.7f},{start_lat:.7f};{end_lon:.7f},{end_lat:.7f}'
        try:
            async with httpx.AsyncClient(timeout=ROUTING_TIMEOUT_SECONDS,headers={'User-Agent':ROUTING_USER_AGENT}) as client:
                response=await client.get(f'{ROUTING_URL}/route/v1/driving/{coordinates}',params={'overview':'full' if include_geometry else 'false','geometries':'geojson','alternatives':'false','steps':'false'})
                response.raise_for_status();payload=response.json()
            routes=payload.get('routes') or []
            if payload.get('code')!='Ok' or not routes:return (None,'No drivable road route found',[]) if include_geometry else (None,'No drivable road route found')
            meters=float(routes[0]['distance'])
            if meters<0:return (None,'Road routing returned an invalid distance',[]) if include_geometry else (None,'Road routing returned an invalid distance')
            import math
            p1,p2=math.radians(float(start_lat)),math.radians(float(end_lat))
            dp,dl=math.radians(float(end_lat)-float(start_lat)),math.radians(float(end_lon)-float(start_lon))
            hv_km=2*6371.0088*math.asin(min(1.0,math.sqrt(math.sin(dp/2)**2+math.cos(p1)*math.cos(p2)*math.sin(dl/2)**2)))
            km=round(meters/1000,2)
            if hv_km<0.05 and km>0.5:km=round(hv_km,2)
            result=(max(0.01,km),'')
            if not include_geometry:return result
            raw=(routes[0].get('geometry') or {}).get('coordinates') or []
            geometry=[[round(float(x[0]),7),round(float(x[1]),7)] for x in raw if isinstance(x,(list,tuple)) and len(x)>=2]
            return result+(geometry,)
        except (httpx.HTTPError,ValueError,TypeError,KeyError) as exc:
            result=(None,f'Road routing failed: {type(exc).__name__}')
            return result+([],) if include_geometry else result
        finally:last_request[0]=time.monotonic()

def load_boundaries():
    global _cache
    files=sorted((DATA/'boundaries').glob('*.kml'))+sorted((DATA/'boundaries').glob('*.geojson'))
    fingerprint=tuple((str(p),p.stat().st_mtime_ns) for p in files)
    if _cache and _cache[0]==fingerprint:return _cache[1]
    out=[]
    for p in files:
        if p.suffix=='.geojson':
            for f in json.loads(p.read_text(encoding='utf-8'))['features']:out.append((shape(f['geometry']),f.get('properties',{})))
        else:
            root=ET.parse(p).getroot();ns={'k':'http://www.opengis.net/kml/2.2'}
            for pm in root.findall('.//k:Placemark',ns):
                props={x.attrib['name']:(x.findtext('k:value',default='',namespaces=ns)) for x in pm.findall('.//k:Data',ns)}
                props.update({x.attrib['name']:x.text or '' for x in pm.findall('.//k:SimpleData',ns)})
                props.setdefault('commune',pm.findtext('k:name',default='',namespaces=ns))
                for poly in pm.findall('.//k:Polygon',ns):
                    def coords(node):return [tuple(map(float,v.split(',')[:2])) for v in (node.text or '').split()]
                    outer=poly.find('.//k:outerBoundaryIs//k:coordinates',ns)
                    if outer is None:continue
                    holes=[coords(x) for x in poly.findall('.//k:innerBoundaryIs//k:coordinates',ns)]
                    geom=Polygon(coords(outer),holes)
                    # Operational GIS exports can contain self-intersections.
                    # Repair them for point-in-polygon lookup instead of making
                    # the whole bot fail at startup/export time.
                    if not geom.is_valid:geom=make_valid(geom)
                    if not geom.is_empty:out.append((geom,props))
            root.clear()
    _cache=(fingerprint,out);return out

def locate(lat,lon):
    if not is_cambodia_coordinate(lat,lon):return {'geo_issue':'Coordinate outside Cambodia','geo_source':'Rejected'}
    if DATA == _DEFAULT_DATA:
        fast = _fast_english_geo(lat=lat, lon=lon)
        if fast.get('commune_code') and fast.get('province'):
            c_code = str(fast.get('commune_code') or '')
            d_code = str(fast.get('district_code') or '') or (c_code[:4] if len(c_code) >= 4 else '')
            p_code = c_code[:2] if len(c_code) >= 2 else ''
            return {
                'province': fast.get('province', ''),
                'province_code': p_code,
                'district': fast.get('district', ''),
                'district_code': d_code,
                'commune': fast.get('commune', ''),
                'commune_code': c_code,
                'village': fast.get('village', ''),
                'geo_issue': '',
            }
    pt=Point(float(lon),float(lat))
    boundaries=load_boundaries()
    found=[]
    for geom,p in boundaries:
        if geom.covers(pt):found.append({str(k).lower():str(v) for k,v in p.items()})
    if not found and len(boundaries)>1:
        # Fallback for pins landing slightly on a river/road gap between commune polygons
        nearest_dist=0.05
        nearest_props=None
        for geom,p in boundaries:
            d=geom.distance(pt)
            if d<nearest_dist:
                nearest_dist=d
                nearest_props={str(k).lower():str(v) for k,v in p.items()}
        if nearest_props is not None:
            found=[nearest_props]
    if not found:return {'geo_issue':'No matching boundary'}
    p=found[0]
    def val(*keys):return next((p[k] for k in keys if p.get(k)), '')
    maps=_load_english_location_master()
    province_code=val('pro_code','province_code')
    district_code=val('dis_code','district_code')
    commune_code=val('commune_code','com_code','com.code','adm3_pcode')
    c_digits=re.sub(r'[^0-9]','',commune_code)
    d_digits=re.sub(r'[^0-9]','',district_code)
    c_entry=maps['by_commune_code'].get(c_digits.zfill(6)) or maps['by_commune_code'].get(c_digits.lstrip('0')) if c_digits else None
    d_entry=maps['by_district_code'].get(d_digits.zfill(4)) or maps['by_district_code'].get(d_digits.lstrip('0')) if d_digits else None

    province=(c_entry['province'] if c_entry else '') or (d_entry['province'] if d_entry else '') or to_english_location(val('province','adm1_en','name_1','prov_name','province_name')) or maps['by_province_code'].get(province_code.zfill(2),'')
    district=(c_entry['district'] if c_entry else '') or (d_entry['district'] if d_entry else '') or to_english_location(val('district','adm2_en','name_2','dist_name','district_name'))
    if not district:
        combined=val('0001- deal')
        match=re.search(r'\[([^\]]+)\]',combined)
        district=to_english_location(match.group(1).strip() if match else district_code)
    commune=(c_entry['commune'] if c_entry else '') or to_english_location(val('commune','adm3_en','name_3','com_name','commune_name','hrname'))
    village=to_english_location(val('village','vil_name','adm4_en'))
    return {'province':province,'province_code':province_code,'district':district,'district_code':district_code,'commune':commune,'commune_code':commune_code,'village':village,'geo_issue':''}

def plan_locations(s,employee,day,name=''):
    """Return the active plan rows for one employee/date, with name fallback."""
    batch=state(s,'plan_dates',{}).get(day)
    if not batch:return []
    employee=str(employee or '').strip()
    employee_ids=[employee] if employee else []
    names=[name] if name else []
    # Resolve legacy/manual identities through Telegram ID. This handles an
    # SO who was added as manual:716... before List_SO supplied 90024146.
    match=re.fullmatch(r'manual:(\d+)',employee,re.I)
    if match:
        uid=int(match.group(1))
        roster_rows=list(s.scalars(select(Roster).where(Roster.uid==uid,Roster.active==1)))
        roster_rows.sort(key=lambda r:(r.source!='excel',str(r.employee or '').startswith('manual:')))
        for roster in roster_rows:
            if roster.employee and roster.employee not in employee_ids:employee_ids.append(roster.employee)
            if roster.name and roster.name not in names:names.append(roster.name)
    rows=[]
    for employee_id in employee_ids:
        rows=list(s.scalars(select(Plan).where(Plan.batch==batch,Plan.employee==employee_id,Plan.day==day)))
        if rows:break
    if not rows and names:
        normalized_names={' '.join(str(value).casefold().split()) for value in names if value}
        candidates=list(s.scalars(select(Plan).where(Plan.batch==batch,Plan.day==day)))
        rows=[r for r in candidates if ' '.join(str(r.data.get('sale_name','')).casefold().split()) in normalized_names]
    return [dict(r.data) for r in rows]

def boundary_center(commune_code='',commune=''):
    """Return a representative point inside a planned commune boundary."""
    if DATA == _DEFAULT_DATA:
        pt = commune_centroid(commune_code=commune_code, commune=commune)
        if pt is not None:
            return pt
    code=str(commune_code or '').strip().lstrip('0');name=' '.join(str(commune or '').casefold().split())
    for geom,raw in load_boundaries():
        p={str(k).lower():str(v) for k,v in raw.items()}
        candidate=next((p.get(k,'') for k in ('commune_code','com_code','com.code','adm3_pcode') if p.get(k)), '')
        candidate_name=next((p.get(k,'') for k in ('commune','adm3_en','name_3','com_name','commune_name','hrname') if p.get(k)), '')
        if (code and candidate.strip().lstrip('0')==code) or (not code and name and ' '.join(candidate_name.casefold().split())==name):
            point=geom.representative_point()
            return point.y,point.x
    return None

def plan_check(s,employee,day,geo,name=''):
    batch=state(s,'plan_dates',{}).get(day)
    if not batch:return 'Not checked','No plan for this date'
    if geo.get('geo_issue') or not (geo.get('commune_code') or geo.get('commune')):return 'Not checked',geo.get('geo_issue','Boundary missing')
    rows=plan_locations(s,employee,day,name)
    if not rows:return 'Incorrect','Employee has no scheduled commune for this date'
    def norm(v):return ' '.join(str(v or '').strip().casefold().split())
    def numeric_code(v):
        value=str(v or '').strip()
        return value.lstrip('0') if value.isdigit() else ''
    for r in rows:
        actual_code=numeric_code(geo.get('commune_code'));planned_code=numeric_code(r.get('commune_code'))
        if actual_code and planned_code and actual_code==planned_code:return 'Correct',''
        if (not actual_code or not planned_code) and norm(geo.get('commune'))==norm(r.get('commune')):return 'Correct',''
    planned=', '.join(dict.fromkeys(f"{r.get('commune','')} ({r.get('commune_code','')})" for r in rows))
    actual=f"{geo.get('commune','')} ({geo.get('commune_code','')})"
    return 'Incorrect',f'Actual commune {actual} is outside planned commune(s): {planned}'
