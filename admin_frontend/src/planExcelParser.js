// Client-side Excel Plan Sale parser (matches app/imports.py read_plan rules).
// Parses .xlsx workbooks in the browser via SheetJS so Cloudflare Workers
// stores the plan in KV with 0 D1 row reads and 0 D1 row writes.

let _xlsxPromise = null;
function loadSheetJs() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (_xlsxPromise) return _xlsxPromise;
  _xlsxPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js";
    s.async = true;
    s.onload = () => (window.XLSX ? resolve(window.XLSX) : reject(new Error("SheetJS failed to initialize")));
    s.onerror = () => reject(new Error("Failed to load Excel parser library (SheetJS)."));
    document.head.appendChild(s);
  });
  return _xlsxPromise;
}

const MONTH_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const WEEKDAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WEEKDAY_SET = new Set(["mon", "monday", "tue", "tuesday", "wed", "wednesday", "thu", "thursday", "fri", "friday", "sat", "saturday", "sun", "sunday"]);

function canonicalHeader(v) {
  const s = String(v ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!s) return "";
  if (s === "region" || s === "region code" || s === "reg") return "region";
  if (s === "dealer" || s === "dealer code" || s === "dlr") return "dealer";
  if (s === "employee id" || s === "emp id" || s === "emp.id" || s === "id" || s === "sale id" || s === "so id" || s === "staff id") return "employee id";
  if (s === "sale name" || s === "sales name" || s === "employee name" || s === "name" || s === "so name" || s === "real name") return "sale name";
  if (s === "district" || s === "district name") return "district";
  if (s === "com.code" || s === "com code" || s === "commune code" || s === "code") return "com.code";
  if (s === "commune" || s === "commune name" || s === "sangkat" || s === "commune/sangkat") return "commune";
  if (s === "dis. from dealer" || s === "dis from dealer" || s === "distance from dealer" || s === "distance" || s === "distance (km)") return "dis. from dealer";
  if (s === "population") return "population";
  if (s === "grade") return "grade";
  if (s === "#market" || s === "# market" || s === "market") return "#market";
  if (s === "#factory" || s === "# factory" || s === "factory") return "#factory";
  if (s === "key location" || s === "key_location") return "key location";
  if (s === "market health" || s === "market_health") return "market health";
  if (s === "#ws/ds" || s === "ws/ds" || s === "# ws/ds") return "#ws/ds";
  if (s === "#horeca outlet" || s === "#horeca" || s === "horeca outlet" || s === "horeca" || s === "# horeca outlet") return "#horeca outlet";
  return s;
}

function ident(v) {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "number" && Number.isFinite(v)) {
    return Number.isInteger(v) ? String(v) : String(Math.round(v));
  }
  return String(v).trim();
}

function cleanVal(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "number" && Number.isFinite(v)) {
    return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(2)));
  }
  return String(v).replace(/\s+/g, " ").trim();
}

function toNum(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = String(v ?? "").replace(/,/g, "").trim();
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function isoDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) return null;
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

function parseExcelDateCell(cellVal, XLSX) {
  if (cellVal === null || cellVal === undefined || cellVal === "") return null;
  if (cellVal instanceof Date && !Number.isNaN(cellVal.getTime())) {
    const y = cellVal.getFullYear();
    if (y >= 2000 && y <= 2100) {
      return isoDate(y, cellVal.getMonth() + 1, cellVal.getDate());
    }
    return null;
  }
  if (typeof cellVal === "number" && cellVal > 36526 && cellVal < 73050) {
    // Excel serial date between 2000 and 2100
    const parsed = XLSX.SSF.parse_date_code(cellVal);
    if (parsed && parsed.y >= 2000 && parsed.y <= 2100) {
      return isoDate(parsed.y, parsed.m, parsed.d);
    }
    return null;
  }
  const s = String(cellVal).trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (y >= 2000 && y <= 2100) return isoDate(y, mo, d);
  }
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (m) {
    const d = Number(m[1]), mo = Number(m[2]), y = Number(m[3]);
    if (y >= 2000 && y <= 2100) return isoDate(y, mo, d);
  }
  m = s.match(/^(\d{1,2})[-\s]([A-Za-z]{3,9})[-\s']+(\d{2,4})$/);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTH_MAP[m[2].toLowerCase()];
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    if (mo && y >= 2000 && y <= 2100) return isoDate(y, mo, d);
  }
  return null;
}

function parseDayNumber(v) {
  if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 31) return v;
  const s = String(v ?? "").trim();
  if (/^\d{1,2}$/.test(s)) {
    const n = Number(s);
    if (n >= 1 && n <= 31) return n;
  }
  return null;
}

