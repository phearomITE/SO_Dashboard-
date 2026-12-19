import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { handleAdminRoutes } from "../cloudflare_worker/src/api_admin.js";
import { clearSnapshotCache, handleDashboardRoutes, handleDashboardSnapshot } from "../cloudflare_worker/src/api_dashboard.js";
import worker from "../cloudflare_worker/src/index.js";
import { replayKvQueuedEvents, runMissReportTick } from "../cloudflare_worker/src/cron.js";
import { isEarlyFinish, putState } from "../cloudflare_worker/src/db.js";
import { handleTelegramWebhook } from "../cloudflare_worker/src/telegram.js";
import { parsePlanWorkbookBuffer } from "../admin_frontend/src/planExcelParser.js";
import { readMasterRosterWorkbook } from "../admin_frontend/src/masterRosterExcel.js";

const require = createRequire(new URL("../admin_frontend/package.json", import.meta.url));
const XLSX = require("xlsx");
const base = "https://dashboard.test";

function makeDb() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(new URL("../cloudflare_worker/schema.sql", import.meta.url), "utf-8"));
  const prepare = (sql, args = []) => {
    const statement = raw.prepare(sql);
    return {
      bind: (...values) => prepare(sql, values),
      first: async () => statement.get(...args) || null,
      all: async () => ({ results: statement.all(...args) }),
      run: async () => ({ meta: statement.run(...args) }),
    };
  };
  const batch = async (statements) => {
    raw.exec("BEGIN");
    try {
      const results = [];
      for (const stmt of statements) results.push(await stmt.run());
      raw.exec("COMMIT");
      return results;
    } catch (error) {
      raw.exec("ROLLBACK");
      throw error;
    }
  };
  return { raw, db: { prepare, batch } };
}

function workbook(rows, file, options) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), "Schedule");
  return parsePlanWorkbookBuffer(XLSX.write(book, { type: "buffer", bookType: "xlsx" }), file, options);
}

function admin(env, route, { method = "GET", body, channel = "gt" } = {}) {
  const path = `/api/v1/admin/${route}`;
  const url = new URL(path, base);
  if (channel === "horeca") url.searchParams.set("channel", channel);
  return handleAdminRoutes(new Request(url, { method, body: body ? JSON.stringify(body) : undefined }), env, path);
}

test("Early Finish is strict at 5 PM and starts after 5 PM on the current day", () => {
  assert.equal(isEarlyFinish("16:59:59", "2026-11-03", "2026-11-04", "08:00"), true);
  assert.equal(isEarlyFinish("17:00:00", "2026-11-03", "2026-11-04", "08:00"), false);
  assert.equal(isEarlyFinish("16:59", "2026-11-04", "2026-11-04", "16:59"), false);
  assert.equal(isEarlyFinish("16:59", "2026-11-04", "2026-11-04", "17:00"), true);
});

