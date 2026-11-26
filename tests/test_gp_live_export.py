from datetime import date, datetime
from pathlib import Path
from openpyxl import load_workbook
import pytest

from app import db
from app.db import Base, Leave, Roster, SilverVisit
from app.gp_live_export import export_live_gp_reports
from app.gp_reports import _validate


def test_export_live_gp_reports_populates_checkins_without_scraping(tmp_path):
    db.connect("sqlite:///:memory:")
    try:
        day = date(2026, 11, 21)
        with db.session() as session:
            session.add(Roster(id=1, employee="9001", uid=1001, name="SO One", region="R1", dealer="CA1", position="SO", active=1, source="excel"))
            session.add(Roster(id=2, employee="9002", uid=1002, name="SS One", region="R1", dealer="CA1", position="SS", active=1, source="excel"))
            session.add(SilverVisit(
                visit_id=1, source_event_id=101, chat_id=-1001,
                employee_id="9001", telegram_id=1001, report_date=day,
                submitted_at=datetime(2026, 11, 21, 9, 15),
                latitude=11.55, longitude=104.91,
                region="R1", dealer="CA1", position="SO", group_name="R1-SO-CA1",
                actual_province="Phnom Penh", actual_district="Daun Penh", actual_commune="Phsar Thmei 1",
                outlet_type="WS", water="6", c_cola="1", emergency_outlet="Yes",
            ))
            session.add(SilverVisit(
                visit_id=2, source_event_id=102, chat_id=-1001,
                employee_id="9001", telegram_id=1001, report_date=day,
                submitted_at=datetime(2026, 11, 21, 9, 45),
                latitude=11.56, longitude=104.92,
                region="R1", dealer="CA1", position="SO", group_name="R1-SO-CA1",
                actual_province="Phnom Penh", actual_district="Chamkar Mon", actual_commune="Tonle Bassac",
                outlet_type="RT", water="4", c_cola="2", attacking_stock="1",
            ))
            session.commit()

        template = Path("data/gp_reporting/templates/Simple-Report GP.xlsx")
        paths = export_live_gp_reports(day.isoformat(), day.isoformat(), template, tmp_path)
        assert len(paths) == 1
        out = paths[0]
        assert out.exists()

        meta = _validate(out)
        assert meta["dealers"] == 65
        assert meta["districts"] == 2
        assert meta["communes"] == 2

        wb = load_workbook(out, data_only=False)
        try:
            gp = wb["Report GP"]
            assert gp["B10"].value == "R1"
            assert gp["D10"].value == "=E10+F10"  # Total All SO formula (SO + SS)
            assert gp["E10"].value == 1  # SO
            assert gp["F10"].value == 1  # SS
            assert gp["G10"].value == "=MAX(0,D10-H10)"  # AL = Total All SO - Active
            assert gp["H10"].value == 1  # Active (only 1 checked-in actor, not full roster 2)
            assert gp["D18"].value == "=SUM(D10:D17)"
            assert gp["G18"].value == "=SUM(G10:G17)"
            assert gp["H18"].value == "=SUM(H10:H17)"
            assert gp["I10"].value == 2  # Districts
            assert gp["J10"].value == 2  # Communes
            assert gp["K10"].value == 2  # Check-ins (never blank!)
            assert gp["L10"].value == "=IFERROR(K10/H10,0)"
            assert gp["L10"].number_format == "0"
            assert gp["L18"].value == "=SUM(L10:L17)"
            assert gp["L18"].number_format == "0"
            assert gp["M10"].value == 1  # Emergency Outlet WS
            assert gp["R10"].value == 1  # Attacking Stock Retail
            assert gp["AC10"].value == 1 # Water WS (1 purchasing outlet)
            assert gp["AD10"].value == 1 # Water Retail (1 purchasing outlet)

            dlr = wb["Report with Dealer"]
            ca1_row = next(r for r in range(10, 75) if dlr.cell(r, 3).value == "CA1")
            assert dlr.cell(ca1_row, 4).value == f"=E{ca1_row}+F{ca1_row}"  # Total All SO formula
            assert dlr.cell(ca1_row, 7).value == f"=MAX(0,D{ca1_row}-H{ca1_row})"  # AL formula
            assert dlr.cell(ca1_row, 8).value == 1  # Active checked-in actor
            assert dlr.cell(ca1_row, 11).value == 2
            assert dlr.cell(ca1_row, 12).value == f"=IFERROR(K{ca1_row}/H{ca1_row},0)"
            assert dlr.cell(ca1_row, 12).number_format == "0"
            assert dlr["D75"].value == "=SUM(D10:D74)"
            assert dlr["G75"].value == "=SUM(G10:G74)"
            assert dlr["H75"].value == "=SUM(H10:H74)"
            assert dlr["L75"].value == "=SUM(L10:L74)"
            assert dlr["L75"].number_format == "0"
            ppt3_row = next(r for r in range(10, 75) if dlr.cell(r, 3).value == "PPT3")
            assert dlr.cell(ppt3_row, 2).value == "R4"
        finally:
            wb.close()
    finally:
        db.engine.dispose()


