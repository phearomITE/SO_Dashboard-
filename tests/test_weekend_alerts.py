import asyncio
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app import alerts, bot_control, db, service


@pytest.mark.parametrize("day", [21, 22])  # Saturday, Sunday
def test_weekend_mutes_alerts_but_keeps_report_forwarding_active(monkeypatch, day):
    db.connect("sqlite:///:memory:")
    try:
        with db.session() as session:
            session.add(db.Group(id=-100, title="R1-CA2", code="R1-CA2", active=1))
            db.put(session, "alert_interval_minutes", {
                "minutes": 15, "changed_at": datetime(2026, 11, day, 8, 10).isoformat(),
            })
        monkeypatch.setattr(service, "enabled", lambda group: True)
        monkeypatch.setattr(db, "now", lambda: datetime(2026, 11, day, 8, 39))
        monkeypatch.setattr(bot_control, "now", lambda: datetime(2026, 11, day, 8, 39))

        with db.session() as session:
            ctrl = bot_control.get_bot_control(session)
            assert ctrl["weekend_muted"] is True
            assert ctrl["configured_enabled"] is True
            assert ctrl["enabled"] is False
            assert bot_control.automation_enabled(session) is False

        check_window = AsyncMock()
        followups = AsyncMock()
        monkeypatch.setattr(service, "check_window", check_window)
        monkeypatch.setattr(service, "followups", followups)
        app = SimpleNamespace(running=True, updater=SimpleNamespace(running=True),
                              bot_data={"started": datetime(2026, 11, day, 8)})
        asyncio.run(service.tick(SimpleNamespace(application=app)))
        check_window.assert_not_awaited()
        followups.assert_not_awaited()

        # Report forwarding (Banner_Report / Parasol) must still work on Sat & Sun
        monkeypatch.setattr(alerts, "central_chat_id", lambda _s: -200)
        monkeypatch.setattr(alerts, "central_topic_id", lambda _s, _cat: 99)
        bot = SimpleNamespace(forward_messages=AsyncMock(return_value=[object()]))
        fwd_app = SimpleNamespace(bot=bot, bot_data={})
        delivered = asyncio.run(alerts.copy_central_messages(fwd_app, f"parasol:{day}", -100, [10], "parasol"))
        assert delivered is not None
        bot.forward_messages.assert_awaited_once()
    finally:
        db.engine.dispose()


def test_weekday_runs_alert_scheduler(monkeypatch):
    day = 18  # Wednesday (non-holiday)
    db.connect("sqlite:///:memory:")
    try:
        with db.session() as session:
            session.add(db.Group(id=-100, title="R1-CA2", code="R1-CA2", active=1))
            db.put(session, "alert_interval_minutes", {
                "minutes": 15, "changed_at": datetime(2026, 11, day, 8, 10).isoformat(),
            })
        monkeypatch.setattr(service, "enabled", lambda group: True)
        monkeypatch.setattr(db, "now", lambda: datetime(2026, 11, day, 8, 39))
        monkeypatch.setattr(bot_control, "now", lambda: datetime(2026, 11, day, 8, 39))
        check_window = AsyncMock()
        monkeypatch.setattr(service, "check_window", check_window)
        monkeypatch.setattr(service, "followups", AsyncMock())
        app = SimpleNamespace(running=True, updater=SimpleNamespace(running=True),
                              bot_data={"started": datetime(2026, 11, day, 8)})
        asyncio.run(service.tick(SimpleNamespace(application=app)))
        check_window.assert_awaited_once_with(
            app, -100, datetime(2026, 11, day, 8, 15), datetime(2026, 11, day, 8, 30),
        )
    finally:
        db.engine.dispose()


