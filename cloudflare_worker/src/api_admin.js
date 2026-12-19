// Admin APIs (Roster, Plans, Actual Plan, Performance, AL, Miss Report, Reasons, Settings & Holidays, Dealers, First Check Alerts, Telegram Connections, Audit).

import {
  addDaysIso,
  daysBetweenIso,
  DEFAULT_CAMBODIA_HOLIDAYS,
  EXCLUDED_CHAT_IDS,
  formatIctDate,
  formatIctIso,
  formatIctTimestamp,
  formatTime12h,
  getAlertIntervalMinutes,
  getBotControl,
  getCentralChatId,
  getCentralTopicId,
  getKhmerHolidaysPause,
  getQuestionSettings,
  EARLY_FINISH_CUTOFF,
  isEarlyFinish,
  getState,
  getStatesByPrefix,
  getWorkingDays,
  isAutoAlActive,
  isReadSaverActive,
  isTestGroup,
  listBotRules,
  listKhmerHolidays,
  nowIctDate,
  parseIctTimestamp,
  parseJson,
  putState,
  TOPIC_CATEGORIES,
  weekdayPy,
  WEEKDAY_KEYS,
  writeAudit,
} from "./db.js";
import { DEALER_REGIONS, isCambodiaCoord, isReporter, normalizePosition } from "./rules.js";
import { clearSnapshotCache, loadDealers } from "./api_dashboard.js";
import { getD1StorageReport, purgeOldD1Logs } from "./cron.js";
import { clearHorecaRosterCache, clearTelegramPlanCache, evaluatePinPlan, tgCall } from "./telegram.js";
import { latestBackupFailure, telegramDeliveryStatus } from "./recovery_diagnostics.js";
import { recoveryWorkflowError } from "./recovery_identity.js";
import { eventSalesChannel, GT, HORECA, horecaGroupInfo, HORECA_GROUP_PREFIX, loadHorecaRoster, prepareHorecaGroupFromEvent, renameHorecaRosterItem, requestSalesChannel, storeHorecaRosterEdit } from "./sales_channel.js";
import { buildPlanDayRows, isPlanDate, isScheduledPlanMark, planKeys, readPlanDays, readPlanTargetsForDate, savePlanCellEdits, savePlanUpload, validatePlanUpload } from "./plan_store.js";
import { buildCommuneExportData, buildCommuneXlsxBytes, loadPriority516Index } from "./commune_export.js";

const POSITIONS = new Set(["SO", "SS", "SA", "SL", "ASM", "HOS"]);

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function errResp(detail, status = 400) {
  return jsonResp({ detail }, status);
}

function adminName(env) {
  return env.DASHBOARD_ADMIN_NAME || "SO Operations Admin";
}

function resolveCtrlLabel(reg, dlr, ctrlByCode) {
  const names = [];
  for (const k of [`${reg}-${dlr}`.toUpperCase(), dlr.toUpperCase(), reg.toUpperCase()]) {
    for (const n of ctrlByCode.get(k) || []) {
      if (!names.includes(n)) names.push(n);
    }
  }
  return names.length ? names.join(", ") : "—";
}

async function loadRefMaps(db, regFilter = null, dlrFilter = null) {
  const [gRes, cRes, rRes] = await Promise.all([
    db.prepare("SELECT * FROM so_groups_v1").all(),
    db.prepare("SELECT * FROM so_controllers_v1").all(),
    db.prepare("SELECT * FROM so_roster_v1 WHERE active = 1 ORDER BY region, dealer, name").all(),
  ]);
  const groupById = new Map();
  const groupByCode = new Map();
  const excludedChats = new Set(EXCLUDED_CHAT_IDS);
  for (const g of gRes.results || []) {
    groupById.set(Number(g.id), g);
    if (isTestGroup(g.title, g.code) || horecaGroupInfo(g.title, g.code)) excludedChats.add(Number(g.id));
    else if (g.active && g.code) groupByCode.set(String(g.code).toUpperCase(), g);
  }
  const ctrlByCode = new Map();
  const allControllers = new Set();
  for (const c of cRes.results || []) {
    const label = String(c.name || c.username || c.uid || "").trim();
    const code = String(c.code || "").trim().toUpperCase();
    if (label && code && !isTestGroup("", code)) {
      if (!ctrlByCode.has(code)) ctrlByCode.set(code, []);
      if (!ctrlByCode.get(code).includes(label)) ctrlByCode.get(code).push(label);
      allControllers.add(label);
    }
  }
  const rosterList = [];
  const rosterByEmp = new Map();
  const rosterByUid = new Map();
  for (const r of rRes.results || []) {
    const pos = normalizePosition(r.position);
    if (pos !== "SO" && pos !== "SS") continue;
    const reg = String(r.region || "").trim().toUpperCase();
    const dlr = String(r.dealer || "").trim().toUpperCase();
    if (regFilter && reg !== regFilter) continue;
    if (dlrFilter && dlr !== dlrFilter) continue;
    rosterList.push({ ...r, position: pos, region: reg, dealer: dlr });
    if (r.employee) rosterByEmp.set(String(r.employee).trim(), { ...r, position: pos, region: reg, dealer: dlr });
    if (r.uid && !rosterByUid.has(String(r.uid))) rosterByUid.set(String(r.uid), { ...r, position: pos, region: reg, dealer: dlr });
  }
  return { groupById, groupByCode, excludedChats, ctrlByCode, allControllers, rosterList, rosterByEmp, rosterByUid };
}

function dedupeLines(lines) {
  const out = [];
  const seen = new Set();
  for (const raw of lines) {
    for (const part of String(raw || "").split(/\r?\n/)) {
      const clean = part.replace(/\s+/g, " ").trim();
      if (!clean) continue;
      const k = clean.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        out.push(clean);
      }
    }
  }
  return out;
}

// --- 1. ROSTER ---
async function handleGetRoster(env) {
  const db = env.DB;
  const [rRes, delState, masterState] = await Promise.all([
    db.prepare("SELECT employee, uid, name, username, region, dealer, position, active, source FROM so_roster_v1 ORDER BY region, dealer, name").all(),
    getState(db, "roster_dashboard_deleted_ids", {}),
    getState(db, "roster_master_employee_ids", {}),
  ]);
  const removed = new Set((delState.employee_ids || []).map(String));
  const masterIds = Array.isArray(masterState.employee_ids) ? new Set(masterState.employee_ids.map(String)) : null;

  const items = [];
  for (const r of rRes.results || []) {
    const emp = String(r.employee || "");
    if (removed.has(emp)) continue;
    items.push({
      employee_id: emp,
      telegram_id: r.uid ? Number(r.uid) : null,
      real_name: r.name || "",
      username: r.username || "",
      region: r.region || "",
      dealer: r.dealer || "",
      position: normalizePosition(r.position),
      active: Boolean(r.active),
      source: r.source || "",
      telegram_group: r.region && r.dealer ? `${r.region}-${r.dealer}` : "",
      last_report_at: null,
      reported_region: r.region || "",
      reported_dealer: r.dealer || "",
      status_master: masterIds ? (masterIds.has(emp) ? "In Master" : "New Join") : r.source === "excel" ? "In Master" : "New Join",
    });
  }
  return jsonResp({ items, snapshot_as_of: new Date().toISOString() });
}

async function refreshGtRosterCaches(env) {
  PERF_CACHE.clear();
  await clearSnapshotCache(env).catch(() => {});
  if (env.SO_CACHE) {
    try {
      const roster = await handleGetRoster(env);
      await env.SO_CACHE.put("api_fb:/api/v1/admin/roster", await roster.text(), { expirationTtl: 7 * 86400 });
    } catch {}
  }
}

// --- 2. PERFORMANCE ---
const PERF_CACHE = new Map();