def test_export_live_gp_reports_works_without_template_file(tmp_path):
    db.connect("sqlite:///:memory:")
    try:
        day = date(2026, 11, 21)
        missing_template = tmp_path / "does_not_exist.xlsx"
        paths = export_live_gp_reports(day.isoformat(), day.isoformat(), missing_template, tmp_path)
        assert len(paths) == 1
        meta = _validate(paths[0])
        assert meta["sheets"] == 2
        assert meta["dealers"] == 65
    finally:
        db.engine.dispose()


def test_gp_ignores_leaked_labels_and_preserves_merged_template_headers(tmp_path):
    from app.gp_live_export import _metric_qty
    assert _metric_qty("Attacking Stock Outlet:") == 0
    assert _metric_qty("Tour Program Outlet:") == 0
    assert _metric_qty("0") == 0
    assert _metric_qty("No") == 0
    assert _metric_qty("6") == 1
    assert _metric_qty("Yes") == 1

    db.connect("sqlite:///:memory:")
    try:
        day = date(2026, 11, 21)
        paths = export_live_gp_reports(day.isoformat(), day.isoformat(), tmp_path / "missing.xlsx", tmp_path)
        wb = load_workbook(paths[0], data_only=False)
        try:
            gp = wb["Report GP"]
            merges = {str(r) for r in gp.merged_cells.ranges}
            for expected in ("B5:AR5", "AS5:AS9", "B6:C9", "D6:H7", "I6:L6", "K7:K9", "L7:L9", "M6:AR6", "M7:AR7", "M8:P8"):
                assert expected in merges, f"Missing merge {expected}"
            assert gp["L10"].number_format == "0"
        finally:
            wb.close()
    finally:
        db.engine.dispose()


def test_build_live_gp_structured_exact_sums_and_no_unpinned_double_count():
    from app.db import Event, Group
    from app.gp_live_export import build_live_gp_structured

    db.connect("sqlite:///:memory:")
    try:
        day = date(2026, 11, 23)
        with db.session() as session:
            session.add(Group(id=-1005, title="R5-PUK7 Execution", code="R5-PUK7", active=1))
            session.add(Group(id=-1006, title="R5-SRP1 Execution", code="R5-SRP1", active=1))
            session.add(Roster(id=1, employee="9010", uid=2001, name="PPT3 SO", region="R4", dealer="PPT3", position="SO", active=1, source="excel"))
            session.add(Roster(id=2, employee="9011", uid=2002, name="PUK7 SO", region="R5", dealer="PUK7", position="SO", active=1, source="excel"))
            session.add(Roster(id=3, employee="9012", uid=2003, name="SRP1 SO", region="R5", dealer="SRP1", position="SO", active=1, source="excel"))
            # Unpinned SilverVisit row (e.g. Morning Talk photo with no GPS) -> MUST be ignored!
            session.add(SilverVisit(
                visit_id=9, source_event_id=200, chat_id=-1005,
                employee_id="9011", telegram_id=2002, report_date=day,
                submitted_at=datetime(2026, 11, 23, 8, 5),
                latitude=None, longitude=None,
                region="R5", dealer="PUK7", position="SO", group_name="R5-PUK7 Execution",
                actual_province="Siem Reap", actual_district="Puok", actual_commune="Puok",
            ))
            # Live Event: uncaptioned photo + GP form caption (no Outlet Name) + GPS pin -> must pair & count ONCE!
            session.add(Event(
                id=301, chat=-1005, mid=10, uid=2002, at=datetime(2026, 11, 23, 8, 15),
                kind="photo", data={"text": "", "album": "alb1"},
            ))
            session.add(Event(
                id=302, chat=-1005, mid=11, uid=2002, at=datetime(2026, 11, 23, 8, 15, 2),
                kind="photo", data={"text": "Dealer: PUK7\nOutlet Type: W/S\nEmergency Outlet: No\nAttacking Stock Outlet: 2\nWater: 5\nC.Cola: 0", "album": "alb1"},
            ))
            session.add(Event(
                id=303, chat=-1005, mid=12, uid=2002, at=datetime(2026, 11, 23, 8, 15, 10),
                kind="pin", data={"lat": 13.36, "lon": 103.86, "geo": {"province": "Siem Reap", "district": "Siem Reap", "commune": "Sala Kamreuk"}},
            ))
            # Matching SilverVisit for the same visit -> must NOT double-count!
            session.add(SilverVisit(
                visit_id=10, source_event_id=301, chat_id=-1005,
                employee_id="9011", telegram_id=2002, report_date=day,
                submitted_at=datetime(2026, 11, 23, 8, 15),
                latitude=13.36, longitude=103.86,
                region="R5", dealer="PUK7", position="SO", group_name="R5-PUK7 Execution",
                actual_province="Siem Reap", actual_district="Siem Reap", actual_commune="Sala Kamreuk",
                outlet_type="WS", water="5",
            ))
            # Second dealer (SRP1) in R5 visiting Siem Reap
            session.add(SilverVisit(
                visit_id=11, source_event_id=202, chat_id=-1006,
                employee_id="9012", telegram_id=2003, report_date=day,
                submitted_at=datetime(2026, 11, 23, 8, 25),
                latitude=13.36, longitude=103.86,
                region="R5", dealer="SRP1", position="SO", group_name="R5-SRP1 Execution",
                actual_province="Siem Reap", actual_district="Siem Reap", actual_commune="Svay Dangkum",
                outlet_type="WS", water="1",
            ))
            session.commit()

        data = build_live_gp_structured(day.isoformat(), day.isoformat())
        ppt3 = next(d for d in data["dealers"] if d["dealer"] == "PPT3")
        assert ppt3["region"] == "R4"
        assert ppt3["so"] == 1

        puk7 = next(d for d in data["dealers"] if d["dealer"] == "PUK7")
        assert puk7["outlets"] == 1  # unpinned row ignored & live+silver not double-counted
        assert puk7["metrics"]["attacking_stock:WS"] == 1
        assert puk7["metrics"]["water:WS"] == 1
        assert puk7["metrics"]["c_cola:WS"] == 0

        # Every Region row must equal the exact sum of its Dealer rows
        for reg_row in data["regions"]:
            r_dealers = [d for d in data["dealers"] if d["region"] == reg_row["region"]]
            for col in ("total_all_so", "so", "ss", "al", "active", "district", "commune", "outlets"):
                assert reg_row[col] == sum(d[col] for d in r_dealers), f"Mismatch in {reg_row['region']}.{col}"

        # Both Grand Totals must equal the exact vertical sum of every column AND match each other 100%
        for col in ("total_all_so", "so", "ss", "al", "active", "district", "commune", "outlets"):
            assert data["region_total"][col] == sum(r[col] for r in data["regions"])
            assert data["dealer_total"][col] == sum(d[col] for d in data["dealers"])
            assert data["region_total"][col] == data["dealer_total"][col]
        assert data["summary"]["al"] == max(0, data["summary"]["total_all_so"] - data["summary"]["active"])
    finally:
        db.engine.dispose()


