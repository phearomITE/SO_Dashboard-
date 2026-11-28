-- SO Alert Bot & Admin Dashboard — Cloudflare D1 (SQLite) Schema
-- Timestamps are stored as ISO-8601 Cambodia ICT strings ('YYYY-MM-DD HH:MM:SS')
-- matching Python db.now() so range queries and sorting are exact and index-friendly.

CREATE TABLE IF NOT EXISTS so_roster_v1 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee TEXT UNIQUE,
  uid INTEGER,
  name TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  dealer TEXT NOT NULL DEFAULT '',
  position TEXT NOT NULL DEFAULT 'SO',
  active INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'excel'
);
CREATE INDEX IF NOT EXISTS idx_roster_uid ON so_roster_v1(uid);
CREATE INDEX IF NOT EXISTS idx_roster_region_dealer ON so_roster_v1(region, dealer);

CREATE TABLE IF NOT EXISTS so_groups_v1 (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  code TEXT NOT NULL DEFAULT '',
  topic INTEGER,
  test_uids TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_groups_code ON so_groups_v1(code);

CREATE TABLE IF NOT EXISTS so_controllers_v1 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  UNIQUE(uid, code)
);
CREATE INDEX IF NOT EXISTS idx_controllers_code ON so_controllers_v1(code);

CREATE TABLE IF NOT EXISTS so_states_v1 (
  key TEXT PRIMARY KEY,
  data TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS so_events_v1 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat INTEGER NOT NULL,
  mid INTEGER NOT NULL,
  uid INTEGER NOT NULL,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  UNIQUE(chat, mid)
);
CREATE INDEX IF NOT EXISTS idx_events_at ON so_events_v1(at);
CREATE INDEX IF NOT EXISTS idx_events_chat_at ON so_events_v1(chat, at);
CREATE INDEX IF NOT EXISTS idx_events_uid_at ON so_events_v1(uid, at);
CREATE INDEX IF NOT EXISTS idx_events_kind_at ON so_events_v1(kind, at);

CREATE TABLE IF NOT EXISTS so_missing_v1 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat INTEGER NOT NULL,
  uid INTEGER NOT NULL,
  start TEXT NOT NULL,
  end TEXT NOT NULL,
  sent TEXT,
  alert_mid INTEGER,
  question_mid INTEGER,
  reason TEXT,
  reason_at TEXT,
  person TEXT NOT NULL DEFAULT '{}',
  UNIQUE(chat, uid, start)
);
CREATE INDEX IF NOT EXISTS idx_missing_start ON so_missing_v1(start);
CREATE INDEX IF NOT EXISTS idx_missing_chat_start ON so_missing_v1(chat, start);
CREATE INDEX IF NOT EXISTS idx_missing_uid_start ON so_missing_v1(uid, start);

CREATE TABLE IF NOT EXISTS so_leave_v1 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat INTEGER NOT NULL,
  uid INTEGER NOT NULL,
  employee TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  dealer TEXT NOT NULL DEFAULT '',
  position TEXT NOT NULL DEFAULT 'SO',
  start TEXT NOT NULL,
  end TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  source_message_id INTEGER,
  recorded_by INTEGER,
  recorded_at TEXT NOT NULL,
  UNIQUE(chat, uid, start, end)
);
CREATE INDEX IF NOT EXISTS idx_leave_start_end ON so_leave_v1(start, end);
CREATE INDEX IF NOT EXISTS idx_leave_uid ON so_leave_v1(uid);
CREATE INDEX IF NOT EXISTS idx_leave_employee ON so_leave_v1(employee);

CREATE TABLE IF NOT EXISTS so_plans_v1 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch TEXT NOT NULL,
  employee TEXT NOT NULL,
  day TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_plans_batch_day ON so_plans_v1(batch, day);
CREATE INDEX IF NOT EXISTS idx_plans_batch_emp ON so_plans_v1(batch, employee);

CREATE TABLE IF NOT EXISTS silver_location_v1 (
  commune_code TEXT PRIMARY KEY,
  province_code TEXT NOT NULL DEFAULT '',
  province_name TEXT NOT NULL DEFAULT '',
  province_name_kh TEXT NOT NULL DEFAULT '',
  district_code TEXT NOT NULL DEFAULT '',
  district_name TEXT NOT NULL DEFAULT '',
  district_name_kh TEXT NOT NULL DEFAULT '',
  commune_name TEXT NOT NULL DEFAULT '',
  commune_name_kh TEXT NOT NULL DEFAULT '',
  commune_district_kh TEXT NOT NULL DEFAULT '',
  dealer TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  source_hash TEXT NOT NULL DEFAULT '',
  batch TEXT NOT NULL DEFAULT '',
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_silver_loc_dealer ON silver_location_v1(dealer);
CREATE INDEX IF NOT EXISTS idx_silver_loc_region ON silver_location_v1(region);

CREATE TABLE IF NOT EXISTS hermes_incident_memory_v1 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signature TEXT NOT NULL DEFAULT '',
  component TEXT NOT NULL DEFAULT '',
  severity TEXT NOT NULL DEFAULT 'error',
  symptoms TEXT NOT NULL DEFAULT '',
  investigation TEXT NOT NULL DEFAULT '',
  root_cause TEXT NOT NULL DEFAULT '',
  fix_action TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'resolved',
  verification TEXT NOT NULL DEFAULT '',
  duration_seconds REAL NOT NULL DEFAULT 0.0,
  used_learned_playbook INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  recovered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_hermes_inc_created ON hermes_incident_memory_v1(created_at);

CREATE TABLE IF NOT EXISTS hermes_playbook_v1 (
  signature TEXT PRIMARY KEY,
  component TEXT NOT NULL DEFAULT '',
  pattern TEXT NOT NULL DEFAULT '',
  root_cause_en TEXT NOT NULL DEFAULT '',
  root_cause_km TEXT NOT NULL DEFAULT '',
  fix_action TEXT NOT NULL DEFAULT '',
  success_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  avg_fix_seconds REAL NOT NULL DEFAULT 0.0,
  last_used_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS dashboard_users_v1 (
  email TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dashboard_sessions_v1 (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  user_agent TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_dash_sess_email ON dashboard_sessions_v1(email);

CREATE TABLE IF NOT EXISTS dashboard_auth_kv_v1 (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dashboard_audit_v1 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  before_data TEXT,
  after_data TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now', '+7 hours'))
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON dashboard_audit_v1(created_at);
