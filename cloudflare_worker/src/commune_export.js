// Priority 516 Commune First Check-In Excel (.xlsx) Export Builder
// Zero external dependencies — generates a styled multi-sheet OOXML workbook for Telegram /eport_commune

import { getStatesByPrefix } from "./db.js";
import { escapeHtml } from "./rules.js";
import { handleDashboardSnapshot } from "./api_dashboard.js";

function escXml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatDmy(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso || "");
}

function normCode(raw) {
  const s = String(raw || "").trim().replace(/\D+/g, "");
  return s ? s.replace(/^0+/, "") || "0" : "";
}

function normName(raw) {
  return String(raw || "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\b(sangkat|khum|commune|krong|khan|district|province|city)\b/g, "")
    .replace(/[^a-z0-9\u1780-\u17ff]+/g, " ")
    .trim();
}

export function buildPriority516Index(jsonObj) {
  const codes = new Set();
  const provComm = new Set();
  const commOnly = new Set();
  const byDealer = new Map();
  const byDealerOnly = new Map();
  const items = Array.isArray(jsonObj?.items) ? jsonObj.items : Array.isArray(jsonObj) ? jsonObj : [];
  for (const it of items) {
    const c = normCode(it?.com_code || it?.code || it?.c);
    if (c) codes.add(c);
    const p = normName(it?.province || it?.p);
    const cm = normName(it?.commune || it?.n);
    if (p && cm) provComm.add(`${p}|${cm}`);
    if (cm) commOnly.add(cm);

    const reg = String(it?.region || "").trim().toUpperCase();
    const dlr = String(it?.dealer || "").trim().toUpperCase();
    if (reg && dlr) {
      const latNum = Number(it?.lat);
      const lonNum = Number(it?.lon);
      const entry = {
        com_code: c,
        region: reg,
        dealer: dlr,
        province: String(it?.province || "").trim(),
        district: String(it?.district || "").trim(),
        commune: String(it?.commune || "").trim(),
        grade: String(it?.grade || "").trim(),
        priority: String(it?.priority || "").trim(),
        lat: Number.isFinite(latNum) && latNum !== 0 ? latNum : null,
        lon: Number.isFinite(lonNum) && lonNum !== 0 ? lonNum : null,
      };
      const key = `${reg}-${dlr}`;
      if (!byDealer.has(key)) byDealer.set(key, []);
      byDealer.get(key).push(entry);
      if (!byDealerOnly.has(dlr)) byDealerOnly.set(dlr, []);
      byDealerOnly.get(dlr).push(entry);
    }
  }
  return { codes, provComm, commOnly, byDealer, byDealerOnly, items, total: items.length };
}

export function getPriority516ForDealer(priorityIdx, region, dealer) {
  const reg = String(region || "").trim().toUpperCase();
  const dlr = String(dealer || "").trim().toUpperCase();
  if (!priorityIdx || !dlr) return [];
  const exact = reg ? priorityIdx.byDealer?.get(`${reg}-${dlr}`) : null;
  if (exact && exact.length) return exact;
  return priorityIdx.byDealerOnly?.get(dlr) || [];
}

export function formatPriority516ReminderKhmer({
  region,
  dealer,
  communes = [],
  visitedCodes = new Set(),
  visitedNames = new Set(),
  slot = "morning",
  dayIso = "",
}) {
  const isPm = slot === "afternoon" || slot === "pm";
  const dmy = formatDmy(dayIso);
  const groupLabel = `${region}-${dealer}`;

  // Group communes cleanly by District
  const byDist = new Map();
  let visitedCount = 0;
  for (const c of communes) {
    const codeHit = c.com_code && visitedCodes.has(normCode(c.com_code));
    const nameHit = c.commune && visitedNames.has(normName(c.commune));
    const isVisited = Boolean(codeHit || nameHit);
    if (isVisited) visitedCount += 1;
    const dist = c.district || c.province || "ផ្សេងៗ";
    if (!byDist.has(dist)) byDist.set(dist, []);
    byDist.get(dist).push({ ...c, isVisited });
  }

  const lines = [];
  if (isPm) {
    lines.push(`📍 <b>ជូនដំណឹងឃុំអាទិភាព 516 — វេនរសៀល (1:00 PM)</b>`);
  } else {
    lines.push(`🌅 <b>ជូនដំណឹងឃុំអាទិភាព 516</b>`);
  }
  lines.push(`📅 ថ្ងៃទី: <b>${escapeHtml(dmy)}</b> | ក្រុម: <b>${escapeHtml(groupLabel)}</b>`);
  lines.push(`📌 សរុបឃុំអាទិភាព: <b>${communes.length} ឃុំ</b>`);
  if (isPm) {
    const remain = Math.max(0, communes.length - visitedCount);
    lines.push(`✅ បានចុះរួចព្រឹកនេះ: <b>${visitedCount}/${communes.length}</b> | ⬜ នៅសល់: <b>${remain}</b>`);
  }
  lines.push("");

  const sortedDists = [...byDist.keys()].sort((a, b) => a.localeCompare(b));
  for (const dist of sortedDists) {
    const list = byDist.get(dist);
    lines.push(`🗺 <b>ស្រុក/ខណ្ឌ ${escapeHtml(dist)}</b> (${list.length})`);
    for (const item of list) {
      const icon = isPm ? (item.isVisited ? "✅" : "⬜") : "•";
      const gradeTag = item.grade ? ` [${escapeHtml(item.grade)}]` : "";
      const mapQuery = [item.commune, item.district, item.province, "Cambodia"].filter(Boolean).join(", ");
      const mapTag = mapQuery
        ? `-<a href="https://www.google.com/maps/dir/?api=1&amp;destination=${encodeURIComponent(mapQuery)}&amp;travelmode=driving">Open Map</a>`
        : "";
      lines.push(` ${icon} ${escapeHtml(item.commune)}${gradeTag}${mapTag}`);
    }
  }

  lines.push("");
  if (isPm) {
    lines.push(`សូមបងៗ SO ជួយផ្តោតការចុះ Check-In នៅឃុំដែលនៅសល់ (⬜) ក្នុងវេនរសៀលនេះផងបង 🙏`);
  } else {
    lines.push(`សូមបងៗ SO ទាំងអស់ជួយពិនិត្យ និងចុះ Check-In ក្នុងឃុំអាទិភាពខាងលើផងបង 🙏`);
  }
  return lines.join("\n");
}

export async function loadPriority516Index(env) {
  let raw = null;
  if (env.ASSETS) {
    try {
      const res = await env.ASSETS.fetch(new Request("https://assets.local/static/commune-priority-516.json"));
      if (res.ok) raw = await res.json();
    } catch {}
  }
  if (!raw && env.SO_CACHE) {
    try {
      const txt = await env.SO_CACHE.get("asset:/static/commune-priority-516.json");
      if (txt) raw = JSON.parse(txt);
    } catch {}
  }
  return buildPriority516Index(raw);
}

export function isCommuneInPriority516(priorityIndex, comCode, province, commune) {
  if (!priorityIndex) return false;
  const c = normCode(comCode);
  if (c && priorityIndex.codes.has(c)) return true;
  const p = normName(province);
  const cm = normName(commune);
  if (p && cm && priorityIndex.provComm.has(`${p}|${cm}`)) return true;
  if (cm && priorityIndex.commOnly.has(cm)) return true;
  return false;
}

export async function buildCommuneExportData(env, dayIso, priorityIndex, regionFilter = "") {
  const regWant = String(regionFilter || "").trim().toUpperCase();
  const snapshotUrl = new URL("https://dashboard.internal/api/v1/dashboard/snapshot");
  snapshotUrl.search = new URLSearchParams({ start: dayIso, end: dayIso }).toString();
  const response = await handleDashboardSnapshot(new Request(snapshotUrl), env);
  const snapshot = await response.json();
  const identity = row => String(row.employee_id || row.telegram_id || "");
  const reasonStates = snapshot.quota_fallback
    ? {}
    : await getStatesByPrefix(env.DB, `wrong_516_ask:${dayIso}:`).catch(() => ({}));

  const reasons = new Map();
  for (const state of Object.values(reasonStates)) {
    const text = String(state?.reason || "").trim();
    const id = String(state?.emp || state?.uid || "").trim().toUpperCase();
    if (id && text) reasons.set(id, text);
    const uidKey = String(state?.uid || "").trim();
    if (uidKey && text && !reasons.has(uidKey)) reasons.set(uidKey, text);
  }
  // Fallback written/voice reasons from snapshot (scraped when employee has Wrong Plan visits)
  const snapshotReasons = new Map();
  for (const rsn of snapshot.reasons || []) {
    const text = String(rsn?.summary || rsn?.message || rsn?.reason || "").trim();
    if (!text) continue;
    const empK = String(rsn?.employee_id || "").trim().toUpperCase();
    const uidK = String(rsn?.telegram_id || "").trim();
    if (empK && !snapshotReasons.has(empK)) snapshotReasons.set(empK, text);
    if (uidK && !snapshotReasons.has(uidK)) snapshotReasons.set(uidK, text);
  }

  const leaveByEmployee = new Map();
  for (const leave of snapshot.leaves) {
    const id = identity(leave);
    if (!id || leaveByEmployee.has(id)) continue;
    if (leave.source === "Auto AL (16:00 ICT)") {
      leaveByEmployee.set(id, leave.source);
      continue;
    }
    const hrS = Number(String(leave.leave_start).slice(11, 13));
    const hrE = Number(String(leave.leave_end).slice(11, 13));
    const fullDay = leave.leave_start.slice(0, 10) < leave.leave_end.slice(0, 10) || (hrS === 0 && hrE === 0);
    const label = fullDay ? "AL Full Day" : hrS < 12 && hrE <= 13 ? "AL Morning" : "AL Afternoon";
    leaveByEmployee.set(id, leave.source ? `${label} (${leave.source})` : label);
  }

  const bySale = new Map();
  for (const member of snapshot.roster) {
    const id = identity(member);
    const region = member.region || "—";
    if (!id || bySale.has(id) || (regWant && region !== regWant)) continue;
    const annualLeave = leaveByEmployee.get(id) || "";
    bySale.set(id, {
      region,
      dealer: member.dealer || "—",
      employee_id: member.employee_id || "—",
      telegram_id: String(member.telegram_id || ""),
      sale_name: member.real_name || id,
      outlet_visit: 0,
      on_plan_visit: 0,
      wrong_plan_visit: 0,
      wrong_plan_communes: [],
      first_time_checkin: "—",
      commune_first_check: "—",
      status: annualLeave ? "AL" : "No Check-In",
      annual_leave: annualLeave,
      reason: "",
    });
  }

  for (const pin of snapshot.checkins) {
    if (pin.active_gt_member === false) continue;
    const row = bySale.get(identity(pin));
    if (!row) continue;
    const in516 = isCommuneInPriority516(priorityIndex, pin.commune_code, pin.province, pin.commune);
    const comName = String(pin.commune || "").trim() || "Unknown";
    if (row.outlet_visit === 0) {
      row.first_time_checkin = String(pin.pin_at || "").slice(11, 16) || "—";
      row.commune_first_check = comName;
      row.status = in516 ? "On Plan" : "Wrong Plan";
    }
    row.outlet_visit += 1;
    if (in516) {
      row.on_plan_visit += 1;
    } else {
      row.wrong_plan_visit += 1;
      if (comName && !row.wrong_plan_communes.includes(comName)) {
        row.wrong_plan_communes.push(comName);
      }
    }
  }

  // Scrape Wrong-516 reasons from KV fallback for any SO with Wrong Plan visits > 0 when D1 missed it
  if (env.SO_CACHE) {
    const needKv = [...bySale.values()].filter((r) => {
      if (r.wrong_plan_visit <= 0) return false;
      const empK = String(r.employee_id || "").trim().toUpperCase();
      return !reasons.has(empK) && !reasons.has(r.telegram_id);
    });
    if (needKv.length > 0 && needKv.length <= 40) {
      await Promise.allSettled(
        needKv.map(async (r) => {
          const empK = String(r.employee_id || "").trim();
          const key1 = empK && empK !== "—" ? `state:wrong_516_ask:${dayIso}:${empK}` : "";
          const key2 = r.telegram_id ? `state:wrong_516_ask:${dayIso}:${r.telegram_id}` : "";
          const raw1 = key1 ? await env.SO_CACHE.get(key1).catch(() => null) : null;
          const raw2 = !raw1 && key2 ? await env.SO_CACHE.get(key2).catch(() => null) : null;
          const raw = raw1 || raw2;
          if (raw) {
            try {
              const parsed = JSON.parse(raw);
              const txt = String(parsed?.reason || "").trim();
              if (txt) {
                if (empK && empK !== "—") reasons.set(empK.toUpperCase(), txt);
                if (r.telegram_id) reasons.set(r.telegram_id, txt);
              }
            } catch {}
          }
        })
      );
    }
  }

  const rows = [...bySale.values()].sort((a, b) => {
    const rc = a.region.localeCompare(b.region, undefined, { numeric: true });
    if (rc !== 0) return rc;
    const dc = a.dealer.localeCompare(b.dealer, undefined, { numeric: true });
    if (dc !== 0) return dc;
    return a.sale_name.localeCompare(b.sale_name);
  });

  const regMap = new Map();
  let checkedInCount = 0;
  let onPlanCount = 0;
  let wrongPlanCount = 0;
  let alCount = 0;
  let noCheckinCount = 0;
  let totalVisits = 0;
  let totalOnPlanVisits = 0;
  let totalWrongPlanVisits = 0;

  for (const r of rows) {
    // Scrape Reason from Wrong Plan visits whenever wrong_plan_visit > 0
    if (r.wrong_plan_visit > 0) {
      const empK = String(r.employee_id || "").trim().toUpperCase();
      r.reason =
        reasons.get(empK) ||
        reasons.get(r.telegram_id) ||
        snapshotReasons.get(empK) ||
        snapshotReasons.get(r.telegram_id) ||
        "";
    } else if (r.status === "AL" && !r.reason) {
      r.reason = r.annual_leave;
    }
    delete r.telegram_id;
    totalVisits += r.outlet_visit;
    totalOnPlanVisits += r.on_plan_visit;
    totalWrongPlanVisits += r.wrong_plan_visit;
    if (r.status === "On Plan") {
      onPlanCount += 1;
      checkedInCount += 1;
    } else if (r.status === "Wrong Plan") {
      wrongPlanCount += 1;
      checkedInCount += 1;
    } else if (r.status === "AL") {
      alCount += 1;
    } else {
      noCheckinCount += 1;
    }

    let rg = regMap.get(r.region);
    if (!rg) {
      rg = { region: r.region, total_so: 0, checked_in: 0, on_plan: 0, wrong_plan: 0, al_count: 0, no_checkin: 0, outlet_visit: 0, on_plan_visit: 0, wrong_plan_visit: 0 };
      regMap.set(r.region, rg);
    }
    rg.total_so += 1;
    rg.outlet_visit += r.outlet_visit;
    rg.on_plan_visit += r.on_plan_visit;
    rg.wrong_plan_visit += r.wrong_plan_visit;
    if (r.status === "On Plan") {
      rg.on_plan += 1;
      rg.checked_in += 1;
    } else if (r.status === "Wrong Plan") {
      rg.wrong_plan += 1;
      rg.checked_in += 1;
    } else if (r.status === "AL") {
      rg.al_count += 1;
    } else {
      rg.no_checkin += 1;
    }
  }

  const summaryByRegion = [...regMap.values()].sort((a, b) =>
    a.region.localeCompare(b.region, undefined, { numeric: true })
  );

  return {
    date: dayIso,
    quota_fallback: Boolean(snapshot.quota_fallback),
    snapshot_as_of: snapshot.snapshot_as_of || null,
    last_refresh: snapshot.last_refresh || null,
    region_filter: regWant,
    total_so: rows.length,
    checked_in_so: checkedInCount,
    al_count: alCount,
    no_checkin_so: noCheckinCount,
    on_plan: onPlanCount,
    wrong_plan: wrongPlanCount,
    on_plan_pct: checkedInCount ? Number(((onPlanCount / checkedInCount) * 100).toFixed(1)) : 0,
    total_visits: totalVisits,
    total_on_plan_visits: totalOnPlanVisits,
    total_wrong_plan_visits: totalWrongPlanVisits,
    rows,
    summary_by_region: summaryByRegion,
  };
}

// ---------------------------------------------------------------------------
// Minimal CRC32 + Uncompressed ZIP archive builder (valid .xlsx everywhere)
// ---------------------------------------------------------------------------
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
    cv.setUint32(16, crc, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);
    offset += local.length + dataBytes.length;
  }
  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const totalLen = offset + centralSize + 22;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) { out.set(p, pos); pos += p.length; }
  for (const p of centralParts) { out.set(p, pos); pos += p.length; }
  out.set(eocd, pos);
  return out;
}