async function handlePerformance(request, env) {
  const db = env.DB;
  const url = new URL(request.url);
  const today = formatIctDate();
  const start = url.searchParams.get("start") || today;
  const end = url.searchParams.get("end") || start;
  if (end < start || daysBetweenIso(start, end) > 366) {
    return errResp("Date range must be ordered and no longer than 366 days.", 422);
  }
  const regFilter = url.searchParams.get("region")?.trim().toUpperCase() || null;
  const dlrFilter = url.searchParams.get("dealer")?.trim().toUpperCase() || null;
  const summaryOnly = url.searchParams.get("summary") === "1";

  const nowIctHm = formatIctTimestamp().slice(11, 16);
  const perfCacheKey = `perf_v6:${start}:${end}:${regFilter || ""}:${dlrFilter || ""}:${summaryOnly ? "s" : "f"}:${today}:${nowIctHm >= EARLY_FINISH_CUTOFF ? "closed" : "open"}`;
  const perfTtlSec = isReadSaverActive() ? 600 : end >= today ? 180 : 1800;
  const memHit = PERF_CACHE.get(perfCacheKey);
  if (memHit && Date.now() - memHit.ts < perfTtlSec * 1000) {
    return new Response(memHit.body, {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Perf-Cache": "HIT-MEM" },
    });
  }
  if (env.SO_CACHE) {
    try {
      const kvHit = await env.SO_CACHE.get(perfCacheKey);
      if (kvHit) {
        if (PERF_CACHE.size >= 12) PERF_CACHE.clear();
        PERF_CACHE.set(perfCacheKey, { ts: Date.now(), body: kvHit });
        return new Response(kvHit, {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Perf-Cache": "HIT-KV" },
        });
      }
    } catch {}
  }

  const startTs = `${start} 00:00:00`;
  const endTs = `${addDaysIso(end, 1)} 00:00:00`;

  const pinSelectSql = summaryOnly
    ? `SELECT chat, uid, at,
              json_extract(data, '$.lat') AS lat,
              json_extract(data, '$.lon') AS lon,
              json_extract(data, '$.person.employee') AS emp,
              json_extract(data, '$.person.position') AS pos,
              json_extract(data, '$.person.region') AS preg,
              json_extract(data, '$.person.dealer') AS pdlr,
              json_extract(data, '$.sales_channel') AS sales_channel,
              json_extract(data, '$.telegram_group_title') AS telegram_group_title,
              json_extract(data, '$.geo.district') AS dist,
              json_extract(data, '$.geo.commune') AS comm,
              json_extract(data, '$.geo.commune_code') AS ccode,
              json_extract(data, '$.route.distance_km') AS km,
              COALESCE(json_extract(data, '$.plan_check.status'), json_extract(data, '$.plan_check')) AS plan_status,
              json_extract(data, '$.wrong_plan_reason') AS wp_reason
       FROM so_events_v1 WHERE kind = 'pin' AND at >= ? AND at < ? AND COALESCE(json_extract(data, '$.sales_channel'), 'gt') = 'gt'`
    : `SELECT chat, uid, at,
              json_extract(data, '$.lat') AS lat,
              json_extract(data, '$.lon') AS lon,
              json_extract(data, '$.person.employee') AS emp,
              json_extract(data, '$.person.position') AS pos,
              json_extract(data, '$.person.region') AS preg,
              json_extract(data, '$.person.dealer') AS pdlr,
              json_extract(data, '$.sales_channel') AS sales_channel,
              json_extract(data, '$.telegram_group_title') AS telegram_group_title,
              json_extract(data, '$.person.name') AS pname,
              json_extract(data, '$.geo.province') AS prov,
              json_extract(data, '$.geo.district') AS dist,
              json_extract(data, '$.geo.commune') AS comm,
              json_extract(data, '$.geo.commune_code') AS ccode,
              json_extract(data, '$.route.distance_km') AS km,
              COALESCE(json_extract(data, '$.plan_check.status'), json_extract(data, '$.plan_check')) AS plan_status,
              json_extract(data, '$.wrong_plan_reason') AS wp_reason
       FROM so_events_v1 WHERE kind = 'pin' AND at >= ? AND at < ? AND COALESCE(json_extract(data, '$.sales_channel'), 'gt') = 'gt'`;

  const [ref, pinsRes, missRes, leavesRes, planDayStates, horecaGroups] = await Promise.all([
    loadRefMaps(db),
    db.prepare(pinSelectSql).bind(startTs, endTs).all(),
    db
      .prepare(
        `SELECT chat, uid, start,
                json_extract(person, '$.employee') AS emp,
                json_extract(person, '$.region') AS preg,
                json_extract(person, '$.dealer') AS pdlr
         FROM so_missing_v1 WHERE start >= ? AND start < ? AND alert_mid IS NOT NULL`
      )
      .bind(startTs, endTs)
      .all(),
    db.prepare("SELECT uid, employee, start, end FROM so_leave_v1 WHERE start < ? AND end > ?").bind(endTs, startTs).all(),
    readPlanDays(db, planKeys(GT), start, end).catch(() => ({})),
    getStatesByPrefix(db, HORECA_GROUP_PREFIX),
  ]);

  const { groupById, groupByCode, excludedChats, ctrlByCode, rosterByEmp, rosterByUid } = ref;
  for (const group of Object.values(horecaGroups)) {
    if (!group.id) continue;
    const id = Number(group.id);
    groupById.set(id, { ...groupById.get(id), ...group, sales_channel: HORECA });
  }
  const rosterList = ref.rosterList.filter(inScope);
  function inScope(row) {
    return (!regFilter || row.region === regFilter) && (!dlrFilter || row.dealer === dlrFilter);
  }
  const pkeyOf = (emp, uid) => {
    const u = uid ? String(uid) : "";
    if (u && rosterByUid.get(u)?.employee) return `emp:${rosterByUid.get(u).employee}`;
    const e = String(emp || "").trim();
    if (e && rosterByEmp.has(e)) return `emp:${e}`;
    if (u) return `uid:${u}`;
    return e ? `emp:${e}` : "";
  };

  const dayCheckins = {},
    dayActive = {},
    dayOver10 = {},
    dayMiss = {},
    dayAl = {};
  const checkinCube = {},
    missCube = {},
    alCube = {};
  const regCheckins = {},
    regActive = {},
    regDist = {},
    regComm = {},
    regOver10 = {},
    regMiss = {},
    regAl = {};
  const dlrCheckins = {},
    dlrActive = {},
    dlrDist = {},
    dlrComm = {},
    dlrOver10 = {},
    dlrMiss = {},
    dlrAl = {};
  const personCheckins = {},
    personDist = {},
    personComm = {},
    personOver10 = {},
    personMiss = {},
    personAlDays = {};
  const activeSaleAll = new Set(),
    allDist = new Set(),
    allComm = new Set();
  const distVisitMap = new Map();
  const commVisitMap = new Map();
  const personDayStats = new Map();
  const latestChat = new Map();
  let totalCheckins = 0,
    totalOver10 = 0,
    totalMiss = 0;

  const addSet = (obj, k, v) => {
    if (!v) return;
    if (!obj[k]) obj[k] = new Set();
    obj[k].add(v);
  };

  for (const ev of pinsRes.results || []) {
    const cid = Number(ev.chat);
    const grp = groupById.get(cid);
    if (EXCLUDED_CHAT_IDS.has(cid) || isTestGroup(grp?.title, grp?.code) || eventSalesChannel(ev, grp) !== GT) continue;
    const lat = Number(ev.lat),
      lon = Number(ev.lon);
    if (!isCambodiaCoord(lat, lon)) continue;
    const pkey = pkeyOf(ev.emp, ev.uid);
    if (!pkey) continue;
    const rObj = pkey.startsWith("emp:") ? rosterByEmp.get(pkey.slice(4)) : null;
    if (!rObj) continue; // Align with Reason Summary, Map GT, Report GP & Commune First Check (active GT SO/SS roster only)
    const gCode = String(grp?.code || "");
    const [gReg, gDlr] = gCode.includes("-") ? gCode.split("-", 2) : ["", ""];
    const reg = (rObj?.region || ev.preg || gReg || "").toUpperCase();
    const dlr = (rObj?.dealer || ev.pdlr || gDlr || "").toUpperCase();
    if (regFilter && reg !== regFilter) continue;
    if (dlrFilter && dlr !== dlrFilter) continue;

    const dayIso = String(ev.at).slice(0, 10);
    const timeHms = String(ev.at).slice(11, 19);
    const prov = String(ev.prov || "").trim();
    const dist = String(ev.dist || "").trim();
    const commName = String(ev.comm || "").trim();
    const commCode = String(ev.ccode || "").trim();
    const comm = String(commCode || commName).trim();
    const km = Number(ev.km || 0);
    const rUp = reg || "—";
    const dUp = dlr || "—";
    const rdKey = `${rUp}|${dUp}`;
    const cKey = `${dayIso}|${rUp}|${dUp}`;

    const _normGeo = (v) => String(v || "").toLowerCase().trim().replace(/[\s\-_]+/g, "");
    const _normCode = (v) => String(v || "").replace(/\.0$/, "").trim();
    const pdKey = `${dayIso}|${pkey}`;
    let pdRec = personDayStats.get(pdKey);
    if (!pdRec) {
      pdRec = {
        day: dayIso,
        pkey,
        empId: rObj?.employee || String(ev.emp || "").trim(),
        region: rUp,
        dealer: dUp,
        rdKey,
        firstTime: timeHms,
        lastTime: timeHms,
        visits: 0,
        wrongFlag: false,
        commCodes: new Set(),
        commNames: new Set(),
      };
      personDayStats.set(pdKey, pdRec);
    }
    if (timeHms && (!pdRec.firstTime || timeHms < pdRec.firstTime)) pdRec.firstTime = timeHms;
    if (timeHms && (!pdRec.lastTime || timeHms > pdRec.lastTime)) pdRec.lastTime = timeHms;
    pdRec.visits += 1;
    if (commCode) pdRec.commCodes.add(_normCode(commCode));
    if (commName) pdRec.commNames.add(_normGeo(commName));
    if (/incorrect|wrong/i.test(ev.plan_status || "") || String(ev.wp_reason || "").trim()) {
      pdRec.wrongFlag = true;
    }

    if (!summaryOnly) {
      if (dist) {
        const dk = `${rUp}|${dUp}|${prov}|${dist}`.toLowerCase();
        let dRec = distVisitMap.get(dk);
        if (!dRec) {
          dRec = { region: rUp, dealer: dUp, province: prov || "—", district: dist, visits: 0, actors: new Set(), communes: new Set(), days: new Set() };
          distVisitMap.set(dk, dRec);
        }
        dRec.visits += 1;
        dRec.actors.add(pkey);
        if (comm) dRec.communes.add(comm);
        dRec.days.add(dayIso);
      }
      if (commName || commCode || dist) {
        const ck = `${dayIso}|${pkey}|${rUp}|${dUp}|${prov}|${dist}|${commCode || commName || "unknown"}`.toLowerCase();
        let cRec = commVisitMap.get(ck);
        if (!cRec) {
          cRec = {
            date: dayIso,
            employee_id: rObj?.employee || String(ev.emp || ""),
            name: rObj?.name || ev.pname || String(ev.uid || "—"),
            region: rUp,
            dealer: dUp,
            province: prov || "—",
            district: dist || "—",
            commune_actual: commName || commCode || "—",
            commune_code: commCode,
            lat,
            lon,
            visits: 0,
            reasons: [],
          };
          commVisitMap.set(ck, cRec);
        }
        cRec.visits += 1;
        const wpReason = String(ev.wp_reason || "").trim();
        if (wpReason && !cRec.reasons.includes(wpReason)) cRec.reasons.push(wpReason);
      }
    }

    totalCheckins++;
    activeSaleAll.add(pkey);
    if (dist) allDist.add(dist);
    if (comm) allComm.add(comm);
    dayCheckins[dayIso] = (dayCheckins[dayIso] || 0) + 1;
    addSet(dayActive, dayIso, pkey);
    if (!summaryOnly) checkinCube[cKey] = (checkinCube[cKey] || 0) + 1;
    regCheckins[rUp] = (regCheckins[rUp] || 0) + 1;
    addSet(regActive, rUp, pkey);
    addSet(regDist, rUp, dist);
    addSet(regComm, rUp, comm);
    dlrCheckins[rdKey] = (dlrCheckins[rdKey] || 0) + 1;
    addSet(dlrActive, rdKey, pkey);
    addSet(dlrDist, rdKey, dist);
    addSet(dlrComm, rdKey, comm);
    if (!summaryOnly) {
      personCheckins[pkey] = (personCheckins[pkey] || 0) + 1;
      addSet(personDist, pkey, dist);
      addSet(personComm, pkey, comm);
    }
    if (km > 10) {
      totalOver10++;
      dayOver10[dayIso] = (dayOver10[dayIso] || 0) + 1;
      regOver10[rUp] = (regOver10[rUp] || 0) + 1;
      dlrOver10[rdKey] = (dlrOver10[rdKey] || 0) + 1;
      if (!summaryOnly) personOver10[pkey] = (personOver10[pkey] || 0) + 1;
    }
    if (!summaryOnly && cid) latestChat.set(pkey, cid);
  }

  for (const m of missRes.results || []) {
    const cid = Number(m.chat);
    if (excludedChats.has(cid)) continue;
    const pkey = pkeyOf(m.emp, m.uid);
    if (!pkey) continue;
    const rObj = pkey.startsWith("emp:") ? rosterByEmp.get(pkey.slice(4)) : null;
    const reg = (rObj?.region || m.preg || "").toUpperCase();
    const dlr = (rObj?.dealer || m.pdlr || "").toUpperCase();
    if (regFilter && reg !== regFilter) continue;
    if (dlrFilter && dlr !== dlrFilter) continue;
    const dayIso = String(m.start).slice(0, 10);
    const rUp = reg || "—";
    const dUp = dlr || "—";
    totalMiss++;
    if (!summaryOnly) personMiss[pkey] = (personMiss[pkey] || 0) + 1;
    dayMiss[dayIso] = (dayMiss[dayIso] || 0) + 1;
    if (!summaryOnly) missCube[`${dayIso}|${rUp}|${dUp}`] = (missCube[`${dayIso}|${rUp}|${dUp}`] || 0) + 1;
    regMiss[rUp] = (regMiss[rUp] || 0) + 1;
    dlrMiss[`${rUp}|${dUp}`] = (dlrMiss[`${rUp}|${dUp}`] || 0) + 1;
  }

  // Recorded leaves + 16:00 PM ICT Auto AL for working days in range
  const nowD = nowIctDate();
  const numDays = Math.min(366, daysBetweenIso(start, end) + 1);
  for (const lv of leavesRes.results || []) {
    const pkey = pkeyOf(lv.employee, lv.uid);
    if (!pkey) continue;
    const rObj = pkey.startsWith("emp:") ? rosterByEmp.get(pkey.slice(4)) : null;
    if (!rObj || !inScope(rObj)) continue;
    const lvStart = String(lv.start).slice(0, 10);
    const lvEndD = parseIctTimestamp(lv.end);
    const lvEnd = lvEndD ? formatIctDate(new Date(lvEndD.getTime() - 1000)) : lvStart;
    for (let i = 0; i < numDays; i++) {
      const dIso = addDaysIso(start, i);
      if (dIso >= lvStart && dIso <= lvEnd) {
        addSet(personAlDays, pkey, dIso);
        addSet(dayAl, dIso, pkey);
        addSet(regAl, rObj.region || "—", pkey);
        addSet(dlrAl, `${rObj.region || "—"}|${rObj.dealer || "—"}`, pkey);
        addSet(alCube, `${dIso}|${rObj.region || "—"}|${rObj.dealer || "—"}`, pkey);
      }
    }
  }

  // Auto AL on active working days (past days or today >= 16:00 ICT)
  for (let i = 0; i < numDays; i++) {
    const dIso = addDaysIso(start, i);
    if (weekdayPy(dIso) >= 5 || !isAutoAlActive(dIso, nowD)) continue;
    const activeToday = dayActive[dIso] || new Set();
    for (const r of rosterList) {
      const pkey = `emp:${r.employee}`;
      if (activeToday.has(pkey)) continue;
      addSet(personAlDays, pkey, dIso);
      addSet(dayAl, dIso, pkey);
      addSet(regAl, r.region || "—", pkey);
      addSet(dlrAl, `${r.region || "—"}|${r.dealer || "—"}`, pkey);
      addSet(alCube, `${dIso}|${r.region || "—"}|${r.dealer || "—"}`, pkey);
    }
  }

  const regRoster = {},
    dlrRoster = {};
  const allRegs = new Set(),
    allDlrs = new Set();
  for (const r of rosterList) {
    const rUp = r.region || "—";
    const dUp = r.dealer || "—";
    regRoster[rUp] = (regRoster[rUp] || 0) + 1;
    dlrRoster[`${rUp}|${dUp}`] = (dlrRoster[`${rUp}|${dUp}`] || 0) + 1;
    allRegs.add(rUp);
    allDlrs.add(`${rUp}|${dUp}`);
  }

  const regLate830 = {},
    regFinishBefore5 = {},
    regLess20 = {},
    regActiveDays = {};
  const dlrLate830 = {},
    dlrFinishBefore5 = {},
    dlrLess20 = {},
    dlrActiveDays = {};
  const dayLess15 = {},
    dayOver15 = {},
    dayLess20 = {},
    dayOver20 = {},
    dayLateReport = {},
    dayEarlyFinish = {},
    dayWrongPlan = {};
  const _nGeo = (v) => String(v || "").toLowerCase().trim().replace(/[\s\-_]+/g, "");
  const _nCode = (v) => String(v || "").replace(/\.0$/, "").trim();
  const planSetByEmpDay = new Map();
  for (const [k, arr] of Object.entries(planDayStates || {})) {
    const dayIso = k.slice("cf_plan_by_day:".length);
    if (dayIso < start || dayIso > end || !Array.isArray(arr)) continue;
    for (const row of arr) {
      const emp = String(row.employee || "").trim();
      if (!emp) continue;
      const pk = `${emp}:${dayIso}`;
      if (!planSetByEmpDay.has(pk)) planSetByEmpDay.set(pk, new Set());
      const cc = _nCode(row.commune_code);
      const cn = _nGeo(row.commune);
      if (cc) planSetByEmpDay.get(pk).add(cc);
      if (cn) planSetByEmpDay.get(pk).add(cn);
    }
  }
  for (const st of personDayStats.values()) {
    const rUp = st.region;
    const rdKey = st.rdKey;
    regActiveDays[rUp] = (regActiveDays[rUp] || 0) + 1;
    dlrActiveDays[rdKey] = (dlrActiveDays[rdKey] || 0) + 1;
    if (st.firstTime && st.firstTime > "08:30:59") {
      regLate830[rUp] = (regLate830[rUp] || 0) + 1;
      dlrLate830[rdKey] = (dlrLate830[rdKey] || 0) + 1;
      dayLateReport[st.day] = (dayLateReport[st.day] || 0) + 1;
    }
    if (isEarlyFinish(st.lastTime, st.day, today, nowIctHm)) {
      regFinishBefore5[rUp] = (regFinishBefore5[rUp] || 0) + 1;
      dlrFinishBefore5[rdKey] = (dlrFinishBefore5[rdKey] || 0) + 1;
      dayEarlyFinish[st.day] = (dayEarlyFinish[st.day] || 0) + 1;
    }
    let isWrongPlan = st.wrongFlag;
    if (!isWrongPlan && st.empId) {
      const pSet = planSetByEmpDay.get(`${st.empId}:${st.day}`);
      if (pSet && pSet.size > 0 && (st.commCodes.size > 0 || st.commNames.size > 0)) {
        const hit = [...st.commCodes].some((c) => pSet.has(c)) || [...st.commNames].some((n) => pSet.has(n));
        if (!hit) isWrongPlan = true;
      }
    }
    if (isWrongPlan) {
      dayWrongPlan[st.day] = (dayWrongPlan[st.day] || 0) + 1;
    }
    if (st.visits < 20) {
      regLess20[rUp] = (regLess20[rUp] || 0) + 1;
      dlrLess20[rdKey] = (dlrLess20[rdKey] || 0) + 1;
      dayLess20[st.day] = (dayLess20[st.day] || 0) + 1;
    } else {
      dayOver20[st.day] = (dayOver20[st.day] || 0) + 1;
    }
    if (st.visits < 15) {
      dayLess15[st.day] = (dayLess15[st.day] || 0) + 1;
    } else {
      dayOver15[st.day] = (dayOver15[st.day] || 0) + 1;
    }
  }

  const by_region = [...allRegs].sort().map((rUp) => {
    const rc = regRoster[rUp] || 0;
    const act = regActive[rUp]?.size || 0;
    const al = regAl[rUp]?.size || 0;
    return {
      region: rUp,
      roster_count: rc,
      active_sale: act,
      active_so_days: regActiveDays[rUp] || 0,
      checkins: regCheckins[rUp] || 0,
      miss_reports: regMiss[rUp] || 0,
      districts: regDist[rUp]?.size || 0,
      communes: regComm[rUp]?.size || 0,
      over_10km: regOver10[rUp] || 0,
      al_count: al,
      late_after_830: regLate830[rUp] || 0,
      finish_before_5pm: regFinishBefore5[rUp] || 0,
      less_than_20_visits: regLess20[rUp] || 0,
    };
  });

  const by_dealer = [...allDlrs].sort().map((rdKey) => {
    const [rUp, dUp] = rdKey.split("|");
    const rc = dlrRoster[rdKey] || 0;
    const act = dlrActive[rdKey]?.size || 0;
    const al = dlrAl[rdKey]?.size || 0;
    return {
      region: rUp,
      dealer: dUp,
      roster_count: rc,
      active_sale: act,
      active_so_days: dlrActiveDays[rdKey] || 0,
      checkins: dlrCheckins[rdKey] || 0,
      miss_reports: dlrMiss[rdKey] || 0,
      districts: dlrDist[rdKey]?.size || 0,
      communes: dlrComm[rdKey]?.size || 0,
      over_10km: dlrOver10[rdKey] || 0,
      al_count: al,
      late_after_830: dlrLate830[rdKey] || 0,
      finish_before_5pm: dlrFinishBefore5[rdKey] || 0,
      less_than_20_visits: dlrLess20[rdKey] || 0,
    };
  });

  const individuals = summaryOnly
    ? []
    : rosterList
        .map((r) => {
          const pkey = `emp:${r.employee}`;
          const cid = latestChat.get(pkey);
          const grp = (cid ? groupById.get(cid) : null) || groupByCode.get(`${r.region}-${r.dealer}`);
          const ci = personCheckins[pkey] || 0;
          const ms = personMiss[pkey] || 0;
          const ald = personAlDays[pkey]?.size || 0;
          return {
            employee_id: r.employee,
            telegram_id: r.uid ? Number(r.uid) : null,
            real_name: r.name || "—",
            position: r.position,
            region: r.region,
            dealer: r.dealer,
            telegram_group: grp?.title || grp?.code || `${r.region}-SO-${r.dealer}`,
            controller: resolveCtrlLabel(r.region, r.dealer, ctrlByCode),
            checkins: ci,
            miss_count: ms,
            al_days: ald,
            districts: personDist[pkey]?.size || 0,
            communes: personComm[pkey]?.size || 0,
            over_10km: personOver10[pkey] || 0,
            attendance: ci > 0 ? "Present" : ald > 0 ? "AL" : "No Check-in",
          };
        })
        .sort((a, b) => b.checkins - a.checkins || b.miss_count - a.miss_count || a.real_name.localeCompare(b.real_name));

  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const timeline = [];
  for (let i = 0; i < numDays; i++) {
    const dIso = addDaysIso(start, i);
    const mIdx = Number(dIso.slice(5, 7)) - 1;
    const dNum = Number(dIso.slice(8, 10));
    timeline.push({
      date: dIso,
      label: `${months[mIdx]} ${dNum}`,
      checkins: dayCheckins[dIso] || 0,
      miss_reports: dayMiss[dIso] || 0,
      al_count: dayAl[dIso]?.size || 0,
      active_sale: dayActive[dIso]?.size || 0,
      over_10km: dayOver10[dIso] || 0,
      less_15_visit: dayLess15[dIso] || 0,
      over_15_visit: dayOver15[dIso] || 0,
      less_20_visit: dayLess20[dIso] || 0,
      over_20_visit: dayOver20[dIso] || 0,
      wrong_plan: dayWrongPlan[dIso] || 0,
      early_finish: dayEarlyFinish[dIso] || 0,
      late_report: dayLateReport[dIso] || 0,
    });
  }

  const mapSeries = (obj, isSet = false) =>
    Object.entries(obj)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => {
        const [date, region, dealer] = k.split("|");
        return { date, region, dealer, count: isSet ? v.size : v };
      });

  const totalAlDays = Object.values(personAlDays).reduce((acc, s) => acc + s.size, 0);

  let district_visits = [];
  let commune_visits = [];
  if (!summaryOnly) {
    district_visits = [...distVisitMap.values()]
      .map((x) => ({
        region: x.region,
        dealer: x.dealer,
        province: x.province,
        district: x.district,
        visits: x.visits,
        active_so: x.actors.size,
        communes: x.communes.size,
        days: x.days.size,
      }))
      .sort((a, b) => b.visits - a.visits || a.province.localeCompare(b.province) || a.district.localeCompare(b.district));

    // Reuse already loaded cf_plan_by_day state rows
    const planByEmpDay = new Map();
    for (const [k, arr] of Object.entries(planDayStates || {})) {
      const dayIso = k.slice("cf_plan_by_day:".length);
      if (dayIso < start || dayIso > end || !Array.isArray(arr)) continue;
      for (const row of arr) {
        const emp = String(row.employee || "").trim();
        if (!emp) continue;
        const pk = `${emp}:${dayIso}`;
        if (!planByEmpDay.has(pk)) planByEmpDay.set(pk, []);
        planByEmpDay.get(pk).push({
          commune: String(row.commune || "").trim(),
          commune_code: String(row.commune_code || "").replace(/\.0$/, "").trim(),
          district: String(row.district || "").trim(),
        });
      }
    }

    commune_visits = [...commVisitMap.values()]
      .map((x) => {
        const plans = planByEmpDay.get(`${x.employee_id}:${x.date}`) || [];
        const planNames = [...new Set(plans.map((p) => p.commune).filter(Boolean))];
        const planCodes = [...new Set(plans.map((p) => p.commune_code).filter(Boolean))];
        return {
          date: x.date,
          employee_id: x.employee_id,
          name: x.name,
          region: x.region,
          dealer: x.dealer,
          province: x.province,
          district: x.district,
          commune_actual: x.commune_actual,
          commune_code: x.commune_code,
          lat: x.lat,
          lon: x.lon,
          commune_plan: planNames.join("; ") || "No plan",
          commune_plan_codes: planCodes,
          visits: x.visits,
          reason: x.reasons.join("; ") || "",
        };
      })
      .sort((a, b) => b.date.localeCompare(a.date) || b.visits - a.visits || a.name.localeCompare(b.name));
  }

  const outBody = JSON.stringify({
    start,
    end,
    district_visits,
    commune_visits,
    totals: {
      checkins: totalCheckins,
      active_sale: activeSaleAll.size,
      districts: allDist.size,
      communes: allComm.size,
      over_10km: totalOver10,
      miss_reports: totalMiss,
      al_days: totalAlDays,
    },
    active_roster: rosterList.length,
    al_estimate: totalAlDays,
    snapshot_as_of: new Date().toISOString(),
    early_finish_cutoff: EARLY_FINISH_CUTOFF,
    timeline,
    checkin_series: summaryOnly ? [] : mapSeries(checkinCube, false),
    miss_series: summaryOnly ? [] : mapSeries(missCube, false),
    al_series: summaryOnly ? [] : mapSeries(alCube, true),
    by_region,
    by_dealer,
    individuals,
  });

  if (PERF_CACHE.size >= 12) PERF_CACHE.clear();
  PERF_CACHE.set(perfCacheKey, { ts: Date.now(), body: outBody });
  if (env.SO_CACHE) {
    await env.SO_CACHE.put(perfCacheKey, outBody, { expirationTtl: perfTtlSec }).catch(() => {});
  }
  return new Response(outBody, {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Perf-Cache": "MISS" },
  });
}

