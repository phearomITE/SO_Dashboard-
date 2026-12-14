from datetime import date, datetime, timedelta

from scripts.forwarded_visit import forwarded_photo, parse_stamp


def test_timemark_capture_date_in_both_layouts():
    assert parse_stamp("10:49\nSat, 12 Dec 2026\nTimemark") == (date(2026, 12, 12), (10, 49))
    assert parse_stamp("10:34\n12 Dec 2026\nSat\nPhoto by Time mark") == (date(2026, 12, 12), (10, 34))
    assert parse_stamp("12/12/2026\n15:11\nTimemark") == (date(2026, 12, 12), (15, 11))


def test_missing_or_ambiguous_stamp_uses_telegram_fallback():
    assert parse_stamp("10:49\nTimemark") is None
    assert parse_stamp("10:49\n12 Dec 2026") is None
    assert parse_stamp("12 Dec 2026\n13 Dec 2026\nTimemark") is None


def test_pin_uses_reply_before_time_and_rejects_ambiguous_pairing():
    original = datetime(2026, 12, 14, 7, 17)
    first = {"mid": 1, "source_mid": None, "at": datetime(2026, 12, 12, 10, 49), "original": original}
    other = {**first, "mid": 2, "at": datetime(2026, 12, 12, 10, 34)}
    assert forwarded_photo({"reply": 2, "original": original}, [first, other]) is other
    assert forwarded_photo({"reply": None, "original": original}, [first, other]) is None
    assert forwarded_photo({"reply": None, "original": original + timedelta(minutes=3)}, [first]) is None