def test_working_days_can_be_configured_for_saturday_and_sunday(monkeypatch):
    db.connect("sqlite:///:memory:")
    try:
        sat = datetime(2026, 11, 21, 9, 0)
        monkeypatch.setattr(bot_control, "now", lambda: sat)
        with db.session() as session:
            # Default: Mon-Fri active, Sat & Sun off
            defaults = bot_control.get_working_days(session)
            assert defaults == {
                "mon": True, "tue": True, "wed": True, "thu": True,
                "fri": True, "sat": False, "sun": False,
            }
            assert bot_control.automation_enabled(session) is False

            # Enable Saturday in Working Time settings
            bot_control.set_working_days(session, {"sat": True}, changed_by=1, changed_at=sat)
            assert bot_control.automation_enabled(session) is True
    finally:
        db.engine.dispose()


def test_khmer_calendar_holiday_pauses_alerts_while_keeping_forwarding_active(monkeypatch):
    db.connect("sqlite:///:memory:")
    try:
        # Khmer New Year Day 1 (Tuesday, April 14, 2026) — a weekday that is a Khmer Calendar public holiday
        kny = datetime(2026, 4, 14, 9, 0)
        monkeypatch.setattr(bot_control, "now", lambda: kny)
        with db.session() as session:
            assert len(bot_control.list_khmer_holidays(session, year=2026)) == 21
            assert len(bot_control.list_khmer_holidays(session, year=2027)) == 22
            assert len(bot_control.list_khmer_holidays(session)) == 43

            ctrl = bot_control.get_bot_control(session)
            assert ctrl["working_day_active"] is True
            assert ctrl["holiday_muted"] is True
            assert "Khmer New Year" in ctrl["holiday_name"]
            assert ctrl["enabled"] is False
            assert bot_control.automation_enabled(session) is False

            # Admin can optionally toggle off holiday pause if needed
            bot_control.set_khmer_holidays_pause(session, False, changed_by=1, changed_at=kny)
            assert bot_control.automation_enabled(session) is True
            bot_control.set_khmer_holidays_pause(session, True, changed_by=1, changed_at=kny)

            # Adding a custom holiday immediately pauses alerts on that weekday
            custom_day = datetime(2026, 11, 18, 9, 0)
            monkeypatch.setattr(bot_control, "now", lambda: custom_day)
            assert bot_control.automation_enabled(session) is True
            bot_control.upsert_khmer_holiday(session, "2026-11-18", "Company Special Holiday", changed_by=1, changed_at=custom_day)
            assert bot_control.automation_enabled(session) is False
            assert bot_control.khmer_holiday_name(custom_day, s=session) == "Company Special Holiday"

            # Deleting that holiday immediately resumes weekday alerts
            bot_control.delete_khmer_holiday(session, "2026-11-18", changed_by=1, changed_at=custom_day)
            assert bot_control.automation_enabled(session) is True
            assert bot_control.khmer_holiday_name(custom_day, s=session) is None
    finally:
        db.engine.dispose()