function detectPeriodFromPreamble(preambleRows, filename) {
  const texts = [String(filename || "")];
  for (const row of preambleRows) {
    for (const v of row || []) {
      if (v !== null && v !== undefined && String(v).trim()) texts.push(String(v).trim());
    }
  }
  const combined = texts.join(" ");
  const m = combined.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s*['\-/\s]*(\d{2,4})\b/i);
  if (m) {
    const month = MONTH_MAP[m[1].toLowerCase()];
    let year = Number(m[2]);
    if (year < 100) year += 2000;
    if (month && year >= 2000 && year <= 2100) return { year, month };
  }
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1 };
}

function isScheduledMark(v) {
  const s = String(v ?? "").trim().toLowerCase();
  return !["", "0", "no", "off", "-", "al"].includes(s);
}

export async function parsePlanWorkbookFile(file) {
  const XLSX = await loadSheetJs();
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: "array", cellDates: false, dense: true });

  const gridRows = [];
  const coveredDates = new Set();
  const byDay = {}; // { "YYYY-MM-DD": [ { employee, region, dealer, district, commune, commune_code } ] }
  const targetsByEmp = new Map();
  let totalScheduledRows = 0;

  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;
    const rawRows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
    if (!rawRows || !rawRows.length) continue;

    let header = null;
    let healthCols = [];
    let dates = {};
    const carry = {};
    const preamble = [];

    for (let rIdx = 0; rIdx < rawRows.length; rIdx++) {
      const row = (rawRows[rIdx] || []).slice(0, 100);
      if (!header) {
        preamble.push(row);
        const labels = row.map(canonicalHeader);
        if (!labels.includes("employee id") || !labels.includes("commune")) continue;

        header = {};
        healthCols = [];
        labels.forEach((lbl, i) => {
          if (lbl === "market health") healthCols.push(i);
          if (lbl && header[lbl] === undefined) header[lbl] = i;
        });

        dates = {};
        row.forEach((cell, i) => {
          const d = parseExcelDateCell(cell, XLSX);
          if (d) dates[i] = d;
        });

        if (Object.keys(dates).length === 0) {
          const period = detectPeriodFromPreamble(preamble, file.name);
          let { year, month } = period;
          const scheduleStart = Math.max(header["employee id"], header["commune"]) + 1;
          const nextRow = (rawRows[rIdx + 1] || []).slice(0, 100);
          const dayCandidates = [];
          for (let i = scheduleStart; i < row.length; i++) {
            const dn = parseDayNumber(row[i]);
            if (dn !== null) dayCandidates.push([i, dn]);
          }
          let numbered = dayCandidates.filter(([i]) => WEEKDAY_SET.has(String(nextRow[i] ?? "").trim().toLowerCase()));
          if (!numbered.length) numbered = dayCandidates;

          if (numbered.length) {
            const colWeekdays = numbered.map(([colIdx, dn]) => [
              colIdx,
              dn,
              String(nextRow[colIdx] ?? "").trim().slice(0, 3).toLowerCase(),
            ]);
            let bestY = year;
            let bestM = month;
            let bestMatches = -1;
            let bestAbsDelta = Infinity;
            for (const delta of [0, -1, -2, -3, -4, -5, -6, 1]) {
              const totalM = year * 12 + (month - 1) + delta;
              const cy = Math.floor(totalM / 12);
              const cm = (totalM % 12) + 1;
              let y = cy;
              let m = cm;
              let prevD = null;
              let matches = 0;
              for (const [, dn, wk] of colWeekdays) {
                if (prevD !== null && dn < prevD) {
                  m += 1;
                  if (m === 13) {
                    m = 1;
                    y += 1;
                  }
                }
                if (wk) {
                  const dt = new Date(Date.UTC(y, m - 1, dn));
                  if (dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === dn) {
                    if (WEEKDAY_NAMES[dt.getUTCDay()] === wk) matches += 1;
                  }
                }
                prevD = dn;
              }
              const absD = Math.abs(delta);
              if (matches > bestMatches || (matches === bestMatches && absD < bestAbsDelta)) {
                bestMatches = matches;
                bestAbsDelta = absD;
                bestY = cy;
                bestM = cm;
              }
            }
            if (bestMatches > 0) {
              year = bestY;
              month = bestM;
            }
            let previous = null;
            for (const [colIdx, dn] of numbered) {
              if (previous !== null && dn < previous) {
                month += 1;
                if (month === 13) {
                  month = 1;
                  year += 1;
                }
              }
              const dStr = isoDate(year, month, dn);
              if (dStr) dates[colIdx] = dStr;
              previous = dn;
            }
          }
        }

        if (Object.keys(dates).length === 0) {
          header = null;
          continue;
        }
        Object.values(dates).forEach((d) => coveredDates.add(d));
        continue;
      }

      const get = (k) => (header[k] !== undefined ? row[header[k]] : null);
      for (const k of ["region", "dealer", "employee id", "sale name"]) {
        const v = get(k);
        if (v !== null && v !== undefined && String(v).trim() !== "") carry[k] = v;
      }
      const employee = ident(carry["employee id"]);
      const commune = cleanVal(get("commune"));
      if (!employee || !commune) continue;

      const region = cleanVal(carry["region"]).toUpperCase();
      const dealer = cleanVal(carry["dealer"]).toUpperCase();
      const saleName = cleanVal(carry["sale name"]);
      const district = cleanVal(get("district"));
      const comCode = ident(get("com.code"));
      const disFromDealer = cleanVal(get("dis. from dealer"));
      const population = cleanVal(get("population"));
      const grade = cleanVal(get("grade"));
      const marketCount = cleanVal(get("#market"));
      const factoryCount = cleanVal(get("#factory"));
      const keyLocation = cleanVal(get("key location"));
      const marketHealth1 = healthCols[0] !== undefined ? cleanVal(row[healthCols[0]]) : "";
      const marketHealth2 = healthCols[1] !== undefined ? cleanVal(row[healthCols[1]]) : "";
      const wsDs = toNum(get("#ws/ds"));
      const horeca = toNum(get("#horeca outlet"));

      const values = {
        region,
        dealer,
        "employee id": employee,
        "sale name": saleName,
        district,
        "com.code": comCode,
        commune,
        "dis. from dealer": disFromDealer,
        population,
        grade,
        "#market": marketCount,
        "#factory": factoryCount,
        "key location": keyLocation,
        market_health_1: marketHealth1,
        market_health_2: marketHealth2,
        "#ws/ds": wsDs ? String(wsDs) : "",
        "#horeca outlet": horeca ? String(horeca) : "",
      };

      if (wsDs || horeca) {
        const cur = targetsByEmp.get(employee) || {
          employee_id: employee,
          real_name: saleName,
          region,
          dealer,
          ws_ds: 0,
          horeca: 0,
          total_outlets: 0,
        };
        cur.ws_ds += wsDs;
        cur.horeca += horeca;
        cur.total_outlets = cur.ws_ds + cur.horeca;
        targetsByEmp.set(employee, cur);
      }

      const schedule = {};
      for (const [colStr, day] of Object.entries(dates)) {
        const mark = cleanVal(row[Number(colStr)]);
        if (isScheduledMark(mark)) {
          schedule[day] = mark;
          totalScheduledRows += 1;
          if (!byDay[day]) byDay[day] = [];
          byDay[day].push({
            employee,
            region,
            dealer,
            district,
            commune,
            commune_code: comCode,
          });
        }
      }

      gridRows.push({
        source_sheet: sheetName,
        source_row: rIdx + 1,
        values,
        schedule,
      });
    }
  }

  const sortedDates = [...coveredDates].sort();
  if (!totalScheduledRows || !sortedDates.length) {
    throw new Error("No scheduled commune visits or valid date headers found in this Excel workbook.");
  }

  const batch = `kv-${Date.now()}-${totalScheduledRows}`;
  const latest = {
    batch,
    filename: file.name,
    uploaded_at: new Date().toISOString(),
    rows: totalScheduledRows,
    commune_rows: gridRows.length,
    min_date: sortedDates[0],
    max_date: sortedDates[sortedDates.length - 1],
  };

  const columns = [
    { key: "region", label: "REGION", type: "data" },
    { key: "dealer", label: "DEALER", type: "data" },
    { key: "employee id", label: "EMPLOYEE ID", type: "data" },
    { key: "sale name", label: "SALE NAME", type: "data" },
    { key: "district", label: "DISTRICT", type: "data" },
    { key: "com.code", label: "Com.Code", type: "data" },
    { key: "commune", label: "COMMUNE NAME", type: "data" },
    { key: "dis. from dealer", label: "Dis. From Dealer", type: "data" },
    { key: "population", label: "Population", type: "data" },
    { key: "grade", label: "Grade", type: "data" },
    { key: "#market", label: "#Market", type: "data" },
    { key: "#factory", label: "#Factory", type: "data" },
    { key: "key location", label: "Key Location", type: "data" },
    { key: "market_health_1", label: "Market Health (OLD)", type: "data" },
    { key: "market_health_2", label: "Market Health (NEW)", type: "data" },
    { key: "#ws/ds", label: "#WS/DS", type: "data" },
    { key: "#horeca outlet", label: "#HORECA OUTLET", type: "data" },
  ];

  return {
    filename: file.name,
    latest,
    items: gridRows,
    dates: sortedDates,
    columns,
    targets: [...targetsByEmp.values()],
    by_day: byDay,
  };
}