test("Map GT and Commune First Check count recorded leave even when the employee checks in", async t => {
  const date = "2026-12-22";
  const clock = t.mock.method(Date, "now", () => Date.parse(`${date}T08:59:00Z`));
  const { db, raw } = makeDb();
  t.after(() => raw.close());
  raw.exec(`
    INSERT INTO so_roster_v1 (employee, uid, name, region, dealer, position) VALUES
      ('E101',101,'First SO','R1','CA1','SO'),
      ('E102',102,'Second SO','R2','KDL1','SS'),
      ('E103',103,'Third SO','R2','KDL1','SO'),
      ('E104',104,'Fourth SO','R2','KDL1','SO');
    INSERT INTO so_leave_v1 (chat, uid, employee, start, end, recorded_at) VALUES
      (-1001,101,'E104','${date} 13:00:00','${date} 17:00:00','${date} 08:10:00'),
      (-1001,101,'E101','${date} 08:00:00','${date} 12:00:00','${date} 08:00:00'),
      (-1002,999,'E102','${date} 08:00:00','${date} 12:00:00','${date} 08:00:00'),
      (-1002,104,'E104','2026-12-21 15:00:00','${date} 00:00:00','2026-12-21 14:00:00');
    INSERT INTO so_events_v1 (chat, mid, uid, at, kind, data) VALUES
      (-1001,1,101,'${date} 08:40:00','pin','{"lat":12.5,"lon":104.7}'),
      (-1002,2,104,'${date} 09:00:00','pin','{"lat":12.5,"lon":104.7,"sales_channel":"horeca"}');
  `);
  const env = { DB: db };
  const path = "/api/v1/admin/performance/commune-checkin";
  const snapshot = async () => (await handleDashboardSnapshot(
    new Request(`${base}/api/v1/dashboard/snapshot?day=${date}`), env
  )).json();
  const report = async (suffix = "") => (await handleAdminRoutes(
    new Request(`${base}${path}${suffix}?date=${date}`), env, path + suffix
  ));
  const checkCounts = async expected => {
    const map = await snapshot();
    const data = await (await report()).json();
    const employeeIds = new Set(map.leaves.map(r => r.employee_id));
    assert.equal(employeeIds.size, expected);
    assert.equal(data.al_count, expected);
    assert.deepEqual(data.rows.filter(r => r.annual_leave).map(r => r.employee_id).sort(), [...employeeIds].sort());
    assert.equal(data.summary_by_region.reduce((sum, region) => sum + region.al_count, 0), expected);
    return data;
  };

  const morning = await checkCounts(2);
  assert.equal(morning.rows[0].status, "Wrong Plan");
  assert.equal(morning.rows.find(row => row.employee_id === "E102").status, "AL");
  assert.equal(morning.checked_in_so, 1);
  assert.equal(morning.no_checkin_so, 2);
  assert.equal(morning.summary_by_region[0].al_count, 1);
  const res = await report("/export");
  const book = XLSX.read(Buffer.from(await res.arrayBuffer()), { type: "buffer" });
  const detail = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1 });
  assert.equal(detail.find(row => row[2] === "E101")[7], "Wrong Plan · AL");

  clock.mock.mockImplementation(() => Date.parse(`${date}T09:00:00Z`));
  await clearSnapshotCache(env);
  const afternoon = await checkCounts(4);
  assert.equal(afternoon.rows.find(row => row.employee_id === "E103").annual_leave, "Auto AL (16:00 ICT)");
  assert.equal(afternoon.no_checkin_so, 0);
});

test("GT map and Commune First Check share the saved date and roster when D1 is over quota", async t => {
  const date = "2026-12-23";
  const time = Date.parse(`${date}T03:00:00Z`);
  const clock = t.mock.method(Date, "now", () => time);
  const { raw, db } = makeDb();
  t.after(() => raw.close());
  raw.exec(`
    INSERT INTO so_roster_v1 (employee, uid, name, region, dealer, position, active) VALUES
      ('E1',101,'Active One','R5','KTH2','SO',1),
      ('E2',102,'Active Two','R2','KDL1','SS',1),
      ('E3',103,'Disabled','R5','KTH2','SO',0);
    INSERT INTO so_events_v1 (chat, mid, uid, at, kind, data) VALUES
      (-1001,1,101,'${date} 09:00:00','pin','{"lat":12.5,"lon":104.7,"person":{"employee":"E2"}}'),
      (-1001,2,401,'${date} 09:10:00','pin','{"lat":12.5,"lon":104.7,"person":{"employee":"E1"}}'),
      (-1001,3,103,'${date} 09:20:00','pin','{"lat":12.5,"lon":104.7}'),
      (-1001,4,102,'${date} 09:05:00','pin','{"lat":12.5,"lon":104.7}');
  `);
  const values = new Map([
    ["api_fb:/api/v1/admin/roster", JSON.stringify({ source: "kv_master_fallback", items: [{ employee_id: "STALE" }] })],
  ]);
  const SO_CACHE = {
    async get(key) { return values.get(key) || null; },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
  };
  const ctx = { waitUntil() {} };
  const fetchRoute = (path, DB = db) => worker.fetch(new Request(base + path), { DB, SO_CACHE }, ctx);
  const mapPath = `/api/v1/dashboard/snapshot?start=${date}&end=${date}`;
  const live = await (await fetchRoute(mapPath)).json();
  assert.equal(live.checkins.length, 4);
  const performance = await (await fetchRoute(`/api/v1/admin/performance?start=${date}&end=${date}&summary=1`)).json();
  assert.equal(performance.timeline[0].checkins, 3);
  for (const [trendField, scopeField] of [
    ["late_report", "late_after_830"],
    ["early_finish", "finish_before_5pm"],
    ["less_20_visit", "less_than_20_visits"],
  ]) {
    const expected = performance.timeline[0][trendField];
    for (const scope of [performance.by_region, performance.by_dealer]) {
      assert.equal(scope.reduce((sum, row) => sum + row[scopeField], 0), expected);
    }
  }
  assert.equal(performance.by_region.find(row => row.region === "R5").checkins, 2);

  clock.mock.mockImplementation(() => time + 11 * 60_000);
  const denied = { prepare() { throw new Error("D1 daily row read limit"); } };
  const map = await (await fetchRoute(mapPath, denied)).json();
  const report = await (await fetchRoute(`/api/v1/admin/performance/commune-checkin?date=${date}&region=R5`, denied)).json();
  const r5 = map.checkins.filter(pin => pin.region === "R5" && pin.active_gt_member);
  assert.equal(report.quota_fallback, true);
  assert.equal(map.snapshot_as_of, report.snapshot_as_of);
  assert.equal(report.total_visits, r5.length);
  assert.equal(report.checked_in_so, new Set(r5.map(pin => pin.employee_id)).size);
  assert.equal(report.total_so, map.roster.filter(row => row.region === "R5").length);
  const roster = await (await fetchRoute("/api/v1/admin/roster", denied)).json();
  assert.deepEqual(roster.items.map(row => row.employee_id), map.roster.map(row => row.employee_id));
  assert.equal((await fetchRoute("/api/v1/admin/performance/commune-checkin?date=2026-12-24", denied)).status, 503);
});