def test_auto_al_cutoff_at_16_00_ict(monkeypatch):
    from app.gp_live_export import build_live_gp_structured
    from app.performance_analytics import build_al_report, build_performance_report, is_auto_al_active

    db.connect("sqlite:///:memory:")
    try:
        day = date(2026, 11, 26)  # Thursday (weekday)
        with db.session() as session:
            session.add(Roster(id=1, employee="E1", uid=101, name="Active SO", region="R1", dealer="CA1", position="SO", active=1, source="excel"))
            session.add(Roster(id=2, employee="E2", uid=102, name="Inactive SO", region="R1", dealer="CA1", position="SO", active=1, source="excel"))
            session.add(SilverVisit(
                visit_id=1, source_event_id=101, chat_id=-1001,
                employee_id="E1", telegram_id=101, report_date=day,
                submitted_at=datetime(2026, 11, 26, 9, 15),
                latitude=11.55, longitude=104.91,
                region="R1", dealer="CA1", position="SO", group_name="R1-CA1",
            ))
            session.commit()

        # Before 16:00 PM ICT (15:59) -> Auto AL is OFF; only recorded Leave counts (0)
        monkeypatch.setattr(db, "now", lambda: datetime(2026, 11, 26, 15, 59))
        assert is_auto_al_active(day) is False
        assert build_live_gp_structured(day.isoformat(), day.isoformat())["summary"]["al"] == 0
        assert build_al_report(db.engine, day)["al_count"] == 0
        assert build_performance_report(db.engine, day, day)["totals"]["al_days"] == 0

        # At 16:00 PM ICT (16:00) -> Auto AL is ON; Inactive SO counts as AL across all pages (1)
        monkeypatch.setattr(db, "now", lambda: datetime(2026, 11, 26, 16, 0))
        assert is_auto_al_active(day) is True
        assert build_live_gp_structured(day.isoformat(), day.isoformat())["summary"]["al"] == 1
        al_rep = build_al_report(db.engine, day)
        assert al_rep["al_count"] == 1
        inactive_row = next(x for x in al_rep["items"] if x["employee_id"] == "E2")
        assert inactive_row["source"] == "Auto AL (16:00 ICT)"
        assert build_performance_report(db.engine, day, day)["totals"]["al_days"] == 1
    finally:
        db.engine.dispose()
