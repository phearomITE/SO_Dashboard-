import re
from app.english_geo import normalize_checkin_geo, to_english_location


def test_khmer_district_commune_province_converted_to_english():
    assert to_english_location("ស្រុកមោងឬស្សី") == "Moung Ruessei"
    assert to_english_location("ស្រុកមោងឫស្សី") == "Moung Ruessei"
    assert to_english_location("ឃុំគារ [ស្រុកមោងឬស្សី]") == "Moung Ruessei"
    assert to_english_location("ខេត្តបាត់ដំបង") == "Battambang"
    assert to_english_location("ឃុំគារ") == "Kear"

    res = normalize_checkin_geo(
        lat=12.773148,
        lon=103.451390,
        province="Battambang",
        district="ស្រុកមោងឬស្សី",
        commune="Kear",
    )
    assert res["province"] == "Battambang"
    assert res["district"] == "Moung Ruessei"
    assert res["commune"] == "Kear"
    assert res["commune_code"] == "020602"
    for field in ("province", "district", "commune", "village"):
        assert not re.search(r"[\u1780-\u17ff]", res[field])


def test_missing_location_resolved_from_coordinates_in_english():
    # Exact coordinate from SOEUN Sith row 3 (21/11/2026 08:22 AM) that previously showed '—'
    res = normalize_checkin_geo(
        lat=12.775608,
        lon=103.452239,
        province="",
        district="",
        commune="",
        village="ភូមិគារ",
    )
    assert res["province"] == "Battambang"
    assert res["district"] == "Moung Ruessei"
    assert res["commune"] == "Kear"
    assert res["commune_code"] == "020602"
    assert res["village"] and not re.search(r"[\u1780-\u17ff]", res["village"])
