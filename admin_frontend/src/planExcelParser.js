import * as XLSX from "xlsx";

const aliases = {
  region: ["region", "region code", "reg", "sales region", "territory", "area code"],
  dealer: ["dealer", "dealer code", "dealer id", "dlr", "distributor", "distributor code"],
  "employee id": ["employee id", "employee code", "employee no", "emp id", "emp code", "id", "sales id", "sale id", "so id", "staff id", "staff code", "salesperson id", "salesman id"],
  "sale name": ["sale name", "sales name", "employee name", "name", "so name", "real name", "salesperson", "salesperson name", "salesman", "staff name", "representative"],
  "telegram id": ["telegram id", "telegram uid", "telegram user id", "tg id"],
  username: ["telegram username", "telegram handle", "username"],
  position: ["position", "role", "job title", "designation"],
  district: ["district", "district name", "khan", "srok"],
  "com.code": ["com code", "commune code", "commune id", "sangkat code"],
  commune: ["commune", "commune name", "sangkat", "commune sangkat", "khum"],
  outlet: ["outlet", "outlet name", "customer", "customer name", "shop", "shop name", "account", "account name", "client name", "venue", "restaurant name"],
  "outlet code": ["outlet code", "outlet id", "customer code", "customer id", "account id", "account code"],
  "visit date": ["date", "visit date", "scheduled date", "planned date", "plan date", "date of visit", "schedule date"],
  "visit mark": ["visit mark", "schedule mark", "visit type", "schedule", "visit status"],
  "dis. from dealer": ["dis from dealer", "distance from dealer", "distance", "distance km"],
  population: ["population"],
  grade: ["grade"],
  "#market": ["market", "market count"],
  "#factory": ["factory", "factory count"],
  "key location": ["key location"],
  market_health_1: ["market health old"],
  market_health_2: ["market health new"],
  "#ws/ds": ["ws ds", "ws ds outlets"],
  "#horeca outlet": ["horeca outlet", "horeca outlets", "horeca"],
};

const normalize = (value) => String(value ?? "").trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const clean = (value) => String(value ?? "").trim();
const headers = new Map(Object.entries(aliases).flatMap(([key, names]) => names.map(name => [name, key])));
const compactHeaders = new Map([...headers].map(([name, key]) => [name.replaceAll(" ", ""), key]));
const headerKey = (label) => headers.get(label) || compactHeaders.get(label.replaceAll(" ", ""));
const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const identity = ["region", "dealer", "employee id", "sale name", "telegram id", "username", "position"];

function dateIso(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10) : null;
}

function addDays(day, count) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

