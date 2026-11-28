// Cloudflare D1 helpers, Cambodia ICT (UTC+7) clock, holidays, bot control & settings.

export const EXCLUDED_CHAT_IDS = new Set([-1004303041907]);
export const AUTO_AL_HOUR = 16; // 16:00 PM ICT
export const WEEKDAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
export const DEFAULT_WORKING_DAYS = {
  mon: true,
  tue: true,
  wed: true,
  thu: true,
  fri: true,
  sat: false,
  sun: false,
};

export const DEFAULT_CAMBODIA_HOLIDAYS = {
  // 2026 (21 holidays — Official Company Announcement: Chinese New Year Feb 17–19 substitutes Jan 7, May 5 & Sep 24)
  "2026-01-01": "International New Year Day",
  "2026-02-17": "Chinese New Year (Day 1 — Substitute from 07 Jan Victory Day)",
  "2026-02-18": "Chinese New Year (Day 2 — Substitute from 05 May Royal Ploughing)",
  "2026-02-19": "Chinese New Year (Day 3 — Substitute from 24 Sep Constitution Day)",
  "2026-03-08": "International Women's Day",
  "2026-04-14": "Khmer New Year Days (Day 1)",
  "2026-04-15": "Khmer New Year Days (Day 2)",
  "2026-04-16": "Khmer New Year Days (Day 3)",
  "2026-05-01": "International Labor Day and Visak Bochea Ceremony",
  "2026-05-14": "King Norodom Sihamoni's Birthday",
  "2026-06-18": "Queen Norodom Monineath Sihanouk's Birthday",
  "2026-10-10": "Pchum Ben Days (Day 1)",
  "2026-10-11": "Pchum Ben Days (Day 2)",
  "2026-10-12": "Pchum Ben Days (Day 3)",
  "2026-10-15": "Commemoration Day of Former King Norodom Sihanouk",
  "2026-10-29": "King Norodom Sihamoni's Coronation Day",
  "2026-11-09": "Independence Day",
  "2026-11-23": "Water Festival Day (Day 1)",
  "2026-11-24": "Water Festival Day (Day 2)",
  "2026-11-25": "Water Festival Day (Day 3)",
  "2026-12-29": "Peace Day Cambodia",
  // 2027 (22 holidays)
  "2027-01-01": "International New Year's Day",
  "2027-01-07": "Victory Day over Genocide",
  "2027-03-08": "International Women's Day",
  "2027-04-14": "Khmer New Year (Day 1)",
  "2027-04-15": "Khmer New Year (Day 2)",
  "2027-04-16": "Khmer New Year (Day 3)",
  "2027-05-01": "International Labour Day",
  "2027-05-14": "King Norodom Sihamoni's Birthday",
  "2027-05-20": "Visak Bochea Day",
  "2027-05-24": "Royal Ploughing Ceremony",
  "2027-06-18": "Queen Mother's Birthday",
  "2027-09-24": "Constitution Day",
  "2027-09-29": "Pchum Ben Festival (Day 1)",
  "2027-09-30": "Pchum Ben Festival (Day 2)",
  "2027-10-01": "Pchum Ben Festival (Day 3)",
  "2027-10-15": "Commemoration Day of King Father",
  "2027-10-29": "King's Coronation Day",
  "2027-11-09": "National Independence Day",
  "2027-11-13": "Water Festival / Bon Om Touk (Day 1)",
  "2027-11-14": "Water Festival / Bon Om Touk (Day 2)",
  "2027-11-15": "Water Festival / Bon Om Touk (Day 3)",
  "2027-12-29": "Peace Day in Cambodia",
};

export const QUESTION_DEFAULTS = {
  wrong_plan: true,
  over_10km: true,
  reason_acknowledgement: true,
  missing_report_followup: true,
};

export const TOPIC_CATEGORIES = [
  "morning_talk",
  "wrong_plan",
  "over_10km",
  "user_al",
  "distant_dealer",
  "user_in_wrong_group",
  "new_user_join",
  "missing_report",
  "banner_report",
  "parasol",
  "detect_error",
];

// Cambodia ICT = UTC+7 (no DST)
const ICT_OFFSET_MS = 7 * 3600 * 1000;

export function nowIctDate(baseMs = Date.now()) {
  return new Date(baseMs + ICT_OFFSET_MS);
}

export function pad2(n) {
  return String(n).padStart(2, "0");
}

export function formatIctDate(d = nowIctDate()) {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function formatIctTimestamp(d = nowIctDate()) {
  return `${formatIctDate(d)} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

export function formatIctIso(d = nowIctDate()) {
  return `${formatIctDate(d)}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

export function unixToIctTimestamp(unixSec) {
  return formatIctTimestamp(nowIctDate(unixSec * 1000));
}

export function parseIctTimestamp(str) {
  if (!str) return null;
  const s = String(str).trim().replace("T", " ").slice(0, 19);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)));
}

export function addDaysIso(isoDate, days) {
  const m = String(isoDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return isoDate;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + days));
  return formatIctDate(d);
}

