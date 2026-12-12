import { formatIctDate, formatIctIso, getState, parseJson } from "./db.js";
import { HORECA, HORECA_ROSTER_PREFIX, planRosterItem } from "./sales_channel.js";

export function planKeys(channel) {
  const prefix = channel === HORECA ? "horeca:" : "";
  return {
    latest: `${prefix}plan_latest`,
    targets: `${prefix}cf_plan_targets`,
    gridMeta: `${prefix}cf_plan_grid_meta`,
    grid: `${prefix}cf_plan_grid:`,
    byDay: `${prefix}cf_plan_by_day:`,
    cycleDay: `${prefix}cf_plan_cycle_day:`,
    cycle: `${prefix}cf_plan_cycle:`,
  };
}

export function isPlanDate(date) {
  if (typeof date !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(date)) return false;
  const utc = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(utc.getTime()) && utc.toISOString().slice(0, 10) === date;
}

const nonVisitMarks = new Set(["", "0", "no", "off", "-", "al", "leave", "false", "n/a", "na"]);
export function isScheduledPlanMark(value) {
  return !nonVisitMarks.has(String(value ?? "").trim().toLowerCase());
}

export async function readPlanDays(db, keys, start, end) {
  const { results } = await db.prepare("SELECT key, data FROM so_states_v1 WHERE key >= ? AND key <= ? ORDER BY key")
    .bind(keys.byDay + start, keys.byDay + end).all();
  return Object.fromEntries((results || []).map(row => [row.key, parseJson(row.data, [])]));
}

export async function readPlanTargetsForDate(db, keys, date, legacyTargets) {
  const cycle = await getState(db, keys.cycleDay + date, null);
  const targets = cycle ? await getState(db, keys.cycle + cycle, {}) : (legacyTargets ?? await getState(db, keys.targets, {}));
  if (!cycle && targets.dated_cycles && !targets.roster_only && !targets.dates?.includes(date)) return { dated_cycles: true };
  return targets;
}

export function buildPlanDayRows(items, dates) {
  const byDay = Object.fromEntries(dates.map(day => [day, []]));
  for (const item of items) {
    const v = item.values;
    const visit = {
      employee: v["employee id"], sale_name: v["sale name"] || "",
      region: v.region || "", dealer: v.dealer || "", district: v.district || "",
      commune: v.commune || "", commune_code: v["com.code"] || "",
      outlet: v.outlet || "", outlet_code: v["outlet code"] || "",
    };
    for (const [day, mark] of Object.entries(item.schedule || {})) {
      if (Object.hasOwn(byDay, day) && isScheduledPlanMark(mark)) byDay[day].push(visit);
    }
  }
  return byDay;
}

function buildPlanTargets(items) {
  const totals = new Map();
  const outletKeys = new Set();
  for (const item of items) {
    const v = item.values, employee = v["employee id"];
    const target = totals.get(employee) || { employee_id: employee, real_name: v["sale name"] || "", region: v.region || "", dealer: v.dealer || "", ws_ds: 0, horeca: 0, total_outlets: 0 };
    const number = (value) => Math.max(0, Number(value) || Number(String(value || "").replace(/,/g, "")) || 0);
    target.ws_ds += number(v["#ws/ds"]);
    const outletKey = v["outlet code"] || v.outlet;
    const unique = `${employee}\u0000${String(outletKey || "").toLowerCase()}`;
    if (outletKey && !outletKeys.has(unique)) {
      target.horeca += number(v["#horeca outlet"]) || 1;
      outletKeys.add(unique);
    } else if (!outletKey) {
      target.horeca += number(v["#horeca outlet"]);
    }
    target.total_outlets = target.ws_ds + target.horeca;
    totals.set(employee, target);
  }
  return [...totals.values()];
}

const upsert = "INSERT INTO so_states_v1 (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data";
const encoder = new TextEncoder();

function stateStatements(db, entries, sql = upsert) {
  return entries.map(([key, value]) => {
    const json = JSON.stringify(value);
    if (json.length >= 650_000 && encoder.encode(json).length >= 1_950_000) {
      throw new RangeError("One part of the plan is too large. Upload a shorter cycle or split the workbook.");
    }
    return db.prepare(sql).bind(key, json);
  });
}

export function validatePlanUpload(body, channel) {
  const rosterOnly = channel === HORECA && body?.roster_only === true;
  if (!Array.isArray(body?.items) || !body.items.length || !Array.isArray(body.dates)) throw new RangeError("The workbook needs usable plan rows and a list of dates.");
  const dates = [...new Set(body.dates)].sort();
  if (dates.length > 366 || dates.some(day => !isPlanDate(day)) || (!rosterOnly && !dates.length) || (rosterOnly && dates.length)) {
    throw new RangeError("Use a valid date range of up to one year, or choose HORECA roster only.");
  }
  const dateSet = new Set(dates);
  const items = body.items.map((item, index) => {
    const values = item?.values;
    const employee = String(values?.["employee id"] || "").trim();
    if (!values || Array.isArray(values) || typeof values !== "object" || !employee) {
      throw new RangeError(`Plan row ${index + 1} is missing an Employee ID.`);
    }
    let cleaned = values["employee id"] === employee ? values : { ...values, ["employee id"]: employee };
    for (const key of Object.keys(values)) {
      if (typeof values[key] === "string" || typeof values[key] === "number") continue;
      if (cleaned === values) cleaned = { ...values };
      cleaned[key] = String(values[key] ?? "");
    }
    const schedule = {};
    for (const [day, mark] of Object.entries(item.schedule || {})) {
      if (dateSet.has(day) && isScheduledPlanMark(mark)) schedule[day] = String(mark).trim();
    }
    return { source_sheet: String(item.source_sheet || ""), source_row: Number(item.source_row) || index + 1, values: cleaned, schedule };
  });
  const byDay = buildPlanDayRows(items, dates);
  const rowCount = Object.values(byDay).reduce((n, rows) => n + rows.length, 0);
  if (!rosterOnly && !rowCount) throw new RangeError("The selected dates contain no scheduled visits.");
  return { items, dates, byDay, rowCount, rosterOnly };
}

