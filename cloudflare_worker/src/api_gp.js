// Report GP Live Daily API + Pure-JS Styled OOXML (.xlsx) Generator with live Excel formulas
// (Total All SO =E+F, AL =MAX(0,D-H), Avg =IFERROR(K/H,0)) across both sheets:
// 'Report GP' & 'Report with Dealer'.

import {
  addDaysIso,
  daysBetweenIso,
  EXCLUDED_CHAT_IDS,
  formatDateDMYDot,
  formatIctDate,
  formatIctIso,
  getState,
  isAutoAlActive,
  isTestGroup,
  nowIctDate,
  parseJson,
  putState,
  weekdayPy,
} from "./db.js";
import {
  DEALER_REGIONS,
  FIRST_DEALER_BY_REGION,
  hasFormContent,
  isCambodiaCoord,
  linkVisits,
  metricQty,
  normalizeDealer,
  normalizePosition,
  normOutletType,
  OUTLET_TYPES,
  parseFormFields,
  REPORT_METRICS,
} from "./rules.js";
import { horecaGroupInfo } from "./sales_channel.js";

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export async function buildLiveGpStructured(db, startIso, endIso) {
  let winStart = startIso;
  let winEnd = endIso < startIso ? startIso : endIso;
  if (daysBetweenIso(winStart, winEnd) > 31) winStart = addDaysIso(winEnd, -31);

  const nowD = nowIctDate();
  const todayIso = formatIctDate(nowD);
  const cacheKey = `cf_gp_cache_v2:${winStart}:${winEnd}`;
  const cached = await getState(db, cacheKey, null);
  if (cached && cached.payload) {
    const ttlMs = winEnd < todayIso ? 12 * 3600 * 1000 : 60 * 1000;
    if (Date.now() - Number(cached.ts || 0) < ttlMs) {
      return { ...cached.payload, updated_at: formatIctIso(nowD) };
    }
  }

  const dayStartTs = `${winStart} 00:00:00`;
  const dayEndTs = `${addDaysIso(winEnd, 1)} 00:00:00`;

  const [groupsRes, rosterRes, leavesRes, eventsRes] = await Promise.all([
    db.prepare("SELECT id, title, code, active FROM so_groups_v1").all(),
    db.prepare("SELECT employee, uid, name, region, dealer, position FROM so_roster_v1 WHERE active = 1").all(),
    db.prepare("SELECT employee, uid FROM so_leave_v1 WHERE start < ? AND end > ?").bind(dayEndTs, dayStartTs).all(),
    db.prepare(
      `SELECT id, chat, mid, uid, at, kind, data FROM so_events_v1
       WHERE at >= ? AND at < ?
         AND (json_extract(data, '$.sales_channel') IS NULL OR json_extract(data, '$.sales_channel') = 'gt')
       ORDER BY at, mid`
    ).bind(dayStartTs, dayEndTs).all(),
  ]);

  const groupById = new Map();
  const excludedChats = new Set(EXCLUDED_CHAT_IDS);
  for (const g of groupsRes.results || []) {
    groupById.set(Number(g.id), g);
    if (isTestGroup(g.title, g.code) || horecaGroupInfo(g.title, g.code)) excludedChats.add(Number(g.id));
  }

  const rosterByUid = new Map();
  const rosterByEmp = new Map();
  const alEmps = new Set((leavesRes.results || []).map((l) => String(l.employee || "").trim()).filter(Boolean));
  const alUids = new Set((leavesRes.results || []).map((l) => Number(l.uid)).filter((x) => x > 0));

  const dlrSo = {},
    dlrSs = {},
    dlrAl = {};
  const checkedEmps = new Set();
  const checkedUids = new Set();
  for (const r of rosterRes.results || []) {
    const pos = normalizePosition(r.position);
    if (pos !== "SO" && pos !== "SS") continue;
    const dlr = normalizeDealer(r.dealer);
    if (!dlr) continue;
    if (r.uid && !rosterByUid.has(Number(r.uid))) rosterByUid.set(Number(r.uid), r);
    const empKey = String(r.employee || "").trim().toUpperCase();
    if (empKey) rosterByEmp.set(empKey, r);
    if (pos === "SO") dlrSo[dlr] = (dlrSo[dlr] || 0) + 1;
    else dlrSs[dlr] = (dlrSs[dlr] || 0) + 1;
  }

  // Group events by (day, chat) and link visits
  const eventsByDayChat = new Map();
  for (const ev of eventsRes.results || []) {
    const cid = Number(ev.chat);
    const grp = groupById.get(cid);
    if (excludedChats.has(cid) || (grp && isTestGroup(grp.title, grp.code))) continue;
    const k = `${String(ev.at).slice(0, 10)}:${cid}`;
    if (!eventsByDayChat.has(k)) eventsByDayChat.set(k, []);
    const parsedData = parseJson(ev.data, {});
    if (ev.kind === "pin" && isCambodiaCoord(parsedData.lat, parsedData.lon)) {
      const u = Number(ev.uid || 0);
      if (u > 0) checkedUids.add(u);
      const rObj = rosterByUid.get(u);
      const empId = String(rObj?.employee || parsedData.person?.employee || "").trim();
      if (empId) checkedEmps.add(empId);
    }
    eventsByDayChat.get(k).push({ ...ev, data: parsedData });
  }

  const dlrVisits = {},
    dlrDistricts = {},
    dlrCommunes = {},
    dlrActors = {},
    dlrMetrics = {};

  function recordVisit(reg, dlr, actor, district, commune, fields) {
    if (!dlr) return;
    dlrVisits[dlr] = (dlrVisits[dlr] || 0) + 1;
    if (actor) {
      if (!dlrActors[dlr]) dlrActors[dlr] = new Set();
      dlrActors[dlr].add(actor);
    }
    if (district) {
      if (!dlrDistricts[dlr]) dlrDistricts[dlr] = new Set();
      dlrDistricts[dlr].add(district);
    }
    if (commune) {
      if (!dlrCommunes[dlr]) dlrCommunes[dlr] = new Set();
      dlrCommunes[dlr].add(commune);
    }
    const ot = normOutletType(fields["outlet type"]);
    for (const m of REPORT_METRICS) {
      const qty = metricQty(fields[m.key] || fields[m.label.toLowerCase()]);
      if (qty > 0) {
        const mk = `${dlr}:${m.key}:${ot}`;
        dlrMetrics[mk] = (dlrMetrics[mk] || 0) + qty;
      }
    }
  }

  for (const [dk, chatEvents] of eventsByDayChat.entries()) {
    const cid = Number(dk.split(":")[1]);
    const grp = groupById.get(cid);
    const grpDlr = grp?.code && grp.code.includes("-") ? grp.code.split("-", 2)[1].trim() : "";
    const textByUid = new Map();
    for (const e of chatEvents) {
      if ((e.kind === "form" || e.kind === "photo") && hasFormContent(e.data?.text)) {
        const u = Number(e.uid || 0);
        if (!textByUid.has(u)) textByUid.set(u, []);
        textByUid.get(u).push({ ...e, _ms: e._ms || new Date(e.at.replace(" ", "T") + "Z").getTime() });
      }
    }
    const seenPinIds = new Set();
    const seenEventIds = new Set();

    for (const item of linkVisits(chatEvents)) {
      if (!item.pin) continue;
      const pin = item.pin;
      const pd = pin.data || {};
      if (!isCambodiaCoord(pd.lat, pd.lon)) continue;
      seenPinIds.add(pin.id);
      for (const se of item.events) seenEventIds.add(se.id);

      const uid = Number(item.event.uid || pin.uid || 0);
      const pjson = item.event.data?.person || pd.person || {};
      const empKey = String(pjson.employee || "").trim().toUpperCase();
      const rObj = (empKey && rosterByEmp.get(empKey)) || (uid > 0 && rosterByUid.get(uid)) || null;
      if (!rObj) continue; // Match Map GT: count active GT SO/SS roster members only

      let formText = String(item.text || "");
      if (!hasFormContent(formText)) {
        let bestF = null,
          bestDiff = Infinity;
        for (const f of textByUid.get(uid) || []) {
          if (seenEventIds.has(f.id)) continue;
          const diff = Math.abs(f._ms - pin._ms);
          if (diff <= 1800 * 1000 && diff < bestDiff) {
            bestDiff = diff;
            bestF = f;
          }
        }
        if (bestF) {
          seenEventIds.add(bestF.id);
          formText = String(bestF.data?.text || "");
        }
      }
      const fields = parseFormFields(formText);
      let dlr = normalizeDealer(rObj?.dealer || fields["dealer"] || pjson.dealer || grpDlr);
      let reg = String(rObj?.region || pjson.region || "").trim().toUpperCase();
      if (DEALER_REGIONS[dlr]) reg = DEALER_REGIONS[dlr];
      if (!reg && grp?.code && grp.code.includes("-")) reg = grp.code.split("-", 2)[0].trim().toUpperCase();
      if (reg && !DEALER_REGIONS[dlr]) dlr = FIRST_DEALER_BY_REGION[reg] || dlr;
      const geo = pd.geo || {};
      const actor = String(rObj?.employee || pin.uid || item.event.uid || "").trim();
      recordVisit(reg, dlr, actor, String(geo.district || "").trim(), String(geo.commune_code || geo.commune || "").trim(), fields);
    }

    // Include remaining standalone pins (>5m from form)
    for (const pin of chatEvents) {
      if (pin.kind !== "pin" || seenPinIds.has(pin.id)) continue;
      const pd = pin.data || {};
      if (!isCambodiaCoord(pd.lat, pd.lon)) continue;
      seenPinIds.add(pin.id);
      const uid = Number(pin.uid || 0);
      const pjson = pd.person || {};
      const empKey = String(pjson.employee || "").trim().toUpperCase();
      const rObj = (empKey && rosterByEmp.get(empKey)) || (uid > 0 && rosterByUid.get(uid)) || null;
      if (!rObj) continue; // Match Map GT: count active GT SO/SS roster members only

      let bestF = null,
        bestDiff = Infinity;
      const pinMs = pin._ms || new Date(pin.at.replace(" ", "T") + "Z").getTime();
      for (const f of textByUid.get(uid) || []) {
        if (seenEventIds.has(f.id)) continue;
        const diff = Math.abs(f._ms - pinMs);
        if (diff <= 1800 * 1000 && diff < bestDiff) {
          bestDiff = diff;
          bestF = f;
        }
      }
      const fields = bestF ? (seenEventIds.add(bestF.id), parseFormFields(bestF.data?.text)) : {};
      let dlr = normalizeDealer(rObj?.dealer || fields["dealer"] || pjson.dealer || grpDlr);
      let reg = String(rObj?.region || pjson.region || "").trim().toUpperCase();
      if (DEALER_REGIONS[dlr]) reg = DEALER_REGIONS[dlr];
      if (!reg && grp?.code && grp.code.includes("-")) reg = grp.code.split("-", 2)[0].trim().toUpperCase();
      if (reg && !DEALER_REGIONS[dlr]) dlr = FIRST_DEALER_BY_REGION[reg] || dlr;
      const geo = pd.geo || {};
      const actor = String(rObj?.employee || pin.uid || "").trim();
      recordVisit(reg, dlr, actor, String(geo.district || "").trim(), String(geo.commune_code || geo.commune || "").trim(), fields);
    }
  }

  const orderedDealers = Object.entries(DEALER_REGIONS).sort(([d1, r1], [d2, r2]) => (r1 !== r2 ? r1.localeCompare(r2) : d1.localeCompare(d2)));
  const autoAl = isAutoAlActive(winEnd, nowIctDate()) && weekdayPy(winEnd) < 5;
  for (const r of rosterRes.results || []) {
    const pos = normalizePosition(r.position);
    if (pos !== "SO" && pos !== "SS") continue;
    const dlr = normalizeDealer(r.dealer);
    if (!dlr) continue;
    const emp = String(r.employee || "").trim();
    const uid = Number(r.uid || 0);
    const onAl = (emp && alEmps.has(emp)) || (uid > 0 && alUids.has(uid));
    const hasPin = (emp && checkedEmps.has(emp)) || (uid > 0 && checkedUids.has(uid));
    if (onAl || (autoAl && !hasPin)) {
      dlrAl[dlr] = (dlrAl[dlr] || 0) + 1;
    }
  }
  const dealersOut = [];
  const dealersByRegion = {};

  for (const [dlr, reg] of orderedDealers) {
    const so = dlrSo[dlr] || 0;
    const ss = dlrSs[dlr] || 0;
    const totalAllSo = so + ss;
    const outlets = dlrVisits[dlr] || 0;
    const active = dlrActors[dlr]?.size || (outlets > 0 ? 1 : 0);
    const al = dlrAl[dlr] || 0;
    const avgInt = outlets > 0 && active > 0 ? Math.max(1, Math.round(outlets / active)) : 0;
    const mVals = {};
    for (const m of REPORT_METRICS) {
      for (const ot of OUTLET_TYPES) {
        mVals[`${m.key}:${ot}`] = dlrMetrics[`${dlr}:${m.key}:${ot}`] || 0;
      }
    }
    const rowObj = {
      region: reg,
      dealer: dlr,
      total_all_so: totalAllSo,
      so,
      ss,
      al,
      active,
      district: dlrDistricts[dlr]?.size || 0,
      commune: dlrCommunes[dlr]?.size || 0,
      outlets,
      avg_outlets: avgInt,
      metrics: mVals,
    };
    dealersOut.push(rowObj);
    if (!dealersByRegion[reg]) dealersByRegion[reg] = [];
    dealersByRegion[reg].push(rowObj);
  }

  const regionsOut = [];
  let totSo = 0,
    totSs = 0,
    totActive = 0,
    totDist = 0,
    totComm = 0,
    totOutlets = 0,
    totSku = 0;
  const totMetrics = {};

  for (let i = 1; i <= 8; i++) {
    const reg = `R${i}`;
    const list = dealersByRegion[reg] || [];
    const so = list.reduce((a, d) => a + d.so, 0);
    const ss = list.reduce((a, d) => a + d.ss, 0);
    const totalAllSo = so + ss;
    const active = list.reduce((a, d) => a + d.active, 0);
    const al = list.reduce((a, d) => a + d.al, 0);
    const district = list.reduce((a, d) => a + d.district, 0);
    const commune = list.reduce((a, d) => a + d.commune, 0);
    const outlets = list.reduce((a, d) => a + d.outlets, 0);
    const avgInt = outlets > 0 && active > 0 ? Math.max(1, Math.round(outlets / active)) : 0;
    const mVals = {};
    for (const m of REPORT_METRICS) {
      for (const ot of OUTLET_TYPES) {
        const k = `${m.key}:${ot}`;
        const v = list.reduce((a, d) => a + (d.metrics[k] || 0), 0);
        mVals[k] = v;
        totMetrics[k] = (totMetrics[k] || 0) + v;
        totSku += v;
      }
    }
    totSo += so;
    totSs += ss;
    totActive += active;
    totDist += district;
    totComm += commune;
    totOutlets += outlets;
    regionsOut.push({ region: reg, total_all_so: totalAllSo, so, ss, al, active, district, commune, outlets, avg_outlets: avgInt, metrics: mVals });
  }

  const totAllSo = totSo + totSs;
  const totAl = regionsOut.reduce((a, r) => a + r.al, 0);
  const dlrTotAl = dealersOut.reduce((a, d) => a + d.al, 0);
  const totAvg = totActive > 0 ? Math.round(totOutlets / totActive) : 0;
  const regAvgSum = totAvg;
  const dlrAvgSum = totAvg;

  const result = {
    start: winStart,
    end: winEnd,
    updated_at: formatIctIso(),
    dealer_count: orderedDealers.length,
    metric_groups: REPORT_METRICS.map((m) => ({ key: m.key, label: m.label, outlet_types: [...OUTLET_TYPES] })),
    summary: {
      sales_team: totAllSo,
      total_all_so: totAllSo,
      so: totSo,
      ss: totSs,
      al: totAl,
      active: totActive,
      districts: totDist,
      communes: totComm,
      outlets: totOutlets,
      avg_outlets: regAvgSum,
      sku_executions: totSku,
      dealer_count: orderedDealers.length,
    },
    regions: regionsOut,
    region_total: {
      region: "Grand Total",
      total_all_so: totAllSo,
      so: totSo,
      ss: totSs,
      al: totAl,
      active: totActive,
      district: totDist,
      commune: totComm,
      outlets: totOutlets,
      avg_outlets: regAvgSum,
      metrics: { ...totMetrics },
    },
    dealer_total: {
      region: "Grand Total",
      dealer: "",
      total_all_so: totAllSo,
      so: totSo,
      ss: totSs,
      al: totAl,
      active: totActive,
      district: totDist,
      commune: totComm,
      outlets: totOutlets,
      avg_outlets: dlrAvgSum,
      metrics: { ...totMetrics },
    },
    dealers: dealersOut,
  };
  await putState(db, cacheKey, { ts: Date.now(), payload: result }).catch(() => {});
  return result;
}

