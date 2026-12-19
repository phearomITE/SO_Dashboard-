// Live Map Check In & Dashboard Snapshot APIs (100% parity with app/dashboard.py).

import {
  addDaysIso,
  annualLeaveRosterRow,
  daysBetweenIso,
  EXCLUDED_CHAT_IDS,
  formatDateDMY,
  formatIctDate,
  formatTime12h,
  getState,
  getStatesByPrefix,
  isAutoAlActive,
  isReadSaverActive,
  isTestGroup,
  nowIctDate,
  parseIctTimestamp,
  parseJson,
  readAnnualLeaveRows,
  weekdayPy,
} from "./db.js";
import {
  DEALER_REGIONS,
  haversineKm,
  isCambodiaCoord,
  normalizePosition,
  parseFormFields,
} from "./rules.js";
import { dashboardSnapshotPrefix, eventSalesChannel, GT, HORECA, horecaGroupInfo, HORECA_GROUP_PREFIX, loadHorecaRoster, requestSalesChannel, resolveHorecaRosterItem } from "./sales_channel.js";
import { planKeys, readPlanDays, readPlanTargetsForDate } from "./plan_store.js";

function jsonResp(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

export async function loadDealers(db) {
  const master = await getState(db, "cf_dealers_master", { items: [] });
  const items = Array.isArray(master.items) ? master.items.map((x) => ({ ...x })) : [];
  const overrides = await getStatesByPrefix(db, "dealer_origin:");
  for (const row of items) {
    const ov = overrides[`dealer_origin:${row.dealer_key}`];
    if (ov && isCambodiaCoord(ov.lat, ov.lon)) {
      row.latitude = Number(ov.lat);
      row.longitude = Number(ov.lon);
      row.origin_source = "dashboard_override";
    } else {
      row.origin_source = "master_file";
    }
  }
  return items;
}

const SNAPSHOT_CACHE = new Map();

function savedSnapshotKey(channel, start, end) {
  const scope = channel === HORECA ? "channel=horeca&" : "";
  return `api_fb:/api/v1/dashboard/snapshot?${scope}end=${end}&start=${start}`;
}

function snapshotResponse(snapshot, cache, saved = false) {
  if (snapshot.channel !== HORECA && !snapshot.active_gt_roster_scope) {
    const byUid = new Map();
    const byEmployee = new Map();
    for (const row of snapshot.roster || []) {
      if (row.telegram_id && !byUid.has(Number(row.telegram_id))) byUid.set(Number(row.telegram_id), row);
      if (row.employee_id) byEmployee.set(row.employee_id, row);
    }
    const checkins = (snapshot.checkins || []).map(pin => {
      const member = byUid.get(Number(pin.telegram_id)) || byEmployee.get(pin.employee_id);
      return member
        ? { ...pin, active_gt_member: true, employee_id: member.employee_id, region: member.region, dealer: member.dealer }
        : { ...pin, active_gt_member: false };
    });
    snapshot = {
      ...snapshot,
      active_gt_roster_scope: true,
      checkins,
    };
  }
  return jsonResp(saved ? { ...snapshot, data_source: "cloudflare_kv_cache", quota_fallback: true } : snapshot, 200, {
    "X-Snapshot-Cache": cache,
    ...(saved ? { "X-Quota-Fallback": "kv-snapshot" } : {}),
  });
}

export async function clearSnapshotCache(env, channel = GT, affectedDates = []) {
  SNAPSHOT_CACHE.clear();
  if (env?.SO_CACHE) {
    const todayIso = formatIctDate();
    const dates = [...new Set([todayIso, ...affectedDates])].slice(0, 16);
    const scope = channel === HORECA ? "channel=horeca&" : "";
    await Promise.all(dates.flatMap(day => [
      env.SO_CACHE.delete(`${dashboardSnapshotPrefix(channel)}${day}:${day}:${todayIso}`).catch(() => {}),
      env.SO_CACHE.delete(`api_fb:/api/v1/dashboard/snapshot?${scope}end=${day}&start=${day}`).catch(() => {}),
    ]));
  }
}

export async function handleDashboardSnapshot(request, env) {
  const db = env.DB;
  const url = new URL(request.url);
  const channel = requestSalesChannel(request);
  const keys = planKeys(channel);
  const nowD = nowIctDate();
  const todayIso = formatIctDate(nowD);

  let winStart = url.searchParams.get("start") || url.searchParams.get("day") || todayIso;
  let winEnd = url.searchParams.get("end") || winStart;
  if (winEnd < winStart) winEnd = winStart;
  if (daysBetweenIso(winStart, winEnd) > 31) winStart = addDaysIso(winEnd, -31);
  const selected = winEnd;

  const cacheKey = `${dashboardSnapshotPrefix(channel)}${winStart}:${winEnd}:${todayIso}`;
  const savedKey = savedSnapshotKey(channel, winStart, winEnd);
  const cacheTtlSec = isReadSaverActive() ? 600 : winEnd >= todayIso ? 300 : 1800;
  const cacheTtlMs = cacheTtlSec * 1000;
  const cached = SNAPSHOT_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.ts < cacheTtlMs) {
    return snapshotResponse(cached.snapshot, "HIT-MEM");
  }

  let savedSnapshot = null;
  if (env.SO_CACHE) {
    try {
      const raw = await env.SO_CACHE.get(savedKey) || await env.SO_CACHE.get(cacheKey);
      const snapshot = parseJson(raw, null);
      if (snapshot && (snapshot.channel || GT) === channel && snapshot.start_date === winStart && snapshot.end_date === winEnd) {
        savedSnapshot = snapshot;
      }
      const captured = Date.parse(savedSnapshot?.snapshot_as_of || "");
      if (Number.isFinite(captured) && Date.now() - captured < cacheTtlMs) {
        if (SNAPSHOT_CACHE.size >= 8) SNAPSHOT_CACHE.clear();
        SNAPSHOT_CACHE.set(cacheKey, { ts: captured, snapshot: savedSnapshot });
        return snapshotResponse(savedSnapshot, "HIT-KV");
      }
    } catch {
      // Non-fatal
    }
  }

  try {
    return await buildDashboardSnapshot(env, { db, channel, keys, nowD, todayIso, winStart, winEnd, selected, cacheKey, savedKey });
  } catch (error) {
    if (savedSnapshot) return snapshotResponse(savedSnapshot, "SAVED", true);
    throw error;
  }
}