test("GT Master Sale imports a populated workbook sheet and validates the whole replacement", async t => {
  const { raw, db } = makeDb();
  t.after(() => raw.close());
  raw.exec("INSERT INTO so_roster_v1 (employee, uid, name, region, dealer, position) VALUES ('OLD',90,'Old','R1','CA1','SO')");
  const book = XLSX.utils.book_new();
  const columns = ["Region", "Dealer", "Employee ID", "Sale Name", "Position", "ID Telegram"];
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([columns]), "List_SO");
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([columns, ["R1", "CA1", "0001", "New", "Sales Officer", 100]]), "All SS & SO");
  const file = new File([XLSX.write(book, { type: "buffer", bookType: "xlsx" })], "master.xlsx");
  const items = await readMasterRosterWorkbook(file);
  assert.equal(items[0].employee, "0001");
  const path = "/api/v1/admin/roster/sync-master";
  const submit = rows => worker.fetch(new Request(base + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: rows }),
  }), { DB: db }, { waitUntil() {} });
  assert.equal((await submit([...items, ...items])).status, 422);
  assert.equal(raw.prepare("SELECT active FROM so_roster_v1 WHERE employee='OLD'").get().active, 1);
  assert.equal((await submit(items)).status, 200);
  assert.equal(raw.prepare("SELECT active FROM so_roster_v1 WHERE employee='OLD'").get().active, 0);
  assert.equal(raw.prepare("SELECT position FROM so_roster_v1 WHERE employee='0001'").get().position, "SO");
});

test("Reason Summary counts late starts and early finishes once per employee per ICT day", async t => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-14T09:59:00Z"));
  const { db, raw } = makeDb();
  raw.exec("INSERT INTO so_roster_v1 (employee, uid, name, region, dealer, position, active) VALUES ('E001',101,'Demo SO','R1','CA1','SO',1)");
  const insert = raw.prepare("INSERT INTO so_events_v1 (chat, mid, uid, at, kind, data) VALUES (-1001, ?, 101, ?, 'pin', ?)");
  const point = JSON.stringify({ lat: 12.5, lon: 104.7, person: { employee: "E001" } });
  ["2026-12-13 16:59:59", "2026-12-13 08:30:59", "2026-12-14 09:02:00", "2026-12-14 08:31:00"]
    .forEach((at, i) => insert.run(i + 1, at, point));
  const path = "/api/v1/admin/miss-report";
  const request = new Request(`${base}${path}?start=2026-12-13&end=2026-12-14&region=R1`);
  const result = await (await handleAdminRoutes(request, { DB: db }, path)).json();
  assert.equal(result.summary.total_visit, 4);
  assert.equal(result.summary.late_visit_830, 1);
  assert.equal(result.summary.early_finish, 1);
  assert.equal(result.items[0].late_visit_830, 1);
  assert.equal(result.items[0].early_finish, 1);
  raw.close();
});