function cStr(ref, val, style = 0) {
  return `<c r="${ref}" t="inlineStr" s="${style}"><is><t xml:space="preserve">${escXml(val)}</t></is></c>`;
}
function cNum(ref, val, style = 0) {
  return `<c r="${ref}" s="${style}"><v>${Number(val) || 0}</v></c>`;
}
function cFrm(ref, formula, cached, style = 0) {
  return `<c r="${ref}" s="${style}"><f>${escXml(formula)}</f><v>${Number(cached) || 0}</v></c>`;
}

/**
 * Styles index map (styles.xml):
 * 0: Default
 * 1: Title Banner (Emerald #156454 fill, White Bold 13pt, center)
 * 2: Subtitle KPI Strip (Mint #E7F5F0 fill, Dark Navy #0F2B46 Bold 10pt, left)
 * 3: Table Header (Emerald #156454 fill, White Bold 10.5pt, center, border)
 * 4: Data Center (White fill, border, center)
 * 5: Data Left (White fill, border, left)
 * 6: Data Center Zebra (#F8FAFC fill, border, center)
 * 7: Data Left Zebra (#F8FAFC fill, border, left)
 * 8: Status On Plan (Green #DCFCE7 fill, Dark Green #15803D Bold, center, border)
 * 9: Status Wrong Plan (Red #FEE2E2 fill, Crimson #B91C1C Bold, center, border)
 * 10: Total Row Center (#E7F5F0 fill, Bold #0F2B46, center, top-medium border)
 * 11: Total Row Left (#E7F5F0 fill, Bold #0F2B46, left, top-medium border)
 * 12: Data Number Center (White, #,##0, center, border)
 * 13: Data Number Center Zebra (#F8FAFC, #,##0, center, border)
 * 14: Total Number Center (#E7F5F0, #,##0, Bold, center, top-medium border)
 * 15: Percent Center (White, 0.0%, center, border)
 * 16: Percent Center Zebra (#F8FAFC, 0.0%, center, border)
 * 17: Total Percent Center (#E7F5F0, 0.0%, Bold, center, top-medium border)
 */
