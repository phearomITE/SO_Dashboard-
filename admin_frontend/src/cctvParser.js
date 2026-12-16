/**
 * Shared CCTV Master & Daily Attendance ("Detail" sheet) Excel parser and matcher.
 */

export async function ensureXlsxLib() {
  if (window.XLSX) return window.XLSX;
  try {
    const mod = await import("xlsx");
    window.XLSX = mod.default || mod;
    return window.XLSX;
  } catch {
    await new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js";
      s.onload = resolve;
      s.onerror = () => reject(new Error("Failed to load Excel parser library"));
      document.head.appendChild(s);
    });
    return window.XLSX;
  }
}

const MONTH_NAMES = {
  jan: "01", january: "01",
  feb: "02", february: "02",
  mar: "03", march: "03",
  apr: "04", april: "04",
  may: "05",
  jun: "06", june: "06",
  jul: "07", july: "07",
  aug: "08", august: "08",
  sep: "09", sept: "09", september: "09",
  oct: "10", october: "10",
  nov: "11", november: "11",
  dec: "12", december: "12",
};

export function normalizeDateIso(raw) {
  if (raw == null || raw === "") return "";
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const y = raw.getFullYear();
    const m = String(raw.getMonth() + 1).padStart(2, "0");
    const d = String(raw.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  if (typeof raw === "number" && raw > 25000 && raw < 75000) {
    // Excel serial date
    const utcDays = Math.floor(raw - 25569);
    const dt = new Date(utcDays * 86400 * 1000);
    if (!Number.isNaN(dt.getTime())) {
      return dt.toISOString().slice(0, 10);
    }
  }
  const s = String(raw).trim();
  if (!s) return "";
  if (/^(n\/a|na|-|—)$/i.test(s)) return s;

  // YYYY-MM-DD
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;

  // DD.MM.YYYY or DD/MM/YYYY or DD-MM-YYYY
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    // If first part > 12, it's definitely DD.MM.YYYY; if second > 12, MM/DD/YYYY; otherwise default DD.MM.YYYY (Cambodia format)
    if (b > 12 && a <= 12) {
      return `${m[3]}-${String(a).padStart(2, "0")}-${String(b).padStart(2, "0")}`;
    }
    return `${m[3]}-${String(b).padStart(2, "0")}-${String(a).padStart(2, "0")}`;
  }

  // MM/DD/YY or DD/MM/YY (SheetJS raw:false often formats Excel dates as M/D/YY)
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2})$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const yy = Number(m[3]) >= 70 ? `19${m[3]}` : `20${m[3]}`;
    // SheetJS default short date is M/D/YY
    if (a <= 12 && b <= 31) {
      return `${yy}-${String(a).padStart(2, "0")}-${String(b).padStart(2, "0")}`;
    }
    return `${yy}-${String(b).padStart(2, "0")}-${String(a).padStart(2, "0")}`;
  }

  // DD.Month.YYYY or DD Month YYYY (e.g. 02.December.2026)
  m = s.match(/(\d{1,2})[.\s_-]+([A-Za-z]+)[.\s_-]+(\d{4})/);
  if (m) {
    const mon = MONTH_NAMES[m[2].toLowerCase()];
    if (mon) return `${m[3]}-${mon}-${m[1].padStart(2, "0")}`;
  }

  return s;
}