test("workbooks can move fields and include extra columns or visits on separate date rows", () => {
  const parsed = workbook([
    ["December plan"],
    ["Store Segment", "Visit Date", "Account Name", "EmployeeID", "Salesperson Name", "Distributor Code", "TG ID"],
    ["Hotel", "01/12/2026", "Hotel One", "0001", "Demo Person", "KDL1", 412345],
    ["Cafe", "16/12/2026", "Cafe Two", "0001", "Demo Person", "KDL1", 412345],
  ], "HORECA.xlsx", { channel: "horeca", cycleStart: "2026-12-01" });
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].values["employee id"], "0001");
  assert.equal(parsed.items[0].values.outlet, "Hotel One");
  assert.equal(parsed.items[0].values["extra:store segment"], "Hotel");
  assert.deepEqual(parsed.items[0].schedule, { "2026-12-01": "Visit" });
  assert.equal(parsed.dates.at(-1), "2026-12-14");
});

test("an explicit cycle excludes repeated day numbers from earlier months", () => {
  const days = Array.from({ length: 34 }, (_, index) => new Date(Date.UTC(2026, 10, 27 + index)));
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const plan = workbook([
    ["DEC.26"],
    ["Employee ID", "Commune Name", ...days.map(day => day.getUTCDate())],
    ["", "", ...days.map(day => names[day.getUTCDay()])],
    ["0001", "Commune One", ...days.map(day => {
      const date = day.toISOString().slice(0, 10);
      return date === "2026-11-28" || date === "2026-12-04" || date === "2026-12-29" ? "HOR" : "";
    })],
  ], "December HORECA.xlsx", { channel: "horeca", cycleStart: "2026-12-01" });
  assert.equal(plan.latest.rows, 1);
  assert.deepEqual(plan.items[0].schedule, { "2026-12-04": "HOR" });
});

test("health and HORECA pages report a reached D1 daily quota", async () => {
  const db = {
    prepare() {
      return {
        bind() { return this; },
        first: async () => { throw Error("D1_ERROR: daily row read limit exceeded"); },
        all: async () => { throw Error("D1_ERROR: daily row read limit exceeded"); },
      };
    },
  };
  const ctx = { waitUntil() {} };
  const health = await (await worker.fetch(new Request(base + "/health"), { DB: db }, ctx)).json();
  assert.equal(health.status, "limited");
  assert.equal(health.database, false);
  const plan = await worker.fetch(new Request(base + "/api/v1/admin/plans?channel=horeca"), { DB: db }, ctx);
  assert.equal(plan.status, 503);
  assert.equal(plan.headers.get("X-Quota-Fallback"), "empty:d1-daily-limit");
  assert.match((await plan.json()).detail, /7:00 AM ICT/);
});

test("Telegram tries D1 writes during a read quota and queues failures for duplicate-safe replay", async (t) => {
  const { raw, db } = makeDb();
  t.after(() => raw.close());
  const values = new Map();
  const kv = {
    async get(key) { return values.get(key) ?? null; },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
    async list({ prefix }) {
      return { keys: [...values.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })), list_complete: true };
    },
  };
  const readLimited = {
    prepare(sql) {
      if (sql.startsWith("SELECT")) return { bind() { return this; }, async first() { throw new Error("D1 daily row read limit"); } };
      return db.prepare(sql);
    },
  };
  const date = Date.parse("2026-12-09T15:00:00+07:00") / 1000;
  const post = (message_id, DB, SO_CACHE = kv) => handleTelegramWebhook(new Request(base + "/telegram/test", {
    method: "POST",
    body: JSON.stringify({ message: {
      chat: { id: -1001234567890, title: "R1-CA1 Execution Excellent", type: "supergroup" },
      from: { id: 13211, first_name: "Test Rep" }, date, message_id, photo: [{ file_id: "photo" }],
    } }),
  }), { DB, SO_CACHE }, { waitUntil() {} });

  assert.equal((await post(21, readLimited)).status, 200);
  assert.equal(raw.prepare("SELECT count(*) AS count FROM so_events_v1").get().count, 1);
  assert.equal(values.size, 0);

  const writeLimited = {
    prepare() { return { bind() { return this; }, async first() { return null; }, async run() { throw new Error("D1 daily row write limit"); } }; },
  };
  assert.equal((await post(22, writeLimited)).status, 200);
  const queueKey = "kv_queue:2026-12-09:-1001234567890:22";
  const queued = values.get(queueKey);
  assert.ok(queued);
  const firstReplay = await replayKvQueuedEvents({ DB: db, SO_CACHE: kv });
  assert.equal(firstReplay.inserted, 1);
  assert.equal(values.has(queueKey), false);
  assert.equal(JSON.parse(raw.prepare("SELECT data FROM so_events_v1 WHERE mid = 22").get().data).recovery_source, "kv");
  values.set(queueKey, queued);
  assert.equal((await replayKvQueuedEvents({ DB: db, SO_CACHE: kv })).inserted, 0);
  assert.equal(raw.prepare("SELECT count(*) AS count FROM so_events_v1").get().count, 2);
  const failingKv = { ...kv, async put() { throw new Error("KV daily write limit"); } };
  assert.equal((await post(23, writeLimited, failingKv)).status, 503);
});