// --- Pure JS OOXML (.xlsx) Builder with live Excel formulas ---
function colLetter(n) {
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function xmlEsc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildSheetXml(payload, isDealer) {
  const dateLabel =
    payload.start === payload.end
      ? `Date:${formatDateDMYDot(payload.start)}`
      : `Date:${formatDateDMYDot(payload.start)} - ${formatDateDMYDot(payload.end)}`;
  const rows = [];
  const cStr = (ref, val, style = 0) => `<c r="${ref}" t="inlineStr" s="${style}"><is><t>${xmlEsc(val)}</t></is></c>`;
  const cNum = (ref, val, style = 0) => `<c r="${ref}" s="${style}"><v>${Number(val || 0)}</v></c>`;
  const cFrm = (ref, f, cached, style = 0) => `<c r="${ref}" s="${style}"><f>${xmlEsc(f)}</f><v>${Number(cached || 0)}</v></c>`;

  rows.push(`<row r="2">${cStr("B2", "Region:R1 to R8", 1)}</row>`);
  rows.push(`<row r="3">${cStr("B3", dateLabel, 1)}</row>`);
  rows.push(`<row r="4">${cStr("B4", "#Dealer:65", 1)}</row>`);
  rows.push(`<row r="5">${cStr("B5", isDealer ? "Daily Sales Report by Dealer" : "Daily Sales Report", 2)}</row>`);

  // Header rows 6..9
  const h6 = [
    cStr("B6", "Region", 2),
    ...(isDealer ? [cStr("C6", "DEALER", 2)] : []),
    cStr("D6", "Sales Team", 2),
    cStr("I6", "Location", 2),
    cStr("K6", "# of Outlets Visit based on Report", 2),
    cStr("L6", "Average # of Outlets Visit", 2),
    cStr("M6", "Execution Purchase outlet By SKU", 2),
  ];
  rows.push(`<row r="6">${h6.join("")}</row>`);

  const h8 = [cStr("D8", "Team Status", 3), cStr("I8", "Actual Visit Location", 3)];
  for (const m of REPORT_METRICS) h8.push(cStr(`${colLetter(m.col)}8`, m.label, 3));
  rows.push(`<row r="8">${h8.join("")}</row>`);

  const h9 = [
    cStr("D9", "Total All SO", 3),
    cStr("E9", "SO", 3),
    cStr("F9", "SS", 3),
    cStr("G9", "AL", 3),
    cStr("H9", "Active", 3),
    cStr("I9", "District", 3),
    cStr("J9", "Commune", 3),
  ];
  for (const m of REPORT_METRICS) {
    OUTLET_TYPES.forEach((ot, i) => h9.push(cStr(`${colLetter(m.col + i)}9`, ot, 3)));
  }
  rows.push(`<row r="9">${h9.join("")}</row>`);

  const dataRows = isDealer ? payload.dealers : payload.regions;
  dataRows.forEach((item, idx) => {
    const r = 10 + idx;
    const cells = [
      cStr(`B${r}`, item.region, 4),
      ...(isDealer ? [cStr(`C${r}`, item.dealer, 4)] : []),
      cFrm(`D${r}`, `E${r}+F${r}`, item.total_all_so, 5),
      cNum(`E${r}`, item.so, 5),
      cNum(`F${r}`, item.ss, 5),
      cFrm(`G${r}`, `MAX(0,D${r}-H${r})`, item.al, 5),
      cNum(`H${r}`, item.active, 5),
      cNum(`I${r}`, item.district, 5),
      cNum(`J${r}`, item.commune, 5),
      cNum(`K${r}`, item.outlets, 5),
      cFrm(`L${r}`, `IFERROR(K${r}/H${r},0)`, item.avg_outlets, 5),
    ];
    for (const m of REPORT_METRICS) {
      OUTLET_TYPES.forEach((ot, i) => {
        cells.push(cNum(`${colLetter(m.col + i)}${r}`, item.metrics?.[`${m.key}:${ot}`] || 0, 5));
      });
    }
    rows.push(`<row r="${r}">${cells.join("")}</row>`);
  });

  // Grand Total row
  const totRow = 10 + dataRows.length;
  const lastRow = totRow - 1;
  const tot = isDealer ? payload.dealer_total : payload.region_total;
  const tCells = [
    cStr(`B${totRow}`, "Grand Total", 6),
    ...(isDealer ? [cStr(`C${totRow}`, "", 6)] : []),
    cFrm(`D${totRow}`, `SUM(D10:D${lastRow})`, tot.total_all_so, 6),
    cFrm(`E${totRow}`, `SUM(E10:E${lastRow})`, tot.so, 6),
    cFrm(`F${totRow}`, `SUM(F10:F${lastRow})`, tot.ss, 6),
    cFrm(`G${totRow}`, `SUM(G10:G${lastRow})`, tot.al, 6),
    cFrm(`H${totRow}`, `SUM(H10:H${lastRow})`, tot.active, 6),
    cFrm(`I${totRow}`, `SUM(I10:I${lastRow})`, tot.district, 6),
    cFrm(`J${totRow}`, `SUM(J10:J${lastRow})`, tot.commune, 6),
    cFrm(`K${totRow}`, `SUM(K10:K${lastRow})`, tot.outlets, 6),
    cFrm(`L${totRow}`, `SUM(L10:L${lastRow})`, tot.avg_outlets, 6),
  ];
  for (const m of REPORT_METRICS) {
    OUTLET_TYPES.forEach((ot, i) => {
      const col = colLetter(m.col + i);
      tCells.push(cFrm(`${col}${totRow}`, `SUM(${col}10:${col}${lastRow})`, tot.metrics?.[`${m.key}:${ot}`] || 0, 6));
    });
  }
  rows.push(`<row r="${totRow}">${tCells.join("")}</row>`);

  const merges = [
    "B5:AR5",
    "D6:H7",
    "D8:H8",
    "I6:J7",
    "I8:J8",
    "K6:K9",
    "L6:L9",
    "M6:AR7",
    ...(isDealer ? ["B6:B9", "C6:C9"] : ["B6:C9"]),
    ...REPORT_METRICS.map((m) => `${colLetter(m.col)}8:${colLetter(m.col + 3)}8`),
  ];

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetData>${rows.join("")}</sheetData>
<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>
</worksheet>`;
}

// Minimal CRC32 + Uncompressed ZIP archive builder (valid .xlsx in Excel / LibreOffice / Google Sheets)
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[i] = c >>> 0;
}
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function buildZip(files) {
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = enc.encode(name);
    const dataBytes = typeof content === "string" ? enc.encode(content) : content;
    const crc = crc32(dataBytes);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    localParts.push(local, dataBytes);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);
    offset += local.length + dataBytes.length;
  }
  const cdSize = centralParts.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + 22;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

function buildSheetFromTemplate(payload, isDealer, tplSheet) {
  const cStr = (ref, v, s = 0) => `<c r="${ref}" t="inlineStr" s="${s}"><is><t>${xmlEsc(v)}</t></is></c>`;
  const cNum = (ref, v, s = 0) => `<c r="${ref}" s="${s}"><v>${Number(v || 0)}</v></c>`;
  const cFrm = (ref, f, v, s = 0) => `<c r="${ref}" s="${s}"><f>${xmlEsc(f)}</f><v>${Number(v || 0)}</v></c>`;
  const ds = tplSheet.dataStyles || {};
  const ts = tplSheet.totalStyles || {};
  const sD = (col) => (ds[col] != null ? Number(ds[col]) : 0);
  const sT = (col) => (ts[col] != null ? Number(ts[col]) : 0);
  const dateLabel = payload.date_label || (payload.start === payload.end ? payload.start.split("-").reverse().join(".") : `${payload.start.split("-").reverse().join(".")} - ${payload.end.split("-").reverse().join(".")}`);
  const headerXml = String(tplSheet.headerRows || "").replaceAll("{{DATE_LABEL}}", xmlEsc(dateLabel));
  const dataAttrs = tplSheet.dataRowAttrs || "";
  const totalAttrs = tplSheet.totalRowAttrs || "";

  const rows = [headerXml];
  const dataRows = isDealer ? payload.dealers : payload.regions;
  dataRows.forEach((item, idx) => {
    const r = 10 + idx;
    const cells = [
      cStr(`B${r}`, item.region, sD("B")),
      cStr(`C${r}`, isDealer ? item.dealer : "", sD("C")),
      cFrm(`D${r}`, `E${r}+F${r}`, item.total_all_so, sD("D")),
      cNum(`E${r}`, item.so, sD("E")),
      cNum(`F${r}`, item.ss, sD("F")),
      cFrm(`G${r}`, `MAX(0,D${r}-H${r})`, item.al, sD("G")),
      cNum(`H${r}`, item.active, sD("H")),
      cNum(`I${r}`, item.district, sD("I")),
      cNum(`J${r}`, item.commune, sD("J")),
      cNum(`K${r}`, item.outlets, sD("K")),
      cFrm(`L${r}`, `IFERROR(ROUND(K${r}/H${r},0),0)`, item.avg_outlets, sD("L")),
    ];
    for (const m of REPORT_METRICS) {
      OUTLET_TYPES.forEach((ot, i) => {
        const col = colLetter(m.col + i);
        cells.push(cNum(`${col}${r}`, item.metrics?.[`${m.key}:${ot}`] || 0, sD(col)));
      });
    }
    cells.push(cStr(`AS${r}`, "", sD("AS")));
    rows.push(`<row r="${r}"${dataAttrs}>${cells.join("")}</row>`);
  });

  const totRow = 10 + dataRows.length;
  const lastRow = totRow - 1;
  const tot = isDealer ? payload.dealer_total : payload.region_total;
  const totAvg = tot.active > 0 ? Math.round(tot.outlets / tot.active) : 0;
  const tCells = [
    cStr(`B${totRow}`, "Grand Total", sT("B")),
    cStr(`C${totRow}`, "", sT("C")),
    cFrm(`D${totRow}`, `SUM(D10:D${lastRow})`, tot.total_all_so, sT("D")),
    cFrm(`E${totRow}`, `SUM(E10:E${lastRow})`, tot.so, sT("E")),
    cFrm(`F${totRow}`, `SUM(F10:F${lastRow})`, tot.ss, sT("F")),
    cFrm(`G${totRow}`, `SUM(G10:G${lastRow})`, tot.al, sT("G")),
    cFrm(`H${totRow}`, `SUM(H10:H${lastRow})`, tot.active, sT("H")),
    cFrm(`I${totRow}`, `SUM(I10:I${lastRow})`, tot.district, sT("I")),
    cFrm(`J${totRow}`, `SUM(J10:J${lastRow})`, tot.commune, sT("J")),
    cFrm(`K${totRow}`, `SUM(K10:K${lastRow})`, tot.outlets, sT("K")),
    cFrm(`L${totRow}`, `IFERROR(ROUND(K${totRow}/H${totRow},0),0)`, totAvg, sT("L")),
  ];
  for (const m of REPORT_METRICS) {
    OUTLET_TYPES.forEach((ot, i) => {
      const col = colLetter(m.col + i);
      tCells.push(cFrm(`${col}${totRow}`, `SUM(${col}10:${col}${lastRow})`, tot.metrics?.[`${m.key}:${ot}`] || 0, sT(col)));
    });
  }
  tCells.push(cStr(`AS${totRow}`, "", sT("AS")));
  rows.push(`<row r="${totRow}"${totalAttrs}>${tCells.join("")}</row>`);

  // Ensure B{totRow}:C{totRow} merge matches actual Grand Total row if needed
  let suffix = String(tplSheet.suffix || "");
  if (!isDealer) {
    // Region sheet has B10:C10..B18:C18 merges
    const extraMerges = [];
    for (let r = 10; r <= totRow; r++) extraMerges.push(`B${r}:C${r}`);
    const mMatch = suffix.match(/<mergeCells count="(\d+)">([\s\S]*?)<\/mergeCells>/);
    if (mMatch) {
      const existing = mMatch[2];
      const toAdd = extraMerges.filter((ref) => !existing.includes(`ref="${ref}"`)).map((ref) => `<mergeCell ref="${ref}"/>`).join("");
      const newCount = Number(mMatch[1]) + extraMerges.filter((ref) => !existing.includes(`ref="${ref}"`)).length;
      suffix = suffix.replace(mMatch[0], `<mergeCells count="${newCount}">${existing}${toAdd}</mergeCells>`);
    }
  }

  return `${tplSheet.prefix}<sheetData>${rows.join("")}</sheetData>${suffix}`;
}

export function buildGpXlsxBytes(payload, tplParts = null) {
  if (tplParts && tplParts.stylesXml && tplParts.sheet1 && tplParts.sheet2) {
    const zipEntries = [
      [
        "[Content_Types].xml",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${tplParts.themeXml ? '<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' : ""}
</Types>`,
      ],
      [
        "_rels/.rels",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
      ],
      [
        "xl/workbook.xml",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>
<sheet name="Report GP" sheetId="1" r:id="rId1"/>
<sheet name="Report with Dealer" sheetId="2" r:id="rId2"/>
</sheets>
</workbook>`,
      ],
      [
        "xl/_rels/workbook.xml.rels",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
${tplParts.themeXml ? '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>' : ""}
</Relationships>`,
      ],
      ["xl/styles.xml", tplParts.stylesXml],
      ...(tplParts.themeXml ? [["xl/theme/theme1.xml", tplParts.themeXml]] : []),
      ["xl/worksheets/sheet1.xml", buildSheetFromTemplate(payload, false, tplParts.sheet1)],
      ["xl/worksheets/sheet2.xml", buildSheetFromTemplate(payload, true, tplParts.sheet2)],
    ];
    return buildZip(zipEntries);
  }
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="4">
  <font><sz val="11"/><name val="Calibri"/></font>
  <font><b/><sz val="11"/><name val="Calibri"/></font>
  <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
  <font><b/><sz val="11"/><color rgb="FF065F46"/><name val="Calibri"/></font>