export function daysBetweenIso(startIso, endIso) {
  const a = parseIctTimestamp(startIso);
  const b = parseIctTimestamp(endIso);
  if (!a || !b) return 0;
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

// 0 = Monday .. 6 = Sunday (matching Python date.weekday())
export function weekdayPy(isoDate) {
  const d = parseIctTimestamp(isoDate);
  if (!d) return 0;
  return (d.getUTCDay() + 6) % 7;
}

export function formatTime12h(tsStr) {
  const d = parseIctTimestamp(tsStr);
  if (!d) return "";
  let h = d.getUTCHours();
  const min = pad2(d.getUTCMinutes());
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${pad2(h)}:${min} ${ampm}`;
}

export function formatDateDMY(isoOrTs) {
  const m = String(isoOrTs || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(isoOrTs || "");
}

export function formatDateDMYDot(isoOrTs) {
  const m = String(isoOrTs || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : String(isoOrTs || "");
}

export function isAutoAlActive(targetDayIso, nowD = nowIctDate()) {
  const todayIso = formatIctDate(nowD);
  if (targetDayIso < todayIso) return true;
  if (targetDayIso === todayIso && nowD.getUTCHours() >= AUTO_AL_HOUR) return true;
  return false;
}

export function parseJson(str, fallback = {}) {
  if (str == null) return fallback;
  if (typeof str === "object") return str;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export function isTestGroup(title, code = "") {
  const t = String(title || "").trim().toLowerCase().replace(/\s+/g, " ");
  const c = String(code || "").trim().toUpperCase();
  return t === "test_so" || c === "R9" || c.startsWith("R9-");
}

export async function getState(db, key, fallback = {}) {
  const row = await db.prepare("SELECT data FROM so_states_v1 WHERE key = ?").bind(key).first();
  return row ? parseJson(row.data, fallback) : fallback;
}

export async function putState(db, key, data) {
  const payload = JSON.stringify(data ?? {});
  await db
    .prepare("INSERT INTO so_states_v1 (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data")
    .bind(key, payload)
    .run();
}

export async function getStatesByPrefix(db, prefix) {
  // Use B-tree range scan (>= prefix AND < prefix + \uffff) instead of LIKE so SQLite uses PRIMARY KEY index!
  const { results } = await db
    .prepare("SELECT key, data FROM so_states_v1 WHERE key >= ? AND key < ?")
    .bind(prefix, `${prefix}\uffff`)
    .all();
  const out = {};
  for (const r of results || []) out[r.key] = parseJson(r.data, {});
  return out;
}

export async function writeAudit(db, actor, action, entity, entityId, before = null, after = null) {
  try {
    await db
      .prepare(
        "INSERT INTO dashboard_audit_v1 (actor, action, entity, entity_id, before_data, after_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .bind(
        String(actor || "admin"),
        String(action),
        String(entity),
        String(entityId),
        before !== null ? JSON.stringify(before) : null,
        after !== null ? JSON.stringify(after) : null,
        formatIctTimestamp()
      )
      .run();
  } catch {
    // Audit failure must never block operational writes
  }
}

export async function getHolidayMap(db) {
  const custom = await getState(db, "khmer_holidays_custom_v1", {});
  const added = custom.added && typeof custom.added === "object" ? custom.added : {};
  const removed = new Set(Array.isArray(custom.removed) ? custom.removed.map(String) : []);
  const merged = {};
  for (const [iso, title] of Object.entries(DEFAULT_CAMBODIA_HOLIDAYS)) {
    if (!removed.has(iso)) merged[iso] = title;
  }
  for (const [iso, title] of Object.entries(added)) {
    if (!removed.has(iso) && String(title || "").trim()) merged[iso] = String(title).trim();
  }
  return merged;
}

export async function getKhmerHolidayName(db, isoDate = formatIctDate()) {
  const map = await getHolidayMap(db);
  return map[isoDate] || null;
}

export async function listKhmerHolidays(db) {
  const todayIso = formatIctDate();
  const map = await getHolidayMap(db);
  const weekdayNames = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  return Object.entries(map)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([iso, name]) => {
      const wd = weekdayPy(iso);
      return {
        date: iso,
        year: Number(iso.slice(0, 4)),
        weekday: weekdayNames[wd],
        display_date: `${iso} (${weekdayNames[wd]})`,
        name,
        is_today: iso === todayIso,
        is_weekend: wd >= 5,
      };
    });
}

export async function getWorkingDays(db) {
  const saved = await getState(db, "working_days_v1", {});
  const out = {};
  for (const d of WEEKDAY_KEYS) out[d] = Boolean(saved[d] ?? DEFAULT_WORKING_DAYS[d]);
  return out;
}

export async function getKhmerHolidaysPause(db) {
  const saved = await getState(db, "khmer_holidays_v1", {});
  return saved.pause_on_holidays !== undefined ? Boolean(saved.pause_on_holidays) : true;
}

export async function getQuestionSettings(db) {
  const saved = await getState(db, "question_settings_v1", {});
  const out = {};
  for (const [k, def] of Object.entries(QUESTION_DEFAULTS)) {
    out[k] = saved[k] !== undefined ? Boolean(saved[k]) : def;
  }
  return out;
}

export async function getAlertIntervalMinutes(db) {
  const saved = await getState(db, "alert_interval_minutes", {});
  const m = Number(saved.minutes ?? 30);
  return Number.isFinite(m) && m >= 5 && m <= 60 && m % 5 === 0 ? m : 30;
}

export async function getBotControl(db) {
  const saved = await getState(db, "bot_automation_v1", {});
  const nowD = nowIctDate();
  const todayIso = formatIctDate(nowD);
  const workingDays = await getWorkingDays(db);
  const dayKey = WEEKDAY_KEYS[weekdayPy(todayIso)];
  const isWorking = Boolean(workingDays[dayKey]);
  const holidaysPause = await getKhmerHolidaysPause(db);
  const holidayName = await getKhmerHolidayName(db, todayIso);
  const holidayPaused = Boolean(holidaysPause && holidayName);
  const pausedUntil = saved.paused_until || null;
  let pauseActive = false;
  if (pausedUntil) {
    const pu = parseIctTimestamp(pausedUntil);
    if (pu && pu.getTime() > nowD.getTime()) pauseActive = true;
  }
  const manualEnabled = saved.enabled !== undefined ? Boolean(saved.enabled) : true;
  const effectiveEnabled = manualEnabled && !pauseActive && isWorking && !holidayPaused;
  return {
    enabled: effectiveEnabled,
    manual_enabled: manualEnabled,
    paused_until: pauseActive ? pausedUntil : null,
    temporary_break: pauseActive,
    is_working_day: isWorking,
    working_day_paused: !isWorking,
    khmer_holidays_pause: holidaysPause,
    holiday_name: holidayName,
    holiday_paused: holidayPaused,
    changed_at: saved.changed_at || null,
    changed_by: saved.changed_by || null,
  };
}

export async function isAutomationEnabled(db) {
  const ctrl = await getBotControl(db);
  return ctrl.enabled;
}

export async function getCentralChatId(db, env) {
  const saved = await getState(db, "central_alert_chat", {});
  return Number(saved.chat_id || env.CENTRAL_ALERT_CHAT_ID || 0);
}

export async function getCentralTopicId(db, env, category) {
  const cat = String(category || "").trim().toLowerCase();
  if (TOPIC_CATEGORIES.includes(cat)) {
    const saved = await getState(db, `central_topic:${cat}`, {});
    if (saved.topic_id !== undefined && saved.topic_id !== null) {
      return Number(saved.topic_id || 0);
    }
  }
  return cat === "parasol" ? 0 : Number(env.CENTRAL_ALERT_TOPIC_ID || 0);
}

export function listBotRules() {
  return [
    {
      id: "tracking_24_7",
      title: "24h/7 Dashboard Check-In & Data Tracking (00:00 AM – 00:00 AM, Mon–Sun & Holidays)",
      schedule: "24 Hours / 7 Days (Always Active · Cloudflare Edge)",
      detail:
        "Every GPS location pin, photo report, and form sent by SO/SS in all 65 Execution groups is tracked 24h/7 in Cloudflare D1 and updates Live Map Check In, Performance, Plan Sale / Actual Plan, and Report GP instantly.",
    },
    {
      id: "parasol_topic",
      title: "Parasol Topic Forwarding (Group_SO_Controll → Parasol)",
      schedule: "24 Hours / 7 Days (Instant Webhook Forwarding)",
      detail:
        "Forwards report photos + GPS location to the Parasol topic whenever POSM: has any value OR when POSM: is blank and all 4 fields (Water, C-Cola, CB ED/ED, Exprez) are filled.",
    },
    {
      id: "banner_topic",
      title: "Banner Report Topic Forwarding (Group_SO_Controll → Banner Report)",
      schedule: "24 Hours / 7 Days (Instant Webhook Forwarding)",
      detail:
        "Forwards report photos + caption to the Banner Report topic whenever Banner Type: has a non-empty value.",
    },
    {
      id: "morning_talk_al",
      title: "Morning Talk & User AL Topic Forwarding (Group_SO_Controll → Morning Talk & User AL)",
      schedule: "24 Hours / 7 Days (Always Active)",
      detail:
        "Mirrors Morning Talk attendance reports, auto-detects full-day/half-day Annual Leave (AL), pauses Missing Report alerts for employees on AL, and auto-marks non-active SO/SS as AL at 16:00 PM ICT.",
    },
    {
      id: "working_time_alerts",
      title: "Missing Report Alert Check Interval (08:00–11:45 & 13:00–16:45 ICT)",
      schedule: "Active Working Time Days Only (Paused on Sat/Sun & Khmer Public Holidays)",
      detail:
        "Cloudflare Cron checks completed reporting windows every 5 minutes and dispatches combined Missing Report alerts across all 65 groups simultaneously right on time (:00 / :30) with zero delay.",
    },
    {
      id: "late_checkin_bell",
      title: "Late First Check-In Notification Bell (> 09:00 AM ICT)",
      schedule: "Daily from 09:01 AM ICT",
      detail:
        "Dashboard top-bar notification bell lists SO/SS employees whose first check-in of the day occurred after 09:00 AM (09:01 AM onwards).",
    },
  ];
}