test("written reasons survive D1 quota and the recovery panel reports failed backups", async (t) => {
  const { raw, db } = makeDb();
  t.after(() => raw.close());
  const chat = -1001234567883;
  const uid = 412888;
  const day = "2026-12-09";
  const date = Date.parse(day + "T11:10:00+07:00") / 1000;
  const values = new Map();
  const kv = {
    async get(key) { return values.get(key) ?? null; },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
    async list({ prefix }) {
      return { keys: [...values.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })), list_complete: true };
    },
  };
  const readLimited = {
    prepare(sql) {
      if (sql.startsWith("SELECT")) return {
        bind() { return this; },
        async first() { throw new Error("D1 daily row read limit"); },
      };
      return db.prepare(sql);
    },
    batch: db.batch,
  };
  raw.prepare("INSERT INTO so_missing_v1 (chat, uid, start, end, sent, alert_mid, question_mid) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(chat, uid, day + " 10:00:00", day + " 10:30:00", day + " 10:30:01", 72, 73);

  const post = (mid, DB, SO_CACHE = kv, payload = {}) => handleTelegramWebhook(new Request(base + "/telegram/test", {
    method: "POST",
    body: JSON.stringify({ message: {
      chat: { id: chat, title: "R4-BTB1 Execution Excellent", type: "supergroup" },
      from: { id: uid, first_name: "Example Rep" }, date, message_id: mid, text: "Flat tire",
      reply_to_message: { message_id: 73 }, ...payload,
    } }),
  }), { DB, SO_CACHE }, { waitUntil() {} });

  assert.equal((await post(81, readLimited)).status, 200);
  const key = `kv_queue:${day}:${chat}:81`;
  const queued = values.get(key);
  assert.equal(JSON.parse(queued).kind, "written_reason");
  assert.equal((await replayKvQueuedEvents({ DB: readLimited, SO_CACHE: kv })).remaining, 1);

  const restored = await replayKvQueuedEvents({ DB: db, SO_CACHE: kv });
  assert.equal(restored.reasons, 1);
  assert.equal(restored.remaining, 0);
  const fetchReview = () => JSON.parse(raw.prepare("SELECT data FROM so_states_v1 WHERE key = ?").get(`reason_review:${chat}:81`).data);
  assert.equal(fetchReview().recovery_source, "kv");
  assert.equal(raw.prepare("SELECT reason FROM so_missing_v1").get().reason, "Flat tire");
  assert.equal(raw.prepare("SELECT COUNT(*) AS count FROM so_events_v1").get().count, 0);

  assert.equal((await post(82, db, kv, { date: date + 120, text: "Arrived safely" })).status, 200);
  values.set(key, queued);
  assert.equal((await replayKvQueuedEvents({ DB: db, SO_CACHE: kv })).reasons, 0);
  assert.equal(raw.prepare("SELECT reason FROM so_missing_v1").get().reason, "Arrived safely");

  const fullKv = { ...kv, async put() { throw new Error("KV daily write limit"); } };
  assert.equal((await post(83, readLimited, fullKv)).status, 503);
  const readStatus = await admin({ DB: db, SO_CACHE: kv }, "history-recovery/status");
  const status = await readStatus.json();
  assert.equal(status.runtime, "cloudflare-workers");
  assert.equal(status.last_backup_failure.kind, "written_reason");
  assert.equal(status.last_backup_failure.cause, "quota_or_rate_limit");
  assert.equal(status.kv_queued, 0);
});