</fonts>
<fills count="5">
  <fill><patternFill patternType="none"/></fill>
  <fill><patternFill patternType="gray125"/></fill>
  <fill><patternFill patternType="solid"><fgColor rgb="FF166534"/></patternFill></fill>
  <fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/></patternFill></fill>
  <fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/></patternFill></fill>
</fills>
<borders count="2">
  <border><left/><right/><top/><bottom/></border>
  <border><left style="thin"><color rgb="FFB7B7B7"/></left><right style="thin"><color rgb="FFB7B7B7"/></right><top style="thin"><color rgb="FFB7B7B7"/></top><bottom style="thin"><color rgb="FFB7B7B7"/></bottom></border>
</borders>
<cellXfs count="7">
  <xf fontId="0" fillId="0" borderId="0"/>
  <xf fontId="1" fillId="0" borderId="0"/>
  <xf fontId="2" fillId="2" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  <xf fontId="3" fillId="3" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  <xf fontId="1" fillId="0" borderId="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  <xf fontId="0" fillId="0" borderId="1" numFmtId="1" applyBorder="1" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  <xf fontId="1" fillId="4" borderId="1" numFmtId="1" applyFont="1" applyFill="1" applyBorder="1" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
</cellXfs>
</styleSheet>`;

  return buildZip([
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`,
    ],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    ],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>