// --- 2B. PERFORMANCE MONTHLY MATRIX (SQL GROUP BY — handles full 31-day month fast) ---
async function handlePerformanceMonthly(request, env) {
  const pad2 = (n) => String(n).padStart(2, "0");
  const db = env.DB;
  const url = new URL(request.url);
  const today = formatIctDate();
  const rawMonth = String(url.searchParams.get("month") || today.slice(0, 7)).trim();
  const mMatch = rawMonth.match(/^(\d{4})-(\d{2})$/);
  const year = mMatch ? Number(mMatch[1]) : Number(today.slice(0, 4));
  const monthNum = mMatch ? Math.min(12, Math.max(1, Number(mMatch[2]))) : Number(today.slice(5, 7));
  const monthStr = `${year}-${pad2(monthNum)}`;
  const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const startIso = `${monthStr}-01`;
  const nextYear = monthNum === 12 ? year + 1 : year;
  const nextMonth = monthNum === 12 ? 1 : monthNum + 1;
  const endExclIso = `${nextYear}-${pad2(nextMonth)}-01`;
  const startTs = `${startIso} 00:00:00`;
  const endTs = `${endExclIso} 00:00:00`;

  const regFilter = String(url.searchParams.get("region") || "").trim().toUpperCase();
  const dlrFilter = String(url.searchParams.get("dealer") || "").trim().toUpperCase();

  const [ref, aggRes, leaveRes] = await Promise.all([
    loadRefMaps(db, regFilter || null, dlrFilter || null),
    db
      .prepare(
        `SELECT substr(at, 1, 10) AS day, chat, uid, COUNT(*) AS visits,
                MIN(substr(at, 12, 5)) AS start_hm, MAX(substr(at, 12, 5)) AS finish_hm
         FROM so_events_v1
         WHERE kind = 'pin' AND at >= ? AND at < ? AND chat != -1004303041907
           AND COALESCE(json_extract(data, '$.sales_channel'), 'gt') = 'gt'
         GROUP BY substr(at, 1, 10), chat, uid`
      )
      .bind(startTs, endTs)
      .all(),
    db
      .prepare("SELECT uid, employee, start, end FROM so_leave_v1 WHERE start < ? AND end > ?")
      .bind(endTs, startTs)
      .all(),
  ]);

  const { excludedChats, groupById, rosterList } = ref;
  const dowNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthLabel = `${monthNames[monthNum - 1]}-${String(year).slice(2)}`;
  const days = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dt = new Date(Date.UTC(year, monthNum - 1, d));
    const dow = dowNames[dt.getUTCDay()];
    days.push({ day: d, date: `${monthStr}-${pad2(d)}`, dow, is_sun: dt.getUTCDay() === 0 });
  }

  // Merge grouped SQL rows by (uid, day) excluding test chats
  const byUidDay = new Map();
  for (const row of aggRes.results || []) {
    const cid = Number(row.chat);
    const grp = groupById.get(cid);
    if (excludedChats.has(cid) || (grp && isTestGroup(grp.title, grp.code))) continue;
    const uid = Number(row.uid || 0);
    if (!uid) continue;
    const dayNum = Number(String(row.day || "").slice(8, 10));
    if (!dayNum) continue;
    const k = `${uid}:${dayNum}`;
    const prev = byUidDay.get(k);
    const v = Number(row.visits || 0);
    const s = String(row.start_hm || "");
    const f = String(row.finish_hm || "");
    if (!prev) {
      byUidDay.set(k, { v, s, f });
    } else {
      prev.v += v;
      if (s && (!prev.s || s < prev.s)) prev.s = s;
      if (f && (!prev.f || f > prev.f)) prev.f = f;
    }
  }

  // Index AL by uid and employee per day
  const alByUid = new Set();
  const alByEmp = new Set();
  for (const lv of leaveRes.results || []) {
    const ls = String(lv.start || "").slice(0, 10);
    const le = String(lv.end || "").slice(0, 10);
    const uid = Number(lv.uid || 0);
    const emp = String(lv.employee || "").trim().toLowerCase();
    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${monthStr}-${pad2(d)}`;
      if (iso >= ls && iso < le) {
        if (uid) alByUid.add(`${uid}:${d}`);
        if (emp) alByEmp.add(`${emp}:${d}`);
      }
    }
  }

  const rows = [];
  const totals = { less_20_visit: 0, over_20_visit: 0, total_visit: 0, late_visit_830: 0, early_finish: 0 };

  const nowHm = formatIctTimestamp().slice(11, 16);
  const sortedRoster = [...rosterList]
    .filter((r) => (!regFilter || r.region === regFilter) && (!dlrFilter || r.dealer === dlrFilter))
    .sort((a, b) => a.region.localeCompare(b.region) || a.dealer.localeCompare(b.dealer) || a.name.localeCompare(b.name));

  for (const r of sortedRoster) {
    const uid = Number(r.uid || 0);
    const empKey = String(r.employee || "").trim().toLowerCase();
    let less20 = 0, over20 = 0, totalV = 0, late830 = 0, earlyFinish = 0;
    const dayMap = {};
    for (let d = 1; d <= daysInMonth; d++) {
      const rec = uid ? byUidDay.get(`${uid}:${d}`) : null;
      if (rec && rec.v > 0) {
        totalV += rec.v;
        if (rec.v < 20) less20++;
        else over20++;
        if (rec.s && rec.s > "08:30") late830++;
        const dayIsoStr = `${monthStr}-${pad2(d)}`;
        const early = isEarlyFinish(rec.f, dayIsoStr, today, nowHm);
        if (early) earlyFinish++;
        dayMap[d] = { v: rec.v, s: rec.s, f: rec.f, early_finish: early };
      } else if ((uid && alByUid.has(`${uid}:${d}`)) || (empKey && alByEmp.has(`${empKey}:${d}`))) {
        dayMap[d] = { v: 0, s: "", f: "", al: true };
      }
    }
    totals.less_20_visit += less20;
    totals.over_20_visit += over20;
    totals.total_visit += totalV;
    totals.late_visit_830 += late830;
    totals.early_finish += earlyFinish;
    rows.push({
      region: r.region,
      dealer: r.dealer,
      employee_id: r.employee || "",
      name: r.name || "—",
      position: r.position || "SO",
      less_20_visit: less20,
      over_20_visit: over20,
      total_visit: totalV,
      late_visit_830: late830,
      early_finish: earlyFinish,
      days: dayMap,
    });
  }

  return jsonResp({
    month: monthStr,
    month_label: monthLabel,
    early_finish_cutoff: EARLY_FINISH_CUTOFF,
    days_in_month: daysInMonth,
    days,
    totals,
    rows,
  });
}

// --- 2C. PERFORMANCE COMPARISON ISSUE MONTHLY (Full-Year SQL GROUP BY) ---
function classifyComparisonReason(raw) {
  const t = String(raw || "").trim().toLowerCase();
  if (!t) return "Other";
  if (/meeting|ប្រជុំ|briefing|morning talk/i.test(t)) return "Meeting";
  if (/long\s*trip|travel|far|distance|ផ្លូវឆ្ងាយ|ដំណើរឆ្ងាយ|ឆ្ងាយ|drive|driving|on the way/i.test(t)) return "Long trip";
  if (/doc|document|report|paper|excel|invoice|ឯកសារ|របាយការណ៍/i.test(t)) return "Complete Document";
  if (/dealer|ដេប៉ូ|dep[oô]|distributor|warehouse|stock\s*out/i.test(t)) return "Attach with Dealer";
  if (/stock|count|inventory|រាប់ស្តុក|ស្តុក/i.test(t)) return "Count Stock";
  if (/customer|outlet|shop|discussion|អតិថិជន|ហាង|ចរចា/i.test(t)) return "Customer discussion";
  if (/team|asm|ss\b|supervisor|manager|ក្រុម|ជាមួយ/i.test(t)) return "Attach with team";
  if (/rain|ភ្លៀង/i.test(t)) return "Raining";
  if (/weather|storm|flood|អាកាសធាតុ|ព្យុះ|ទឹកជំនន់/i.test(t)) return "Weather";
  if (/no\s*service|signal|internet|network|offline|សេវា|អ៊ីនធឺណិត|គ្មានសេវា/i.test(t)) return "No service";
  if (/personal|sick|family|busy|ផ្ទាល់ខ្លួន|ឈឺ|គ្រួសារ|រវល់|ម៉ូតូ|ខូច/i.test(t)) return "Personal";
  return "Other";
}

async function handlePerformanceComparison(request, env) {
  const db = env.DB;
  const url = new URL(request.url);
  const today = formatIctDate();
  const year = Math.min(2099, Math.max(2020, Number(url.searchParams.get("year") || today.slice(0, 4)) || Number(today.slice(0, 4))));
  const startTs = `${year}-01-01 00:00:00`;
  const endTs = `${year + 1}-01-01 00:00:00`;

  const [ref, pinAggRes, missAggRes, reasonRes] = await Promise.all([
    loadRefMaps(db, null, null),
    db
      .prepare(
        `SELECT substr(at, 1, 7) AS ym, substr(at, 1, 10) AS day, chat, uid,
                COUNT(*) AS visits, MIN(substr(at, 12, 5)) AS start_hm, MAX(substr(at, 12, 5)) AS finish_hm
         FROM so_events_v1
         WHERE kind = 'pin' AND at >= ? AND at < ? AND chat != -1004303041907
           AND COALESCE(json_extract(data, '$.sales_channel'), 'gt') = 'gt'
         GROUP BY substr(at, 1, 10), chat, uid`
      )
      .bind(startTs, endTs)
      .all(),
    db
      .prepare(
        `SELECT substr(start, 1, 7) AS ym, chat, uid, COUNT(*) AS cnt
         FROM so_missing_v1
         WHERE start >= ? AND start < ? AND alert_mid IS NOT NULL AND chat != -1004303041907
         GROUP BY substr(start, 1, 7), chat, uid`
      )
      .bind(startTs, endTs)
      .all(),
    db
      .prepare(
        `SELECT substr(start, 1, 7) AS ym, reason
         FROM so_missing_v1
         WHERE start >= ? AND start < ? AND alert_mid IS NOT NULL AND reason IS NOT NULL AND trim(reason) != ''`
      )
      .bind(startTs, endTs)
      .all(),
  ]);

  const { excludedChats, groupById, rosterByUid, rosterList } = ref;
  const resolveRegDlr = (cid, uid) => {
    const r = rosterByUid.get(Number(uid));
    if (r?.region && r?.dealer) return [r.region, r.dealer];
    const g = groupById.get(Number(cid));
    const code = String(g?.code || "").toUpperCase();
    if (code.includes("-")) {
      const [rg, dl] = code.split("-", 2);
      return [rg || "—", dl || "—"];
    }
    return [r?.region || "—", r?.dealer || "—"];
  };

  // Merge pin rows by (day, uid) across chats in case an SO checked in across chats
  const byDayUid = new Map();
  const activeMonthsSet = new Set();
  for (const row of pinAggRes.results || []) {
    const cid = Number(row.chat);
    const grp = groupById.get(cid);
    if (excludedChats.has(cid) || (grp && isTestGroup(grp.title, grp.code))) continue;
    const uid = Number(row.uid || 0);
    if (!uid) continue;
    const mIdx = Number(String(row.ym || "").slice(5, 7));
    if (mIdx < 1 || mIdx > 12) continue;
    activeMonthsSet.add(mIdx);
    const [reg, dlr] = resolveRegDlr(cid, uid);
    if (!reg || reg === "—") continue;
    const k = `${row.day}|${uid}`;
    const prev = byDayUid.get(k);
    const v = Number(row.visits || 0);
    const s = String(row.start_hm || "");
    const f = String(row.finish_hm || "");
    if (!prev) {
      byDayUid.set(k, { m: mIdx, reg, dlr, v, s, f });
    } else {
      prev.v += v;
      if (s && (!prev.s || s < prev.s)) prev.s = s;
      if (f && (!prev.f || f > prev.f)) prev.f = f;
    }
  }

  const initArr = () => Array(12).fill(0);
  const metrics = ["late_830", "miss_30m", "finish_before_5pm", "less_20_visit"];
  const regData = {};
  const dlrData = {};
  for (const m of metrics) {
    regData[m] = {};
    dlrData[m] = {};
  }
  const ensureReg = (m, reg) => {
    if (!regData[m][reg]) regData[m][reg] = initArr();
    return regData[m][reg];
  };
  const ensureDlr = (m, reg, dlr) => {
    const k = `${reg}|${dlr}`;
    if (!dlrData[m][k]) dlrData[m][k] = { region: reg, dealer: dlr, months: initArr() };
    return dlrData[m][k].months;
  };

  // Seed all canonical regions & roster dealers so zero-count regions still appear cleanly
  for (const r of rosterList) {
    for (const m of metrics) {
      if (r.region) ensureReg(m, r.region);
      if (r.region && r.dealer) ensureDlr(m, r.region, r.dealer);
    }
  }

  const nowIctHmComp = formatIctTimestamp().slice(11, 16);
  for (const [kDayUid, rec] of byDayUid.entries()) {
    const dayStr = kDayUid.slice(0, 10);
    const idx = rec.m - 1;
    if (rec.s && rec.s > "08:30") {
      ensureReg("late_830", rec.reg)[idx] += 1;
      ensureDlr("late_830", rec.reg, rec.dlr)[idx] += 1;
    }
    if (isEarlyFinish(rec.f, dayStr, today, nowIctHmComp)) {
      ensureReg("finish_before_5pm", rec.reg)[idx] += 1;
      ensureDlr("finish_before_5pm", rec.reg, rec.dlr)[idx] += 1;
    }
    if (rec.v > 0 && rec.v < 20) {
      ensureReg("less_20_visit", rec.reg)[idx] += 1;
      ensureDlr("less_20_visit", rec.reg, rec.dlr)[idx] += 1;
    }
  }

  for (const row of missAggRes.results || []) {
    const cid = Number(row.chat);
    const grp = groupById.get(cid);
    if (excludedChats.has(cid) || (grp && isTestGroup(grp.title, grp.code))) continue;
    const mIdx = Number(String(row.ym || "").slice(5, 7));
    if (mIdx < 1 || mIdx > 12) continue;
    activeMonthsSet.add(mIdx);
    const [reg, dlr] = resolveRegDlr(cid, row.uid);
    if (!reg || reg === "—") continue;
    const c = Number(row.cnt || 0);
    ensureReg("miss_30m", reg)[mIdx - 1] += c;
    ensureDlr("miss_30m", reg, dlr)[mIdx - 1] += c;
  }

  const reasonCounts = {};
  for (const row of reasonRes.results || []) {
    const mIdx = Number(String(row.ym || "").slice(5, 7));
    if (mIdx < 1 || mIdx > 12) continue;
    const cat = classifyComparisonReason(row.reason);
    if (!reasonCounts[cat]) reasonCounts[cat] = initArr();
    reasonCounts[cat][mIdx - 1] += 1;
  }

  const activeMonths = [...activeMonthsSet].sort((a, b) => a - b);
  const latestMonth = activeMonths.length ? activeMonths[activeMonths.length - 1] : Number(today.slice(5, 7));
  const prevMonth = activeMonths.length >= 2 ? activeMonths[activeMonths.length - 2] : latestMonth > 1 ? latestMonth - 1 : null;

  const calcMom = (arr) => {
    if (!prevMonth || !latestMonth) return null;
    const cur = arr[latestMonth - 1] || 0;
    const prv = arr[prevMonth - 1] || 0;
    if (prv === 0) return cur > 0 ? 100 : 0;
    return Math.round(((cur - prv) / prv) * 100);
  };

  const buildRegionTable = (m) => {
    const totals = initArr();
    const rows = Object.entries(regData[m])
      .map(([region, months]) => {
        months.forEach((v, i) => { totals[i] += v; });
        return {
          region,
          months,
          total: months.reduce((a, b) => a + b, 0),
          mom_pct: calcMom(months),
        };
      })
      .sort((a, b) => (b.mom_pct ?? -9999) - (a.mom_pct ?? -9999) || b.total - a.total || a.region.localeCompare(b.region));
    return { rows, totals, grand_total: totals.reduce((a, b) => a + b, 0), total_mom_pct: calcMom(totals) };
  };

  const buildDealerByRegion = (m) => {
    const grouped = {};
    for (const item of Object.values(dlrData[m])) {
      const total = item.months.reduce((a, b) => a + b, 0);
      if (!grouped[item.region]) grouped[item.region] = [];
      grouped[item.region].push({ dealer: item.dealer, months: item.months, total });
    }
    const out = {};
    for (const reg of Object.keys(grouped).sort()) {
      const list = grouped[reg].sort((a, b) => b.total - a.total || a.dealer.localeCompare(b.dealer));
      const totals = initArr();
      list.forEach((x) => x.months.forEach((v, i) => { totals[i] += v; }));
      out[reg] = { rows: list, totals, grand_total: totals.reduce((a, b) => a + b, 0) };
    }
    return out;
  };

  const regionSummary = {};
  const allRegs = [...new Set(rosterList.map((r) => r.region).filter(Boolean))].sort();
  for (const reg of allRegs) {
    regionSummary[reg] = [
      { key: "less_20_visit", label: "Less than 20 visit", months: regData.less_20_visit[reg] || initArr() },
      { key: "late_830", label: "Late report after 8:30 am", months: regData.late_830[reg] || initArr() },
      { key: "finish_before_5pm", label: "Finish Before 5:00 PM", months: regData.finish_before_5pm[reg] || initArr() },
      { key: "miss_30m", label: "Miss Report in 30 min", months: regData.miss_30m[reg] || initArr() },
    ].map((x) => ({ ...x, total: x.months.reduce((a, b) => a + b, 0) }));
  }

  const reasonTotals = initArr();
  const reasons = Object.entries(reasonCounts)
    .map(([issue, months]) => {
      months.forEach((v, i) => { reasonTotals[i] += v; });
      return { issue, months, total: months.reduce((a, b) => a + b, 0) };
    })
    .sort((a, b) => b.total - a.total);

  return jsonResp({
    year,
    active_months: activeMonths,
    early_finish_cutoff: EARLY_FINISH_CUTOFF,
    latest_month: latestMonth,
    prev_month: prevMonth,
    by_region: {
      late_830: buildRegionTable("late_830"),
      miss_30m: buildRegionTable("miss_30m"),
      finish_before_5pm: buildRegionTable("finish_before_5pm"),
      less_20_visit: buildRegionTable("less_20_visit"),
    },
    by_dealer: {
      late_830: buildDealerByRegion("late_830"),
      miss_30m: buildDealerByRegion("miss_30m"),
      finish_before_5pm: buildDealerByRegion("finish_before_5pm"),
      less_20_visit: buildDealerByRegion("less_20_visit"),
    },
    region_summary: regionSummary,
    reasons: { rows: reasons, totals: reasonTotals, grand_total: reasonTotals.reduce((a, b) => a + b, 0) },
  });
}

// --- 2D. PERFORMANCE PLAN COVERAGE & DAILY VISIT (Full-Month SQL GROUP BY) ---
async function handlePerformancePlanCoverage(request, env) {
  const pad2 = (n) => String(n).padStart(2, "0");
  const normCode = (v) => {
    const s = String(v || "").replace(/\.0$/, "").trim();
    return s && /^\d+$/.test(s) ? s.padStart(6, "0") : s.toLowerCase();
  };
  const normGeo = (v) => String(v || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");

  const db = env.DB;
  const url = new URL(request.url);
  const today = formatIctDate();
  const rawMonth = String(url.searchParams.get("month") || today.slice(0, 7)).trim();
  const mMatch = rawMonth.match(/^(\d{4})-(\d{2})$/);
  const year = mMatch ? Number(mMatch[1]) : Number(today.slice(0, 4));
  const monthNum = mMatch ? Math.min(12, Math.max(1, Number(mMatch[2]))) : Number(today.slice(5, 7));
  const monthStr = `${year}-${pad2(monthNum)}`;
  const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const startIso = `${monthStr}-01`;
  const nextYear = monthNum === 12 ? year + 1 : year;
  const nextMonth = monthNum === 12 ? 1 : monthNum + 1;
  const endExclIso = `${nextYear}-${pad2(nextMonth)}-01`;
  const startTs = `${startIso} 00:00:00`;
  const endTs = `${endExclIso} 00:00:00`;

  const regFilter = String(url.searchParams.get("region") || "").trim().toUpperCase() || null;
  const dlrFilter = String(url.searchParams.get("dealer") || "").trim().toUpperCase() || null;

  const [ref, aggRes, dayPlanStates] = await Promise.all([
    loadRefMaps(db, regFilter, dlrFilter),
    db
      .prepare(
        `SELECT substr(at, 1, 10) AS day, chat, uid, COUNT(*) AS visits,
                SUM(CASE WHEN json_extract(data, '$.plan_check') = 'Incorrect' THEN 1 ELSE 0 END) AS wrong_cnt,
                GROUP_CONCAT(DISTINCT NULLIF(trim(COALESCE(json_extract(data, '$.geo.commune_code'), '')), '')) AS comm_codes,
                GROUP_CONCAT(DISTINCT NULLIF(trim(COALESCE(json_extract(data, '$.geo.commune'), '')), '')) AS comm_names,
                MAX(NULLIF(trim(COALESCE(json_extract(data, '$.wrong_plan_reason'), '')), '')) AS remark
         FROM so_events_v1
         WHERE kind = 'pin' AND at >= ? AND at < ? AND chat != -1004303041907
           AND COALESCE(json_extract(data, '$.sales_channel'), 'gt') = 'gt'
         GROUP BY substr(at, 1, 10), chat, uid`
      )
      .bind(startTs, endTs)
      .all(),
    getStatesByPrefix(db, `cf_plan_by_day:${monthStr}-`).catch(() => ({})),
  ]);

  const { excludedChats, groupById, rosterList } = ref;
  const dowNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthLabel = `${monthNames[monthNum - 1]}-${String(year).slice(2)}`;
  const days = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dt = new Date(Date.UTC(year, monthNum - 1, d));
    days.push({ day: d, date: `${monthStr}-${pad2(d)}`, dow: dowNames[dt.getUTCDay()], is_sun: dt.getUTCDay() === 0 });
  }

  // Index planned communes per employee for this month (both month-wide and per day)
  const planMonthByEmp = new Map(); // emp -> Map(normKey -> { code, name })
  const planDayByEmp = new Map();   // emp:dayNum -> Set(normCode/normName)
  for (const [k, arr] of Object.entries(dayPlanStates || {})) {
    const dayIso = k.slice("cf_plan_by_day:".length);
    const dayNum = Number(dayIso.slice(8, 10));
    if (!dayNum || !Array.isArray(arr)) continue;
    for (const row of arr) {
      const emp = String(row.employee || "").trim();
      if (!emp) continue;
      const cCode = normCode(row.commune_code);
      const cName = normGeo(row.commune);
      const uniqKey = cCode || cName;
      if (!uniqKey) continue;
      if (!planMonthByEmp.has(emp)) planMonthByEmp.set(emp, new Map());
      planMonthByEmp.get(emp).set(uniqKey, { code: cCode, name: cName });
      const dk = `${emp}:${dayNum}`;
      if (!planDayByEmp.has(dk)) planDayByEmp.set(dk, new Set());
      if (cCode) planDayByEmp.get(dk).add(cCode);
      if (cName) planDayByEmp.get(dk).add(cName);
    }
  }

  // Aggregate SQL rows by uid
  const visitsByUidDay = new Map(); // uid:day -> { visits, wrong_cnt, codes: Set, names: Set, remark }
  const visitedCodesByUid = new Map();
  const visitedNamesByUid = new Map();
  const remarksByUid = new Map();

  for (const row of aggRes.results || []) {
    const cid = Number(row.chat);
    const grp = groupById.get(cid);
    if (excludedChats.has(cid) || (grp && isTestGroup(grp.title, grp.code))) continue;
    const uid = Number(row.uid || 0);
    const dayNum = Number(String(row.day || "").slice(8, 10));
    if (!uid || !dayNum) continue;
    const k = `${uid}:${dayNum}`;
    let rec = visitsByUidDay.get(k);
    if (!rec) {
      rec = { visits: 0, wrong_cnt: 0, codes: new Set(), names: new Set() };
      visitsByUidDay.set(k, rec);
    }
    rec.visits += Number(row.visits || 0);
    rec.wrong_cnt += Number(row.wrong_cnt || 0);
    if (!visitedCodesByUid.has(uid)) visitedCodesByUid.set(uid, new Set());
    if (!visitedNamesByUid.has(uid)) visitedNamesByUid.set(uid, new Set());
    for (const c of String(row.comm_codes || "").split(",")) {
      const nc = normCode(c);
      if (nc) { rec.codes.add(nc); visitedCodesByUid.get(uid).add(nc); }
    }
    for (const n of String(row.comm_names || "").split(",")) {
      const nn = normGeo(n);
      if (nn) { rec.names.add(nn); visitedNamesByUid.get(uid).add(nn); }
    }
    const rem = String(row.remark || "").trim();
    if (rem) remarksByUid.set(uid, rem);
  }

  const sortedRoster = [...rosterList].sort(
    (a, b) => a.region.localeCompare(b.region) || a.dealer.localeCompare(b.dealer) || a.name.localeCompare(b.name)
  );

  const rows = [];
  for (const r of sortedRoster) {
    const uid = Number(r.uid || 0);
    const emp = String(r.employee || "").trim();
    const pMap = planMonthByEmp.get(emp) || new Map();
    const planCover = pMap.size;
    const vCodes = visitedCodesByUid.get(uid) || new Set();
    const vNames = visitedNamesByUid.get(uid) || new Set();

    let actualCover = 0;
    if (planCover > 0) {
      for (const p of pMap.values()) {
        if ((p.code && vCodes.has(p.code)) || (p.name && vNames.has(p.name))) actualCover++;
      }
    } else {
      actualCover = Math.max(vCodes.size, vNames.size);
    }
    const pct = planCover > 0 ? Math.round((actualCover / planCover) * 100) : 0;
    const missedPlan = planCover > 0 ? Math.max(0, planCover - actualCover) : 0;

    let wrongPlanDays = 0;
    let totalVisits = 0;
    const dayVisits = {};
    for (let d = 1; d <= daysInMonth; d++) {
      const rec = uid ? visitsByUidDay.get(`${uid}:${d}`) : null;
      if (rec && rec.visits > 0) {
        dayVisits[d] = rec.visits;
        totalVisits += rec.visits;
        const pSet = planDayByEmp.get(`${emp}:${d}`);
        if (rec.wrong_cnt > 0) {
          wrongPlanDays++;
        } else if (pSet && pSet.size > 0 && (rec.codes.size > 0 || rec.names.size > 0)) {
          const hit = [...rec.codes].some((c) => pSet.has(c)) || [...rec.names].some((n) => pSet.has(n));
          if (!hit) wrongPlanDays++;
        }
      }
    }

    rows.push({
      region: r.region,
      dealer: r.dealer,
      employee_id: emp,
      name: r.name || "—",
      position: r.position || "SO",
      plan_commune_cover: planCover,
      actual_commune_cover: actualCover,
      percentage: pct,
      missed_plan: missedPlan,
      wrong_plan: wrongPlanDays,
      remark: remarksByUid.get(uid) || "",
      total_visits: totalVisits,
      days: dayVisits,
    });
  }

  return jsonResp({
    month: monthStr,
    month_label: monthLabel,
    days_in_month: daysInMonth,
    days,
    rows,
  });
}

// --- 3. ANNUAL LEAVE (AL) ---
async function handleGetAl(request, env) {
  const db = env.DB;
  const url = new URL(request.url);
  const today = formatIctDate();
  const winStart = url.searchParams.get("start") || url.searchParams.get("day") || today;
  const winEnd = url.searchParams.get("end") || winStart;
  const regFilter = url.searchParams.get("region")?.trim().toUpperCase() || null;
  const dlrFilter = url.searchParams.get("dealer")?.trim().toUpperCase() || null;

  const startTs = `${winStart} 00:00:00`;
  const endTs = `${addDaysIso(winEnd, 1)} 00:00:00`;

  const [ref, pinsRes, leavesRes] = await Promise.all([
    loadRefMaps(db, regFilter, dlrFilter),
    db.prepare("SELECT chat, uid, at, data FROM so_events_v1 WHERE kind = 'pin' AND at >= ? AND at < ?").bind(startTs, endTs).all(),
    db.prepare("SELECT * FROM so_leave_v1 WHERE end > ? ORDER BY start ASC").bind(startTs).all(),
  ]);

  const { groupById, groupByCode, excludedChats, ctrlByCode, allControllers, rosterList } = ref;
  const checkedUids = new Set();
  const latestChatByUid = new Map();
  for (const ev of pinsRes.results || []) {
    if (excludedChats.has(Number(ev.chat))) continue;
    const d = parseJson(ev.data, {});
    if (!isCambodiaCoord(d.lat, d.lon)) continue;
    const u = String(ev.uid);
    checkedUids.add(u);
    latestChatByUid.set(u, Number(ev.chat));
  }

  const leavesByEmp = new Map();
  const leavesByUid = new Map();
  for (const lv of leavesRes.results || []) {
    if (lv.employee) {
      const e = String(lv.employee).trim();
      if (!leavesByEmp.has(e)) leavesByEmp.set(e, []);
      leavesByEmp.get(e).push(lv);
    }
    if (lv.uid) {
      const u = String(lv.uid);
      if (!leavesByUid.has(u)) leavesByUid.set(u, []);
      leavesByUid.get(u).push(lv);
    }
  }

  const autoAlNow = isAutoAlActive(winEnd, nowIctDate()) && weekdayPy(winEnd) < 5;
  const groupsSeen = new Set();
  const items = rosterList.map((r) => {
    const emp = String(r.employee || "").trim();
    const uidS = r.uid ? String(r.uid) : "";
    const cid = latestChatByUid.get(uidS);
    const grp = (cid ? groupById.get(cid) : null) || groupByCode.get(`${r.region}-${r.dealer}`);
    const tgGroup = grp?.code || grp?.title || `${r.region}-SO-${r.dealer}`;
    groupsSeen.add(tgGroup);

    const pMap = new Map();
    for (const lv of leavesByEmp.get(emp) || []) pMap.set(lv.id, lv);
    for (const lv of leavesByUid.get(uidS) || []) pMap.set(lv.id, lv);
    const allLv = [...pMap.values()].sort((a, b) => String(a.start).localeCompare(String(b.start)));
    const activeLv = allLv.filter((l) => l.start < endTs && l.end > startTs);
    const futureLv = allLv.filter((l) => l.start >= endTs);
    const hasCheckin = uidS ? checkedUids.has(uidS) : false;

    let leaveStatus = "",
      typeLabel = "—",
      leaveFrom = "",
      leaveTo = "",
      sources = "",
      statusKind = "no_leave",
      statusLabel = "No leave";

    if (activeLv.length) {
      const minS = activeLv[0].start;
      const maxE = activeLv[activeLv.length - 1].end;
      leaveFrom = String(minS).slice(0, 10);
      const ed = parseIctTimestamp(maxE);
      leaveTo = ed ? formatIctDate(new Date(ed.getTime() - 1000)) : leaveFrom;
      if (leaveTo < leaveFrom) leaveTo = leaveFrom;
      const hrS = Number(String(minS).slice(11, 13) || 0);
      const hrE = Number(String(maxE).slice(11, 13) || 0);
      if (leaveTo > leaveFrom || (hrS === 0 && hrE === 0)) {
        leaveStatus = "AL Full Day";
        typeLabel = leaveTo > leaveFrom ? "Date range" : "Full day";
      } else if (hrS < 12 && hrE <= 13) {
        leaveStatus = "AL Morning";
        typeLabel = "Morning";
      } else {
        leaveStatus = "AL Afternoon";
        typeLabel = "Afternoon";
      }
      sources = [...new Set(activeLv.map((l) => l.source || "Recorded AL"))].join(", ");
      statusKind = "on_leave";
      statusLabel = "On leave";
    } else if (autoAlNow && !hasCheckin) {
      leaveStatus = "AL Full Day";
      typeLabel = "Auto AL (16:00)";
      leaveFrom = winStart;
      leaveTo = winEnd;
      sources = "Auto AL (16:00 ICT)";
      statusKind = "on_leave";
      statusLabel = "On leave";
    } else if (futureLv.length) {
      leaveStatus = "AL Full Day";
      typeLabel = "Full day";
      leaveFrom = String(futureLv[0].start).slice(0, 10);
      const ed = parseIctTimestamp(futureLv[0].end);
      leaveTo = ed ? formatIctDate(new Date(ed.getTime() - 1000)) : leaveFrom;
      sources = futureLv[0].source || "Recorded AL";
      statusKind = "scheduled";
      statusLabel = "Scheduled";
    }

    const conflict = statusKind === "on_leave" && leaveStatus === "AL Full Day" && hasCheckin;
    const attendance =
      statusKind === "on_leave"
        ? conflict || !hasCheckin
          ? leaveStatus
          : `Present + ${leaveStatus}`
        : hasCheckin
        ? "Present"
        : winStart > today
        ? "Scheduled"
        : "Not Reported";

    return {
      region: r.region,
      dealer: r.dealer,
      employee_id: emp,
      telegram_id: r.uid ? Number(r.uid) : null,
      real_name: r.name || "",
      position: r.position,
      has_checkin: hasCheckin,
      leave_status: statusKind === "on_leave" ? leaveStatus : "",
      leave_type_label: typeLabel,
      leave_from: leaveFrom,
      leave_to: leaveTo,
      status_kind: statusKind,
      status_label: statusLabel,
      full_day_conflict: conflict,
      attendance,
      source: statusKind !== "no_leave" ? sources : hasCheckin ? "Check-in activity" : winStart > today ? "Future date — not due" : "No check-in found",
      telegram_group: tgGroup,
      controller: resolveCtrlLabel(r.region, r.dealer, ctrlByCode),
    };
  });

  return jsonResp({
    date: winStart,
    start: winStart,
    end: winEnd,
    definition: "AL comes from saved Telegram/Morning Talk leave, dashboard overrides, or automatic 16:00 PM ICT non-active AL.",
    items,
    al_count: items.filter((x) => x.status_kind === "on_leave").length,
    scheduled_count: items.filter((x) => x.status_kind === "scheduled").length,
    roster_total: items.length,
    controllers: [...allControllers].sort(),
    groups: [...groupsSeen].sort(),
  });
}

// --- 4. MISS REPORT & WRITTEN REASON ---
async function handleMissReport(request, env) {
  const db = env.DB;
  const url = new URL(request.url);
  const today = formatIctDate();
  const start = url.searchParams.get("start") || url.searchParams.get("day") || today;
  const end = url.searchParams.get("end") || start;
  const regFilter = url.searchParams.get("region")?.trim().toUpperCase() || null;
  const dlrFilter = url.searchParams.get("dealer")?.trim().toUpperCase() || null;
  const ctrlFilter = url.searchParams.get("controller")?.trim().toLowerCase() || null;
  const searchQ = (url.searchParams.get("q") || "").trim().toLowerCase();

  const startTs = `${start} 00:00:00`;
  const endTs = `${addDaysIso(end, 1)} 00:00:00`;

  const [ref, pinsRes, missRes, leavesRes, reviewStates, overrideStates] = await Promise.all([
    loadRefMaps(db, regFilter, dlrFilter),
    db.prepare("SELECT chat, uid, at, data FROM so_events_v1 WHERE kind = 'pin' AND at >= ? AND at < ?").bind(startTs, endTs).all(),
    db.prepare("SELECT chat, uid, start, end, reason, person FROM so_missing_v1 WHERE start >= ? AND start < ? AND alert_mid IS NOT NULL").bind(startTs, endTs).all(),
    db.prepare("SELECT uid, start, end FROM so_leave_v1 WHERE start < ? AND end > ?").bind(endTs, startTs).all(),
    getStatesByPrefix(db, "reason_review:"),
    getStatesByPrefix(db, "miss_reason_override:"),
  ]);

  const { groupById, groupByCode, excludedChats, ctrlByCode, allControllers, rosterList, rosterByEmp, rosterByUid } = ref;
  const pkeyOf = (emp, uid) => {
    const e = String(emp || "").trim();
    if (e && rosterByEmp.has(e)) return `emp:${e}`;
    const u = uid ? String(uid) : "";
    if (u && rosterByUid.has(u)) return `emp:${rosterByUid.get(u).employee}`;
    return u ? `uid:${u}` : e ? `emp:${e}` : "";
  };

  const visitsByPerson = {};
  const pinTimesByPerson = new Map();
  const latestChat = new Map();
  for (const ev of pinsRes.results || []) {
    if (excludedChats.has(Number(ev.chat))) continue;
    const d = parseJson(ev.data, {});
    if (!isCambodiaCoord(d.lat, d.lon)) continue;
    const pkey = pkeyOf(d.person?.employee, ev.uid);
    if (!pkey) continue;
    visitsByPerson[pkey] = (visitsByPerson[pkey] || 0) + 1;
    const day = ev.at.slice(0, 10);
    const time = ev.at.slice(11, 16);
    if (!pinTimesByPerson.has(pkey)) pinTimesByPerson.set(pkey, new Map());
    const days = pinTimesByPerson.get(pkey);
    const times = days.get(day) || { first: time, last: time };
    if (time < times.first) times.first = time;
    if (time > times.last) times.last = time;
    days.set(day, times);
    latestChat.set(pkey, Number(ev.chat));
  }

  const leavesByUid = new Map();
  for (const lv of leavesRes.results || []) {
    const u = String(lv.uid);
    if (!leavesByUid.has(u)) leavesByUid.set(u, []);
    leavesByUid.get(u).push([lv.start, lv.end]);
  }

  const missesByPerson = {};
  const missReasons = {};
  for (const m of missRes.results || []) {
    if (excludedChats.has(Number(m.chat))) continue;
    const u = String(m.uid);
    if ((leavesByUid.get(u) || []).some(([ls, le]) => ls < m.end && le > m.start)) continue;
    const pjson = parseJson(m.person, {});
    const pkey = pkeyOf(pjson.employee, m.uid);
    if (!pkey) continue;
    missesByPerson[pkey] = (missesByPerson[pkey] || 0) + 1;
    if (m.reason && String(m.reason).trim()) {
      if (!missReasons[pkey]) missReasons[pkey] = [];
      missReasons[pkey].push(String(m.reason).trim());
    }
    if (!latestChat.has(pkey)) latestChat.set(pkey, Number(m.chat));
  }

  const reviewMsgs = {};
  const reviewTypes = {};
  for (const data of Object.values(reviewStates)) {
    if (!data || data.cleared_by_admin === true || data.is_reason === false) continue;
    const dStr = String(data.date || "");
    if (dStr < start || dStr > end) continue;
    const pkey = pkeyOf(data.employee_id, data.telegram_id);
    if (!pkey) continue;
    const msg = String(data.message || data.summary_km || data.summary_en || data.summary || "").trim();
    if (msg) {
      if (!reviewMsgs[pkey]) reviewMsgs[pkey] = [];
      reviewMsgs[pkey].push(msg);
      if (!reviewTypes[pkey]) reviewTypes[pkey] = new Set();
      const isVoice = data.input_type === "voice" || msg.startsWith("🎙️") || msg.startsWith("🎙");
      reviewTypes[pkey].add(isVoice ? "Voice" : "Write");
    }
  }

  const ovEntries = Object.entries(overrideStates);
  const items = [];
  let totMiss = 0,
    totWritten = 0,
    totNotWritten = 0;
  const nowHm = formatIctTimestamp().slice(11, 16);

  for (const r of rosterList) {
    const pkey = `emp:${r.employee}`;
    const uidS = r.uid ? String(r.uid) : "";
    const cid = latestChat.get(pkey);
    const grp = (cid ? groupById.get(cid) : null) || groupByCode.get(`${r.region}-${r.dealer}`);
    const ctrl = resolveCtrlLabel(r.region, r.dealer, ctrlByCode);
    if (ctrlFilter && !ctrl.toLowerCase().includes(ctrlFilter)) continue;

    const totalVisit = visitsByPerson[pkey] || 0;
    const totalMiss = missesByPerson[pkey] || 0;
    let lateVisit = 0, earlyFinish = 0;
    for (const [day, { first, last }] of pinTimesByPerson.get(pkey) || []) {
      if (first > "08:30") lateVisit++;
      if (isEarlyFinish(last, day, today, nowHm)) earlyFinish++;
    }

    // Match override
    let ov = null;
    for (const [k, d] of ovEntries) {
      if (!d || d.end < start || d.start > end) continue;
      if (d.employee_id === r.employee || (uidS && String(d.telegram_id) === uidS) || k.endsWith(`:${r.employee}`)) {
        if (!ov || String(d.updated_at || "") > String(ov.updated_at || "")) ov = d;
      }
    }

    let writtenLines = [];
    let hasOverride = false;
    if (ov) {
      if (!ov.cleared) {
        writtenLines = dedupeLines([ov.reason || ""]);
        hasOverride = writtenLines.length > 0;
      }
    } else {
      writtenLines = dedupeLines([...(reviewMsgs[pkey] || []), ...(missReasons[pkey] || [])]);
    }

    const hasWritten = writtenLines.length > 0;
    const writtenCount = hasWritten ? (hasOverride && totalMiss > 0 ? totalMiss : Math.min(totalMiss || writtenLines.length, Math.max(writtenLines.length, 1))) : 0;
    const notWrittenCount = Math.max(0, totalMiss - writtenCount);
    const writtenReason = hasWritten ? writtenLines.join("\n") : totalMiss > 0 ? "Awaiting reason" : "—";
    let reasonType = "";
    if (hasWritten) {
      const types = new Set(hasOverride ? [] : [...(reviewTypes[pkey] || [])]);
      for (const line of writtenLines) {
        const s = String(line || "").trim();
        if (!s) continue;
        types.add(s.startsWith("🎙️") || s.startsWith("🎙") ? "Voice" : "Write");
      }
      if (types.has("Voice") && types.has("Write")) reasonType = "Write & Voice";
      else if (types.has("Voice")) reasonType = "Voice";
      else reasonType = "Write";
    }

    const item = {
      employee_id: r.employee,
      telegram_id: r.uid ? Number(r.uid) : null,
      name: r.name || "—",
      position: r.position,
      region: r.region,
      dealer: r.dealer,
      group: grp?.title || grp?.code || `${r.region}-${r.dealer}`,
      controller: ctrl,
      total_visit: totalVisit,
      total_miss: totalMiss,
      late_visit_830: lateVisit,
      early_finish: earlyFinish,
      miss_report_status: hasWritten ? "Written" : totalMiss > 0 ? "Awaiting reason" : "No miss",
      has_written_reason: hasWritten,
      reason_type: reasonType,
      written_reasons: writtenLines,
      written_reason: writtenReason,
      written_count: writtenCount,
      not_written_count: notWrittenCount,
      summary_reason: writtenReason,
      has_override: hasOverride,
    };

    if (searchQ) {
      const hay = `${item.name} ${item.employee_id} ${item.region} ${item.dealer} ${item.group} ${item.controller} ${item.reason_type} ${item.written_reason}`.toLowerCase();
      if (!hay.includes(searchQ)) continue;
    }

    totMiss += totalMiss;
    totWritten += writtenCount;
    totNotWritten += notWrittenCount;
    items.push(item);
  }

  items.sort((a, b) => b.total_miss - a.total_miss || a.name.localeCompare(b.name));

  const totalVisitAll = items.reduce((n, x) => n + Number(x.total_visit || 0), 0);
  const soWithMiss = items.filter((x) => x.total_miss > 0).length;
  const soWritten = items.filter((x) => x.has_written_reason).length;
  const soNotWritten = items.filter((x) => x.not_written_count > 0).length;

  return jsonResp({
    start,
    end,
    date: start,
    summary: {
      total_so: items.length,
      so_miss_report: soWithMiss,
      total_visit: totalVisitAll,
      total_miss: totMiss,
      late_visit_830: items.reduce((sum, item) => sum + item.late_visit_830, 0),
      early_finish: items.reduce((sum, item) => sum + item.early_finish, 0),
      written_reasons: totWritten,
      not_written_reasons: totNotWritten,
      written_so_count: soWritten,
      not_written_so_count: soNotWritten,
    },
    totals: {
      total_so: items.length,
      total_miss: totMiss,
      written: totWritten,
      not_written: totNotWritten,
      so_with_miss: soWithMiss,
      so_written: soWritten,
    },
    controllers: [...allControllers].sort(),
    items,
  });
}

// --- 5. FIRST CHECK ALERTS (> 09:00 AM ICT) ---
async function handleFirstCheckAlerts(env) {
  const db = env.DB;
  const nowD = nowIctDate();
  const today = formatIctDate(nowD);
  const nowTs = formatIctTimestamp(nowD);
  const lateCutoff = `${today} 09:01:00`;
  const deadlineMs = parseIctTimestamp(`${today} 09:00:00`).getTime();
  if (nowTs < lateCutoff) {
    return jsonResp({ date: today, deadline: "09:00 AM", deadline_passed: false, count: 0, items: [] });
  }
  const kvKey = `fca:${today}`;
  if (env.SO_CACHE) {
    try {
      const hit = await env.SO_CACHE.get(kvKey);
      if (hit) {
        return new Response(hit, {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Cache": "HIT-KV" },
        });
      }
    } catch {
      // non-fatal
    }
  }
  const [rosterRes, pinsRes, leavesRes, groupsRes] = await Promise.all([
    db.prepare("SELECT employee, uid, name, region, dealer, position FROM so_roster_v1 WHERE active = 1").all(),
    db.prepare("SELECT chat, uid, at, data FROM so_events_v1 WHERE kind = 'pin' AND at >= ? AND at <= ? ORDER BY at ASC, mid ASC").bind(`${today} 00:00:00`, nowTs).all(),
    db.prepare("SELECT uid FROM so_leave_v1 WHERE start <= ? AND end > ?").bind(`${today} 09:00:00`, `${today} 09:00:00`).all(),
    db.prepare("SELECT id, code, title FROM so_groups_v1").all(),
  ]);
  const groupById = new Map((groupsRes.results || []).map((g) => [Number(g.id), g]));
  const onLeave = new Set((leavesRes.results || []).map((l) => Number(l.uid)));
  const firstByUid = new Map();
  for (const ev of pinsRes.results || []) {
    const uid = Number(ev.uid);
    if (firstByUid.has(uid) || EXCLUDED_CHAT_IDS.has(Number(ev.chat))) continue;
    const d = parseJson(ev.data, {});
    if (!isCambodiaCoord(d.lat, d.lon)) continue;
    firstByUid.set(uid, ev);
  }
  const items = [];
  for (const r of rosterRes.results || []) {
    const pos = normalizePosition(r.position);
    if ((pos !== "SO" && pos !== "SS") || !r.uid) continue;
    const uid = Number(r.uid);
    if (onLeave.has(uid)) continue;
    const first = firstByUid.get(uid);
    if (!first || first.at < lateCutoff) continue;
    const grp = groupById.get(Number(first.chat));
    const minsLate = Math.max(1, Math.floor((parseIctTimestamp(first.at).getTime() - deadlineMs) / 60000));
    items.push({
      employee_id: r.employee,
      telegram_id: uid,
      real_name: r.name,
      region: r.region,
      dealer: r.dealer,
      position: pos,
      telegram_group: grp?.code || grp?.title || `${r.region}-${r.dealer}`,
      first_check_time: formatTime12h(first.at),
      minutes_late: minsLate,
      alert_type: "late",
    });
  }
  items.sort((a, b) => b.minutes_late - a.minutes_late);
  const payload = JSON.stringify({ date: today, deadline: "09:00 AM", deadline_passed: true, count: items.length, items });
  if (env.SO_CACHE) {
    const hr = nowD.getUTCHours();
    const ttl = hr >= 10 ? 900 : 300;
    try {
      await env.SO_CACHE.put(kvKey, payload, { expirationTtl: ttl });
    } catch {
      // non-fatal
    }
  }
  return new Response(payload, {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Cache": "MISS" },
  });
}

// --- 6. PLANS & ACTUAL PLAN ---
async function loadPlanWorkbook(db, keys) {
  const [latest, targets, gridMeta, states] = await Promise.all([
    getState(db, keys.latest, {}),
    getState(db, keys.targets, {}),
    getState(db, keys.gridMeta, {}),
    getStatesByPrefix(db, keys.grid),
  ]);
  const chunks = Array.from({ length: Number(gridMeta.chunks || 0) }, (_, i) => states[keys.grid + i]?.rows || []);
  return { latest, targets, chunks };
}

async function handleGetPlans(env, channel) {
  const keys = planKeys(channel);
  const { latest, targets, chunks } = await loadPlanWorkbook(env.DB, keys);
  if (!latest.revision && !latest.filename && channel === GT && env.SO_CACHE) {
    const [meta, grid] = await Promise.all([
      env.SO_CACHE.get("plan_kv:latest").then(raw => parseJson(raw, {})).catch(() => ({})),
      env.SO_CACHE.get("plan_kv:grid").then(raw => parseJson(raw, {})).catch(() => ({})),
    ]);
    if (meta.latest) return jsonResp({ channel, latest: meta.latest, items: grid.items || [], dates: meta.dates || [], columns: meta.columns || [], storage: "kv" });
  }
  return jsonResp({ channel, latest, items: chunks.flat(), dates: targets.dates || [], columns: targets.columns || [], storage: "d1" });
}

async function invalidatePlanViews(env, channel, dates) {
  clearTelegramPlanCache(channel, dates);
  PERF_CACHE.clear();
  await clearSnapshotCache(env, channel, dates);
  if (channel === GT && env.SO_CACHE) {
    await Promise.all(["plan_kv:cleared", "plan_kv:latest", "plan_kv:grid"].map(key => env.SO_CACHE.delete(key).catch(() => {})));
  }
}

async function handleUploadPlanJson(request, env, actor, channel) {
  const body = await request.json().catch(() => null);
  let validated, result;
  try {
    validated = validatePlanUpload(body, channel);
    result = await savePlanUpload(env.DB, channel, body, validated);
  } catch (error) {
    if (error instanceof RangeError) return errResp(error.message, 422);
    throw error;
  }
  await Promise.all([
    invalidatePlanViews(env, channel, validated.dates),
    writeAudit(env.DB, actor, "upload", "plan", `${channel}:${result.latest.batch}`, null, {
      filename: result.latest.filename, rows: result.rows, roster_rows: result.roster_rows,
    }).catch(() => {}),
  ]);
  return jsonResp({ ok: true, channel, storage: "d1_compact_state", ...result });
}

async function handleDeletePlans(request, env, actor, channel) {
  const keys = planKeys(channel);
  const requestBody = await request.json().catch(() => ({}));
  const { latest, targets } = await loadPlanWorkbook(env.DB, keys);
  if (requestBody.revision != null && requestBody.revision !== latest.revision) {
    return errResp("This plan changed. Reload it and try again.", 409);
  }
  const dates = (targets.dates || []).filter(isPlanDate);
  const entries = [[keys.targets, { dated_cycles: true }], [keys.gridMeta, {}]];
  const { results: owners } = await env.DB.prepare("SELECT key, data FROM so_states_v1 WHERE key IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(dates.map(day => keys.cycleDay + day))).all();
  const ownerByDate = new Map((owners || []).map(row => [row.key, parseJson(row.data, null)]));
  for (const day of dates) {
    const owner = ownerByDate.get(keys.cycleDay + day);
    if (!owner || owner === latest.batch) entries.push([keys.byDay + day, []], [keys.cycleDay + day, null]);
  }
  const cleared = await savePlanCellEdits(env.DB, keys, latest.revision, entries, {});
  if (!cleared) return errResp("This plan changed. Reload it and try again.", 409);
  await Promise.all([
    invalidatePlanViews(env, channel, dates),
    writeAudit(env.DB, actor, "clear", "plan", `${channel}:${latest.batch || ""}`, { filename: latest.filename }, null).catch(() => {}),
  ]);
  return jsonResp({ ok: true, channel, cleared: true, cleared_dates: dates.length });
}

async function handleUpdatePlanCells(request, env, actor, channel) {
  const body = await request.json().catch(() => null);
  if (!Array.isArray(body?.changes) || !body.changes.length) return errResp("No plan cell changes provided.", 422);
  const keys = planKeys(channel);
  const { latest, targets, chunks } = await loadPlanWorkbook(env.DB, keys);
  if (!chunks.length) return errResp("No plan workbook found to edit.", 404);
  if (String(body.revision || "") !== String(latest.revision || "")) {
    return errResp("This plan changed. Reload it and try again.", 409);
  }

  const rowIndex = new Map();
  for (const [index, rows] of chunks.entries()) {
    for (const item of rows) rowIndex.set(`${item.source_sheet}\u0000${item.source_row}`, { item, index });
  }
  const touchedChunks = new Set();
  const touchedDates = new Set();
  const dates = new Set(targets.dates || []);
  let updatedCells = 0;
  for (const change of body.changes) {
    const row = rowIndex.get(`${change.source_sheet || ""}\u0000${Number(change.source_row)}`);
    if (!row || !dates.has(change.day)) continue;
    row.item.schedule ||= {};
    if (isScheduledPlanMark(change.value)) row.item.schedule[change.day] = String(change.value).trim();
    else delete row.item.schedule[change.day];
    touchedChunks.add(row.index);
    touchedDates.add(change.day);
    updatedCells++;
  }
  if (!updatedCells) return errResp("No matching workbook rows or dates found.", 404);

  const allItems = chunks.flat();
  const byDay = buildPlanDayRows(allItems, [...touchedDates]);
  const rowCount = allItems.reduce((count, row) => count + Object.values(row.schedule || {}).filter(isScheduledPlanMark).length, 0);
  const entries = [
    ...[...touchedChunks].map(index => [keys.grid + index, { rows: chunks[index] }]),
    ...Object.entries(byDay).map(([day, rows]) => [keys.byDay + day, rows]),
  ];
  const newLatest = await savePlanCellEdits(env.DB, keys, latest.revision, entries, { ...latest, rows: rowCount });
  if (!newLatest) return errResp("This plan changed. Reload it and try again.", 409);
  await Promise.all([
    invalidatePlanViews(env, channel, [...touchedDates]),
    writeAudit(env.DB, actor, "edit", "plan", `${channel}:${newLatest.batch}`, null, { updated_cells: updatedCells }).catch(() => {}),
  ]);
  return jsonResp({ ok: true, channel, updated_cells: updatedCells, rows: rowCount, latest: newLatest });
}

async function handleGetPlanAlertRules(env, channel) {
  const saved = await getState(env.DB, channel === HORECA ? "horeca:plan_alert_overrides_v1" : "plan_alert_overrides_v1", {});
  const defaultMode = channel === HORECA ? "excel_plan" : "priority_516";
  const trackingMode = saved.tracking_mode === "excel_plan" || saved.tracking_mode === "priority_516"
    ? saved.tracking_mode
    : defaultMode;
  return jsonResp({
    disabled_all: Boolean(saved.disabled_all),
    tracking_mode: trackingMode,
    disabled_days: Array.isArray(saved.disabled_days) ? saved.disabled_days : [],
    disabled_employees: Array.isArray(saved.disabled_employees) ? saved.disabled_employees : [],
    disabled_emp_days: saved.disabled_emp_days && typeof saved.disabled_emp_days === "object" ? saved.disabled_emp_days : {},
    updated_at: saved.updated_at || null,
    updated_by: saved.updated_by || null,
  });
}

async function handleSavePlanAlertRules(request, env, actor, channel) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return errResp("Invalid alert rules payload.", 422);
  const existing = await getState(env.DB, channel === HORECA ? "horeca:plan_alert_overrides_v1" : "plan_alert_overrides_v1", {});
  const defaultMode = channel === HORECA ? "excel_plan" : "priority_516";
  const nextMode = body.tracking_mode === "excel_plan" || body.tracking_mode === "priority_516"
    ? body.tracking_mode
    : (existing.tracking_mode || defaultMode);
  const payload = {
    disabled_all: body.disabled_all !== undefined ? Boolean(body.disabled_all) : Boolean(existing.disabled_all),
    tracking_mode: nextMode,
    disabled_days: body.disabled_days !== undefined
      ? [...new Set((Array.isArray(body.disabled_days) ? body.disabled_days : []).map((d) => String(d).trim()).filter(Boolean))].sort()
      : (Array.isArray(existing.disabled_days) ? existing.disabled_days : []),
    disabled_employees: body.disabled_employees !== undefined
      ? [...new Set((Array.isArray(body.disabled_employees) ? body.disabled_employees : []).map((e) => String(e).trim()).filter(Boolean))].sort()
      : (Array.isArray(existing.disabled_employees) ? existing.disabled_employees : []),
    disabled_emp_days: body.disabled_emp_days !== undefined ? {} : (existing.disabled_emp_days || {}),
    updated_at: formatIctIso(),
    updated_by: actor,
  };
  if (body.disabled_emp_days && typeof body.disabled_emp_days === "object") {
    for (const [k, v] of Object.entries(body.disabled_emp_days)) {
      if (v) payload.disabled_emp_days[String(k).trim()] = true;
    }
  }
  await putState(env.DB, channel === HORECA ? "horeca:plan_alert_overrides_v1" : "plan_alert_overrides_v1", payload);
  try {
    await writeAudit(env.DB, actor, "update", "plan_alert_rules", "global", null, {
      disabled_all: payload.disabled_all,
      tracking_mode: payload.tracking_mode,
      disabled_days: payload.disabled_days.length,
      disabled_employees: payload.disabled_employees.length,
      disabled_emp_days: Object.keys(payload.disabled_emp_days).length,
    });
  } catch {}
  return jsonResp({ ok: true, ...payload });
}

async function handleActualPlan(request, env, channel) {
  const db = env.DB;
  const url = new URL(request.url);
  const today = formatIctDate();
  const start = url.searchParams.get("start") || today;
  const end = url.searchParams.get("end") || start;
  const regFilter = url.searchParams.get("region")?.trim().toLowerCase() || "";
  const dlrFilter = url.searchParams.get("dealer")?.trim().toLowerCase() || "";
  const q = (url.searchParams.get("q") || "").trim().toLowerCase();

  if (!isPlanDate(start) || !isPlanDate(end) || end < start || daysBetweenIso(start, end) > 366) {
    return errResp("Select a valid date range of up to one year.", 422);
  }
  const keys = planKeys(channel);
  const [datedTargets, dayStates, rosterRes, pinsRes, groupStates] = await Promise.all([
    readPlanTargetsForDate(db, keys, end),
    readPlanDays(db, keys, start, end),
    channel === HORECA
      ? loadHorecaRoster(db).then(rows => ({ results: rows.filter(row => row.active !== false).map(row => ({
          employee: row.employee_id, uid: row.telegram_id, name: row.real_name, region: row.region, dealer: row.dealer, position: row.position,
        })) }))
      : db.prepare("SELECT employee, uid, name, region, dealer, position FROM so_roster_v1 WHERE active = 1 ORDER BY region, dealer, name").all(),
    db.prepare("SELECT chat, uid, at, data FROM so_events_v1 WHERE kind = 'pin' AND at >= ? AND at < ?").bind(`${start} 00:00:00`, `${addDaysIso(end, 1)} 00:00:00`).all(),
    db.prepare("SELECT id, title, code FROM so_groups_v1").all(),
  ]);
  const groupById = new Map((groupStates.results || []).map(group => [Number(group.id), group]));
  let targetsState = datedTargets;
  let planRows = Object.entries(dayStates).flatMap(([key, rows]) =>
    Array.isArray(rows) ? rows.map(row => ({ employee: row.employee, day: key.slice(keys.byDay.length), data: row })) : []);
  if (channel === GT && !Object.keys(dayStates).length) {
    const state = await getState(db, keys.targets, {});
    if (!state.dated_cycles) {
      const legacy = env.SO_CACHE ? parseJson(await env.SO_CACHE.get("plan_kv:latest").catch(() => null), null) : null;
      if (legacy) {
        targetsState = { filename: legacy.latest?.filename || "", targets: legacy.targets || [] };
        const dates = (legacy.days || legacy.dates || []).filter(day => day >= start && day <= end);
        const payloads = await Promise.all(dates.map(day => env.SO_CACHE.get(`plan_kv:by_day:${day}`).catch(() => null)));
        planRows = payloads.flatMap((payload, index) => parseJson(payload, []).map(row => ({ employee: row.employee, day: dates[index], data: row })));
      } else {
        const plans = state.batch
          ? db.prepare("SELECT employee, day, data FROM so_plans_v1 WHERE batch = ? AND day >= ? AND day <= ?").bind(state.batch, start, end)
          : db.prepare("SELECT employee, day, data FROM so_plans_v1 WHERE day >= ? AND day <= ?").bind(start, end);
        planRows = (await plans.all()).results || [];
      }
    }
  }

  const byEmp = new Map();
  const byUid = new Map();
  for (const r of rosterRes.results || []) {
    const pos = normalizePosition(r.position);
    if (pos !== "SO" && pos !== "SS") continue;
    const item = {
      employee_id: r.employee,
      name: r.name || r.employee,
      region: r.region || "",
      dealer: r.dealer || "",
      position: pos,
      total_outlets: null,
      total_checkins: 0,
      correct: 0,
      incorrect: 0,
      unassessed: 0,
      scheduled: 0,
      completed: 0,
      visited_communes: 0,
    };
    byEmp.set(r.employee, item);
    if (r.uid) byUid.set(Number(r.uid), r.employee);
  }

  for (const t of targetsState.targets || []) {
    const emp = String(t.employee_id || "").trim();
    const item = byEmp.get(emp);
    if (item) item.total_outlets = (item.total_outlets || 0) + Number(t.total_outlets || 0);
  }

  const planByEmpDay = new Map();
  const normName = (value) => String(value || "").trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const normCode = (value) => {
    const code = String(value || "").trim().replace(/\.0$/, "");
    return /^\d+$/.test(code) ? code.padStart(6, "0") : normName(code);
  };
  for (const p of planRows) {
    const pd = typeof p.data === "string" ? parseJson(p.data, {}) : (p.data || {});
    const k = `${p.employee}:${p.day}`;
    const commune = normName(pd.commune), communeCode = normCode(pd.commune_code);
    const outlet = normName(pd.outlet), outletCode = normName(pd.outlet_code);
    const locKey = channel === HORECA && (outletCode || outlet)
      ? `outlet:${outletCode || outlet}` : communeCode || commune;
    if (!locKey) continue;
    if (!planByEmpDay.has(k)) planByEmpDay.set(k, new Map());
    planByEmpDay.get(k).set(locKey, { commune, communeCode, outlet, outletCode });
  }
  for (const [k, s] of planByEmpDay.entries()) {
    const emp = k.split(":")[0];
    const item = byEmp.get(emp);
    if (item) item.scheduled += s.size;
  }

  const visitedComm = new Map();
  const completedComm = new Map();
  for (const ev of pinsRes.results || []) {
    if (EXCLUDED_CHAT_IDS.has(Number(ev.chat))) continue;
    const d = parseJson(ev.data, {});
    if (eventSalesChannel(d, groupById.get(Number(ev.chat))) !== channel || !isCambodiaCoord(d.lat, d.lon)) continue;
    const eventEmployee = String(d.person?.employee || "").trim();
    const emp = byUid.get(Number(ev.uid)) || eventEmployee;
    const item = byEmp.get(emp);
    if (!item) continue;
    item.total_checkins++;
    const dayIso = String(ev.at).slice(0, 10);
    const commune = normName(d.geo?.commune), communeCode = normCode(d.geo?.commune_code);
    const outlet = channel === HORECA ? normName(d.outlet_name) : "";
    const location = outlet || communeCode || commune;
    if (location) {
      if (!visitedComm.has(emp)) visitedComm.set(emp, new Set());
      visitedComm.get(emp).add(`${dayIso}:${location}`);
      const planned = planByEmpDay.get(`${emp}:${dayIso}`);
      if (planned) {
        const comparable = [...planned].filter(([, visit]) =>
          (outlet && (visit.outlet || visit.outletCode)) || ((commune || communeCode) && (visit.commune || visit.communeCode)));
        const matches = comparable.filter(([, visit]) =>
          outlet && (visit.outlet || visit.outletCode)
            ? outlet === visit.outlet || outlet === visit.outletCode
            : Boolean((communeCode && visit.communeCode === communeCode) || (commune && visit.commune === commune)));
        if (matches.length) {
          item.correct++;
          if (!completedComm.has(emp)) completedComm.set(emp, new Set());
          for (const [key] of matches) {
            if (key.startsWith("outlet:") && !outlet) continue;
            completedComm.get(emp).add(`${dayIso}:${key}`);
          }
        } else if (!comparable.length) {
          item.unassessed++;
        } else {
          item.incorrect++;
        }
      } else {
        item.unassessed++;
      }
    } else {
      item.unassessed++;
    }
  }

  const items = [];
  for (const item of byEmp.values()) {
    if (regFilter && item.region.toLowerCase() !== regFilter) continue;
    if (dlrFilter && item.dealer.toLowerCase() !== dlrFilter) continue;
    if (q && !`${item.employee_id} ${item.name} ${item.region} ${item.dealer}`.toLowerCase().includes(q)) continue;
    item.completed = completedComm.get(item.employee_id)?.size || 0;
    item.visited_communes = visitedComm.get(item.employee_id)?.size || 0;
    item.commune_completion_percent = item.scheduled ? Number(((100 * item.completed) / item.scheduled).toFixed(1)) : null;
    item.actual_plan_percent = item.total_outlets ? Number(((100 * item.total_checkins) / item.total_outlets).toFixed(1)) : null;
    item.status = !item.total_outlets
      ? "No outlet target"
      : item.total_checkins >= item.total_outlets
      ? "Target reached"
      : item.total_checkins
      ? "In progress"
      : "Not visited";
    items.push(item);
  }

  const totalOutlets = items.reduce((a, x) => a + (x.total_outlets || 0), 0);
  const targetedCheckins = items.reduce((a, x) => a + (x.total_outlets ? x.total_checkins : 0), 0);
  return jsonResp({
    channel,
    start,
    end,
    outlet_workbook: targetsState.filename || null,
    items,
    totals: {
      employees: items.length,
      total_outlets: totalOutlets,
      total_checkins: items.reduce((a, x) => a + x.total_checkins, 0),
      targeted_checkins: targetedCheckins,
      correct: items.reduce((a, x) => a + x.correct, 0),
      incorrect: items.reduce((a, x) => a + x.incorrect, 0),
      unassessed: items.reduce((a, x) => a + x.unassessed, 0),
      scheduled: items.reduce((a, x) => a + x.scheduled, 0),
      completed: items.reduce((a, x) => a + x.completed, 0),
      actual_plan_percent: totalOutlets ? Number(((100 * targetedCheckins) / totalOutlets).toFixed(1)) : null,
    },
    definition: "Actual Plan % = recorded visits in the selected date range / Total Outlet × 100.",
  });
}

// --- 7. SETTINGS, HOLIDAYS & TELEGRAM CONNECTIONS ---
async function buildSettingsPayload(db) {
  const [automation, alertInterval, questions, workingDays, khmerPause, holidays] = await Promise.all([
    getBotControl(db),
    getAlertIntervalMinutes(db),
    getQuestionSettings(db),
    getWorkingDays(db),
    getKhmerHolidaysPause(db),
    listKhmerHolidays(db),
  ]);
  return {
    automation,
    alert_interval_minutes: alertInterval,
    questions,
    working_days: workingDays,
    khmer_holidays_pause: khmerPause,
    holidays,
    rules: listBotRules(),
  };
}

async function handleHorecaRoster(request, env, path, actor) {
  const db = env.DB;
  const root = "/api/v1/admin/roster";
  const method = request.method;
  const roster = await loadHorecaRoster(db);
  if (method === "GET" && path === root) {
    const groupStates = await getStatesByPrefix(db, HORECA_GROUP_PREFIX);
    const groups = new Map(Object.values(groupStates).filter(g => g.id).map(g => [Number(g.id), g]));
    const ids = [...groups.keys()];
    const reports = [];
    const cutoff = `${addDaysIso(formatIctDate(), -31)} 00:00:00`;
    for (let start = 0; start < ids.length; start += 90) {
      const batch = ids.slice(start, start + 90);
      const { results } = await db.prepare(
        `SELECT chat, uid, json_extract(data, '$.person.employee') AS employee, MAX(at) AS last_at
         FROM so_events_v1 WHERE chat IN (${batch.map(() => "?").join(",")}) AND kind='pin' AND at >= ?
         GROUP BY chat, uid`
      ).bind(...batch, cutoff).all();
      reports.push(...results);
    }
    const byUid = new Map(), byEmp = new Map();
    for (const report of reports.sort((a, b) => String(a.last_at).localeCompare(String(b.last_at)))) {
      byUid.set(Number(report.uid), report);
      if (report.employee) byEmp.set(report.employee, report);
    }
    const items = roster.map(item => {
      const report = byEmp.get(item.employee_id) || byUid.get(Number(item.telegram_id));
      const group = groups.get(Number(report?.chat));
      return {
        ...item, telegram_group: group?.title || "", reported_region: group?.region || "",
        reported_dealer: group?.dealer || "", last_report_at: report?.last_at || "",
      };
    }).sort((a, b) => String(a.region || "").localeCompare(b.region || "") || String(a.dealer || "").localeCompare(b.dealer || "") ||
      String(a.real_name || "").localeCompare(b.real_name || ""));
    return jsonResp({ channel: HORECA, items });
  }

  if (!["POST", "PATCH", "DELETE"].includes(method) || (method === "POST" && path !== root)) {
    return errResp("Upload a Plan Sale HORECA workbook to populate this master.", 405);
  }
  const employee = path === root ? "" : decodeURIComponent(path.slice(root.length + 1)).trim();
  const current = roster.find(row => row.employee_id === employee);
  if (method !== "POST" && !current) return errResp("HORECA employee not found.", 404);
  if (method === "DELETE") {
    await storeHorecaRosterEdit(db, current, { deleted: true, active: false });
    clearHorecaRosterCache();
    await clearSnapshotCache(env, HORECA);
    return jsonResp({ channel: HORECA, employee_id: employee, deleted: true, history_retained: true });
  }

  const body = await request.json().catch(() => null);
  const id = String(body?.employee_id || employee).trim();
  const name = String(body?.real_name || "").trim();
  if (!id || !name) return errResp("Employee ID and name are required.", 422);
  const duplicate = roster.find(row => row.employee_id === id && row.employee_id !== employee);
  if (duplicate) return errResp("That employee ID already exists in Master Sale HORECA.", 409);
  const uid = body.telegram_id ? Number(body.telegram_id) : null;
  if (uid !== null && (!Number.isSafeInteger(uid) || uid <= 0)) return errResp("Telegram ID must be a positive integer.", 422);
  if (uid && roster.some(row => row.employee_id !== employee && Number(row.telegram_id) === uid)) {
    return errResp("That Telegram ID is already linked to another HORECA employee.", 409);
  }
  const fields = {
    employee_id: id, real_name: name, telegram_id: uid,
    username: String(body.username || "").trim().replace(/^@/, ""),
    region: String(body.region || "").trim().toUpperCase(), dealer: String(body.dealer || "").trim().toUpperCase(),
    position: normalizePosition(body.position || "SO"), active: body.active !== false, deleted: false,
    source: current?.source || "dashboard", status_master: current?.status_master || "New Join",
  };
  if (current && id !== employee) await renameHorecaRosterItem(db, current, fields);
  else await storeHorecaRosterEdit(db, current || { employee_id: id }, fields);
  clearHorecaRosterCache();
  await Promise.all([
    clearSnapshotCache(env, HORECA),
    writeAudit(db, actor, current ? "update" : "create", "roster_horeca", id, current || null, fields).catch(() => {}),
  ]);
  return jsonResp({ channel: HORECA, ...fields }, current ? 200 : 201);
}

// --- MAIN ADMIN ROUTER ---
async function handlePerformanceCommuneProgress(request, env) {
  const db = env.DB;
  const url = new URL(request.url);
  const today = formatIctDate();
  const start = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("start") || "")
    ? url.searchParams.get("start")
    : `${today.slice(0, 7)}-01`;
  const end = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("end") || "")
    ? url.searchParams.get("end")
    : today;
  const startTs = `${start} 00:00:00`;
  const endTs = `${addDaysIso(end, 1)} 00:00:00`;

  const [evRes, rosterRes] = await Promise.all([
    db
      .prepare(
        `SELECT
           COALESCE(json_extract(data, '$.geo.commune_code'), '') AS com_code,
           COALESCE(json_extract(data, '$.geo.province'), '') AS province,
           COALESCE(json_extract(data, '$.geo.commune'), '') AS commune,
           uid,
           COALESCE(json_extract(data, '$.person.employee'), '') AS emp,
           COALESCE(json_extract(data, '$.person.name'), '') AS name,
           COUNT(*) AS visits,
           MAX(at) AS last_at
         FROM so_events_v1
         WHERE kind = 'pin' AND at >= ? AND at < ?
           AND (json_extract(data, '$.sales_channel') IS NULL OR json_extract(data, '$.sales_channel') = 'gt')
         GROUP BY com_code, province, commune, uid, emp`
      )
      .bind(startTs, endTs)
      .all(),
    db.prepare("SELECT uid, employee, name FROM so_roster_v1 WHERE active = 1").all().catch(() => ({ results: [] })),
  ]);

  const nameByUid = new Map();
  const nameByEmp = new Map();
  for (const r of rosterRes.results || []) {
    if (r.uid && r.name) nameByUid.set(String(r.uid), r.name);
    if (r.employee && r.name) nameByEmp.set(String(r.employee), r.name);
  }

  const rows = (evRes.results || []).map((r) => {
    const emp = String(r.emp || "").trim();
    const uidS = String(r.uid || "").trim();
    const label = nameByEmp.get(emp) || nameByUid.get(uidS) || String(r.name || "").trim() || emp || uidS || "SO";
    return {
      com_code: String(r.com_code || "").trim(),
      province: String(r.province || "").trim(),
      commune: String(r.commune || "").trim(),
      so: label,
      visits: Number(r.visits || 0),
      last_at: String(r.last_at || "").slice(0, 16),
    };
  });

  return jsonResp({
    ok: true,
    start,
    end,
    count: rows.length,
    rows,
  });
}

export async function handleAdminRoutes(request, env, path) {
  const db = env.DB;
  const method = request.method.toUpperCase();
  const actor = adminName(env);
  const adminUid = Number(String(env.GLOBAL_ADMIN_IDS || "5400514256").split(",")[0] || 0);

  const channel = requestSalesChannel(request);

  // Roster
  if (channel === HORECA && (path === "/api/v1/admin/roster" || path.startsWith("/api/v1/admin/roster/"))) {
    return handleHorecaRoster(request, env, path, actor);
  }
  if (path === "/api/v1/admin/roster" && method === "GET") return handleGetRoster(env);
  if (path === "/api/v1/admin/roster/sync-master" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    let items = Array.isArray(body?.items) ? body.items : null;
    if (!items && env.SO_CACHE) {
      const kvRoster = await env.SO_CACHE.get("asset:/static/master-so-roster.json");
      if (kvRoster) items = JSON.parse(kvRoster);
    }
    if (!items && env.ASSETS) {
      const assetUrl = new URL("/static/master-so-roster.json", request.url);
      const res = await env.ASSETS.fetch(new Request(assetUrl));
      if (res.ok) items = await res.json().catch(() => null);
    }
    if (!Array.isArray(items) || !items.length) return errResp("No master roster items found.", 422);
    const employees = new Map();
    for (const row of items) {
      const employee = String(row.employee || row.employee_id || "").trim();
      const name = String(row.name || row.real_name || "").trim();
      const dealer = String(row.dealer || "").trim().toUpperCase();
      const region = DEALER_REGIONS[dealer] || String(row.region || "").trim().toUpperCase();
      const position = normalizePosition(row.position);
      const uidValue = row.uid ?? row.telegram_id;
      const uid = uidValue ? Number(uidValue) : null;
      if (!employee || !name) return errResp("Each Master Sale row must include an employee ID and name.", 422);
      if (employees.has(employee)) return errResp(`Employee ID ${employee} appears more than once. Keep one row with the correct dealer and upload again.`, 422);
      if (uid !== null && (!Number.isSafeInteger(uid) || uid <= 0)) {
        return errResp(`Employee ID ${employee} has an invalid Telegram ID.`, 422);
      }
      employees.set(employee, {
        employee, name, dealer, region, uid,
        active: row.active === false ? 0 : 1,
        username: String(row.username || "").trim().replace(/^@/, ""),
        position: POSITIONS.has(position) ? position : String(row.position || "SO").trim().toUpperCase(),
      });
    }
    const ids = JSON.stringify([...employees.keys()]);
    const now = formatIctIso();
    const putRosterState = "INSERT INTO so_states_v1 (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data";
    const results = await db.batch([
      db.prepare(`INSERT INTO so_roster_v1 (employee, uid, name, username, region, dealer, position, active, source)
        SELECT json_extract(value, '$.employee'), json_extract(value, '$.uid'), json_extract(value, '$.name'),
               json_extract(value, '$.username'), json_extract(value, '$.region'), json_extract(value, '$.dealer'),
               json_extract(value, '$.position'), json_extract(value, '$.active'), 'excel' FROM json_each(?) WHERE 1
        ON CONFLICT(employee) DO UPDATE SET uid = COALESCE(excluded.uid, so_roster_v1.uid), name = excluded.name,
          username = COALESCE(NULLIF(excluded.username, ''), so_roster_v1.username), region = excluded.region,
          dealer = excluded.dealer, position = excluded.position, active = excluded.active, source = 'excel'`)
        .bind(JSON.stringify([...employees.values()])),
      db.prepare(`INSERT INTO so_states_v1 (key, data)
        SELECT 'roster_dashboard_deleted_ids', json_object('employee_ids', json_group_array(employee), 'updated_at', ?)
        FROM so_roster_v1 WHERE employee NOT IN (SELECT value FROM json_each(?))
        ON CONFLICT(key) DO UPDATE SET data = excluded.data`).bind(now, ids),
      db.prepare("UPDATE so_roster_v1 SET active = 0 WHERE active = 1 AND employee NOT IN (SELECT value FROM json_each(?))").bind(ids),
      db.prepare(putRosterState).bind("roster_master_employee_ids", JSON.stringify({ employee_ids: [...employees.keys()], updated_at: now })),
    ]);
    const upserted = employees.size;
    const deactivated = Number(results[2]?.meta?.changes || 0);
    await writeAudit(db, actor, "sync_master", "roster", "master_so_roster", null, { upserted, deactivated });
    await refreshGtRosterCaches(env);
    return jsonResp({ ok: true, upserted, deactivated });
  }

  if (path === "/api/v1/admin/roster" && method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body?.employee_id || !body?.real_name) return errResp("employee_id and real_name required", 422);
    const emp = String(body.employee_id).trim();
    const dlr = String(body.dealer || "").trim().toUpperCase();
    const reg = String(body.region || "").trim().toUpperCase();
    if (DEALER_REGIONS[dlr] !== reg) return errResp(`Dealer ${dlr} is not assigned to ${reg}.`, 422);
    const pos = String(body.position || "SO").trim().toUpperCase();
    if (!POSITIONS.has(pos)) return errResp("Invalid position", 422);
    const [exists, delSt] = await Promise.all([
      db.prepare("SELECT * FROM so_roster_v1 WHERE employee = ? OR TRIM(employee) = ?").bind(emp, emp).first(),
      getState(db, "roster_dashboard_deleted_ids", {}),
    ]);
    const deletedSet = new Set((delSt.employee_ids || []).map((x) => String(x).trim()));
    if (exists && exists.active && !deletedSet.has(String(exists.employee || "").trim())) {
      return errResp("Employee ID already exists.", 409);
    }
    const uidVal = body.telegram_id ? Number(body.telegram_id) : null;
    const activeInt = body.active === false ? 0 : 1;
    const uname = String(body.username || "").replace(/^@/, "").trim();
    if (exists) {
      await db
        .prepare("UPDATE so_roster_v1 SET employee = ?, uid = ?, name = ?, username = ?, region = ?, dealer = ?, position = ?, active = ?, source = ? WHERE employee = ?")
        .bind(emp, uidVal, body.real_name.trim(), uname, reg, dlr, pos, activeInt, exists.source || "dashboard", exists.employee)
        .run();
      if (deletedSet.delete(String(exists.employee || "").trim()) || deletedSet.delete(emp)) {
        await putState(db, "roster_dashboard_deleted_ids", { employee_ids: [...deletedSet].sort(), updated_at: formatIctIso() });
      }
    } else {
      await db
        .prepare("INSERT INTO so_roster_v1 (employee, uid, name, username, region, dealer, position, active, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'dashboard')")
        .bind(emp, uidVal, body.real_name.trim(), uname, reg, dlr, pos, activeInt)
        .run();
    }
    await writeAudit(db, actor, exists ? "reactivate" : "create", "roster", emp, exists || null, body);
    await refreshGtRosterCaches(env);
    return jsonResp({ employee_id: emp, telegram_id: uidVal, real_name: body.real_name.trim(), username: uname, region: reg, dealer: dlr, position: pos, active: body.active !== false, source: exists?.source || "dashboard", status_master: exists?.source === "excel" ? "In Master" : "New Join" }, 201);
  }
  if (path.startsWith("/api/v1/admin/roster/") && method === "PATCH") {
    const emp = decodeURIComponent(path.slice("/api/v1/admin/roster/".length)).trim();
    const body = await request.json().catch(() => ({}));
    let existing = await db.prepare("SELECT * FROM so_roster_v1 WHERE employee = ? OR TRIM(employee) = ?").bind(emp, emp).first();
    if (!existing && env.SO_CACHE) {
      const kvRoster = await env.SO_CACHE.get("asset:/static/master-so-roster.json").catch(() => null);
      if (kvRoster) {
        try {
          const hit = JSON.parse(kvRoster).find((r) => String(r.employee || "").trim() === emp);
          if (hit) {
            await db
              .prepare("INSERT OR IGNORE INTO so_roster_v1 (employee, uid, name, username, region, dealer, position, active, source) VALUES (?, ?, ?, '', ?, ?, ?, 1, 'excel')")
              .bind(emp, hit.uid ? Number(hit.uid) : null, String(hit.name || emp), String(hit.region || ""), String(hit.dealer || ""), String(hit.position || "SO"))
              .run();
            existing = await db.prepare("SELECT * FROM so_roster_v1 WHERE employee = ?").bind(emp).first();
          }
        } catch {}
      }
    }
    if (!existing) return errResp("Employee not found.", 404);
    const nextEmp = String(body.new_employee_id || body.employee_id || existing.employee).trim() || String(existing.employee);
    const dlr = String(body.dealer || existing.dealer).trim().toUpperCase();
    const reg = String(body.region || existing.region).trim().toUpperCase();
    if (DEALER_REGIONS[dlr] !== reg) return errResp(`Dealer ${dlr} is not assigned to ${reg}.`, 422);
    const pos = String(body.position || existing.position).trim().toUpperCase();
    if (!POSITIONS.has(pos)) return errResp("Invalid position", 422);
    if (nextEmp !== String(existing.employee)) {
      const [conflict, delSt] = await Promise.all([
        db.prepare("SELECT employee, active FROM so_roster_v1 WHERE employee = ?").bind(nextEmp).first(),
        getState(db, "roster_dashboard_deleted_ids", {}),
      ]);
      const deletedSet = new Set((delSt.employee_ids || []).map((x) => String(x).trim()));
      if (conflict && conflict.active && !deletedSet.has(nextEmp)) {
        return errResp(`Employee ID ${nextEmp} already exists.`, 409);
      }
      if (conflict) {
        await db.prepare("DELETE FROM so_roster_v1 WHERE employee = ?").bind(nextEmp).run();
      }
      if (deletedSet.delete(nextEmp)) {
        await putState(db, "roster_dashboard_deleted_ids", { employee_ids: [...deletedSet].sort(), updated_at: formatIctIso() });
      }
    }
    const uidVal = body.telegram_id ?? existing.uid;
    const uname = String(body.username ?? existing.username ?? "").replace(/^@/, "").trim();
    const realName = (body.real_name || existing.name).trim();
    await db
      .prepare("UPDATE so_roster_v1 SET employee = ?, uid = ?, name = ?, username = ?, region = ?, dealer = ?, position = ?, active = ? WHERE employee = ?")
      .bind(nextEmp, uidVal, realName, uname, reg, dlr, pos, body.active === false ? 0 : 1, existing.employee)
      .run();
    if ((existing.region !== reg || existing.dealer !== dlr) && (body.telegram_id || existing.uid)) {
      const uid = Number(body.telegram_id || existing.uid);
      await putState(db, `roster_override:${uid}`, { telegram_id: uid, employee_id: nextEmp, region: reg, dealer: dlr, changed_by: "dashboard_admin", changed_at: formatIctIso(), active: true });
    }
    await writeAudit(db, actor, "update", "roster", nextEmp, existing, body);
    await refreshGtRosterCaches(env);
    return jsonResp({ employee_id: nextEmp, telegram_id: uidVal, real_name: realName, username: uname, region: reg, dealer: dlr, position: pos, active: body.active !== false, source: existing.source || "dashboard" });
  }
  if (path.startsWith("/api/v1/admin/roster/") && method === "DELETE") {
    const emp = decodeURIComponent(path.slice("/api/v1/admin/roster/".length)).trim();
    const existing = await db.prepare("SELECT * FROM so_roster_v1 WHERE employee = ?").bind(emp).first();
    if (!existing) return errResp("Employee was not found.", 404);
    await db.prepare("UPDATE so_roster_v1 SET active = 0 WHERE employee = ?").bind(emp).run();
    const delSt = await getState(db, "roster_dashboard_deleted_ids", {});
    const set = new Set((delSt.employee_ids || []).map(String));
    set.add(emp);
    await putState(db, "roster_dashboard_deleted_ids", { employee_ids: [...set].sort() });
    await writeAudit(db, actor, "delete", "roster_master", emp, existing, { active: false, hidden: true });
    await refreshGtRosterCaches(env);
    return jsonResp({ employee_id: emp, deleted: true, history_retained: true });
  }

  // Performance Monthly Matrix (SQL GROUP BY — fast full-month grid)
  if (path === "/api/v1/admin/performance/monthly" && method === "GET") {
    return handlePerformanceMonthly(request, env);
  }

  // Performance Comparison Issue Monthly (Full-Year SQL GROUP BY)
  if (path === "/api/v1/admin/performance/comparison" && method === "GET") {
    return handlePerformanceComparison(request, env);
  }

  // Performance Plan Coverage & Daily Visit (Full-Month SQL GROUP BY)
  if (path === "/api/v1/admin/performance/plan-coverage" && method === "GET") {
    return handlePerformancePlanCoverage(request, env);
  }

  // Performance Progress Commune — Priority 516 Communes (Fast SQL GROUP BY)
  if (path === "/api/v1/admin/performance/commune-progress" && method === "GET") {
    return handlePerformanceCommuneProgress(request, env);
  }

  // Performance Commune First Check-In (Priority 516 On Plan / Wrong Plan + Excel Export)
  if (path === "/api/v1/admin/performance/commune-checkin" && method === "GET") {
    const u = new URL(request.url);
    const dayIso = /^\d{4}-\d{2}-\d{2}$/.test(u.searchParams.get("date") || "")
      ? u.searchParams.get("date")
      : formatIctDate();
    const regFilter = String(u.searchParams.get("region") || "").trim().toUpperCase();
    const priorityIdx = await loadPriority516Index(env);
    const data = await buildCommuneExportData(env, dayIso, priorityIdx, regFilter === "ALL" ? "" : regFilter);
    return jsonResp({ ok: true, ...data });
  }
  if (path === "/api/v1/admin/performance/commune-checkin/export" && method === "GET") {
    const u = new URL(request.url);
    const dayIso = /^\d{4}-\d{2}-\d{2}$/.test(u.searchParams.get("date") || "")
      ? u.searchParams.get("date")
      : formatIctDate();
    const regFilter = String(u.searchParams.get("region") || "").trim().toUpperCase();
    const cleanReg = regFilter && regFilter !== "ALL" ? regFilter : "";
    const priorityIdx = await loadPriority516Index(env);
    const data = await buildCommuneExportData(env, dayIso, priorityIdx, cleanReg);
    const bytes = buildCommuneXlsxBytes(data);
    const fileTag = cleanReg ? `${dayIso}_${cleanReg}` : dayIso;
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="Commune_516_Report_${fileTag}.xlsx"`,
        "Cache-Control": "no-store",
      },
    });
  }

  // Performance (180s KV cache)
  if (path === "/api/v1/admin/performance" && method === "GET") return handlePerformance(request, env);

  // Plans
  if (path === "/api/v1/admin/plans" && method === "GET") return handleGetPlans(env, channel);
  if (path === "/api/v1/admin/plans" && method === "DELETE") return handleDeletePlans(request, env, actor, channel);
  if (path === "/api/v1/admin/plans/clear" && method === "POST") return handleDeletePlans(request, env, actor, channel);
  if (path === "/api/v1/admin/plans/upload-json" && method === "POST") return handleUploadPlanJson(request, env, actor, channel);
  if (path === "/api/v1/admin/plans/update-cells" && method === "POST") return handleUpdatePlanCells(request, env, actor, channel);
  if (path === "/api/v1/admin/plans/alert-rules" && method === "GET") return handleGetPlanAlertRules(env, channel);
  if (path === "/api/v1/admin/plans/alert-rules" && method === "PUT") return handleSavePlanAlertRules(request, env, actor, channel);
  if (path === "/api/v1/admin/plans/actual" && method === "GET") return handleActualPlan(request, env, channel);

  // AL
  if (path === "/api/v1/admin/al" && method === "GET") return handleGetAl(request, env);
  if (path === "/api/v1/admin/al/range" && method === "GET") {
    const url = new URL(request.url);
    const start = url.searchParams.get("start") || formatIctDate();
    const end = url.searchParams.get("end") || start;
    const { results } = await db
      .prepare(
        `SELECT l.employee AS employee_id, COALESCE(r.name, l.name, '') AS real_name, COALESCE(r.region, l.region, '') AS region,
                COALESCE(r.dealer, l.dealer, '') AS dealer, l.start AS leave_start, l.end AS leave_end, l.source
         FROM so_leave_v1 l LEFT JOIN so_roster_v1 r ON r.employee = l.employee
         WHERE l.start < ? AND l.end > ? ORDER BY region, dealer, real_name, l.start`
      )
      .bind(`${addDaysIso(end, 1)} 00:00:00`, `${start} 00:00:00`)
      .all();
    const items = (results || []).map((row) => {
      const f = String(row.leave_start).slice(0, 10);
      const ed = parseIctTimestamp(row.leave_end);
      const t = ed ? formatIctDate(new Date(ed.getTime() - 1000)) : f;
      return {
        employee_id: row.employee_id,
        real_name: row.real_name,
        telegram_group: row.region && row.dealer ? `${row.region}-${row.dealer}` : "—",
        region: row.region,
        dealer: row.dealer,
        leave_type: "AL Full Day",
        from_date: f < start ? start : f,
        to_date: t > end ? end : t < f ? f : t,
        days: Math.max(1, daysBetweenIso(f < start ? start : f, t > end ? end : t < f ? f : t) + 1),
        source: row.source || "Recorded AL",
      };
    });
    return jsonResp({ from_date: start, to_date: end, count: items.length, items });
  }
  if (path === "/api/v1/admin/al/range" && method === "PUT") {
    const body = await request.json().catch(() => null);
    if (!body?.start || !body?.end || !Array.isArray(body.employee_ids)) return errResp("Invalid range payload", 422);
    const numDays = Math.min(90, daysBetweenIso(body.start, body.end) + 1);
    const nowTs = formatIctTimestamp();
    for (const empId of body.employee_ids) {
      const person = await db.prepare("SELECT * FROM so_roster_v1 WHERE employee = ? AND active = 1").bind(empId).first();
      if (!person || !person.uid) continue;
      for (let i = 0; i < numDays; i++) {
        const dIso = addDaysIso(body.start, i);
        const dayStart = `${dIso} 00:00:00`;
        const dayEnd = `${addDaysIso(dIso, 1)} 00:00:00`;
        await db.prepare("DELETE FROM so_leave_v1 WHERE employee = ? AND source = 'Dashboard admin correction' AND start < ? AND end > ?").bind(empId, dayEnd, dayStart).run();
        if (body.attendance !== "Clear dashboard AL") {
          let ls = dayStart,
            le = dayEnd;
          if (body.attendance === "AL Morning") {
            ls = `${dIso} 08:00:00`;
            le = `${dIso} 12:00:00`;
          } else if (body.attendance === "AL Afternoon") {
            ls = `${dIso} 13:00:00`;
            le = `${dIso} 17:00:00`;
          }
          await db
            .prepare(
              `INSERT OR IGNORE INTO so_leave_v1 (chat, uid, employee, name, region, dealer, position, start, end, source, recorded_by, recorded_at)
               VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?, 'Dashboard admin correction', ?, ?)`
            )
            .bind(person.uid, person.employee, person.name, person.region, person.dealer, person.position, ls, le, adminUid, nowTs)
            .run();
        }
      }
    }
    return jsonResp({ employee_ids: body.employee_ids, from_date: body.start, to_date: body.end, days: numDays, attendance: body.attendance });
  }
  if (path.startsWith("/api/v1/admin/al/") && method === "PUT") {
    const empId = decodeURIComponent(path.slice("/api/v1/admin/al/".length)).trim();
    const body = await request.json().catch(() => null);
    const person = await db.prepare("SELECT * FROM so_roster_v1 WHERE employee = ? AND active = 1").bind(empId).first();
    if (!person) return errResp("Active employee not found.", 404);
    const dIso = body.day || formatIctDate();
    const dayStart = `${dIso} 00:00:00`;
    const dayEnd = `${addDaysIso(dIso, 1)} 00:00:00`;
    await db.prepare("DELETE FROM so_leave_v1 WHERE employee = ? AND source = 'Dashboard admin correction' AND start < ? AND end > ?").bind(empId, dayEnd, dayStart).run();
    if (String(body.attendance || "").startsWith("AL ")) {
      let ls = dayStart,
        le = dayEnd;
      if (body.attendance === "AL Morning") {
        ls = `${dIso} 08:00:00`;
        le = `${dIso} 12:00:00`;
      } else if (body.attendance === "AL Afternoon") {
        ls = `${dIso} 13:00:00`;
        le = `${dIso} 17:00:00`;
      }
      await db
        .prepare(
          `INSERT OR IGNORE INTO so_leave_v1 (chat, uid, employee, name, region, dealer, position, start, end, source, recorded_by, recorded_at)
           VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?, 'Dashboard admin correction', ?, ?)`
        )
        .bind(person.uid || 0, person.employee, person.name, person.region, person.dealer, person.position, ls, le, adminUid, formatIctTimestamp())
        .run();
    }
    return jsonResp({ employee_id: empId, date: dIso, attendance: body.attendance, changed_by: actor, changed_at: formatIctIso() });
  }
  if (path.startsWith("/api/v1/admin/al/") && method === "DELETE") {
    const empId = decodeURIComponent(path.slice("/api/v1/admin/al/".length)).trim();
    const url = new URL(request.url);
    const start = url.searchParams.get("start") || formatIctDate();
    const end = url.searchParams.get("end");
    const person = await db.prepare("SELECT * FROM so_roster_v1 WHERE (employee = ? OR CAST(uid AS TEXT) = ?) AND active = 1").bind(empId, empId).first();
    if (!person) return errResp("Active employee not found.", 404);
    const startTs = `${start} 00:00:00`;
    let res;
    if (end) {
      res = await db.prepare("DELETE FROM so_leave_v1 WHERE (employee = ? OR uid = ?) AND start < ? AND end > ?").bind(person.employee, person.uid || -1, `${addDaysIso(end, 1)} 00:00:00`, startTs).run();
    } else {
      res = await db.prepare("DELETE FROM so_leave_v1 WHERE (employee = ? OR uid = ?) AND end > ?").bind(person.employee, person.uid || -1, startTs).run();
    }
    return jsonResp({ employee_id: person.employee, cleared_rows: res.meta?.changes || 0, start, end: end || null, changed_by: actor });
  }

  // Miss Report & Written Reason (120s KV cache)
  if (path === "/api/v1/admin/miss-report" && method === "GET") {
    const u = new URL(request.url);
    const kvKey = `miss:v2:${u.searchParams.toString()}`;
    if (env.SO_CACHE) {
      const hit = await env.SO_CACHE.get(kvKey).catch(() => null);
      if (hit) return new Response(hit, { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Cache": "HIT-KV" } });
    }
    const resp = await handleMissReport(request, env);
    if (resp.status === 200 && env.SO_CACHE) {
      const txt = await resp.clone().text();
      await env.SO_CACHE.put(kvKey, txt, { expirationTtl: 120 }).catch(() => {});
    }
    return resp;
  }
  if (path.startsWith("/api/v1/admin/miss-report/") && path.endsWith("/reason")) {
    const empId = decodeURIComponent(path.slice("/api/v1/admin/miss-report/".length, -"/reason".length)).trim();
    if (method === "PUT") {
      const body = await request.json().catch(() => ({}));
      const start = body.start || formatIctDate();
      const end = body.end || start;
      const reason = String(body.reason || "").trim();
      const key = `miss_reason_override:${start}:${end}:${empId}`;
      const after = { employee_id: empId, start, end, reason, cleared: !reason, updated_by: actor, updated_at: formatIctIso() };
      await putState(db, key, after);
      return jsonResp(after);
    }
    if (method === "DELETE") {
      const url = new URL(request.url);
      const start = url.searchParams.get("start") || formatIctDate();
      const end = url.searchParams.get("end") || start;
      const key = `miss_reason_override:${start}:${end}:${empId}`;
      const after = { employee_id: empId, start, end, reason: "", cleared: true, updated_by: actor, updated_at: formatIctIso() };
      await putState(db, key, after);
      return jsonResp(after);
    }
  }
  if (path === "/api/v1/admin/reasons" && method === "GET") {
    const url = new URL(request.url);
    const today = formatIctDate();
    const start = url.searchParams.get("start") || url.searchParams.get("day") || today;
    const end = url.searchParams.get("end") || start;
    const states = await getStatesByPrefix(db, "reason_review:");
    const rows = Object.values(states)
      .filter((x) => x && String(x.date || "") >= start && String(x.date || "") <= end &&
        eventSalesChannel(x, { title: x.group }) === channel)
      .sort((a, b) => String(b.recorded_at || "").localeCompare(String(a.recorded_at || "")));
    return jsonResp({
      date: start,
      start,
      end,
      received: rows.length,
      with_reason: rows.filter((x) => x.is_reason === true).length,
      not_reason: rows.filter((x) => x.is_reason === false).length,
      needs_review: rows.filter((x) => x.is_reason === null || x.is_reason === undefined).length,
      items: rows,
    });
  }
  if (path === "/api/v1/admin/reasons/users" && method === "GET") {
    const url = new URL(request.url);
    const today = formatIctDate();
    const start = url.searchParams.get("start") || url.searchParams.get("day") || today;
    const end = url.searchParams.get("end") || start;
    const regF = (url.searchParams.get("region") || "").trim().toUpperCase() || null;
    const dlrF = (url.searchParams.get("dealer") || "").trim().toUpperCase() || null;
    const states = await getStatesByPrefix(db, "reason_review:");
    const byUser = new Map();
    for (const x of Object.values(states)) {
      if (!x) continue;
      const d = String(x.date || "");
      if (d < start || d > end) continue;
      const reg = String(x.region || "").trim().toUpperCase();
      const dlr = String(x.dealer || "").trim().toUpperCase();
      if (regF && reg !== regF) continue;
      if (dlrF && dlr !== dlrF) continue;
      const key = String(x.employee_id || x.telegram_id || x.name || "");
      if (!key) continue;
      let cur = byUser.get(key);
      if (!cur) {
        cur = {
          employee_id: x.employee_id || "",
          telegram_id: x.telegram_id || null,
          name: x.name || "—",
          region: reg,
          dealer: dlr,
          reply_count: 0,
          has_reason: false,
          lines: [],
        };
        byUser.set(key, cur);
      }
      cur.reply_count += 1;
      const txt = String(x.text || x.reason || "").trim();
      if (txt) {
        cur.has_reason = true;
        if (!cur.lines.includes(txt)) cur.lines.push(txt);
      }
    }
    const items = [...byUser.values()].map((u) => ({
      employee_id: u.employee_id,
      telegram_id: u.telegram_id,
      name: u.name,
      region: u.region,
      dealer: u.dealer,
      reply_count: u.reply_count,
      has_reason: u.has_reason,
      summary: u.lines.join("\n"),
    }));
    return jsonResp({ start, end, date: start, count: items.length, items });
  }

  // First Check Alerts
  if (path === "/api/v1/admin/first-check-alerts" && method === "GET") return handleFirstCheckAlerts(env);

  // Dealers
  if (path === "/api/v1/admin/dealers" && method === "GET") return jsonResp({ items: await loadDealers(db) });
  if (path.startsWith("/api/v1/admin/dealers/") && path.endsWith("/origin") && method === "PUT") {
    const dealerKey = decodeURIComponent(path.slice("/api/v1/admin/dealers/".length, -"/origin".length)).toUpperCase();
    const body = await request.json().catch(() => ({}));
    if (!isCambodiaCoord(body.latitude, body.longitude)) return errResp("Coordinates must be inside Cambodia.", 422);
    const after = { lat: Number(body.latitude), lon: Number(body.longitude), updated_by: "dashboard", updated_at: formatIctIso() };
    await putState(db, `dealer_origin:${dealerKey}`, after);
    return jsonResp({ dealer_key: dealerKey, ...after });
  }

  // Settings & Holidays
  if (path === "/api/v1/admin/settings" && method === "GET") return jsonResp(await buildSettingsPayload(db));
  if (path === "/api/v1/admin/settings" && method === "PATCH") {
    const body = await request.json().catch(() => ({}));
    const nowIso = formatIctIso();
    if (body.automation_enabled !== undefined && body.automation_enabled !== null) {
      await putState(db, "bot_automation_v1", { enabled: Boolean(body.automation_enabled), paused_until: null, changed_by: adminUid, changed_at: nowIso });
    }
    if (body.alert_interval_minutes !== undefined && body.alert_interval_minutes !== null) {
      await putState(db, "alert_interval_minutes", { minutes: Number(body.alert_interval_minutes), changed_by: adminUid, changed_at: nowIso });
    }
    if (body.working_days && typeof body.working_days === "object") {
      const cur = await getWorkingDays(db);
      for (const k of WEEKDAY_KEYS) if (body.working_days[k] !== undefined) cur[k] = Boolean(body.working_days[k]);
      await putState(db, "working_days_v1", { ...cur, changed_by: adminUid, changed_at: nowIso });
    }
    if (body.khmer_holidays_pause !== undefined && body.khmer_holidays_pause !== null) {
      await putState(db, "khmer_holidays_v1", { pause_on_holidays: Boolean(body.khmer_holidays_pause), changed_by: adminUid, changed_at: nowIso });
    }
    const qKeys = ["wrong_plan", "over_10km", "reason_acknowledgement", "missing_report_followup", "missing_report_alerts"];
    if (qKeys.some((k) => body[k] !== undefined)) {
      const q = await getQuestionSettings(db);
      for (const k of qKeys) if (body[k] !== undefined && body[k] !== null) q[k] = Boolean(body[k]);
      await putState(db, "question_settings_v1", { ...q, changed_by: adminUid });
    }
    const after = await buildSettingsPayload(db);
    await writeAudit(db, actor, "update", "settings", "global", null, body);
    return jsonResp(after);
  }
  if (path === "/api/v1/admin/settings/holidays" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    if (!body.date || !body.name) return errResp("Date and holiday name required.", 422);
    const custom = await getState(db, "khmer_holidays_custom_v1", {});
    const added = { ...(custom.added || {}) };
    const removed = new Set(custom.removed || []);
    if (body.old_date && body.old_date !== body.date) {
      delete added[body.old_date];
      if (DEFAULT_CAMBODIA_HOLIDAYS[body.old_date]) removed.add(body.old_date);
    }
    removed.delete(body.date);
    added[body.date] = String(body.name).trim();
    await putState(db, "khmer_holidays_custom_v1", { added, removed: [...removed].sort(), changed_by: adminUid, changed_at: formatIctIso() });
    return jsonResp({ holidays: await listKhmerHolidays(db), automation: await getBotControl(db) });
  }
  if (path.startsWith("/api/v1/admin/settings/holidays/") && method === "DELETE") {
    const iso = decodeURIComponent(path.slice("/api/v1/admin/settings/holidays/".length)).trim();
    const custom = await getState(db, "khmer_holidays_custom_v1", {});
    const added = { ...(custom.added || {}) };
    const removed = new Set(custom.removed || []);
    delete added[iso];
    if (DEFAULT_CAMBODIA_HOLIDAYS[iso]) removed.add(iso);
    await putState(db, "khmer_holidays_custom_v1", { added, removed: [...removed].sort(), changed_by: adminUid, changed_at: formatIctIso() });
    return jsonResp({ holidays: await listKhmerHolidays(db), automation: await getBotControl(db) });
  }

  // Telegram Connections
  if (path === "/api/v1/admin/telegram" && method === "GET") {
    const [gRes, rCnt, pCnt, cChat, horecaGroups] = await Promise.all([
      db.prepare("SELECT id AS chat_id, title, code, topic AS topic_id, active FROM so_groups_v1 ORDER BY code, id").all(),
      db.prepare("SELECT COUNT(*) AS c FROM so_roster_v1 WHERE active = 1").first(),
      db.prepare("SELECT COUNT(*) AS c FROM so_events_v1 WHERE kind = 'pin'").first(),
      getCentralChatId(db, env),
      getStatesByPrefix(db, HORECA_GROUP_PREFIX),
    ]);
    const topics = {};
    for (const k of TOPIC_CATEGORIES) topics[k] = await getCentralTopicId(db, env, k);
    return jsonResp({
      groups: [
        ...(gRes.results || []).filter(g => !horecaGroups[HORECA_GROUP_PREFIX + g.chat_id]).map(g => ({
          ...g, active: Boolean(g.active), channel: horecaGroupInfo(g.title, g.code) ? HORECA : GT,
        })),
        ...Object.values(horecaGroups).filter(g => g.id).map(g => ({
          chat_id: g.id, title: g.title, code: [g.region, ...(g.dealers || [])].filter(Boolean).join("-"),
          region: g.region, dealer: g.dealer, topic_id: g.topic || null, active: g.active !== false, channel: HORECA,
        })),
      ],
      central_chat_id: cChat,
      topics,
      roster_count: Number(rCnt?.c || 0),
      location_count: Number(pCnt?.c || 0),
      scopes: Object.entries(DEALER_REGIONS).map(([d, r]) => `${r}-${d}`).sort(),
    });
  }
  if (path === "/api/v1/admin/telegram/groups" && method === "PUT") {
    const body = await request.json().catch(() => ({}));
    const chat = await tgCall(env, "getChat", { chat_id: Number(body.chat_id) }).catch(() => ({ title: body.code }));
    const horeca = horecaGroupInfo(chat.result?.title || chat.title, body.code);
    if (horeca && Number(body.chat_id)) {
      await putState(db, HORECA_GROUP_PREFIX + body.chat_id, { ...horeca, id: Number(body.chat_id), topic: body.topic_id || null, active: true });
      return jsonResp({ saved: true, channel: HORECA, chat_id: Number(body.chat_id), code: String(body.code || "").toUpperCase() });
    }
    await db
      .prepare("INSERT INTO so_groups_v1 (id, title, code, topic, test_uids, active) VALUES (?, ?, ?, ?, '[]', 1) ON CONFLICT(id) DO UPDATE SET title=excluded.title, code=excluded.code, topic=excluded.topic, active=1")
      .bind(Number(body.chat_id), chat.title || body.code, String(body.code).toUpperCase(), body.topic_id || null)
      .run();
    return jsonResp({ saved: true, chat_id: Number(body.chat_id), code: String(body.code).toUpperCase() });
  }
  if (path === "/api/v1/admin/telegram/central" && method === "PUT") {
    const body = await request.json().catch(() => ({}));
    await putState(db, "central_alert_chat", { chat_id: Number(body.chat_id), registered_by: actor, registered_at: formatIctIso() });
    for (const [k, v] of Object.entries(body.topics || {})) {
      if (TOPIC_CATEGORIES.includes(k)) await putState(db, `central_topic:${k}`, { topic_id: Number(v || 0), registered_by: actor, registered_at: formatIctIso() });
    }
    return jsonResp({ saved: true, chat_id: Number(body.chat_id) });
  }
  if (path === "/api/v1/admin/telegram/refresh-webhook" && method === "POST") {
    const origin = new URL(request.url).origin;
    const webhookUrl = `${origin}/telegram/webhook`;
    const payload = {
      url: webhookUrl,
      allowed_updates: ["message", "edited_message", "callback_query"],
      ...(env.TELEGRAM_WEBHOOK_SECRET ? { secret_token: env.TELEGRAM_WEBHOOK_SECRET } : {}),
    };
    const res = await tgCall(env, "setWebhook", payload);
    const info = await tgCall(env, "getWebhookInfo", {});
    return jsonResp({ ok: true, setWebhook: res, webhookInfo: { url: info.url, allowed_updates: info.allowed_updates, pending_update_count: info.pending_update_count } });
  }

  // Tunnel & History Recovery endpoints
  if (path === "/api/v1/admin/tunnel") {
    const origin = new URL(request.url).origin;
    return jsonResp({ active: true, public_url: origin, message: "Live on Cloudflare Workers Edge HTTPS (no ngrok required)." });
  }
  if (path === "/api/v1/admin/history-recovery/status") {
    let kvQueued = null;
    let moreQueued = null;
    if (env.SO_CACHE) {
      try {
        const listed = await env.SO_CACHE.list({ prefix: "kv_queue:", limit: 1000 });
        kvQueued = (listed?.keys || []).length;
        moreQueued = listed.list_complete === false;
      } catch {}
    }
    const [kvReplay, telethon, backupFailure, delivery] = await Promise.all([
      getState(db, "recovery:last_kv_replay", null).catch(() => null),
      getState(db, "recovery:last_telethon", null).catch(() => null),
      latestBackupFailure(db),
      telegramDeliveryStatus(env, tgCall),
    ]);
    return jsonResp({
      runtime: "cloudflare-workers",
      configured: Boolean(env.SO_CACHE),
      auto_enabled: Boolean(env.SO_CACHE),
      kv_queued: kvQueued,
      more_queued: moreQueued,
      status: "Cloudflare checks the queue every five minutes. Telethon recovery runs separately.",
      last_run: telethon,
      last_kv_replay: kvReplay,
      last_backup_failure: backupFailure,
      telegram_delivery: delivery,
    });
  }
  if (path === "/api/v1/admin/history-recovery/replay-kv" && method === "POST") {
    const { replayKvQueuedEvents } = await import("./cron.js");
    const result = await replayKvQueuedEvents(env, { maxKeys: 500 });
    return jsonResp({ ok: true, ...result });
  }
  if (path === "/api/v1/admin/history-recovery/backfill" && method === "POST") {
    const body = await request.json().catch(() => null);
    const events = Array.isArray(body?.events) ? body.events.map(ev => ({ ...ev,
      data: typeof ev?.data === "string" ? parseJson(ev.data, {}) : ev?.data || {},
    })) : [];
    if (!events.length) return jsonResp({ ok: true, inserted: 0, total: 0 });
    if (events.length > 200) return errResp("Max 200 events per batch.", 400);
    if (events.some(ev => ev.data?.forwarded_at)) {
      const error = await recoveryWorkflowError(request);
      if (error) return errResp(`Forwarded visit corrections require the recovery workflow (${error}).`, 403);
    }
    const stmts = [];
    const groups = new Map();
    const forwardedDates = new Set();
    const forwardedIndexes = [];
    for (const ev of events) {
      const chat = Number(ev.chat || 0);
      const mid = Number(ev.mid || 0);
      const uid = Number(ev.uid || 0);
      const at = String(ev.at || "").trim();
      const kind = String(ev.kind || "").trim();
      if (!chat || !mid || !uid || !at || !kind) continue;
      const data = ev.data;
      const forwardedAt = ev.data?.forwarded_at;
      if (forwardedAt) {
        const timestamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
        if (!timestamp.test(at) || !timestamp.test(forwardedAt) || at > forwardedAt ||
            !["telegram_original", "photo_stamp"].includes(data.visit_time_source) ||
            !["pin", "photo", "form"].includes(kind)) return errResp("Invalid forwarded visit.", 400);
        forwardedDates.add(at.slice(0, 10));
        forwardedDates.add(forwardedAt.slice(0, 10));
        forwardedIndexes.push(stmts.length);
        if (kind === "pin") {
          const result = await evaluatePinPlan(env, at.slice(0, 10), data.person, data.geo || {},
            eventSalesChannel(data), data.outlet_name).catch(() => null);
          data.plan_check = result?.status || null;
          data.plan_issue = result?.issue || null;
        }
      }
      const group = prepareHorecaGroupFromEvent(db, chat, data);
      if (group) groups.set(chat, group);
      const correction = forwardedAt ? `
        ON CONFLICT(chat, mid) DO UPDATE SET uid = excluded.uid, at = excluded.at,
          data = json_patch(json_remove(so_events_v1.data, '$.route'), excluded.data)
        WHERE so_events_v1.kind = excluded.kind
          AND (so_events_v1.at = json_extract(excluded.data, '$.forwarded_at')
            OR json_extract(so_events_v1.data, '$.forwarded_at') = json_extract(excluded.data, '$.forwarded_at')
            OR (so_events_v1.uid = excluded.uid AND so_events_v1.at = json_extract(excluded.data, '$.original_at')))
          AND (json_extract(so_events_v1.data, '$.visit_time_source') IS NOT 'photo_stamp'
            OR json_extract(excluded.data, '$.visit_time_source') = 'photo_stamp')
          AND (so_events_v1.uid <> excluded.uid OR so_events_v1.at <> excluded.at
            OR json_extract(so_events_v1.data, '$.visit_time_source') IS NOT json_extract(excluded.data, '$.visit_time_source')
            OR json_extract(so_events_v1.data, '$.reply') IS NOT json_extract(excluded.data, '$.reply'))` : "";
      stmts.push(
        db
          .prepare(`INSERT ${forwardedAt ? "" : "OR IGNORE"} INTO so_events_v1 (chat, mid, uid, at, kind, data) VALUES (?, ?, ?, ?, ?, ?)${correction}`)
          .bind(chat, mid, uid, at, kind, JSON.stringify({ ...data, recovery_source: "telethon" }))
      );
    }
    if (!stmts.length) return jsonResp({ ok: true, inserted: 0, total: events.length });
    const results = await db.batch([...stmts, ...groups.values()]);
    let inserted = 0;
    for (const r of results.slice(0, stmts.length)) {
      inserted += Number(r?.meta?.changes || 0);
    }
    const forwardedWritten = forwardedIndexes.reduce((n, index) => n + Number(results[index]?.meta?.changes || 0), 0);
    if (forwardedDates.size) {
      const dates = [...forwardedDates];
      for (let i = 0; i < dates.length; i += 15) {
        await Promise.allSettled([clearSnapshotCache(env, GT, dates.slice(i, i + 15)),
          clearSnapshotCache(env, HORECA, dates.slice(i, i + 15))]);
      }
    }
    if (body.complete === true) {
      const dates = [...new Set(events.map(ev => String(ev.at || "").slice(0, 10)).filter(isPlanDate))];
      const received = Number(body.received);
      if (dates.length) {
        await Promise.allSettled([
          clearSnapshotCache(env, GT, dates),
          clearSnapshotCache(env, HORECA, dates),
          putState(db, "recovery:last_telethon", {
            at: formatIctIso(), dates,
            received: Number.isSafeInteger(received) && received >= events.length ? received : events.length,
          }),
        ]);
      }
    }
    return jsonResp({ ok: true, inserted: inserted - forwardedWritten, forwarded_written: forwardedWritten, total: stmts.length });
  }

  // CCTV Master Map Data (0 D1 reads/writes — stored in KV + static asset fallback)
  if (path === "/api/v1/admin/cctv/data" && method === "GET") {
    if (env.SO_CACHE) {
      const cached = (await env.SO_CACHE.get("cctv_master_override_v1")) || (await env.SO_CACHE.get("asset:/static/cctv-master.json"));
      if (cached) {
        return new Response(cached, {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60" },
        });
      }
    }
    if (env.ASSETS) {
      const assetUrl = new URL("/static/cctv-master.json", request.url);
      const res = await env.ASSETS.fetch(new Request(assetUrl));
      if (res.ok) {
        return new Response(res.body, {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" },
        });
      }
    }
    return jsonResp({ updated_at: null, source: "none", total: 0, items: [] });
  }
  if (path === "/api/v1/admin/cctv/upload" && method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body || !Array.isArray(body.items) || !body.items.length) {
      return errResp("Invalid CCTV dataset payload (items array required).", 422);
    }
    const payload = {
      updated_at: formatIctIso(),
      source: String(body.source || "Uploaded CCTV Master"),
      total: body.items.length,
      items: body.items,
    };
    const serialized = JSON.stringify(payload);
    if (env.SO_CACHE) {
      await env.SO_CACHE.put("cctv_master_override_v1", serialized);
    }
    return jsonResp({ ok: true, total: payload.total, updated_at: payload.updated_at, source: payload.source });
  }
  if (path === "/api/v1/admin/cctv/reset" && method === "POST") {
    if (env.SO_CACHE) {
      await env.SO_CACHE.delete("cctv_master_override_v1");
    }
    return jsonResp({ ok: true, reset: true });
  }

  // CCTV Daily Attendance Reports (Morning & Afternoon — 0 D1 usage, stored in KV + static seed fallback)
  const loadCctvAttendanceStore = async () => {
    if (env.SO_CACHE) {
      const cached = await env.SO_CACHE.get("cctv_daily_attendance_v1");
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          if (parsed && Array.isArray(parsed.reports)) return parsed;
        } catch {}
      }
      const syncedSeed = await env.SO_CACHE.get("asset:/static/cctv-attendance-seed.json");
      if (syncedSeed) {
        try {
          const parsed = JSON.parse(syncedSeed);
          if (parsed && Array.isArray(parsed.reports)) return parsed;
        } catch {}
      }
    }
    if (env.ASSETS) {
      const assetUrl = new URL("/static/cctv-attendance-seed.json", request.url);
      const res = await env.ASSETS.fetch(new Request(assetUrl));
      if (res.ok) {
        try {
          const parsed = await res.json();
          if (parsed && Array.isArray(parsed.reports)) return parsed;
        } catch {}
      }
    }
    return { updated_at: null, reports: [] };
  };

  if (path === "/api/v1/admin/cctv/attendance" && method === "GET") {
    const store = await loadCctvAttendanceStore();
    return new Response(JSON.stringify(store), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=30" },
    });
  }

  if (path === "/api/v1/admin/cctv/attendance/upload" && method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body || !body.date) {
      return errResp("Invalid CCTV daily attendance payload (date required).", 422);
    }
    const dateIso = String(body.date || "").trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) {
      return errResp("Date must be in YYYY-MM-DD format.", 422);
    }
    const rawShift = String(body.shift || "morning").trim().toLowerCase();
    const shift = rawShift === "afternoon" || rawShift === "pm" ? "afternoon" : "morning";
    const id = `${dateIso}_${shift}`;
    const details = Array.isArray(body.details) ? body.details : [];
    const buSummary = Array.isArray(body.bu_summary) ? body.bu_summary : [];
    const totalCameras = Math.max(0, Number(body.total_cameras) || 0);
    const notWorking = Math.max(0, Number(body.not_working ?? details.length) || 0);
    const working = Math.max(0, Number(body.working ?? Math.max(0, totalCameras - notWorking)) || 0);

    const record = {
      id,
      date: dateIso,
      shift,
      source: String(body.source || `Daily Attendance (${dateIso} ${shift})`),
      uploaded_at: formatIctIso(),
      reporter: String(body.reporter || "").trim(),
      total_cameras: totalCameras,
      working,
      not_working: notWorking,
      detail_not_working: details.length,
      bu_summary: buSummary,
      details,
    };

    const store = await loadCctvAttendanceStore();
    const existing = Array.isArray(store.reports) ? store.reports.filter((r) => r && r.id !== id) : [];
    existing.push(record);
    const shiftRank = (s) => (s === "morning" ? 0 : 1);
    existing.sort((a, b) => {
      const dc = String(a.date || "").localeCompare(String(b.date || ""));
      if (dc !== 0) return dc;
      return shiftRank(a.shift) - shiftRank(b.shift);
    });
    const trimmed = existing.slice(-180);
    const nextStore = {
      updated_at: formatIctIso(),
      reports: trimmed,
    };
    if (env.SO_CACHE) {
      await env.SO_CACHE.put("cctv_daily_attendance_v1", JSON.stringify(nextStore));
    }
    return jsonResp({ ok: true, report: record, total_reports: trimmed.length, updated_at: nextStore.updated_at });
  }

  if (path === "/api/v1/admin/cctv/attendance/delete" && method === "POST") {
    const body = await request.json().catch(() => null);
    const id = String(body?.id || "").trim();
    if (!id) return errResp("Report id required.", 422);
    const store = await loadCctvAttendanceStore();
    const remaining = (store.reports || []).filter((r) => r && r.id !== id);
    const nextStore = {
      updated_at: formatIctIso(),
      reports: remaining,
    };
    if (env.SO_CACHE) {
      await env.SO_CACHE.put("cctv_daily_attendance_v1", JSON.stringify(nextStore));
    }
    return jsonResp({ ok: true, deleted: id, total_reports: remaining.length });
  }

  if (path === "/api/v1/admin/assets/sync-from-github" && method === "POST") {
    if (!env.SO_CACHE) return errResp("SO_CACHE KV binding not configured.", 500);
    const body = await request.json().catch(() => ({}));
    const ref = String(body?.ref || "main").replace(/[^a-zA-Z0-9._/-]/g, "") || "main";
    const base = `https://raw.githubusercontent.com/phearomITE/SO_Dashboard-/${ref}`;
    const idxResp = await fetch(`${base}/app/static/admin/index.html`);
    if (!idxResp.ok) return errResp(`Failed to fetch index.html from GitHub (${idxResp.status})`, 502);
    const idxHtml = await idxResp.text();
    const jsMatch = idxHtml.match(/\/assets\/(index-[A-Za-z0-9_-]+\.js)/);
    const cssMatch = idxHtml.match(/\/assets\/(index-[A-Za-z0-9_-]+\.css)/);
    const targets = [
      { key: "asset:/index.html", text: idxHtml },
    ];
    const fetchList = [
      { key: "asset:/static/cctv-master.json", url: `${base}/app/static/cctv-master.json` },
      { key: "asset:/static/cctv-attendance-seed.json", url: `${base}/app/static/cctv-attendance-seed.json` },
      { key: "asset:/static/master-so-roster.json", url: `${base}/data/master_so_roster.json` },
      { key: "asset:/static/gp-template-parts.json", url: `${base}/app/static/gp-template-parts.json` },
    ];
    if (jsMatch) fetchList.push({ key: `asset:/assets/${jsMatch[1]}`, url: `${base}/app/static/admin/assets/${jsMatch[1]}` });
    if (cssMatch) fetchList.push({ key: `asset:/assets/${cssMatch[1]}`, url: `${base}/app/static/admin/assets/${cssMatch[1]}` });
    const synced = [];
    for (const item of fetchList) {
      const r = await fetch(item.url);
      if (!r.ok) return errResp(`Failed to fetch ${item.url} (${r.status})`, 502);
      const txt = await r.text();
      targets.push({ key: item.key, text: txt });
    }
    for (const t of targets) {
      await env.SO_CACHE.put(t.key, t.text);
      synced.push({ key: t.key, bytes: t.text.length });
    }
    return jsonResp({ ok: true, ref, synced });
  }

  // Audit Log
  if (path === "/api/v1/admin/audit" && method === "GET") {
    const { results } = await db.prepare("SELECT * FROM dashboard_audit_v1 ORDER BY id DESC LIMIT 100").all();
    return jsonResp({ items: results || [] });
  }

  return null;
}
