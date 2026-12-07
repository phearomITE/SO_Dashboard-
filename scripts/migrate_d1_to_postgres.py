#!/usr/bin/env python3
"""One-time, idempotent migration from Cloudflare D1 -> PostgreSQL 17.

Usage (inside container or on Linux host with .env configured):
    docker exec -it so-dashboard python scripts/migrate_d1_to_postgres.py
    # or migrate a single table:
    docker exec -it so-dashboard python scripts/migrate_d1_to_postgres.py --tables so_events_v1
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from sqlalchemy import text

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

load_dotenv(ROOT / ".env", encoding="utf-8-sig")

from app.db import Base, new_engine  # noqa: E402

# Tables to migrate in dependency-safe order:
# (table_name, order_column, json_columns, has_serial_id)
TABLES: list[tuple[str, str, set[str], bool]] = [
    ("so_roster_v1", "id", set(), True),
    ("so_groups_v1", "id", {"test_uids"}, False),
    ("so_controllers_v1", "id", set(), True),
    ("so_states_v1", "key", {"data"}, False),
    ("so_leave_v1", "id", set(), True),
    ("so_missing_v1", "id", {"person"}, True),
    ("so_plans_v1", "id", {"data"}, True),
    ("hermes_playbook_v1", "id", set(), True),
    ("so_events_v1", "id", {"data"}, True),
]


def d1_query(account_id: str, db_id: str, api_token: str, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
    url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{db_id}/query"
    payload = {"sql": sql, "params": params or []}
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_token}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Cloudflare D1 API HTTP {exc.code}: {detail}") from exc

    if not body.get("success"):
        raise RuntimeError(f"Cloudflare D1 API error: {body.get('errors')}")
    results = body.get("result") or []
    return (results[0].get("results") or []) if results else []


def coerce_row(row: dict[str, Any], json_cols: set[str], pg_cols: set[str]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for col, val in row.items():
        if col not in pg_cols:
            continue
        if col in json_cols:
            if val is None or val == "":
                out[col] = json.dumps({})
            elif isinstance(val, str):
                # Validate JSON string; wrap raw text if malformed
                try:
                    json.loads(val)
                    out[col] = val
                except Exception:
                    out[col] = json.dumps({"raw": val})
            else:
                out[col] = json.dumps(val, ensure_ascii=False)
        else:
            out[col] = val
    return out


def migrate_table(
    engine,
    account_id: str,
    db_id: str,
    api_token: str,
    table: str,
    order_col: str,
    json_cols: set[str],
    has_serial_id: bool,
    page_size: int = 1000,
) -> int:
    if table not in Base.metadata.tables:
        print(f"[SKIP] {table} not found in SQLAlchemy metadata.")
        return 0

    pg_cols = set(Base.metadata.tables[table].columns.keys())
    try:
        cnt_rows = d1_query(account_id, db_id, api_token, f"SELECT COUNT(*) AS c FROM {table}")
        total_d1 = int(cnt_rows[0]["c"]) if cnt_rows else 0
    except Exception as exc:
        print(f"[WARN] Could not query {table} in D1 ({exc}); skipping.")
        return 0

    if total_d1 == 0:
        print(f"[OK] {table}: 0 rows in D1.")
        return 0

    print(f"[START] {table}: {total_d1:,} rows in D1...")
    migrated = 0
    last_cursor: Any = None

    while True:
        if last_cursor is None:
            sql = f"SELECT * FROM {table} ORDER BY {order_col} ASC LIMIT ?"
            batch = d1_query(account_id, db_id, api_token, sql, [page_size])
        else:
            sql = f"SELECT * FROM {table} WHERE {order_col} > ? ORDER BY {order_col} ASC LIMIT ?"
            batch = d1_query(account_id, db_id, api_token, sql, [last_cursor, page_size])

        if not batch:
            break

        last_cursor = batch[-1][order_col]
        cleaned = [coerce_row(r, json_cols, pg_cols) for r in batch]
        cols = list(cleaned[0].keys())
        col_list = ", ".join(f'"{c}"' for c in cols)
        val_list = ", ".join(f"CAST(:{c} AS JSON)" if c in json_cols else f":{c}" for c in cols)
        insert_sql = text(f'INSERT INTO "{table}" ({col_list}) VALUES ({val_list}) ON CONFLICT DO NOTHING')

        with engine.begin() as conn:
            conn.execute(insert_sql, cleaned)

        migrated += len(cleaned)
        print(f"  -> {table}: {migrated:,}/{total_d1:,} processed", end="\r", flush=True)

        if len(batch) < page_size:
            break

    if has_serial_id:
        with engine.begin() as conn:
            conn.execute(
                text(
                    f"SELECT setval(pg_get_serial_sequence('{table}', 'id'), "
                    f"COALESCE((SELECT MAX(id) FROM \"{table}\"), 1), true)"
                )
            )

    print(f"\n[DONE] {table}: {migrated:,} rows migrated.")
    return migrated


def main() -> int:
    parser = argparse.ArgumentParser(description="Migrate Cloudflare D1 data into PostgreSQL 17.")
    parser.add_argument("--tables", nargs="*", help="Optional subset of table names to migrate.")
    parser.add_argument("--page-size", type=int, default=1000, help="Rows per D1 API page (default 1000).")
    args = parser.parse_args()

    account_id = (os.getenv("CF_ACCOUNT_ID") or "").strip()
    db_id = (os.getenv("CF_D1_DATABASE_ID") or "").strip()
    api_token = (os.getenv("CF_API_TOKEN") or "").strip()

    if not account_id or not db_id or not api_token or api_token.startswith("CHANGE_ME"):
        print("[ERROR] Set CF_ACCOUNT_ID, CF_D1_DATABASE_ID, and CF_API_TOKEN in .env first.")
        return 1

    engine = new_engine()
    if engine.dialect.name != "postgresql":
        print(f"[ERROR] Expected PostgreSQL target, got dialect: {engine.dialect.name}")
        return 1

    print("Ensuring PostgreSQL schema exists...")
    Base.metadata.create_all(engine)

    selected = set(args.tables) if args.tables else None
    grand_total = 0
    for table, order_col, json_cols, has_serial in TABLES:
        if selected and table not in selected:
            continue
        grand_total += migrate_table(
            engine, account_id, db_id, api_token, table, order_col, json_cols, has_serial, page_size=args.page_size
        )

    print(f"\n=== Migration complete: {grand_total:,} total rows processed ===")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