const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="#,##0"/>
    <numFmt numFmtId="165" formatCode="0.0%"/>
  </numFmts>
  <fonts count="7">
    <font><sz val="10"/><color rgb="FF0F2B46"/><name val="Calibri"/></font>
    <font><b/><sz val="13"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF0F2B46"/><name val="Calibri"/></font>
    <font><b/><sz val="10.5"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF15803D"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFB91C1C"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFB45309"/><name val="Calibri"/></font>
  </fonts>
  <fills count="8">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF156454"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE7F5F0"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEE2E2"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF3C7"/></patternFill></fill>
  </fills>
  <borders count="3">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
    </border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="medium"><color rgb="FF156454"/></top>
      <bottom style="medium"><color rgb="FF156454"/></bottom>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="19">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="4" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="5" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="164" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="164" fontId="2" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="165" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="165" fontId="2" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="6" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`;

function buildDetailSheetXml(data) {
  const title = `SO FIRST CHECK-IN COMMUNE REPORT — PRIORITY 516 COMMUNES${data.region_filter ? ` (${data.region_filter})` : ""}`;
  const sub = `Date: ${formatDmy(data.date)} (ICT)   |   Total SO Roster: ${data.total_so}   |   On Plan: ${data.on_plan} (${data.on_plan_pct}%)   |   Wrong Plan: ${data.wrong_plan}   |   AL: ${data.al_count || 0}   |   No Check-In: ${data.no_checkin_so || 0}   |   Visits: ${data.total_visits} (On Plan: ${data.total_on_plan_visits || 0} / Wrong: ${data.total_wrong_plan_visits || 0})`;

  const rowsXml = [];
  rowsXml.push(`<row r="1" ht="28" customHeight="1">${cStr("A1", title, 1)}${cStr("B1", "", 1)}${cStr("C1", "", 1)}${cStr("D1", "", 1)}${cStr("E1", "", 1)}${cStr("F1", "", 1)}${cStr("G1", "", 1)}${cStr("H1", "", 1)}${cStr("I1", "", 1)}${cStr("J1", "", 1)}${cStr("K1", "", 1)}</row>`);
  rowsXml.push(`<row r="2" ht="20" customHeight="1">${cStr("A2", sub, 2)}${cStr("B2", "", 2)}${cStr("C2", "", 2)}${cStr("D2", "", 2)}${cStr("E2", "", 2)}${cStr("F2", "", 2)}${cStr("G2", "", 2)}${cStr("H2", "", 2)}${cStr("I2", "", 2)}${cStr("J2", "", 2)}${cStr("K2", "", 2)}</row>`);
  rowsXml.push(`<row r="3" ht="8" customHeight="1"/>`);
  rowsXml.push(
    `<row r="4" ht="24" customHeight="1">` +
      cStr("A4", "Region", 3) +
      cStr("B4", "Dealer", 3) +
      cStr("C4", "Employees ID", 3) +
      cStr("D4", "Sale Name", 3) +
      cStr("E4", "Outlet Visit", 3) +
      cStr("F4", "On Plan", 3) +
      cStr("G4", "Wrong Plan", 3) +
      cStr("H4", "First Time Check In", 3) +
      cStr("I4", "Commune First Check", 3) +
      cStr("J4", "Status", 3) +
      cStr("K4", "Reason", 3) +
      `</row>`
  );

  data.rows.forEach((r, idx) => {
    const rn = 5 + idx;
    const z = idx % 2 === 1;
    const sC = z ? 6 : 4;
    const sL = z ? 7 : 5;
    const sN = z ? 13 : 12;
    const sSt = r.status === "On Plan" ? 8 : r.status === "Wrong Plan" ? 9 : r.status === "AL" ? 18 : sC;
    const onV = Number(r.on_plan_visit || 0);
    const wrongV = Number(r.wrong_plan_visit || 0);
    rowsXml.push(
      `<row r="${rn}" ht="20" customHeight="1">` +
        cStr(`A${rn}`, r.region, sC) +
        cStr(`B${rn}`, r.dealer, sC) +
        cStr(`C${rn}`, r.employee_id || "—", sC) +
        cStr(`D${rn}`, r.sale_name, sL) +
        cNum(`E${rn}`, r.outlet_visit, sN) +
        cNum(`F${rn}`, onV, onV > 0 ? 8 : sN) +
        cNum(`G${rn}`, wrongV, wrongV > 0 ? 9 : sN) +
        cStr(`H${rn}`, r.first_time_checkin, sC) +
        cStr(`I${rn}`, r.commune_first_check, sL) +
        cStr(`J${rn}`, r.annual_leave && r.status !== "AL" ? `${r.status} · AL` : r.status, sSt) +
        cStr(`K${rn}`, r.reason || "", sL) +
        `</row>`
    );
  });

  const lastDataRow = Math.max(5, 4 + data.rows.length);
  const totRow = 5 + data.rows.length;
  rowsXml.push(
    `<row r="${totRow}" ht="22" customHeight="1">` +
      cStr(`A${totRow}`, "Grand Total", 10) +
      cStr(`B${totRow}`, `${data.total_so} SO`, 10) +
      cStr(`C${totRow}`, "", 10) +
      cStr(`D${totRow}`, `On Plan: ${data.on_plan} (${data.on_plan_pct}%) | Wrong: ${data.wrong_plan} | AL: ${data.al_count || 0}`, 11) +
      (data.rows.length
        ? cFrm(`E${totRow}`, `SUM(E5:E${lastDataRow})`, data.total_visits, 14)
        : cNum(`E${totRow}`, 0, 14)) +
      (data.rows.length
        ? cFrm(`F${totRow}`, `SUM(F5:F${lastDataRow})`, data.total_on_plan_visits || 0, 8)
        : cNum(`F${totRow}`, 0, 8)) +
      (data.rows.length
        ? cFrm(`G${totRow}`, `SUM(G5:G${lastDataRow})`, data.total_wrong_plan_visits || 0, 9)
        : cNum(`G${totRow}`, 0, 9)) +
      cStr(`H${totRow}`, "", 10) +
      cStr(`I${totRow}`, "", 11) +
      cStr(`J${totRow}`, `${data.on_plan_pct}% On Plan`, 10) +
      cStr(`K${totRow}`, "", 11) +
      `</row>`
  );

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews>
    <sheetView tabSelected="1" workbookViewId="0">
      <pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/>
    </sheetView>
  </sheetViews>
  <cols>
    <col min="1" max="1" width="11" customWidth="1"/>
    <col min="2" max="2" width="13" customWidth="1"/>
    <col min="3" max="3" width="16" customWidth="1"/>
    <col min="4" max="4" width="28" customWidth="1"/>
    <col min="5" max="5" width="14" customWidth="1"/>
    <col min="6" max="6" width="12" customWidth="1"/>
    <col min="7" max="7" width="13" customWidth="1"/>
    <col min="8" max="8" width="20" customWidth="1"/>
    <col min="9" max="9" width="26" customWidth="1"/>
    <col min="10" max="10" width="20" customWidth="1"/>
    <col min="11" max="11" width="32" customWidth="1"/>
  </cols>
  <sheetData>${rowsXml.join("")}</sheetData>
  <autoFilter ref="A4:K${lastDataRow}"/>
  <mergeCells count="2">
    <mergeCell ref="A1:K1"/>
    <mergeCell ref="A2:K2"/>
  </mergeCells>
</worksheet>`;
}