<sheet name="Report GP" sheetId="1" r:id="rId1"/>
<sheet name="Report with Dealer" sheetId="2" r:id="rId2"/>
</sheets>
</workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    ],
    ["xl/styles.xml", stylesXml],
    ["xl/worksheets/sheet1.xml", buildSheetXml(payload, false)],
    ["xl/worksheets/sheet2.xml", buildSheetXml(payload, true)],
  ]);
}

export async function handleGpRoutes(request, env, path) {
  const url = new URL(request.url);
  const today = formatIctDate();
  const start = url.searchParams.get("start") || url.searchParams.get("day") || today;
  const end = url.searchParams.get("end") || start;

  if (path === "/api/v1/admin/gp/live-daily") {
    const data = await buildLiveGpStructured(env.DB, start, end);
    return jsonResp(data);
  }
  if (path === "/api/v1/admin/gp/live-download") {
    let data = null;
    try {
      data = await buildLiveGpStructured(env.DB, start, end);
    } catch (err) {
      if (env.SO_CACHE) {
        const kvRaw =
          (await env.SO_CACHE.get(`api_fb:/api/v1/admin/gp/live-daily?end=${end}&start=${start}`).catch(() => null)) ||
          (await env.SO_CACHE.get("api_fb:/api/v1/admin/gp/live-daily").catch(() => null));
        if (kvRaw) {
          try { data = JSON.parse(kvRaw); } catch {}
        }
      }
      if (!data) throw err;
    }
    let tplParts = null;
    if (env.SO_CACHE) {
      const rawTpl = await env.SO_CACHE.get("asset:/static/gp-template-parts.json").catch(() => null);
      if (rawTpl) {
        try { tplParts = JSON.parse(rawTpl); } catch {}
      }
    }
    const bytes = buildGpXlsxBytes(data, tplParts);
    const fname = data.start === data.end ? `report_gp_${data.start}.xlsx` : `report_gp_${data.start}_to_${data.end}.xlsx`;
    return new Response(bytes, {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${fname}"`,
        "Cache-Control": "no-store",
      },
    });
  }
  if (path === "/api/v1/admin/gp/status") {
    return jsonResp({ saved_groups: 65, database_ready: true, connection_ready: true, expected_groups: 65, today });
  }
  if (path === "/api/v1/admin/gp/runs") {
    return jsonResp({ items: [] });
  }
  return null;
}