export function extractDateFromFilename(filename) {
  const s = String(filename || "");
  let m = s.match(/(\d{4})[-._](\d{1,2})[-._](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/(\d{1,2})[.\s_-]+([A-Za-z]+)[.\s_-]+(\d{4})/);
  if (m) {
    const mon = MONTH_NAMES[m[2].toLowerCase()];
    if (mon) return `${m[3]}-${mon}-${m[1].padStart(2, "0")}`;
  }
  m = s.match(/(\d{1,2})[.-](\d{1,2})[.-](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return "";
}

export function formatShortDate(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso || "—");
}

export function formatChartDateLabel(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(iso || "");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mon = months[Number(m[2]) - 1] || m[2];
  return `${mon} ${Number(m[3])}`;
}

export function normalizeAssetKey(code) {
  return String(code || "")
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, "");
}

export function canonicalBuCode(code) {
  const c = String(code || "").trim().toUpperCase();
  if (c === "CMCR") return "CMI";
  return c;
}

/**
 * Build fast lookup map from Master CCTV items so Detail sheet issues
 * can be matched to exact Master cameras and Sub-Locations.
 */
export function buildMasterCodeIndex(masterItems) {
  const byExact = new Map();
  const byCompact = new Map();
  const byPhysLoc = new Map();
  const suffixCounts = new Map();
  const bySuffix = new Map();

  for (const it of masterItems || []) {
    const raw = String(it.asset_code || "").trim().toUpperCase();
    if (raw) {
      byExact.set(raw, it);
      const compact = normalizeAssetKey(raw);
      if (compact) byCompact.set(compact, it);
      const dashIdx = raw.indexOf("-");
      if (dashIdx > 0 && dashIdx < raw.length - 3) {
        const suf = raw.slice(dashIdx + 1);
        suffixCounts.set(suf, (suffixCounts.get(suf) || 0) + 1);
        bySuffix.set(suf, it);
      }
    }
    const phys = normalizeAssetKey(it.physical_location);
    if (phys && phys.length >= 6 && !byPhysLoc.has(phys)) {
      byPhysLoc.set(phys, it);
    }
  }
  for (const [suf, cnt] of suffixCounts.entries()) {
    if (cnt > 1) bySuffix.delete(suf);
  }
  return { byExact, byCompact, byPhysLoc, bySuffix };
}

export function matchDetailToMaster(detail, index) {
  if (!detail || !index) return null;
  const raw = String(detail.code_no || "").trim().toUpperCase();
  if (raw) {
    if (index.byExact.has(raw)) return index.byExact.get(raw);
    const compact = normalizeAssetKey(raw);
    if (index.byCompact.has(compact)) return index.byCompact.get(compact);
    // Handle single-digit trailing number e.g. CMI-CMC4-3 -> CMI-CMC4-03
    const padMatch = raw.match(/^(.*-)(\d)$/);
    if (padMatch) {
      const padded = `${padMatch[1]}0${padMatch[2]}`;
      if (index.byExact.has(padded)) return index.byExact.get(padded);
      const padCompact = normalizeAssetKey(padded);
      if (index.byCompact.has(padCompact)) return index.byCompact.get(padCompact);
    }
    // Handle CMI-RT-03 -> CMI-CRT-03 alias
    if (raw.startsWith("CMI-RT-")) {
      const alt = raw.replace(/^CMI-RT-/, "CMI-CRT-");
      if (index.byExact.has(alt)) return index.byExact.get(alt);
      const altCompact = normalizeAssetKey(alt);
      if (index.byCompact.has(altCompact)) return index.byCompact.get(altCompact);
    }
    // Handle unique suffix match across BU prefix rename e.g. KHB-PH01-09 -> CMTR-PH01-09
    const dashIdx = raw.indexOf("-");
    if (dashIdx > 0 && dashIdx < raw.length - 3) {
      const suf = raw.slice(dashIdx + 1);
      if (index.bySuffix?.has(suf)) return index.bySuffix.get(suf);
    }
  }
  // Handle physical location match e.g. WH09-CAM 26 -> CMTR-WH09-26
  const locKey = normalizeAssetKey(detail.location);
  if (locKey && locKey.length >= 6 && index.byPhysLoc?.has(locKey)) {
    return index.byPhysLoc.get(locKey);
  }
  return null;
}

/**
 * Parse a Daily Attendance Report Excel workbook (sheet "Detail" + optional "Total Camera All BU").
 */
export async function parseDailyAttendanceWorkbook(file, masterTotalCount = 0) {
  const XLSX = await ensureXlsxLib();
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: "array", cellDates: true });

  // 1) Find Detail sheet
  const detailSheetName =
    wb.SheetNames.find((n) => n.trim().toLowerCase() === "detail") ||
    wb.SheetNames.find((n) => n.trim().toLowerCase().includes("detail")) ||
    wb.SheetNames[0];

  const wsDet = wb.Sheets[detailSheetName];
  const detRows = XLSX.utils.sheet_to_json(wsDet, { header: 1, raw: true, defval: null });

  // Locate header row containing "Code No" or "Company Code" / "Not working"
  let headerIdx = -1;
  for (let i = 0; i < Math.min(12, detRows.length); i++) {
    const joined = (detRows[i] || []).map((c) => String(c || "").toLowerCase()).join(" | ");
    if (
      joined.includes("code no") ||
      (joined.includes("company code") && joined.includes("not working")) ||
      (joined.includes("broken-day") && joined.includes("problem"))
    ) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) {
    throw new Error(
      `Could not find Detail header row (expected columns: Nº, Date, Company Code, Name of BUs, Location, Code No, Brand, Not working, Broken-Day, Check-Day, Repaire Period, Complete Date, Problem, Responsible, Fix-Repair).`
    );
  }

  const hdr = (detRows[headerIdx] || []).map((h) => String(h || "").trim().toLowerCase());
  const findCol = (cands) => {
    for (const c of cands) {
      const exact = hdr.findIndex((h) => h === c);
      if (exact >= 0) return exact;
    }
    for (const c of cands) {
      const partial = hdr.findIndex((h) => h.includes(c));
      if (partial >= 0) return partial;
    }
    return -1;
  };

  const cNo = findCol(["nº", "no", "no.", "s no", "s no."]);
  const cDate = findCol(["date"]);
  const cCompany = findCol(["company code", "company", "bu"]);
  const cBuName = findCol(["name of bus", "name of bu", "sub-location", "site"]);
  const cLoc = findCol(["location"]);
  const cCode = findCol(["code no", "asset code", "camera code"]);
  const cBrand = findCol(["brand", "cctv brand"]);
  const cNotWork = findCol(["not working", "not work"]);
  const cBroken = findCol(["broken-day", "broken day", "broken date"]);
  const cCheck = findCol(["check-day", "check day", "check date"]);
  const cPeriod = findCol(["repaire period", "repair period", "period"]);
  const cComplete = findCol(["complete date", "completed date"]);
  const cProblem = findCol(["problem", "issue"]);
  const cResp = findCol(["responsible", "technician"]);
  const cFix = findCol(["fix-repair", "fix repair", "repair action", "action"]);

  // Notice the unnamed status column sitting between Complete Date and Problem
  let cStatus = findCol(["status", "camera status"]);
  if (cStatus < 0 && cComplete >= 0 && cProblem > cComplete + 1) {
    cStatus = cComplete + 1;
  }

  const details = [];
  let lastCompany = "";
  let lastBuName = "";
  let reportDate = "";
  let reporter = "";

  const cellVal = (row, idx) => (idx >= 0 && idx < row.length ? row[idx] : null);
  const cellStr = (row, idx) => {
    const v = cellVal(row, idx);
    return v == null ? "" : String(v).trim();
  };

  for (let r = headerIdx + 1; r < detRows.length; r++) {
    const row = detRows[r] || [];
    if (!row.some((v) => v != null && String(v).trim() !== "")) continue;

    const rawNo = cellVal(row, cNo);
    const noStr = String(rawNo ?? "").trim();

    // Detect footer summary row
    if (/^(date|total|all\s*bus)/i.test(noStr)) {
      const rowJoined = row.map((v) => String(v || "")).join(" ");
      const repMatch = rowJoined.match(/reporter\s*by\s*:\s*([^|]+)/i);
      if (repMatch) reporter = repMatch[1].trim();
      continue;
    }

    // Skip Khmer sub-header row (e.g. "ល.រ") or non-numeric Nº
    const noNum = Number(noStr);
    if (!noStr || !Number.isFinite(noNum) || noNum <= 0) continue;

    const codeNo = cellStr(row, cCode);
    if (!codeNo || /^(before repair|after repair|total)$/i.test(codeNo)) continue;

    const cc = cellStr(row, cCompany);
    if (cc) lastCompany = cc;
    const buName = cellStr(row, cBuName);
    if (buName) lastBuName = buName;

    const dateIso = normalizeDateIso(cellVal(row, cDate));
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateIso) && !reportDate) {
      reportDate = dateIso;
    }

    const nwRaw = Number(cellVal(row, cNotWork));
    const periodRaw = Number(cellVal(row, cPeriod));

    details.push({
      no: Math.round(noNum),
      date: /^\d{4}-\d{2}-\d{2}$/.test(dateIso) ? dateIso : reportDate,
      company_code: lastCompany,
      name_of_bu: lastBuName,
      location: cellStr(row, cLoc),
      code_no: codeNo,
      brand: cellStr(row, cBrand),
      not_working: Number.isFinite(nwRaw) && nwRaw > 0 ? Math.round(nwRaw) : 1,
      broken_day: normalizeDateIso(cellVal(row, cBroken)),
      check_day: normalizeDateIso(cellVal(row, cCheck)),
      repair_period: Number.isFinite(periodRaw) && periodRaw >= 0 ? Math.round(periodRaw) : 0,
      complete_date: normalizeDateIso(cellVal(row, cComplete)),
      status_text: cellStr(row, cStatus),
      problem: cellStr(row, cProblem),
      responsible: cellStr(row, cResp),
      fix_repair: cellStr(row, cFix),
    });
  }

  // 2) Optional "Total Camera All BU" sheet for authoritative total / working / not_working
  const buSummary = [];
  let totalCameras = 0;
  let totalWorking = 0;
  let totalNotWorking = 0;

  const summarySheetName = wb.SheetNames.find((n) => {
    const l = n.trim().toLowerCase();
    return l.includes("total camera") || l === "summary" || l === "all bu";
  });

  if (summarySheetName) {
    const wsSum = wb.Sheets[summarySheetName];
    const sumRows = XLSX.utils.sheet_to_json(wsSum, { header: 1, raw: true, defval: null });
    let sHdrIdx = -1;
    for (let i = 0; i < Math.min(8, sumRows.length); i++) {
      const joined = (sumRows[i] || []).map((c) => String(c || "").toLowerCase()).join(" ");
      if (joined.includes("company code") && joined.includes("working")) {
        sHdrIdx = i;
        break;
      }
    }
    if (sHdrIdx >= 0) {
      const sHdr = (sumRows[sHdrIdx] || []).map((h) => String(h || "").trim().toLowerCase());
      const scBu = sHdr.findIndex((h) => h.includes("company") || h === "bu");
      const scQty = sHdr.findIndex((h) => h === "qty" || h.includes("total"));
      const scWrk = sHdr.findIndex((h) => h === "working");
      const scNw = sHdr.findIndex((h) => h.includes("not working"));
      for (let r = sHdrIdx + 1; r < sumRows.length; r++) {
        const row = sumRows[r] || [];
        const bu = scBu >= 0 ? String(row[scBu] || "").trim() : "";
        if (!bu) continue;
        const qty = Number(row[scQty]) || 0;
        const wrk = Number(row[scWrk]) || 0;
        const nw = Number(row[scNw]) || 0;
        if (bu.toLowerCase().includes("total")) {
          totalCameras = Math.round(qty);
          totalWorking = Math.round(wrk);
          totalNotWorking = Math.round(nw);
        } else if (qty > 0 || wrk > 0 || nw > 0) {
          buSummary.push({
            bu,
            total: Math.round(qty),
            working: Math.round(wrk),
            not_working: Math.round(nw),
          });
        }
      }
      if (totalCameras <= 0 && buSummary.length) {
        totalCameras = buSummary.reduce((a, b) => a + b.total, 0);
        totalWorking = buSummary.reduce((a, b) => a + b.working, 0);
        totalNotWorking = buSummary.reduce((a, b) => a + b.not_working, 0);
      }
    }
  }

  if (!reportDate) {
    reportDate = extractDateFromFilename(file.name) || new Date().toISOString().slice(0, 10);
  }
  const detailNotWorkingSum = details.reduce((a, d) => a + (Number(d.not_working) || 1), 0);
  // Always align Total Cameras to Master CCTV total so KPIs & Daily Progress Chart match 100%
  totalCameras = masterTotalCount > 0 ? masterTotalCount : (totalCameras > 0 ? totalCameras : detailNotWorkingSum);
  totalNotWorking = detailNotWorkingSum;
  totalWorking = Math.max(0, totalCameras - totalNotWorking);

  return {
    date: reportDate,
    source: file.name,
    reporter,
    total_cameras: totalCameras,
    working: totalWorking,
    not_working: totalNotWorking,
    detail_not_working: details.length,
    bu_summary: buSummary,
    details,
  };
}