async function buildDashboardSnapshot(env, { db, channel, keys, nowD, todayIso, winStart, winEnd, selected, cacheKey, savedKey }) {
  const startTs = `${winStart} 00:00:00`;
  const endTs = `${addDaysIso(winEnd, 1)} 00:00:00`;
  const rangeDays = daysBetweenIso(winStart, winEnd) + 1;
  const salesGroups = await getStatesByPrefix(db, HORECA_GROUP_PREFIX);
  const horecaIds = Object.values(salesGroups).map(group => Number(group.id)).filter(Boolean);
  const groupFilter = channel === HORECA
    ? ` AND chat IN (SELECT value FROM json_each(?))`
    : "";
  const scope = channel === HORECA ? [JSON.stringify(horecaIds)] : [];

  const [
    groupsRes,
    rosterRes,
    pinsRes,
    formsRes,
    leaveRows,
    missingRes,
    planDatesState,
    planTargetsState,
    dealers,
    latestRes,
    horecaRoster,
  ] = await Promise.all([
    db.prepare("SELECT id, title, code, active FROM so_groups_v1").all(),
    channel === HORECA ? Promise.resolve({ results: [] }) :
      db.prepare("SELECT employee, uid, name, username, region, dealer, position, active, source FROM so_roster_v1 WHERE active = 1 ORDER BY region, dealer, name, employee").all(),
    db.prepare(`SELECT id, chat, mid, uid, at, data FROM so_events_v1 WHERE kind = 'pin' AND at >= ? AND at < ?${groupFilter} ORDER BY at, uid, mid`).bind(startTs, endTs, ...scope).all(),
    rangeDays <= 2
      ? db.prepare(`SELECT chat, mid, uid, at, kind, json_extract(data, '$.text') AS txt FROM so_events_v1 WHERE kind IN ('photo','form') AND at >= ? AND at < ?${groupFilter} ORDER BY at, mid`).bind(startTs, endTs, ...scope).all()
      : Promise.resolve({ results: [] }),
    readAnnualLeaveRows(db, startTs, endTs),
    db.prepare(`SELECT id, chat, uid, start, end, reason, reason_at, person FROM so_missing_v1 WHERE start >= ? AND start < ? AND alert_mid IS NOT NULL${groupFilter} ORDER BY start DESC, id DESC`).bind(startTs, endTs, ...scope).all(),
    channel === GT ? getState(db, "plan_dates", {}) : Promise.resolve({}),
    readPlanTargetsForDate(db, keys, selected),
    loadDealers(db),
    channel === GT
      ? db.prepare("SELECT substr(at, 1, 10) AS latest_day FROM so_events_v1 WHERE kind = 'pin' AND chat != -1004303041907 AND COALESCE(json_extract(data, '$.sales_channel'), 'gt') = 'gt' ORDER BY at DESC LIMIT 1").first()
      : horecaIds.length
        ? db.prepare("SELECT substr(MAX(at), 1, 10) AS latest_day FROM so_events_v1 WHERE kind = 'pin' AND chat IN (SELECT value FROM json_each(?))").bind(scope[0]).first()
        : Promise.resolve(null),
    channel === HORECA ? loadHorecaRoster(db) : Promise.resolve([]),
  ]);

  const groupById = new Map();
  const excludedChats = new Set(EXCLUDED_CHAT_IDS);
  let registeredGroups = 0;
  for (const g of groupsRes.results || []) {
    const id = Number(g.id);
    groupById.set(id, g);
    if (isTestGroup(g.title, g.code)) excludedChats.add(id);
    else if (g.active && channel === GT && !horecaGroupInfo(g.title, g.code)) registeredGroups++;
  }
  for (const g of Object.values(salesGroups)) {
    if (!g.id) continue;
    const id = Number(g.id);
    const wasKnown = groupById.has(id);
    groupById.set(id, { ...groupById.get(id), ...g, id, sales_channel: HORECA });
    if (channel === HORECA) registeredGroups++;
    else if (wasKnown && !horecaGroupInfo(g.title)) registeredGroups = Math.max(0, registeredGroups - 1);
  }

  const channelRoster = channel === HORECA
    ? horecaRoster.filter(r => r.active !== false).map(r => ({
        employee: r.employee_id, uid: r.telegram_id, name: r.real_name, username: r.username, region: r.region, dealer: r.dealer, position: r.position,
      }))
    : rosterRes.results || [];

  const rosterRows = [];
  const rosterByUid = new Map();
  const rosterByEmp = new Map();
  for (const r of channelRoster) {
    const pos = normalizePosition(r.position);
    if (pos !== "SO" && pos !== "SS") continue;
    const item = {
      employee_id: String(r.employee || "").trim(),
      telegram_id: r.uid ? Number(r.uid) : null,
      real_name: String(r.name || "").trim(),
      username: String(r.username || "").trim(),
      region: String(r.region || "").trim().toUpperCase(),
      dealer: String(r.dealer || "").trim().toUpperCase(),
      position: pos,
    };
    rosterRows.push(item);
    if (item.employee_id) rosterByEmp.set(item.employee_id, item);
    if (item.telegram_id && !rosterByUid.has(item.telegram_id)) rosterByUid.set(item.telegram_id, item);
  }

  // Index nearby photos & forms by (chat, uid, date) for outlet_name and open_image lookup
  const mediaByKey = new Map();
  for (const ev of formsRes.results || []) {
    const cid = Number(ev.chat);
    if (excludedChats.has(cid)) continue;
    const k = `${cid}:${ev.uid}:${String(ev.at).slice(0, 10)}`;
    if (!mediaByKey.has(k)) mediaByKey.set(k, []);
    const txt = String(ev.txt || "");
    const outlet = txt && /Outlet\s*Nam(?:e)?\s*[:៖]/i.test(txt) ? (parseFormFields(txt)["outlet name"] || "") : "";
    mediaByKey.get(k).push({
      mid: Number(ev.mid),
      kind: ev.kind,
      ms: parseIctTimestamp(ev.at)?.getTime() || 0,
      outlet,
    });
  }

  const dealerCoords = new Map();
  for (const d of dealers) {
    if (d.dealer && isCambodiaCoord(d.latitude, d.longitude)) {
      dealerCoords.set(String(d.dealer).toUpperCase(), [Number(d.latitude), Number(d.longitude)]);
    }
  }

  const nowMs = nowD.getTime();
  const checkins = [];
  let recoveredCheckins = 0;
  const pointOrderMap = new Map();
  const prevCoordByPath = new Map();

  for (const ev of pinsRes.results || []) {
    const cid = Number(ev.chat);
    const grp = groupById.get(cid);
    if (excludedChats.has(cid) || (grp && isTestGroup(grp.title, grp.code))) continue;
    const d = parseJson(ev.data, {});
    if (eventSalesChannel(d, grp) !== channel) continue;
    if (!isCambodiaCoord(d.lat, d.lon)) continue;
    const lat = Number(d.lat),
      lon = Number(d.lon);
    const uid = Number(ev.uid);
    const pjson = d.person || {};
    const inferred = channel === HORECA
      ? resolveHorecaRosterItem(horecaRoster, { uid, username: pjson.username, name: pjson.name, region: grp?.region })
      : null;
    const r = rosterByUid.get(uid) || rosterByEmp.get(String(pjson.employee || inferred?.employee_id || "").trim());
    const pos = normalizePosition(r?.position || pjson.position || "SO");
    if (pos === "HEAD OF SALES" || pos === "AREA SALES MANAGER") continue;
    if (d.recovery_source === "kv" || d.recovery_source === "telethon") recoveredCheckins++;

    const gCode = String(grp?.code || "");
    const [gReg, gDlr] = gCode.includes("-") ? gCode.split("-", 2) : ["", ""];
    const dlr = String(r?.dealer || pjson.dealer || grp?.dealer || gDlr || "").trim().toUpperCase();
    const reg = String(r?.region || (channel === GT && DEALER_REGIONS[dlr]) || pjson.region || grp?.region || gReg || "").trim().toUpperCase();
    const dateKey = String(ev.at).slice(0, 10);
    const pathId = `${uid}-${dateKey.replace(/-/g, "")}`;
    const order = (pointOrderMap.get(pathId) || 0) + 1;
    pointOrderMap.set(pathId, order);

    const pinMs = parseIctTimestamp(ev.at)?.getTime() || 0;
    const media = mediaByKey.size ? (mediaByKey.get(`${cid}:${uid}:${dateKey}`) || []) : [];
    let bestPhotoMid = null,
      bestPhotoDiff = Infinity;
    let bestOutlet = String(d.outlet_name || ""),
      bestFormDiff = Infinity;
    for (const m of media) {
      if (d.reply && Number(d.reply) === m.mid && m.kind === "photo") {
        bestPhotoMid = m.mid;
        bestOutlet = m.outlet || bestOutlet;
        break;
      }
      const diff = Math.abs(m.ms - pinMs);
      if (diff > 1800 * 1000) continue;
      if (m.kind === "photo" && diff < bestPhotoDiff) {
        bestPhotoDiff = diff;
        bestPhotoMid = m.mid;
      }
      if (!d.outlet_name && m.outlet && diff < bestFormDiff) {
        bestFormDiff = diff;
        bestOutlet = m.outlet;
      }
    }

    const geo = d.geo || {};
    const province = String(geo.province || "").trim();
    const district = String(geo.district || "").trim();
    const commune = String(geo.commune || "").trim();
    const village = String(geo.village || "").trim();
    const communeCode = String(geo.commune_code || "").trim();
    const fullAddress = [village, commune, district, province].filter(Boolean).join(" / ");

    // Sequential positive distance calculation
    const prevPt = prevCoordByPath.get(pathId) || dealerCoords.get(dlr) || null;
    const hv = prevPt ? haversineKm(prevPt[0], prevPt[1], lat, lon) : null;
    const storedKm = Number(d.route?.distance_km);
    const isBogusDealerLeg = order > 1 && String(d.route?.kind || "") === "dealer_to_first";
    const isOutlierKm = hv !== null && Number.isFinite(storedKm) && storedKm > Math.max(0.5, hv * 3.0);
    let finalKm = 0.01;
    if (!isBogusDealerLeg && !isOutlierKm && Number.isFinite(storedKm) && storedKm > 0) {
      finalKm = hv !== null && hv < 0.05 && storedKm > 0.5 ? Math.max(0.01, Number(hv.toFixed(2))) : Math.max(0.01, Number(storedKm.toFixed(2)));
    } else if (hv !== null) {
      finalKm = Math.max(0.01, Number((hv < 0.1 ? hv : hv * 1.18).toFixed(2)));
    }
    prevCoordByPath.set(pathId, [lat, lon]);

    let activityStatus = "Historical";
    if (dateKey === todayIso) {
      activityStatus = nowMs - pinMs <= 30 * 60 * 1000 ? "Active" : "Inactive";
    }
    const username = String(r?.username || pjson.username || "").replace(/^@/, "").trim();
    const absCid = String(Math.abs(cid));
    const linkCid = absCid.startsWith("100") ? absCid.slice(3) : absCid;

    checkins.push({
      pin_id: ev.id,
      point_key: String(ev.id),
      date_key: dateKey,
      pin_at: String(ev.at).replace(" ", "T"),
      pin_date: formatDateDMY(dateKey),
      pin_time: formatTime12h(ev.at),
      telegram_id: uid,
      employee_id: r?.employee_id || String(pjson.employee || ""),
      real_name: r?.real_name || String(pjson.name || `User ${uid}`),
      username,
      position: pos,
      ...(channel === GT ? { active_gt_member: Boolean(r) } : {}),
      region: reg,
      dealer: dlr,
      dealer_key: reg && dlr ? `${reg}-${dlr}` : "",
      chat_id: cid,
      group_name: grp?.title || gCode || "",
      latitude: lat,
      longitude: lon,
      outlet_name: bestOutlet,
      province,
      district,
      commune,
      village,
      commune_code: communeCode,
      location_key: communeCode,
      plan_check: String(d.plan_check || ""),
      plan_reason: String(d.plan_issue || ""),
      road_distance_km: finalKm,
      route_leg: String(d.route?.kind || ""),
      full_address: fullAddress,
      pin_source: String(d.pin_source || "telegram_location"),
      recovery_source: d.recovery_source || null,
      path_id: pathId,
      point_order: order,
      activity_status: activityStatus,
      open_map: `https://maps.google.com/maps?q=${lat},${lon}`,
      telegram_user: username ? `https://t.me/${username}` : uid > 0 ? `tg://user?id=${uid}` : "",
      open_image: bestPhotoMid && cid < 0 ? `https://t.me/c/${linkCid}/${bestPhotoMid}` : "",
      image_preview: "",
      open_telegram: cid < 0 ? `https://t.me/c/${linkCid}/${ev.mid}` : "",
    });
  }

  // Leaves + 16:00 PM ICT Auto AL
  const leaves = [];
  const leaveSeen = new Set();
  for (const lv of leaveRows) {
    const r = annualLeaveRosterRow(lv, rosterByUid, channel === GT ? rosterByEmp : null);
    if (!r) continue;
    const lk = `${r.employee_id || r.telegram_id}:${lv.start}`;
    if (leaveSeen.has(lk)) continue;
    leaveSeen.add(lk);
    leaves.push({
      employee_id: r.employee_id,
      telegram_id: r.telegram_id,
      real_name: r.real_name,
      region: r.region,
      dealer: r.dealer,
      position: r.position,
      source: lv.source || "Recorded AL",
      leave_start: String(lv.start).replace(" ", "T"),
      leave_end: String(lv.end).replace(" ", "T"),
    });
  }

  const rosterCheckins = channel === GT ? checkins.filter(c => c.active_gt_member) : checkins;
  const checkedEmps = new Set(rosterCheckins.map(c => c.employee_id).filter(Boolean));
  const checkedUids = new Set(rosterCheckins.filter(c => !c.employee_id).map(c => String(c.telegram_id)).filter(Boolean));
  if (isAutoAlActive(winEnd, nowD) && weekdayPy(winEnd) < 5) {
    const existingLeaveEmps = new Set(leaves.map((l) => l.employee_id).filter(Boolean));
    const existingLeaveUids = new Set(leaves.map((l) => String(l.telegram_id)).filter(Boolean));
    for (const r of rosterRows) {
      if (r.employee_id ? checkedEmps.has(r.employee_id) : checkedUids.has(String(r.telegram_id))) continue;
      if ((r.employee_id && existingLeaveEmps.has(r.employee_id)) || (r.telegram_id && existingLeaveUids.has(String(r.telegram_id)))) continue;
      leaves.push({
        employee_id: r.employee_id,
        telegram_id: r.telegram_id,
        real_name: r.real_name,
        region: r.region,
        dealer: r.dealer,
        position: r.position,
        source: "Auto AL (16:00 ICT)",
        leave_start: `${winStart}T00:00:00`,
        leave_end: `${addDaysIso(winEnd, 1)}T00:00:00`,
      });
    }
  }

  // Missing rows (latest per uid)
  const missingByUid = new Map();
  for (const m of missingRes.results || []) {
    const uid = Number(m.uid);
    if (missingByUid.has(uid) || excludedChats.has(Number(m.chat))) continue;
    const r = rosterByUid.get(uid);
    const p = parseJson(m.person, {});
    if (eventSalesChannel(p, groupById.get(Number(m.chat))) !== channel) continue;
    const pos = normalizePosition(p.position || r?.position || "SO");
    if (pos !== "SO" && pos !== "SS") continue;
    missingByUid.set(uid, {
      telegram_id: uid,
      employee_id: r?.employee_id || String(p.employee || ""),
      real_name: String(p.name || r?.real_name || ""),
      region: String(p.region || r?.region || ""),
      dealer: String(p.dealer || r?.dealer || ""),
      position: pos,
      missing_start: String(m.start).replace(" ", "T"),
      missing_end: String(m.end).replace(" ", "T"),
      summary_reason: m.reason || null,
      reason_at: m.reason_at ? String(m.reason_at).replace(" ", "T") : null,
    });
  }
  const missingRows = [...missingByUid.values()];

  let dayRows = await getState(db, keys.byDay + selected, null);
  const plansByDate = rangeDays > 1 ? await readPlanDays(db, keys, winStart, winEnd) : {};
  let effectiveTargets = planTargetsState.targets || [];
  if (dayRows === null && channel === GT && !planTargetsState.dated_cycles) {
    const [rawMeta, cleared] = env.SO_CACHE ? await Promise.all([
      env.SO_CACHE.get("plan_kv:latest").catch(() => null),
      env.SO_CACHE.get("plan_kv:cleared").catch(() => null),
    ]) : [null, null];
    if (rawMeta) {
      effectiveTargets = parseJson(rawMeta, {}).targets || [];
      dayRows = parseJson(await env.SO_CACHE.get(`plan_kv:by_day:${selected}`).catch(() => null), []);
    } else if (cleared !== "1") {
      const batch = planDatesState?.batch || planTargetsState?.batch;
      const query = batch
        ? db.prepare("SELECT employee, data FROM so_plans_v1 WHERE batch = ? AND day = ?").bind(batch, selected)
        : db.prepare("SELECT employee, data FROM so_plans_v1 WHERE day = ?").bind(selected);
      const { results } = await query.all();
      dayRows = (results || []).map(row => ({ ...parseJson(row.data, {}), employee: row.employee }));
    }
  }
  plansByDate[keys.byDay + selected] = dayRows || [];
  const planCommunes = Object.entries(plansByDate).flatMap(([key, rows]) => rows.map(row => ({
    employee_id: row.employee || "", real_name: row.sale_name || "", region: row.region || "", dealer: row.dealer || "",
    planned_district: row.district || "", planned_commune: row.commune || "", planned_commune_code: row.commune_code || "",
    planned_outlet: row.outlet || "", planned_outlet_code: row.outlet_code || "", plan_date: key.slice(keys.byDay.length),
  }))).sort((a, b) => a.employee_id.localeCompare(b.employee_id) || a.plan_date.localeCompare(b.plan_date));

  // Aggregate plan targets by employee
  const targetByEmp = new Map();
  for (const t of effectiveTargets) {
    const emp = String(t.employee_id || "").trim();
    if (!emp) continue;
    if (!targetByEmp.has(emp)) {
      targetByEmp.set(emp, { employee_id: emp, region: t.region || "", dealer: t.dealer || "", ws_ds: 0, horeca: 0, communes: 0, total_outlets: 0 });
    }
    const obj = targetByEmp.get(emp);
    obj.communes += 1;
    obj.ws_ds += Number(t.ws_ds || 0);
    obj.horeca += Number(t.horeca || 0);
    obj.total_outlets = obj.ws_ds + obj.horeca;
  }

  const activeActors = new Set(checkins.map((c) => c.employee_id || String(c.telegram_id)).filter(Boolean));
  const alActors = new Set(leaves.map((l) => l.employee_id || String(l.telegram_id)).filter(Boolean));
  const over10 = checkins.filter((c) => Number(c.road_distance_km || 0) > 10).length;
  const latestDay = latestRes?.latest_day || checkins.at(-1)?.date_key || null;
  const horecaDealerCodes = new Set([
    ...rosterRows.map(row => row.dealer),
    ...checkins.map(row => row.dealer),
    ...Object.values(salesGroups).flatMap(group => group.dealers || [group.dealer]),
  ].filter(Boolean));
  const lastRefresh = checkins.length ? checkins[checkins.length - 1].pin_at : null;

  const payload = {
    channel,
    date: selected,
    start_date: winStart,
    end_date: winEnd,
    current_business_date: todayIso,
    is_live: winEnd >= todayIso,
    data_source: "cloudflare_d1_live",
    snapshot_as_of: new Date(nowMs - 7 * 3600_000).toISOString(),
    active_gt_roster_scope: channel === GT,
    checkins,
    routes: [],
    leaves,
    missing_rows: missingRows,
    plan_communes: planCommunes,
    plan_targets: [...targetByEmp.values()],
    dealers: channel === HORECA ? dealers.filter(dealer => horecaDealerCodes.has(dealer.dealer)) : dealers,
    collection: { registered_groups: registeredGroups, has_received_locations: Boolean(latestDay) },
    roster: rosterRows,
    latest_data_date: latestDay,
    data_status: checkins.length ? "available" : latestDay ? "no_visits_for_date" : "no_collected_visits",
    employees_total: rosterRows.length,
    active_sale: activeActors.size,
    checkin_count: checkins.length,
    recovered_checkin_count: recoveredCheckins,
    missing_count: missingRows.length,
    over_10km_count: over10,
    al_count: alActors.size,
    coverage_master: { provinces: 25, districts: 210, communes: 1652 },
    last_refresh: lastRefresh,
    warehouse: {},
    refresh_seconds: winEnd >= todayIso ? 60 : 120,
  };
  if (SNAPSHOT_CACHE.size >= 8) SNAPSHOT_CACHE.clear();
  SNAPSHOT_CACHE.set(cacheKey, { ts: Date.parse(payload.snapshot_as_of), snapshot: payload });
  if (env.SO_CACHE) {
    try {
      await env.SO_CACHE.put(savedKey, JSON.stringify(payload), { expirationTtl: 7 * 86400 });
    } catch {
      // Non-fatal
    }
  }
  return snapshotResponse(payload, "MISS");
}

