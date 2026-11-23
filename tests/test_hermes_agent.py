import asyncio
from datetime import date, datetime
from unittest.mock import AsyncMock

from app import db, hermes_agent
from app.db import Event, Group, HermesIncident, HermesPlaybook, put


def test_hermes_second_brain_learns_and_replays_playbook(monkeypatch):
    db.connect("sqlite:///:memory:")
    try:
        sent_messages = []

        async def fake_send(msg):
            sent_messages.append(msg)
            return True

        monkeypatch.setattr(hermes_agent, "send_detect_error_message", fake_send)
        hermes_agent._RECENT_ALERT_TS.clear()

        # 1st occurrence -> learns playbook & sends Bilingual EN+KM Detected + Restored cards
        first = asyncio.run(
            hermes_agent.handle_incident(
                "database", "OperationalError", "PostgreSQL connection timed out on port 5432"
            )
        )
        assert first["status"] == "recovered"
        assert first["fix_action"] == "reset_db_pool"
        assert first["used_learned_playbook"] is False
        assert len(sent_messages) == 2
        assert "🔴 Hermes AI Detected Issue" in sent_messages[0]
        assert "🔴 រកឃើញបញ្ហាប្រព័ន្ធ" in sent_messages[0]
        assert "🟢 Hermes AI Restored" in sent_messages[1]
        assert "🟢 ដោះស្រាយបញ្ហាបានជោគជ័យ" in sent_messages[1]

        # 2nd occurrence -> matches Second-Brain Playbook (Fast Path)
        hermes_agent._RECENT_ALERT_TS.clear()
        second = asyncio.run(
            hermes_agent.handle_incident(
                "database", "OperationalError", "PostgreSQL connection timed out on port 5432"
            )
        )
        assert second["status"] == "recovered"
        assert second["used_learned_playbook"] is True

        with db.session() as s:
            pb = s.get(HermesPlaybook, first["signature"])
            assert pb is not None
            assert pb.success_count == 2
            incidents = list(s.query(HermesIncident).all())
            assert len(incidents) == 2
    finally:
        db.engine.dispose()


def test_hermes_banner_and_parasol_audit_heals_missed_and_summarizes_by_region_dealer(monkeypatch):
    db.connect("sqlite:///:memory:")
    try:
        day = date(2026, 11, 22)
        with db.session() as s:
            s.add(Group(id=-1001, title="R1-CA2 Execution Excellent", code="R1-CA2", active=1))
            s.add(Event(
                chat=-1001, mid=10, uid=555, at=datetime(2026, 11, 22, 9, 0), kind="photo",
                data={"text": "Dealer: CA2\nOutlet Name: Shop A\nBanner Type: Ize 1\nPOSM: 1 Parasol"},
            ))
            s.add(Event(
                chat=-1001, mid=11, uid=555, at=datetime(2026, 11, 22, 9, 1), kind="pin",
                data={"lat": 11.56, "lon": 104.91, "reply": 10},
            ))

        forwarded = []

        async def fake_forward(http_client, source_chat_id, message_ids, category, key):
            forwarded.append((source_chat_id, list(message_ids), category, key))
            with db.session() as s:
                put(s, f"central_alert:{key}", {"sent": True})
            return True

        sent_alerts = []

        async def fake_send(msg):
            sent_alerts.append(msg)
            return True

        monkeypatch.setattr(hermes_agent, "_forward_missed_central_messages", fake_forward)
        monkeypatch.setattr(hermes_agent, "send_detect_error_message", fake_send)

        res1 = asyncio.run(hermes_agent.audit_and_heal_forwarding(target_day=day))
        assert res1["banners_total"] == 1
        assert res1["healed_banners"] == 1
        assert res1["parasols_total"] == 1
        assert res1["healed_parasols"] == 1
        assert len(forwarded) == 2

        # Re-running audit must produce 0 duplicates
        res2 = asyncio.run(hermes_agent.audit_and_heal_forwarding(target_day=day))
        assert res2["healed_banners"] == 0
        assert res2["healed_parasols"] == 0
        assert res2["banners_forwarded"] == 1
        assert res2["parasols_forwarded"] == 1

        summary = hermes_agent.build_daily_banner_parasol_summary(day)
        assert summary["banner_forwarded"] == 1
        assert summary["parasol_forwarded"] == 1
        assert "R1-CA2: Banner 1/1 | Parasol 1/1" in summary["text"]
        assert "សង្ខេបរបាយការណ៍ Banner & Parasol ប្រចាំថ្ងៃ" in summary["text"]
    finally:
        db.engine.dispose()