def test_batch_tick_delivers_missing_alerts_across_groups_without_duplicates(monkeypatch):
    db.connect("sqlite:///:memory:")
    try:
        day = 18  # Wednesday (non-holiday)
        win_start = datetime(2026, 11, day, 9, 30)
        now_at = datetime(2026, 11, day, 10, 0, 5)
        with db.session() as session:
            session.add(db.Group(id=-101, title="R1-CA1 Execution Excellent", code="R1-CA1", active=1))
            session.add(db.Group(id=-102, title="R6-KCM1 Execution Excellent", code="R6-KCM1", active=1))
            session.add(db.Roster(employee="E1", uid=1001, name="Sok SO", region="R1", dealer="CA1", position="SO", active=1))
            session.add(db.Roster(employee="E2", uid=1002, name="Dara SO", region="R6", dealer="KCM1", position="SO", active=1))
            # E1 submitted both pin + photo in 09:30-10:00 -> should NOT get an alert
            session.add(db.Event(chat=-101, mid=1, uid=1001, at=datetime(2026, 11, day, 9, 40), kind="pin", data={"lat": 11.5, "lon": 104.9}))
            session.add(db.Event(chat=-101, mid=2, uid=1001, at=datetime(2026, 11, day, 9, 41), kind="photo", data={}))
            db.put(session, "alert_interval_minutes", {
                "minutes": 30, "changed_at": datetime(2026, 11, day, 9, 25).isoformat(),
            })

        monkeypatch.setattr(service, "enabled", lambda group: True)
        monkeypatch.setattr(db, "now", lambda: now_at)
        monkeypatch.setattr(bot_control, "now", lambda: now_at)
        monkeypatch.setattr(service, "send_central_alert", AsyncMock())

        sent_chats = []

        async def fake_send_message(chat_id, text, **kwargs):
            sent_chats.append((chat_id, text))
            return SimpleNamespace(message_id=500 + len(sent_chats))

        app = SimpleNamespace(
            running=True,
            updater=SimpleNamespace(running=True),
            bot=SimpleNamespace(send_message=AsyncMock(side_effect=fake_send_message)),
            bot_data={"started": datetime(2026, 11, day, 9, 25)},
        )

        # First tick delivers to -102 (R6-KCM1) only; -101 (R1-CA1) already submitted
        asyncio.run(service.tick(SimpleNamespace(application=app)))
        assert len(sent_chats) == 1
        assert sent_chats[0][0] == -102
        assert "09:30 AM - 10:00 AM" in sent_chats[0][1]
        assert "Dara SO" in sent_chats[0][1]

        with db.session() as session:
            assert db.state(session, f"checked:-101:{win_start.isoformat()}").get("done") is True
            assert db.state(session, f"checked:-102:{win_start.isoformat()}").get("done") is True

        # Second tick must NOT duplicate any alert
        asyncio.run(service.tick(SimpleNamespace(application=app)))
        assert len(sent_chats) == 1
    finally:
        db.engine.dispose()


def test_boundary_grace_prevents_false_alert_when_report_straddles_window_end(monkeypatch):
    db.connect("sqlite:///:memory:")
    try:
        day = 18  # Wednesday
        now_at = datetime(2026, 11, day, 11, 0, 10)
        with db.session() as session:
            session.add(db.Group(id=-201, title="R5-KTH2 Execution Excellent", code="R5-KTH2", active=1))
            session.add(db.Roster(employee="E10", uid=2001, name="Bunchhen SO", region="R5", dealer="KTH2", position="SO", active=1))
            session.add(db.Roster(employee="E11", uid=2002, name="Missing SO", region="R5", dealer="KTH2", position="SO", active=1))
            # Bunchhen sent photo at 10:59:55 and GPS pin at 11:00:04 (straddling 11:00 boundary)
            session.add(db.Event(chat=-201, mid=10, uid=2001, at=datetime(2026, 11, day, 10, 59, 55), kind="photo", data={}))
            session.add(db.Event(chat=-201, mid=11, uid=2001, at=datetime(2026, 11, day, 11, 0, 4), kind="pin", data={"lat": 12.65, "lon": 104.91}))
            db.put(session, "alert_interval_minutes", {
                "minutes": 30, "changed_at": datetime(2026, 11, day, 10, 25).isoformat(),
            })

        monkeypatch.setattr(service, "enabled", lambda group: True)
        monkeypatch.setattr(db, "now", lambda: now_at)
        monkeypatch.setattr(bot_control, "now", lambda: now_at)
        monkeypatch.setattr(service, "send_central_alert", AsyncMock())

        sent_texts = []

        async def fake_send_message(chat_id, text, **kwargs):
            sent_texts.append(text)
            return SimpleNamespace(message_id=700)

        app = SimpleNamespace(
            running=True,
            updater=SimpleNamespace(running=True),
            bot=SimpleNamespace(send_message=AsyncMock(side_effect=fake_send_message)),
            bot_data={"started": datetime(2026, 11, day, 10, 25)},
        )

        asyncio.run(service.tick(SimpleNamespace(application=app)))
        assert len(sent_texts) == 1
        assert "Bunchhen SO" not in sent_texts[0]
        assert "Missing SO" in sent_texts[0]
    finally:
        db.engine.dispose()