export async function handleDashboardRoutes(request, env) {
  const db = env.DB;
  const url = new URL(request.url);
  const channel = requestSalesChannel(request);
  const day = url.searchParams.get("day") || formatIctDate();
  const uid = Number(url.searchParams.get("telegram_id") || 0);
  if (!uid) return jsonResp({ date: day, telegram_id: 0, routes: [] });

  const kvKey = `route_v4:${channel}:${day}:${uid}`;
  if (env.SO_CACHE) {
    const cached = await env.SO_CACHE.get(kvKey).catch(() => null);
    if (cached) {
      return new Response(cached, {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Cache": "HIT-KV" },
      });
    }
  }

  const { results } = await db
    .prepare("SELECT id, chat, mid, uid, at, data FROM so_events_v1 WHERE kind = 'pin' AND uid = ? AND at >= ? AND at < ? ORDER BY at, mid")
    .bind(uid, `${day} 00:00:00`, `${addDaysIso(day, 1)} 00:00:00`)
    .all();

  const pins = [];
  for (const ev of results || []) {
    const d = parseJson(ev.data, {});
    if (eventSalesChannel(d) !== channel) continue;
    const lat = Number(d.lat);
    const lon = Number(d.lon);
    if (!isCambodiaCoord(lat, lon)) continue;
    pins.push({ ev, d, lat, lon, p: d.person || {} });
  }
  if (!pins.length) return jsonResp({ date: day, telegram_id: uid, channel, routes: [] });

  // Resolve dealer origin for the first leg (Dealer -> Pin 1) only
  const firstP = pins[0].p || {};
  const dealerKey = firstP.region && firstP.dealer ? `${firstP.region}-${firstP.dealer}`.toUpperCase() : "";
  let dealerOrigin = null;
  if (dealerKey) {
    const ov = await getState(db, `dealer_origin:${dealerKey}`, null);
    if (ov && isCambodiaCoord(ov.lat, ov.lon)) {
      dealerOrigin = { lat: Number(ov.lat), lon: Number(ov.lon) };
    } else {
      const master = await getState(db, "cf_dealers_master", { items: [] });
      const found = (master.items || []).find((x) => String(x.dealer_key || "").toUpperCase() === dealerKey);
      if (found && isCambodiaCoord(found.latitude, found.longitude)) {
        dealerOrigin = { lat: Number(found.latitude), lon: Number(found.longitude) };
      }
    }
  }

  // Build one clean sequential stop-to-stop roadway route: [Dealer (optional), Pin1, Pin2, ..., PinN]
  // Never jumps back to Dealer mid-day!
  const waypoints = [];
  if (dealerOrigin) waypoints.push({ lat: dealerOrigin.lat, lon: dealerOrigin.lon, isDealer: true });
  for (const pin of pins) waypoints.push({ lat: pin.lat, lon: pin.lon, pin });

  // Fetch OSRM driving route in chunks of up to 45 waypoints (OSRM safe limit)
  const legGeoms = new Array(pins.length).fill(null);
  const legKms = new Array(pins.length).fill(0);
  const CHUNK = 45;
  for (let start = 0; start < waypoints.length - 1; start += CHUNK - 1) {
    const end = Math.min(waypoints.length, start + CHUNK);
    const slice = waypoints.slice(start, end);
    const coordStr = slice.map((w) => `${w.lon},${w.lat}`).join(";");
    try {
      const resp = await fetch(
        `https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&steps=true&continue_straight=false&geometries=geojson`,
        { headers: { "User-Agent": "SO-Alert-Bot/2.0" } }
      );
      if (resp.ok) {
        const data = await resp.json();
        const rt = data.routes?.[0];
        const legs = rt?.legs || [];
        for (let li = 0; li < legs.length; li++) {
          const wpToIdx = start + li + 1;
          const pinIdx = dealerOrigin ? wpToIdx - 1 : wpToIdx;
          if (pinIdx < 0 || pinIdx >= pins.length) continue;
          const leg = legs[li];
          let km = Number((Number(leg.distance || 0) / 1000).toFixed(2));
          const wFrom = slice[li];
          const wTo = slice[li + 1];
          const hv = haversineKm(wFrom.lat, wFrom.lon, wTo.lat, wTo.lon);
          if (hv !== null && hv < 0.05 && km > 0.5) km = Number(hv.toFixed(2));
          legKms[pinIdx] = Math.max(0.01, km);
          const coords = [];
          for (const st of leg.steps || []) {
            for (const c of st.geometry?.coordinates || []) {
              if (!coords.length || coords[coords.length - 1][0] !== c[0] || coords[coords.length - 1][1] !== c[1]) {
                coords.push(c);
              }
            }
          }
          if (coords.length >= 2) legGeoms[pinIdx] = coords;
        }
      }
    } catch {
      // Fallback below
    }
  }

  const routes = [];
  let mapOrder = 0;
  const pathId = `${uid}-${day.replace(/-/g, "")}`;
  for (let segIdx = 0; segIdx < pins.length; segIdx++) {
    const { ev, lat, lon, p } = pins[segIdx];
    const prevWp = segIdx === 0 ? dealerOrigin : { lat: pins[segIdx - 1].lat, lon: pins[segIdx - 1].lon };
    const geom =
      legGeoms[segIdx] ||
      (prevWp ? [[prevWp.lon, prevWp.lat], [lon, lat]] : [[lon, lat]]);
    const km =
      legKms[segIdx] ||
      (prevWp ? Number((haversineKm(prevWp.lat, prevWp.lon, lat, lon) || 0).toFixed(2)) : 0);
    const legKind = segIdx === 0 && dealerOrigin ? "dealer_to_first" : "outlet_to_outlet";
    for (let i = 0; i < geom.length; i++) {
      const [gLon, gLat] = geom[i];
      mapOrder++;
      routes.push({
        pin_id: ev.id,
        date_key: day,
        pin_at: String(ev.at).replace(" ", "T"),
        pin_time: formatTime12h(ev.at),
        telegram_id: uid,
        employee_id: p.employee || "",
        real_name: p.name || "",
        username: p.username || "",
        region: p.region || "",
        dealer: p.dealer || "",
        latitude: Number(gLat),
        longitude: Number(gLon),
        path_id: pathId,
        user_color_key: p.employee || String(uid),
        route_segment: segIdx + 1,
        road_point_order: i + 1,
        point_order: mapOrder,
        is_checkin: i === geom.length - 1,
        road_distance_km: km,
        route_leg: legKind,
      });
    }
  }

  const bodyStr = JSON.stringify({ date: day, telegram_id: uid, channel, routes });
  if (env.SO_CACHE) {
    await env.SO_CACHE.put(kvKey, bodyStr, { expirationTtl: 300 }).catch(() => {});
  }
  return new Response(bodyStr, {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Cache": "MISS" },
  });
}

