"""Export live Supabase PostgreSQL tables into a D1-compatible SQLite dump file."""
from __future__ import annotations

import hashlib
import json
import os
import sys
from datetime import datetime, date
from pathlib import Path
import psycopg2


def sql_val(v) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        return str(v)
    if isinstance(v, datetime):
        s = v.strftime("%Y-%m-%d %H:%M:%S")
        return "'" + s.replace("'", "''") + "'"
    if isinstance(v, date):
        return "'" + v.isoformat() + "'"
    if isinstance(v, (dict, list)):
        s = json.dumps(v, ensure_ascii=False, separators=(",", ":"), default=str)
        return "'" + s.replace("'", "''") + "'"
    s = str(v)
    return "'" + s.replace("'", "''") + "'"


TABLES = [
    ("so_roster_v1", ["id", "employee", "uid", "name", "username", "region", "dealer", "position", "active", "source"], None),
    ("so_groups_v1", ["id", "title", "code", "topic", "test_uids", "active"], None),
    ("so_controllers_v1", ["id", "uid", "code", "name", "username"], None),
    ("so_leave_v1", ["id", "chat", "uid", "employee", "name", "region", "dealer", "position", "start", "end", "source", "source_message_id", "recorded_by", "recorded_at"], None),
    ("so_plans_v1", ["id", "batch", "employee", "day", "data"], None),
    ("silver_location_v1", ["commune_code", "province_code", "province_name", "province_name_kh", "district_code", "district_name", "district_name_kh", "commune_name", "commune_name_kh", "commune_district_kh", "dealer", "region", "source_hash", "batch", "updated_at"], None),
    ("so_missing_v1", ["id", "chat", "uid", "start", "end", "sent", "alert_mid", "question_mid", "reason", "reason_at", "person"], None),
    ("hermes_playbook_v1", ["signature", "component", "pattern", "root_cause_en", "root_cause_km", "fix_action", "success_count", "fail_count", "avg_fix_seconds", "last_used_at", "updated_at"], None),
    ("hermes_incident_memory_v1", ["id", "signature", "component", "severity", "symptoms", "investigation", "root_cause", "fix_action", "status", "verification", "duration_seconds", "used_learned_playbook", "created_at", "recovered_at"], "ORDER BY id DESC LIMIT 200"),
    ("dashboard_audit_v1", ["id", "actor", "action", "entity", "entity_id", "before_data", "after_data", "created_at"], "ORDER BY id DESC LIMIT 200"),
    ("so_states_v1", ["key", "data"], None),
    ("so_events_v1", ["id", "chat", "mid", "uid", "at", "kind", "data"], None),
]

INDEX_STMTS = [
    "CREATE INDEX IF NOT EXISTS idx_roster_uid ON so_roster_v1(uid);",
    "CREATE INDEX IF NOT EXISTS idx_roster_region_dealer ON so_roster_v1(region, dealer);",
    "CREATE INDEX IF NOT EXISTS idx_groups_code ON so_groups_v1(code);",
    "CREATE INDEX IF NOT EXISTS idx_controllers_code ON so_controllers_v1(code);",
    "CREATE INDEX IF NOT EXISTS idx_events_at ON so_events_v1(at);",
    "CREATE INDEX IF NOT EXISTS idx_events_chat_at ON so_events_v1(chat, at);",
    "CREATE INDEX IF NOT EXISTS idx_events_uid_at ON so_events_v1(uid, at);",
    "CREATE INDEX IF NOT EXISTS idx_events_kind_at ON so_events_v1(kind, at);",
    "CREATE INDEX IF NOT EXISTS idx_missing_start ON so_missing_v1(start);",
    "CREATE INDEX IF NOT EXISTS idx_missing_chat_start ON so_missing_v1(chat, start);",
    "CREATE INDEX IF NOT EXISTS idx_missing_uid_start ON so_missing_v1(uid, start);",
    "CREATE INDEX IF NOT EXISTS idx_leave_start_end ON so_leave_v1(start, end);",
    "CREATE INDEX IF NOT EXISTS idx_leave_uid ON so_leave_v1(uid);",
    "CREATE INDEX IF NOT EXISTS idx_leave_employee ON so_leave_v1(employee);",
    "CREATE INDEX IF NOT EXISTS idx_plans_batch_day ON so_plans_v1(batch, day);",
    "CREATE INDEX IF NOT EXISTS idx_plans_batch_emp ON so_plans_v1(batch, employee);",
    "CREATE INDEX IF NOT EXISTS idx_silver_loc_dealer ON silver_location_v1(dealer);",
    "CREATE INDEX IF NOT EXISTS idx_silver_loc_region ON silver_location_v1(region);",
    "CREATE INDEX IF NOT EXISTS idx_hermes_inc_created ON hermes_incident_memory_v1(created_at);",
    "CREATE INDEX IF NOT EXISTS idx_dash_sess_email ON dashboard_sessions_v1(email);",
    "CREATE INDEX IF NOT EXISTS idx_audit_created ON dashboard_audit_v1(created_at);",
]