def test_hermes_holiday_auto_guard_and_minute_audit(monkeypatch):
    from app.bot_control import get_khmer_holidays_pause, set_khmer_holidays_pause

    db.connect("sqlite:///:memory:")
    try:
        holiday = date(2026, 11, 23)  # Water Festival / Bon Om Touk (Day 1)
        with db.session() as s:
            set_khmer_holidays_pause(s, False, changed_by=1, changed_at=datetime(2026, 11, 23, 8, 0))
            assert get_khmer_holidays_pause(s) is False

        sent_messages = []

        async def fake_send(msg):
            sent_messages.append(msg)
            return True

        monkeypatch.setattr(hermes_agent, "send_detect_error_message", fake_send)
        hermes_agent._RECENT_ALERT_TS.clear()

        res = asyncio.run(hermes_agent.autonomous_minute_audit(target_day=holiday))
        assert res["db_ok"] is True
        assert res["holiday_guard"]["healed"] is True
        assert "Water Festival" in res["holiday_guard"]["holiday"]

        with db.session() as s:
            assert get_khmer_holidays_pause(s) is True

        assert any("Hermes AI Restored" in m for m in sent_messages)
    finally:
        db.engine.dispose()


def test_hermes_escalates_risky_error_without_guessing(monkeypatch):
    db.connect("sqlite:///:memory:")
    try:
        sent_messages = []

        async def fake_send(msg):
            sent_messages.append(msg)
            return True

        monkeypatch.setattr(hermes_agent, "send_detect_error_message", fake_send)
        hermes_agent._RECENT_ALERT_TS.clear()

        res = asyncio.run(
            hermes_agent.handle_incident(
                "telegram_bot", "Unauthorized", "401 Unauthorized: invalid token"
            )
        )
        assert res["status"] == "escalated"
        assert res["fix_action"] == "escalate_risky"
        assert len(sent_messages) == 1
        assert "Human Approval Required" in sent_messages[0]
        assert "ត្រូវការការអនុម័តពី Admin" in sent_messages[0]
    finally:
        db.engine.dispose()


def test_hermes_trigger_hosting_redeploy_and_anti_loop_cooldown(monkeypatch):
    db.connect("sqlite:///:memory:")
    try:
        monkeypatch.setenv("RENDER_DEPLOY_HOOK_URL", "https://api.render.com/deploy/srv-test?key=abc")
        called = []

        class FakeResp:
            is_success = True
            status_code = 200

        class FakeClient:
            def __init__(self, *a, **kw):
                pass
            async def __aenter__(self):
                return self
            async def __aexit__(self, *a):
                return False
            async def post(self, url, **kw):
                called.append(url)
                return FakeResp()

        sent_messages = []

        async def fake_send(msg):
            sent_messages.append(msg)
            return True

        monkeypatch.setattr(hermes_agent.httpx, "AsyncClient", FakeClient)
        monkeypatch.setattr(hermes_agent, "send_detect_error_message", fake_send)

        r1 = asyncio.run(hermes_agent.trigger_hosting_redeploy(reason="OOM recovery"))
        assert r1["triggered"] is True
        assert len(called) == 1
        assert any("Triggered Hosting Redeploy" in m for m in sent_messages)

        # Second call within 15 minutes must be blocked by anti-loop cooldown
        r2 = asyncio.run(hermes_agent.trigger_hosting_redeploy(reason="OOM repeat"))
        assert r2["triggered"] is False
        assert r2["cooldown_active"] is True
        assert len(called) == 1
    finally:
        db.engine.dispose()