export async function handleDashboardRoadRoute(request) {
  const url = new URL(request.url);
  const coords = String(url.searchParams.get("coords") || "");
  const cleaned = coords
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.includes(","))
    .join(";");
  if (!cleaned.includes(";")) return jsonResp({ geometry: [], legs_km: [], total_km: null });

  try {
    const resp = await fetch(`https://router.project-osrm.org/route/v1/driving/${cleaned}?overview=full&continue_straight=false&geometries=geojson`, {
      headers: { "User-Agent": "SO-Alert-Bot/2.0" },
    });
    if (!resp.ok) return jsonResp({ geometry: [], legs_km: [], total_km: null });
    const data = await resp.json();
    const rt = data.routes?.[0];
    if (!rt?.geometry?.coordinates) return jsonResp({ geometry: [], legs_km: [], total_km: null });
    const geometry = rt.geometry.coordinates.map(([lon, lat]) => [Number(Number(lat).toFixed(6)), Number(Number(lon).toFixed(6))]);
    const pts = cleaned.split(";").map((p) => {
      const [lonS, latS] = p.split(",");
      return [Number(latS), Number(lonS)];
    });
    const legs_km = (rt.legs || []).map((leg, idx) => {
      let km = Number((Number(leg.distance || 0) / 1000).toFixed(2));
      if (idx + 1 < pts.length) {
        const hv = haversineKm(pts[idx][0], pts[idx][1], pts[idx + 1][0], pts[idx + 1][1]);
        if (hv !== null && hv < 0.05 && km > 0.5) km = Number(hv.toFixed(2));
      }
      return Math.max(0.01, km);
    });
    const total_km = legs_km.length ? Number(legs_km.reduce((a, b) => a + b, 0).toFixed(2)) : Number((Number(rt.distance || 0) / 1000).toFixed(2));
    return jsonResp({ geometry, legs_km, total_km }, 200, { "Cache-Control": "public, max-age=3600" });
  } catch {
    return jsonResp({ geometry: [], legs_km: [], total_km: null });
  }
}