function buildSummarySheetXml(data) {
  const title = `PRIORITY 516 COMMUNE SUMMARY BY REGION — ${formatDmy(data.date)}`;
  const rowsXml = [];
  rowsXml.push(`<row r="1" ht="26" customHeight="1">${cStr("A1", title, 1)}${cStr("B1", "", 1)}${cStr("C1", "", 1)}${cStr("D1", "", 1)}${cStr("E1", "", 1)}${cStr("F1", "", 1)}${cStr("G1", "", 1)}${cStr("H1", "", 1)}${cStr("I1", "", 1)}</row>`);
  rowsXml.push(`<row r="2" ht="8" customHeight="1"/>`);
  rowsXml.push(
    `<row r="3" ht="24" customHeight="1">` +
      cStr("A3", "Region", 3) +
      cStr("B3", "Total SO", 3) +
      cStr("C3", "SO Checked In", 3) +
      cStr("D3", "On Plan (516)", 3) +
      cStr("E3", "Wrong Plan", 3) +
      cStr("F3", "AL", 3) +
      cStr("G3", "No Check-In", 3) +
      cStr("H3", "On Plan %", 3) +
      cStr("I3", "Total Outlet Visit", 3) +
      `</row>`
  );

  data.summary_by_region.forEach((rg, idx) => {
    const rn = 4 + idx;
    const z = idx % 2 === 1;
    const sC = z ? 6 : 4;
    const sN = z ? 13 : 12;
    const sP = z ? 16 : 15;
    const pctRatio = rg.checked_in ? rg.on_plan / rg.checked_in : 0;
    const alN = rg.al_count || 0;
    const noChkN = rg.no_checkin || 0;
    rowsXml.push(
      `<row r="${rn}" ht="20" customHeight="1">` +
        cStr(`A${rn}`, rg.region, sC) +
        cNum(`B${rn}`, rg.total_so, sN) +
        cNum(`C${rn}`, rg.checked_in, sN) +
        cNum(`D${rn}`, rg.on_plan, 8) +
        cNum(`E${rn}`, rg.wrong_plan, rg.wrong_plan > 0 ? 9 : sN) +
        cNum(`F${rn}`, alN, alN > 0 ? 18 : sN) +
        cNum(`G${rn}`, noChkN, sN) +
        cFrm(`H${rn}`, `IFERROR(D${rn}/C${rn},0)`, pctRatio, sP) +
        cNum(`I${rn}`, rg.outlet_visit, sN) +
        `</row>`
    );
  });

  const lastRow = Math.max(4, 3 + data.summary_by_region.length);
  const totRow = 4 + data.summary_by_region.length;
  const totRatio = data.checked_in_so ? data.on_plan / data.checked_in_so : 0;
  rowsXml.push(
    `<row r="${totRow}" ht="22" customHeight="1">` +
      cStr(`A${totRow}`, "Grand Total", 10) +
      (data.summary_by_region.length ? cFrm(`B${totRow}`, `SUM(B4:B${lastRow})`, data.total_so, 14) : cNum(`B${totRow}`, 0, 14)) +
      (data.summary_by_region.length ? cFrm(`C${totRow}`, `SUM(C4:C${lastRow})`, data.checked_in_so, 14) : cNum(`C${totRow}`, 0, 14)) +
      (data.summary_by_region.length ? cFrm(`D${totRow}`, `SUM(D4:D${lastRow})`, data.on_plan, 14) : cNum(`D${totRow}`, 0, 14)) +
      (data.summary_by_region.length ? cFrm(`E${totRow}`, `SUM(E4:E${lastRow})`, data.wrong_plan, 14) : cNum(`E${totRow}`, 0, 14)) +
      (data.summary_by_region.length ? cFrm(`F${totRow}`, `SUM(F4:F${lastRow})`, data.al_count || 0, 14) : cNum(`F${totRow}`, 0, 14)) +
      (data.summary_by_region.length ? cFrm(`G${totRow}`, `SUM(G4:G${lastRow})`, data.no_checkin_so || 0, 14) : cNum(`G${totRow}`, 0, 14)) +
      cFrm(`H${totRow}`, `IFERROR(D${totRow}/C${totRow},0)`, totRatio, 17) +
      (data.summary_by_region.length ? cFrm(`I${totRow}`, `SUM(I4:I${lastRow})`, data.total_visits, 14) : cNum(`I${totRow}`, 0, 14)) +
      `</row>`
  );

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews>
    <sheetView workbookViewId="0">
      <pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/>
    </sheetView>
  </sheetViews>
  <cols>
    <col min="1" max="1" width="12" customWidth="1"/>
    <col min="2" max="2" width="13" customWidth="1"/>
    <col min="3" max="3" width="15" customWidth="1"/>
    <col min="4" max="4" width="15" customWidth="1"/>
    <col min="5" max="5" width="14" customWidth="1"/>
    <col min="6" max="6" width="11" customWidth="1"/>
    <col min="7" max="7" width="14" customWidth="1"/>
    <col min="8" max="8" width="13" customWidth="1"/>
    <col min="9" max="9" width="18" customWidth="1"/>
  </cols>
  <sheetData>${rowsXml.join("")}</sheetData>
  <mergeCells count="1">
    <mergeCell ref="A1:I1"/>
  </mergeCells>
</worksheet>`;
}

export function buildCommuneXlsxBytes(exportData) {
  const sheet1 = buildDetailSheetXml(exportData);
  const sheet2 = buildSummarySheetXml(exportData);

  const files = [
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
    <sheet name="Commune Check-In Detail" sheetId="1" r:id="rId1"/>
    <sheet name="Summary by Region" sheetId="2" r:id="rId2"/>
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
    ["xl/styles.xml", STYLES_XML],
    ["xl/worksheets/sheet1.xml", sheet1],
    ["xl/worksheets/sheet2.xml", sheet2],
  ];

  return buildZip(files);
}