test("HORECA records Telegram pins and checks their plan without running other bot workflows", async (t) => {
  const { raw, db } = makeDb();
  t.after(() => raw.close());
  const env = { DB: db };
  const chat = { id: -1001234567891, type: "supergroup", title: "KA/R2-KDL1 Execution Excellent" };
  const date = "2026-12-04";
  const visitAt = Date.parse(`${date}T08:30:00+07:00`) / 1000;
  const remote = t.mock.method(globalThis, "fetch", async (url) => {
    if (!String(url).endsWith("/cambodia-communes.json")) return new Response(null, { status: 404 });
    return Response.json([
      { c: "080903", n: "Commune One", b: [104.8, 11.1, 104.9, 11.2], r: [[104.8, 11.1, 104.9, 11.1, 104.9, 11.2, 104.8, 11.2]] },
      { c: "080904", n: "Commune Two", b: [105.1, 11.1, 105.2, 11.2], r: [[105.1, 11.1, 105.2, 11.1, 105.2, 11.2, 105.1, 11.2]] },
    ]);
  });
  await putState(db, "horeca_roster:0001", { employee_id: "0001", telegram_id: 412349, real_name: "Demo Rep", region: "R2", dealer: "KDL1", position: "SO" });
  await putState(db, `horeca:cf_plan_by_day:${date}`, [{ employee: "0001", commune: "Commune One", commune_code: "080903" }]);
  await putState(db, `cf_plan_by_day:${date}`, [{ employee: "0001", commune: "Commune Two", commune_code: "080904" }]);
  const ctx = { waitUntil: t.mock.fn() };
  const post = (message_id, fields) => handleTelegramWebhook(new Request(base + "/telegram/test", {
    method: "POST",
    body: JSON.stringify({ message: { chat, from: { id: 412349, first_name: "Demo Rep" }, date: visitAt + message_id, message_id, ...fields } }),
  }), env, ctx);
  await post(1, { photo: [{ file_id: "photo" }], caption: "Outlet Name: Hotel" });
  await post(2, { text: "/start" });
  await post(3, { location: { latitude: 11.15, longitude: 104.85 } });
  await post(4, { location: { latitude: 11.15, longitude: 105.15 } });
  const map = await (await handleDashboardSnapshot(new Request(base + `/api/v1/dashboard/snapshot?day=${date}&channel=horeca`), env)).json();
  assert.deepEqual(map.checkins.map(pin => [pin.employee_id, pin.plan_check]), [["0001", "Correct"], ["0001", "Incorrect"]]);
  assert.deepEqual(raw.prepare("SELECT kind FROM so_events_v1 ORDER BY mid").all().map(row => row.kind), ["pin", "pin"]);
  assert.equal(ctx.waitUntil.mock.callCount(), 0);

  t.mock.timers.enable({ apis: ["Date"], now: new Date(`${date}T10:00:10+07:00`) });
  raw.prepare("INSERT INTO so_missing_v1 (chat, uid, start, end, sent, alert_mid) VALUES (?, ?, ?, ?, ?, ?)")
    .run(chat.id, 412349, `${date} 08:00:00`, `${date} 08:30:00`, `${date} 08:30:05`, 100);
  const tick = await runMissReportTick(env);
  assert.deepEqual(tick, { delivered: 0, followups: 0 });
  assert.equal(raw.prepare("SELECT count(*) AS count FROM so_missing_v1").get().count, 1);
  assert.ok(remote.mock.calls.every(call => !String(call.arguments[0]).includes("api.telegram.org")));
});