export async function savePlanUpload(db, channel, body, validated) {
  const { items, dates, byDay, rowCount, rosterOnly } = validated;
  const keys = planKeys(channel);
  const start = dates[0] || "";
  const end = dates.at(-1) || "";
  const filename = String(body.filename || "Uploaded plan.xlsx").slice(0, 250);
  // The same date range has a stable reference when uploading a corrected workbook.
  const datesHash = dates.length ? await crypto.subtle.digest("SHA-256", encoder.encode(dates.join(","))) : null;
  const fingerprint = datesHash ? [...new Uint8Array(datesHash).slice(0, 8)].map(byte => byte.toString(16).padStart(2, "0")).join("") : "";
  const batch = dates.length ? `${start}:${end}:${fingerprint}` : "roster";
  const latest = {
    batch, revision: crypto.randomUUID(), filename, uploaded_at: formatIctIso(),
    uploaded_day: formatIctDate(), rows: rowCount, commune_rows: items.length,
    min_date: start, max_date: end, roster_only: rosterOnly,
  };
  const chunks = [];
  for (let i = 0; i < items.length; i += 150) chunks.push(items.slice(i, i + 150));
  const columns = Array.isArray(body.columns) ? body.columns : [];
  const targetsState = { batch, filename, dates, columns, targets: buildPlanTargets(items), days: dates, dated_cycles: true, roster_only: rosterOnly };
  const entries = [
    [keys.latest, latest],
    [keys.targets, targetsState],
    [keys.gridMeta, { chunks: chunks.length, rows: items.length }],
    ...chunks.map((rows, i) => [keys.grid + i, { rows }]),
  ];
  if (dates.length) {
    entries.push([keys.cycle + batch, { batch, filename, targets: targetsState.targets }]);
    for (const day of dates) entries.push([keys.byDay + day, byDay[day]], [keys.cycleDay + day, batch]);
  }
  const previous = await getState(db, keys.targets, {});
  const legacyEntries = [];
  if (!previous.dated_cycles && Array.isArray(previous.dates)) {
    const legacyDates = previous.dates.filter(day => isPlanDate(day) && !Object.hasOwn(byDay, day));
    if (legacyDates.length) {
      const legacyBatch = `legacy:${String(previous.batch || "plan")}`;
      legacyEntries.push([keys.cycle + legacyBatch, { batch: legacyBatch, filename: previous.filename, targets: previous.targets || [] }]);
      for (const day of legacyDates) legacyEntries.push([keys.cycleDay + day, legacyBatch]);
    }
  }
  let rosterRows = 0;
  const states = [
    ...stateStatements(db, entries),
    ...stateStatements(db, legacyEntries, "INSERT OR IGNORE INTO so_states_v1 (key, data) VALUES (?, ?)"),
  ];
  if (channel === HORECA) {
    const roster = new Map();
    for (const { values } of items) {
      const item = planRosterItem(values, roster.get(values["employee id"]));
      roster.set(item.employee_id, item);
    }
    // Keep Telegram links previously imported for employees missing that optional column this cycle.
    const mergeRoster = db.prepare(`INSERT INTO so_states_v1 (key, data) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET data = json_set(excluded.data,
        '$.telegram_id', COALESCE(json_extract(excluded.data, '$.telegram_id'), json_extract(so_states_v1.data, '$.telegram_id')),
        '$.username', COALESCE(NULLIF(json_extract(excluded.data, '$.username'), ''), json_extract(so_states_v1.data, '$.username'), ''),
        '$.real_name', COALESCE(NULLIF(json_extract(excluded.data, '$.real_name'), ''), json_extract(so_states_v1.data, '$.real_name'), ''))`);
    const statements = [...roster.values()].map(item => mergeRoster.bind(HORECA_ROSTER_PREFIX + item.employee_id, JSON.stringify(item)));
    rosterRows = statements.length;
    await db.batch([...states, ...statements]);
  } else {
    await db.batch(states);
  }
  return { latest, rows: rowCount, roster_rows: rosterRows, d1_rows_written: states.length + rosterRows };
}

export async function savePlanCellEdits(db, keys, expectedRevision, entries, latest) {
  const guard = "COALESCE((SELECT json_extract(data, '$.revision') FROM so_states_v1 WHERE key = ?), '') = ?";
  const statement = db.prepare(`INSERT INTO so_states_v1 (key, data)
    SELECT ?, ? WHERE ${guard} ON CONFLICT(key) DO UPDATE SET data=excluded.data`);
  const revision = String(expectedRevision || "");
  const next = { ...latest, revision: crypto.randomUUID(), updated_at: formatIctIso() };
  const result = await db.batch([...entries, [keys.latest, next]].map(([key, value]) =>
    statement.bind(key, JSON.stringify(value), keys.latest, revision)));
  return result.at(-1)?.meta?.changes ? next : null;
}