function cellDate(value, date1904) {
  if (typeof value === "number") {
    if (value < (date1904 ? 35064 : 36526) || value >= 73416) return null;
    const d = XLSX.SSF.parse_date_code(value, { date1904 });
    return d && dateIso(d.y, d.m, d.d);
  }
  const text = clean(value);
  let m = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[ T])/);
  if (m) return dateIso(Number(m[1]), Number(m[2]), Number(m[3]));
  m = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2}|\d{4})$/);
  if (m) return dateIso(Number(m[3]) + (m[3].length === 2 ? 2000 : 0), Number(m[2]), Number(m[1]));
  m = text.match(/^(\d{1,2})[- ]([a-z]{3,9})[- ']+(\d{2}|\d{4})$/i);
  if (m) return dateIso(Number(m[3]) + (m[3].length === 2 ? 2000 : 0), months.indexOf(m[2].slice(0, 3).toLowerCase()) + 1, Number(m[1]));
  return null;
}

function getPeriod(rows, headerIndex, filename) {
  const texts = [filename];
  for (const row of rows.slice(Math.max(0, headerIndex - 12), headerIndex)) {
    for (const cell of Object.values(row || [])) if (cell?.v != null) texts.push(cell.v);
  }
  const m = texts.join(" ").match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s*['._\-/\s]*(\d{2}|\d{4})\b/i);
  if (m) return { year: Number(m[2]) + (m[2].length === 2 ? 2000 : 0), month: months.indexOf(m[1].slice(0, 3).toLowerCase()) + 1 };
  const ict = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Phnom_Penh", year: "numeric", month: "2-digit" }).format();
  const [year, month] = ict.split("-").map(Number);
  return { year, month };
}

function numberedDates(candidates, period) {
  const resolve = (offset) => {
    const start = new Date(Date.UTC(period.year, period.month - 1 + offset, 1));
    let year = start.getUTCFullYear(), month = start.getUTCMonth() + 1;
    let previous = 0, matches = 0;
    const dates = [];
    for (const { col, day, dow } of candidates) {
      if (day < previous) {
        if (++month === 13) { month = 1; year++; }
      }
      const date = dateIso(year, month, day);
      if (date) {
        dates.push([col, date]);
        if (dow && weekdays[new Date(`${date}T00:00:00Z`).getUTCDay()] === dow) matches++;
      }
      previous = day;
    }
    return { matches, dates };
  };
  const offsets = candidates.some(c => c.dow) ? [0, -1, 1, -2, 2, -3, -4, -5, -6] : [0];
  return offsets.map(resolve).sort((a, b) => b.matches - a.matches)[0].dates;
}

function scheduleColumns(row, nextRow, prevRow, period, cycleStart, date1904, lastField) {
  const calendar = new Map();
  const numbered = [];
  const relativeWeekdays = new Map();
  let previousWeekday = -1, week = 0;
  const weekdaysFromStart = cycleStart ? new Date(`${cycleStart}T00:00:00Z`).getUTCDay() : 0;

  for (const [index, cell] of Object.entries(row || [])) {
    const col = Number(index);
    const value = cell?.v;
    const day = cellDate(value, date1904);
    if (day) {
      calendar.set(col, day);
      continue;
    }
    const label = normalize(value);
    const under = normalize(nextRow?.[col]?.v);
    const above = normalize(prevRow?.[col]?.v);
    const relative = label.match(/^day (\d{1,2})$/);
    if (cycleStart && relative && Number(relative[1]) >= 1 && Number(relative[1]) <= 14) {
      calendar.set(col, addDays(cycleStart, Number(relative[1]) - 1));
      continue;
    }
    const weekday = label.match(/^(?:(?:week|wk) ([12]) )?(mon\w*|tue\w*|wed\w*|thu\w*|fri\w*|sat\w*|sun\w*)(?: (?:week|wk) ([12]))?$/);
    if (cycleStart && weekday) {
      const offset = (weekdays.indexOf(weekday[2].slice(0, 3)) - weekdaysFromStart + 7) % 7;
      const explicit = weekday[1] || weekday[3] || above.match(/^(?:week|wk) ([12])$/)?.[1];
      if (offset < previousWeekday && !explicit) week++;
      const indexInCycle = (explicit ? Number(explicit) - 1 : week) * 7 + offset;
      if (indexInCycle < 14) relativeWeekdays.set(col, addDays(cycleStart, indexInCycle));
      previousWeekday = offset;
      continue;
    }
    const number = Number(label);
    if (/^\d{1,2}$/.test(label) && number >= 1 && number <= 31 &&
        (weekdays.includes(under.slice(0, 3)) || col > lastField)) {
      numbered.push({ col, day: number, dow: weekdays.includes(under.slice(0, 3)) ? under.slice(0, 3) : "" });
    }
  }
  const withWeekday = numbered.filter(d => d.dow);
  const candidates = withWeekday.length >= 2 ? withWeekday : numbered;
  if (relativeWeekdays.size || (calendar.size && !cycleStart)) return new Map([...calendar, ...relativeWeekdays]);
  const repeatsDayNumbers = new Set(candidates.map(candidate => candidate.day)).size < candidates.length;
  if (cycleStart) {
    if (repeatsDayNumbers) {
      return new Map([...numberedDates(candidates, period), ...calendar]);
    }
    const byNumber = new Map(Array.from({ length: 14 }, (_, i) => {
      const date = addDays(cycleStart, i);
      return [Number(date.slice(8)), date];
    }));
    return new Map([...candidates.filter(d => byNumber.has(d.day)).map(d => [d.col, byNumber.get(d.day)]), ...calendar]);
  }
  return new Map(numberedDates(candidates, period));
}

function coreColumns(row) {
  const columns = new Map();
  let health = 0;
  for (const [index, cell] of Object.entries(row || [])) {
    const label = normalize(cell?.v);
    const key = label === "market health" ? `market_health_${++health}` : headerKey(label);
    if (key && !columns.has(key)) columns.set(key, Number(index));
  }
  return columns;
}

const nonVisitMarks = new Set(["", "0", "no", "off", "-", "al", "leave", "false", "n/a", "na"]);
const isScheduled = (value) => !nonVisitMarks.has(clean(value).toLowerCase());

export function parsePlanWorkbookBuffer(buffer, filename, { channel = "gt", cycleStart = "", rosterOnly = false } = {}) {
  const workbook = XLSX.read(buffer, { type: "array", dense: true, cellText: true, cellStyles: false });
  const date1904 = Boolean(workbook.Workbook?.WBProps?.date1904);
  const items = [];
  const dates = new Set();
  const columns = new Map();
  const warnings = [];
  let scheduled = 0;
  let skippedRows = 0;
  const cycleEnd = cycleStart ? addDays(cycleStart, 13) : "";
  const inCycle = (date) => date && (!cycleStart || (date >= cycleStart && date <= cycleEnd));

  for (const sheetName of workbook.SheetNames) {
    const rows = workbook.Sheets[sheetName]?.["!data"] || [];
    let core, dateColumns, dataColumns, carry;
    for (const [rowIndex, row] of rows.entries()) {
      if (!row) continue;
      const labels = !core || headerKey(normalize(row[core.get("employee id")]?.v)) ? coreColumns(row) : null;
      if (labels?.has("employee id") &&
          (labels.has("commune") || labels.has("com.code") || labels.has("outlet") || labels.has("outlet code") ||
            (rosterOnly && channel === "horeca" && labels.has("sale name")))) {
        const period = getPeriod(rows, rowIndex, filename);
        const lastField = Math.max(...labels.values());
        const detected = rosterOnly ? new Map() : scheduleColumns(row, rows[rowIndex + 1], rows[rowIndex - 1], period, cycleStart, date1904, lastField);
        const hasSchedule = labels.has("visit date") || detected.size;
        if (!hasSchedule && !rosterOnly) continue;
        core = labels;
        dateColumns = new Map([...detected].filter(([, date]) => inCycle(date)));
        for (const date of dateColumns.values()) dates.add(date);
        const fieldByCol = new Map([...labels].map(([key, col]) => [col, key]));
        dataColumns = new Map();
        const dataKeys = new Set();
        for (const [index, cell] of Object.entries(row)) {
          const col = Number(index), label = clean(cell?.v);
          if (!label || detected.has(col) || /^\d+$/.test(label)) continue;
          const field = fieldByCol.get(col);
          if (field === "visit date" || field === "visit mark") continue;
          const normalized = normalize(label);
          if (!field && !normalized) continue;
          const base = field || `extra:${normalized}`;
          let key = base, suffix = 2;
          while (dataKeys.has(key)) key = `${base}:${suffix++}`;
          dataKeys.add(key);
          dataColumns.set(col, key);
          if (!columns.has(key)) columns.set(key, {
            key, label: key === "market_health_1" && normalized === "market health" ? "Market Health (OLD)" :
              key === "market_health_2" && normalized === "market health" ? "Market Health (NEW)" : label, type: "data",
          });
        }
        carry = {};
        continue;
      }
      if (!core) continue;
      const read = (key) => row[core.get(key)]?.v;
      const employeeCell = row[core.get("employee id")];
      const employeeRaw = clean(employeeCell?.v);
      const printedId = clean(employeeCell?.w);
      const newEmployee = /^0\d+$/.test(printedId) ? printedId : employeeRaw;
      if (newEmployee && /^(total|grand total|subtotal|summary)$/i.test(newEmployee)) {
        carry = {};
        continue;
      }
      if (newEmployee && newEmployee !== carry["employee id"]) {
        for (const field of identity.slice(2)) delete carry[field];
        carry["employee id"] = newEmployee;
      }
      if (clean(read("region")) && clean(read("region")) !== carry.region && !clean(read("dealer"))) delete carry.dealer;
      for (const key of identity) {
        if (key !== "employee id" && clean(read(key))) carry[key] = clean(read(key));
      }
      const employee = carry["employee id"];
      const location = ["commune", "com.code", "outlet", "outlet code"].some(key => clean(read(key)));
      if (!employee || (!location && !(rosterOnly && newEmployee && carry["sale name"]))) {
        if (employee && (location || newEmployee)) skippedRows++;
        continue;
      }
      const values = Object.fromEntries([...dataColumns].flatMap(([col, key]) => {
        const value = clean(row[col]?.v);
        return value ? [[key, value]] : [];
      }));
      Object.assign(values, carry);
      values.region = clean(values.region).toUpperCase();
      values.dealer = clean(values.dealer).toUpperCase();
      const schedule = {};
      for (const [col, date] of dateColumns) {
        const mark = clean(row[col]?.v);
        if (isScheduled(mark)) schedule[date] = mark;
      }
      const day = rosterOnly ? null : cellDate(read("visit date"), date1904);
      if (inCycle(day)) {
        dates.add(day);
        const mark = clean(read("visit mark")) || "Visit";
        if (isScheduled(mark)) schedule[day] = mark;
      } else if (core.has("visit date") && !rosterOnly && !dateColumns.size) {
        skippedRows++;
        continue;
      }
      scheduled += Object.keys(schedule).length;
      items.push({ source_sheet: sheetName, source_row: rowIndex + 1, values, schedule });
    }
  }

  if (!items.length) throw new Error("No usable rows. Include an Employee ID and a Commune or Outlet column, or choose HORECA roster only for a staff list.");
  if (!rosterOnly && !scheduled) throw new Error("No scheduled visits were found. Check the workbook dates or choose the correct two-week start date.");
  const coveredDates = cycleStart && !rosterOnly ? Array.from({ length: 14 }, (_, i) => addDays(cycleStart, i)) : [...dates].sort();
  if (coveredDates.length > 366) throw new Error("This workbook has more than one year of dates. Choose a two-week start date or split the file.");
  if (skippedRows) warnings.push(`${skippedRows.toLocaleString()} rows were outside the cycle or lacked a visit date or location.`);
  return {
    filename, items, dates: coveredDates, columns: [...columns.values()], roster_only: rosterOnly,
    latest: { rows: scheduled, commune_rows: items.length, cycle_start: cycleStart || null },
    employee_count: new Set(items.map(item => item.values["employee id"])).size,
    warnings,
  };
}