def _compact_event_data(val):
    if not isinstance(val, dict):
        return val
    route = val.get("route")
    if isinstance(route, dict) and isinstance(route.get("geometry"), list) and len(route["geometry"]) > 60:
        geom = route["geometry"]
        step = max(1, len(geom) // 60)
        sampled = [geom[i] for i in range(0, len(geom), step)]
        if sampled[-1] != geom[-1]:
            sampled.append(geom[-1])
        val = dict(val)
        val["route"] = {**route, "geometry": sampled}
    return val


def main() -> None:
    db_url = os.getenv("DATABASE_URL", "").strip()
    if not db_url:
        raise SystemExit("DATABASE_URL environment variable is required.")
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("d1_migration_dump.sql")
    mode = sys.argv[2] if len(sys.argv) > 2 else "all"

    conn = psycopg2.connect(db_url)
    cur = conn.cursor()
    total_rows = 0

    # Pre-load dealers master & active plan targets into so_states_v1 for Workers
    extra_states: list[tuple[str, dict]] = []
    try:
        import sys as _sys
        _sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        from app.dashboard import load_dealers
        dealers = load_dealers()
        if dealers:
            extra_states.append(("cf_dealers_master", {"items": dealers}))
            print(f"Precomputed cf_dealers_master: {len(dealers)} stations")
    except Exception as exc:
        print(f"WARN dealers preload: {exc}")

    try:
        from io import BytesIO
        from app.imports import read_plan
        from app.actual_plan import outlet_targets_from_rows
        cur.execute("SELECT data FROM so_states_v1 WHERE key='plan_latest'")
        pl = cur.fetchone()
        batch = (pl[0] or {}).get("batch") if pl else None
        if batch:
            cur.execute("SELECT filename, content FROM so_plan_files_v1 WHERE batch=%s", (batch,))
            pf = cur.fetchone()
            if pf and pf[1]:
                _, covered_dates, grid_rows, columns = read_plan(BytesIO(bytes(pf[1])), include_dates=True, include_grid=True)
                targets = outlet_targets_from_rows(grid_rows)
                extra_states.append(("cf_plan_targets", {"batch": batch, "filename": pf[0], "targets": targets, "dates": sorted(covered_dates), "columns": columns}))
                # Store compact plan grid rows in chunks of 100 rows so each state row stays < 80KB
                chunk_size = 100
                chunk_count = (len(grid_rows) + chunk_size - 1) // chunk_size
                extra_states.append(("cf_plan_grid_meta", {"batch": batch, "chunks": chunk_count, "total_rows": len(grid_rows)}))
                for ci in range(chunk_count):
                    extra_states.append((f"cf_plan_grid:{ci}", {"rows": grid_rows[ci * chunk_size : (ci + 1) * chunk_size]}))
                print(f"Precomputed cf_plan_targets ({len(targets)} targets) & {chunk_count} grid chunks ({len(grid_rows)} rows)")
    except Exception as exc:
        conn.rollback()
        print(f"WARN plan preload: {exc}")

    with out_path.open("w", encoding="utf-8", newline="\n") as f:
        for table, cols, clause in TABLES:
            if mode == "core" and table == "so_events_v1":
                continue
            if mode == "events" and table != "so_events_v1":
                continue
            col_list = ", ".join(f'"{c}"' for c in cols)
            sql = f"SELECT {col_list} FROM {table}"
            if clause:
                sql += " " + clause
            cur.execute(sql)
            rows = cur.fetchall()
            ins_cols = ", ".join(cols)
            batch_size = 1 if table in ("so_events_v1", "so_states_v1", "so_missing_v1", "dashboard_audit_v1") else 10
            for i in range(0, len(rows), batch_size):
                chunk = rows[i : i + batch_size]
                vals_list = []
                for row in chunk:
                    if table == "so_events_v1":
                        row = list(row)
                        row[-1] = _compact_event_data(row[-1])
                    vals_list.append("(" + ", ".join(sql_val(v) for v in row) + ")")
                vals = ",\n".join(vals_list)
                f.write(f"INSERT OR REPLACE INTO {table} ({ins_cols}) VALUES\n{vals};\n")
            total_rows += len(rows)
            print(f"Exported {table}: {len(rows)} rows")

        for skey, sdata in extra_states:
            f.write(f"INSERT OR REPLACE INTO so_states_v1 (key, data) VALUES ({sql_val(skey)}, {sql_val(sdata)});\n")
            total_rows += 1

        if mode in ("all", "indexes"):
            for stmt in INDEX_STMTS:
                f.write(stmt + "\n")

    conn.close()
    raw = out_path.read_bytes()
    etag = hashlib.md5(raw).hexdigest()
    print(f"DONE: {out_path} ({len(raw):,} bytes, {total_rows:,} rows, md5={etag})")


if __name__ == "__main__":
    main()