export async function handleAvailableDates(env) {
  const cutoff = `${addDaysIso(formatIctDate(), -30)} 00:00:00`;
  const { results } = await env.DB.prepare(
    `SELECT substr(at, 1, 10) AS date_key, COUNT(*) AS raw_pins, 0 AS warehouse_visits, COUNT(*) AS available_rows
     FROM so_events_v1 WHERE kind = 'pin' AND at >= ? AND chat != -1004303041907
     GROUP BY substr(at, 1, 10) ORDER BY date_key DESC LIMIT 35`
  ).bind(cutoff).all();
  return jsonResp({ dates: results || [] });
}

export async function handleTelegramAvatar(env, telegramId) {
  const uid = Number(telegramId);
  if (!uid || !env.TELEGRAM_BOT_TOKEN) return new Response(null, { status: 404 });
  try {
    const r1 = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getUserProfilePhotos?user_id=${uid}&limit=1`);
    const j1 = await r1.json();
    const photos = j1.ok ? j1.result?.photos?.[0] : null;
    if (!photos?.length) return new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=900" } });
    const best = photos[photos.length - 1];
    const r2 = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(best.file_id)}`);
    const j2 = await r2.json();
    const fp = j2.ok ? j2.result?.file_path : null;
    if (!fp) return new Response(null, { status: 404 });
    const imgResp = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${fp}`);
    if (!imgResp.ok) return new Response(null, { status: 404 });
    return new Response(imgResp.body, {
      headers: {
        "Content-Type": imgResp.headers.get("Content-Type") || "image/jpeg",
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}