/**
 * Download an Excel template matching the exact "Detail" sheet format.
 */
export async function downloadDailyDetailTemplate() {
  const XLSX = await ensureXlsxLib();
  const titleRow = ["", "CCTV Attendance Report ALL BUs"];
  const headersEn = [
    "",
    "Nº",
    "Date",
    "Company Code",
    "Name of BUs",
    "Location",
    "Code No",
    "Brand",
    "Not working",
    "Broken-Day",
    "Check-Day",
    "Repaire Period",
    "Complete Date",
    "",
    "Problem",
    "Responsible",
    "Fix-Repair",
  ];
  const headersKm = [
    "",
    "ល.រ",
    "ថ្ងៃ.ខែ.ឆ្នាំ",
    "ឈ្មោះ គំរោង",
    "ទីតាំង - គំរោង",
    "ទីតាំងកាំមេរ៉ា",
    "លេខ គ្រាប់កាំមេរ៉ា",
    "ម៉ូដែល",
    "មិនដំណើរការ",
    "ថ្ងៃកាំមេរ៉ាដាច់",
    "ថ្ងៃជាងឆែក",
    "រយៈពេលជូសជុល",
    "ជូសជុលរួចរាល់",
    "ស្ថានភាពកាំមេរ៉ា",
    "មកពីបញ្ហាអ្វី",
    "ទទូលខុសត្រូវ",
    "សំណើរជូសជុល",
  ];
  const today = new Date().toISOString().slice(0, 10);
  const sampleRows = [
    ["", 1, today, "CMCR", "CMI-PIPE", "PIPE-C06", "CMI-PIPE06", "Hikvision", 1, today, today, 0, "N/A", "មិនដំណើរការ", "Disconnected", "Vutha-Sokorn", "Checking"],
    ["", 2, today, "CMTR", "WH-06", "WH06-CAM 13", "CMTR-WH06-13", "Hikvision", 1, today, today, 2, "N/A", "មិនដំណើរការ", "Cable Issue", "Vutha-Sokorn", "Repair Request"],
  ];

  const ws = XLSX.utils.aoa_to_sheet([[], titleRow, headersEn, headersKm, ...sampleRows]);
  ws["!cols"] = [3, 6, 13, 14, 22, 16, 16, 12, 12, 13, 13, 14, 14, 14, 18, 16, 18].map((wch) => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Detail");
  XLSX.writeFile(wb, `Daily_CCTV_Attendance_Detail_Template_${today}.xlsx`);
}