test("dated plan rollovers preserve other dates and HORECA plan imports stay out of GT", async () => {
  const { raw, db } = makeDb();
  const env = { DB: db };
  const gt = workbook([
    ["Dealer", "Employee Code", "District", "Commune Code", "Salesperson", "2026-11-03", "2026-11-04"],
    ["KDL1", "0001", "District", "1234", "GT Employee", "RWS", ""],
  ], "GT Nov.xlsx", { channel: "gt" });
  const horeca = workbook([
    ["Outlet Name", "Week 1 Tue", "Staff ID", "Employee Name", "Telegram ID", "Region", "Dealer"],
    ["Outlet One", "HOR", "0001", "Horeca Employee", 942111, "R2", "KDL1"],
  ], "HORECA early.xlsx", { channel: "horeca", cycleStart: "2026-11-02" });
  const later = workbook([
    ["Outlet Name", "Week 1 Tue", "Employee ID", "Sales Name", "Region", "Dealer"],
    ["Outlet Two", "HOR", "0001", "Horeca Employee", "R2", "KDL1"],
  ], "HORECA late.xlsx", { channel: "horeca", cycleStart: "2026-11-16" });
  assert.equal((await admin(env, "plans/upload-json", { method: "POST", body: gt })).status, 200);
  const upload = await admin(env, "plans/upload-json", { method: "POST", body: horeca, channel: "horeca" });
  assert.equal(upload.status, 200);
  const first = await upload.json();
  assert.equal((await admin(env, "plans/upload-json", { method: "POST", body: later, channel: "horeca" })).status, 200);
  const stale = await admin(env, "plans/update-cells", { method: "POST", channel: "horeca",
    body: { revision: first.latest.revision, changes: [{ source_sheet: "Schedule", source_row: 2, day: "2026-11-03", value: "" }] } });
  assert.equal(stale.status, 409);
  const roster = await (await admin(env, "roster", { channel: "horeca" })).json();
  assert.equal(roster.items[0].telegram_id, 942111);
  assert.equal((await (await admin(env, "roster")).json()).items.length, 0);
  assert.equal((await (await admin(env, "plans")).json()).latest.filename, "GT Nov.xlsx");

  await putState(db, "horeca_group:-1001222", { id: -1001222, title: "KA/R2-KDL1 Execution Excellent", region: "R2", dealer: "KDL1", dealers: ["KDL1"], active: true });
  const insert = raw.prepare("INSERT INTO so_events_v1 (chat, mid, uid, at, kind, data) VALUES (?, ?, ?, ?, 'pin', ?)");
  insert.run(-1001222, 1, 942111, "2026-11-03 16:45:00", JSON.stringify({
    lat: 11.55, lon: 104.92, sales_channel: "horeca", outlet_name: "Outlet One", person: { employee: "0001", position: "SO" },
  }));
  insert.run(-1001333, 2, 942111, "2026-11-03 17:00:00", JSON.stringify({
    lat: 11.54, lon: 104.91, person: { employee: "0001", name: "GT Employee", position: "SO" },
  }));
  const endpoint = "/api/v1/dashboard/snapshot?start=2026-11-03&end=2026-11-03";
  const horecaMap = await (await handleDashboardSnapshot(new Request(base + endpoint + "&channel=horeca"), env)).json();
  const gtMap = await (await handleDashboardSnapshot(new Request(base + endpoint), env)).json();
  assert.equal(horecaMap.channel, "horeca");
  assert.deepEqual(horecaMap.checkins.map(x => x.real_name), ["Horeca Employee"]);
  assert.deepEqual(horecaMap.plan_communes.map(x => x.planned_outlet), ["Outlet One"]);
  assert.deepEqual(gtMap.checkins.map(x => x.real_name), ["GT Employee"]);
  assert.deepEqual(gtMap.plan_communes.map(x => x.planned_commune_code), ["1234"]);
  const actualPath = "/api/v1/admin/plans/actual";
  const actual = await (await handleAdminRoutes(new Request(base + actualPath + "?channel=horeca&start=2026-11-03&end=2026-11-03"), env, actualPath)).json();
  assert.equal(actual.items[0].scheduled, 1);
  assert.equal(actual.items[0].correct, 1);
  assert.equal(actual.items[0].completed, 1);
  const route = await (await handleDashboardRoutes(new Request(base + "/api/v1/dashboard/routes?day=2026-11-03&telegram_id=942111&channel=horeca"), env)).json();
  assert.equal(route.channel, "horeca");
  assert.ok(route.routes.every(x => x.pin_id === horecaMap.checkins[0].pin_id));
  raw.close();
});
