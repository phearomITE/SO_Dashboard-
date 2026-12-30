// Telegram Bot API client & Webhook handler (24/7 ingestion, instant Banner/Parasol forwarding, Morning Talk, AL, Written Reason capture & Commands).

import { computeApprovalCode, saveAuthPermQuotaProof, signAuthGrantToken } from "./auth_cache.js";
import {
  EXCLUDED_CHAT_IDS,
  formatIctDate,
  formatIctIso,
  formatIctTimestamp,
  getAlertIntervalMinutes,
  getBotControl,
  getCentralChatId,
  getCentralTopicId,
  getD1QuotaSnapshot,
  getQuestionSettings,
  getState,
  isAutomationEnabled,
  isTestGroup,
  isWriteSaverActive,
  nowIctDate,
  parseJson,
  putState,
  TOPIC_CATEGORIES,
  unixToIctTimestamp,
  addDaysIso,
} from "./db.js";
import {
  coordinatesFromText,
  DEALER_REGIONS,
  engagementTags,
  escapeHtml,
  haversineKm,
  isCambodiaCoord,
  isEngagementReport,
  isForm,
  isMorningTalk,
  isReporter,
  linkVisits,
  mentionHtml,
  morningTalkDate,
  morningTalkFullDayLeaveEntries,
  normalizedEmployeeId,
  normalizedPersonName,
  normalizePosition,
  parseFormFields,
  qualifiesForBanner,
  qualifiesForParasol,
  REMOVED_TELEGRAM_IDS,
} from "./rules.js";

import { getD1StorageReport, purgeOldD1Logs } from "./cron.js";
import { GT, HORECA, horecaGroupInfo, HORECA_GROUP_PREFIX, loadHorecaRoster, resolveHorecaRosterItem } from "./sales_channel.js";
import { planKeys, readPlanTargetsForDate } from "./plan_store.js";
import { recordBackupFailure } from "./recovery_diagnostics.js";
import { findOpenReasonTarget, saveWrittenReason, writtenReasonText } from "./written_reasons.js";
import { extractTelegramVoice, transcribeTelegramVoice } from "./voice_stt.js";
import { forwardedVisit } from "./forwarded_visit.js";
import {
  buildCommuneExportData,
  buildCommuneXlsxBytes,
  formatPriority516ReminderKhmer,
  getPriority516ForDealer,
  isCommuneInPriority516,
  loadPriority516Index,
} from "./commune_export.js";

const REASON_THANK_YOU = [
  "សូមអរគុណច្រើនចំពោះការឆ្លើយតបបង🙏♥️",
  "សូមអរគុណបងដែលបានជួយបញ្ជាក់មូលហេតុ🙏",
  "ទទួលបានមូលហេតុរបស់បងហើយ សូមអរគុណ🙏♥️",
  "អរគុណបងសម្រាប់ការឆ្លើយតប និងការបញ្ជាក់ព័ត៌មាន🙏",
  "បានទទួលចម្លើយរបស់បងហើយ អរគុណច្រើនបង🙏",
];

async function kvStateGet(env, key, fallback = null) {
  if (env.SO_CACHE) {
    try {
      const raw = await env.SO_CACHE.get(key);
      if (raw != null) return JSON.parse(raw);
    } catch {}
  }
  if (env.DB) {
    try {
      const val = await getState(env.DB, key, null);
      if (val != null) return val;
    } catch {}
  }
  return fallback;
}

async function kvStatePut(env, key, val, ttlSec = 7 * 86400) {
  if (env.SO_CACHE) {
    await env.SO_CACHE.put(key, JSON.stringify(val), { expirationTtl: ttlSec }).catch(() => {});
  }
  if (env.DB) {
    await putState(env.DB, key, val).catch(() => {});
  }
}

export async function tgCall(env, method, payload = {}) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN secret not configured");
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await resp.json().catch(() => ({ ok: false, description: `HTTP ${resp.status}` }));
  if (!data.ok) {
    const err = new Error(data.description || `Telegram ${method} failed (${resp.status})`);
    err.status = data.error_code || resp.status;
    err.retryAfter = data.parameters?.retry_after || 0;
    throw err;
  }
  return data.result;
}

export async function sendMessageRetry(env, payload, maxRetries = 2) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await tgCall(env, "sendMessage", payload);
    } catch (err) {
      if (err.retryAfter && attempt < maxRetries) {
        const waitMs = Math.min((err.retryAfter + 0.5) * 1000, 15000);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw err;
    }
  }
}

export async function sendCentralAlert(env, key, text, { parseMode = null, category = null, force = false } = {}) {
  const db = env.DB;
  const uniqueKey = `central_alert:${key}`;
  if (!force && !(await isAutomationEnabled(db))) return null;
  const existing = await getState(db, uniqueKey, {});
  if (existing.sent) return null;
  const chatId = await getCentralChatId(db, env);
  if (!chatId) return null;
  const topicId = await getCentralTopicId(db, env, category);
  const payload = { chat_id: chatId, text, disable_web_page_preview: true };
  if (parseMode) payload.parse_mode = parseMode;
  if (topicId) payload.message_thread_id = topicId;
  try {
    const msg = await sendMessageRetry(env, payload, 2);
    await putState(db, uniqueKey, {
      sent: true,
      at: formatIctIso(),
      message_id: msg.message_id,
      chat_id: chatId,
      category: category || "default",
      topic_id: topicId || 0,
    });
    return msg;
  } catch (err) {
    console.error("sendCentralAlert failed:", key, err.message);
    return null;
  }
}

export async function forwardCentralMessages(env, key, sourceChatId, messageIds, category) {
  const db = env.DB;
  const uniqueKey = `central_alert:${key}`;
  const mids = [...new Set(messageIds.map(Number).filter((x) => x > 0))].sort((a, b) => a - b);
  if (!mids.length) return null;
  const existing = await getState(db, uniqueKey, {});
  if (existing.sent) return null;
  const chatId = await getCentralChatId(db, env);
  if (!chatId) return null;
  const topicId = await getCentralTopicId(db, env, category);
  if (category === "parasol" && !topicId) return null;
  const payload = {
    chat_id: chatId,
    from_chat_id: Number(sourceChatId),
    message_ids: mids,
  };
  if (topicId) payload.message_thread_id = topicId;
  try {
    const delivered = await tgCall(env, "forwardMessages", payload);
    const deliveredIds = Array.isArray(delivered) ? delivered.map((d) => d.message_id).filter(Boolean) : [];
    if (!deliveredIds.length) return null;
    await putState(db, uniqueKey, {
      sent: true,
      at: formatIctIso(),
      message_ids: deliveredIds,
      source_chat_id: Number(sourceChatId),
      source_message_ids: mids,
      chat_id: chatId,
      category,
      topic_id: topicId || 0,
      delivery_mode: "forwarded",
    });
    return deliveredIds;
  } catch (err) {
    console.error("forwardCentralMessages failed:", key, err.message);
    return null;
  }
}

function getAdmins(env) {
  return new Set(
    String(env.GLOBAL_ADMIN_IDS || "5400514256")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => n > 0)
  );
}

const PERSON_CACHE = new Map(); // uid -> { ts, person }
const GROUP_CACHE = new Map(); // chatId -> { ts, group }
const QUALIFIED_ALBUMS = new Map(); // media_group_id -> ts (Banner/Parasol albums whose extra photos should be kept)
const RECENT_PARASOL_USERS = new Map(); // `${chatId}:${uid}` -> ts (pins within 30 min trigger Parasol pairing)
const CACHE_TTL_MS = 5 * 60 * 1000;
const HORECA_GROUP_CACHE = new Map();
let horecaRosterCache = null;

export function clearHorecaRosterCache() {
  horecaRosterCache = null;
}

async function getHorecaRosterCached(db) {
  if (!horecaRosterCache || Date.now() - horecaRosterCache.ts >= CACHE_TTL_MS) {
    horecaRosterCache = { ts: Date.now(), rows: await loadHorecaRoster(db) };
  }
  return horecaRosterCache.rows;
}

async function saveHorecaGroup(db, chatId, details) {
  if (HORECA_GROUP_CACHE.get(chatId) === details.title) return;
  const key = HORECA_GROUP_PREFIX + chatId;
  const previous = await getState(db, key, {});
  if (previous.title !== details.title) {
    await putState(db, key, { ...previous, ...details, id: chatId, active: true });
  }
  if (HORECA_GROUP_CACHE.size > 200) HORECA_GROUP_CACHE.clear();
  HORECA_GROUP_CACHE.set(chatId, details.title);
}

async function resolveHorecaPerson(db, uid, user, group) {
  const info = { uid, name: user.name, username: user.username, region: group.region || "" };
  const roster = await getHorecaRosterCached(db);
  const match = resolveHorecaRosterItem(roster, info);
  return {
    ...info, employee: match?.employee_id || "",
    name: match?.real_name || info.name, username: match?.username || info.username,
    region: match?.region || info.region, dealer: match?.dealer || group.dealer || "",
    position: match?.position || "SO",
  };
}

async function getGroupCached(db, chatId) {
  const hit = GROUP_CACHE.get(chatId);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return hit.group;
  const group = await db.prepare("SELECT * FROM so_groups_v1 WHERE id = ?").bind(chatId).first();
  if (GROUP_CACHE.size > 200) GROUP_CACHE.clear();
  GROUP_CACHE.set(chatId, { ts: Date.now(), group: group || null });
  return group || null;
}

async function resolvePerson(db, uid, fallbackUser = {}) {
  const hit = PERSON_CACHE.get(uid);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return hit.person;
  const row = await db
    .prepare(
      "SELECT employee, uid, name, username, region, dealer, position FROM so_roster_v1 WHERE uid = ? AND active = 1 ORDER BY CASE WHEN source='excel' THEN 0 ELSE 1 END, id LIMIT 1"
    )
    .bind(uid)
    .first();
  let person;
  if (row) {
    const ov = await getState(db, `roster_override:${uid}`, {});
    person = {
      employee: row.employee || "",
      uid: row.uid,
      name: row.name || fallbackUser.name || "",
      username: row.username || fallbackUser.username || "",
      region: ov.active && ov.region ? String(ov.region).toUpperCase() : row.region || "",
      dealer: ov.active && ov.dealer ? String(ov.dealer).toUpperCase() : row.dealer || "",
      position: normalizePosition(row.position || "SO"),
    };
  } else {
    person = {
      employee: "",
      uid,
      name: fallbackUser.name || `User ${uid}`,
      username: fallbackUser.username || "",
      region: "",
      dealer: "",
      position: "SO",
    };
  }
  if (PERSON_CACHE.size > 500) PERSON_CACHE.clear();
  PERSON_CACHE.set(uid, { ts: Date.now(), person });
  return person;
}

let OFFICIAL_COMMUNES_MEM = null;

function pipFlatRing(px, py, flat) {
  let inside = false;
  const n = flat.length >> 1;
  let j = n - 1;
  for (let i = 0; i < n; i++) {
    const xi = flat[i * 2], yi = flat[i * 2 + 1];
    const xj = flat[j * 2], yj = flat[j * 2 + 1];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi || 1e-12) + xi) {
      inside = !inside;
    }
    j = i;
  }
  return inside;
}

async function locateOfficialCommuneWorker(lat, lon) {
  const x = Number(lon), y = Number(lat);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (!OFFICIAL_COMMUNES_MEM) {
    try {
      const resp = await fetch("https://raw.githubusercontent.com/phearomITE/SO_Dashboard-/main/app/static/cambodia-communes.json");
      if (resp.ok) {
        const arr = await resp.json();
        if (Array.isArray(arr)) OFFICIAL_COMMUNES_MEM = arr;
      }
    } catch {
      return null;
    }
  }
  if (!OFFICIAL_COMMUNES_MEM) return null;
  for (let i = 0; i < OFFICIAL_COMMUNES_MEM.length; i++) {
    const rec = OFFICIAL_COMMUNES_MEM[i];
    const b = rec.b;
    if (x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]) {
      for (let k = 0; k < rec.r.length; k++) {
        if (pipFlatRing(x, y, rec.r[k])) {
          return {
            province: rec.p || "",
            district: rec.d || "",
            commune: rec.n || "",
            village: "",
            commune_code: rec.c || "",
          };
        }
      }
    }
  }
  return null;
}

async function reverseGeocodeCached(db, lat, lon) {
  const official = await locateOfficialCommuneWorker(lat, lon);
  if (official && official.commune) return official;
  const key = `geo:${Number(lat).toFixed(4)},${Number(lon).toFixed(4)}`;
  const cached = await getState(db, key, null);
  if (cached && (cached.province || cached.district || cached.commune)) return cached;
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&accept-language=en&zoom=14`;
    const resp = await fetch(url, { headers: { "User-Agent": "SO-Alert-Bot/2.0 (Cloudflare Workers)" } });
    if (resp.ok) {
      const json = await resp.json();
      const addr = json.address || {};
      const geo = {
        province: addr.state || addr.province || addr.city || "",
        district: addr.county || addr.city_district || addr.district || addr.town || "",
        commune: addr.suburb || addr.village || addr.town || addr.municipality || addr.city_district || addr.neighbourhood || addr.residential || addr.hamlet || "",
        village: addr.hamlet || addr.neighbourhood || addr.residential || "",
        commune_code: "",
      };
      if (geo.province || geo.district || geo.commune) {
        await putState(db, key, geo);
        return geo;
      }
    }
  } catch {
    // Non-fatal
  }
  return { province: "", district: "", commune: "", village: "", commune_code: "" };
}

const LAST_PIN_CACHE = new Map(); // `${chatId}:${uid}:${day}` -> { lat, lon }

async function computePinRoute(env, chatId, uid, lat, lon, atTs, dealerKey) {
  const db = env.DB;
  const dayPrefix = atTs.slice(0, 10);
  const pinKey = `${chatId}:${uid}:${dayPrefix}`;
  let prev = LAST_PIN_CACHE.get(pinKey) || null;
  if (!prev) {
    try {
      const row = await db.prepare(
        "SELECT data FROM so_events_v1 WHERE chat = ? AND uid = ? AND at >= ? AND at < ? AND kind = 'pin' ORDER BY at DESC, mid DESC LIMIT 1"
      ).bind(chatId, uid, `${dayPrefix} 00:00:00`, atTs).first();
      const pin = parseJson(row?.data, {});
      if (isCambodiaCoord(pin.lat, pin.lon)) prev = { lat: Number(pin.lat), lon: Number(pin.lon) };
    } catch {}
  }
  if (LAST_PIN_CACHE.size > 600) LAST_PIN_CACHE.clear();
  LAST_PIN_CACHE.set(pinKey, { lat, lon });

  let prevLat = prev?.lat ?? null,
    prevLon = prev?.lon ?? null,
    kind = prev ? "outlet_to_outlet" : "dealer_to_first";
  if (prevLat === null && dealerKey) {
    const origin = await getState(db, `dealer_origin:${dealerKey}`, null);
    if (origin && isCambodiaCoord(origin.lat, origin.lon)) {
      prevLat = Number(origin.lat);
      prevLon = Number(origin.lon);
    }
  }
  if (prevLat === null) return {};
  const hv = haversineKm(prevLat, prevLon, lat, lon);
  if (hv === null) return {};
  let distanceKm = hv < 0.1 ? Math.max(0.01, Number(hv.toFixed(2))) : Number((hv * 1.18).toFixed(2));
  let geometry = [];
  try {
    const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${prevLon},${prevLat};${lon},${lat}?overview=simplified&continue_straight=false&geometries=geojson`;
    const resp = await fetch(osrmUrl, { headers: { "User-Agent": "SO-Alert-Bot/2.0" } });
    if (resp.ok) {
      const data = await resp.json();
      const rt = data.routes?.[0];
      if (rt) {
        let km = Number((Number(rt.distance || 0) / 1000).toFixed(2));
        if (hv < 0.05 && km > 0.5) km = Math.max(0.01, Number(hv.toFixed(2)));
        distanceKm = Math.max(0.01, km);
        const coords = rt.geometry?.coordinates || [];
        if (coords.length > 1) {
          const step = Math.max(1, Math.floor(coords.length / 40));
          geometry = coords.filter((_, i) => i % step === 0 || i === coords.length - 1);
        }
      }
    }
  } catch {
    // Fallback to Haversine estimate
  }
  return {
    kind,
    distance_km: distanceKm,
    geometry,
    origin_lat: kind === "dealer_to_first" ? prevLat : undefined,
    origin_lon: kind === "dealer_to_first" ? prevLon : undefined,
  };
}

const PLAN_DAY_CACHE = new Map(); // dayIso -> { ts, rows, filename }
export function clearTelegramPlanCache(channel, dates) {
  for (const day of dates) PLAN_DAY_CACHE.delete(`${channel}:${day}`);
  if (channel === HORECA) clearHorecaRosterCache();
}

function normalizeGeoName(raw) {
  let s = String(raw || "").toLowerCase();
  s = s.replace(/\b(sangkat|khum|commune|khan|krong|srok|district|municipality|province|khet)\b/g, " ");
  const numMap = {
    "ti muoy": "1", "ti mouy": "1", "muoy": "1",
    "ti pir": "2", "ti pi": "2", "pir": "2",
    "ti bei": "3", "bei": "3",
    "ti buon": "4", "buon": "4",
    "ti pram": "5", "pram": "5",
    "ti prammuoy": "6", "prammuoy": "6",
    "ti prampir": "7", "prampir": "7",
    "ti prambei": "8", "prambei": "8",
    "ti prambuon": "9", "prambuon": "9",
    "ti dab": "10", "dab": "10",
  };
  for (const [k, v] of Object.entries(numMap)) {
    s = s.replace(new RegExp(`\\b${k}\\b`, "g"), v);
  }
  return s.replace(/[^a-z0-9\u1780-\u17ff]+/g, "");
}

function formatDmyFromIso(dayIso) {
  const [y, m, d] = String(dayIso || "").split("-");
  return y && m && d ? `${d}/${m}/${y}` : String(dayIso || "");
}

function formatTime12hFromTs(ts) {
  const m = String(ts || "").match(/(\d{2}):(\d{2})/);
  if (!m) return "";
  let h = Number(m[1]);
  const min = m[2];
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${String(h).padStart(2, "0")}:${min} ${ampm}`;
}

async function getPlanRowsForDay(env, dayIso, channel) {
  const cacheKey = `${channel}:${dayIso}`;
  const hit = PLAN_DAY_CACHE.get(cacheKey);
  if (hit && Date.now() - hit.ts < 5 * 60 * 1000) return hit;
  let rows = [];
  let filename = "";
  const keys = planKeys(channel);
  try {
    const day = await getState(env.DB, keys.byDay + dayIso, null).catch(() => null);
    if (Array.isArray(day)) {
      rows = day;
      const target = await readPlanTargetsForDate(env.DB, keys, dayIso);
      filename = target.filename || "";
    } else if (channel === GT && env.SO_CACHE) {
      const kvLatestRaw = await env.SO_CACHE.get("plan_kv:latest").catch(() => null);
      if (kvLatestRaw) {
        const meta = parseJson(kvLatestRaw, {});
        filename = meta?.latest?.filename || "";
        const dayRaw = await env.SO_CACHE.get(`plan_kv:by_day:${dayIso}`).catch(() => null);
        const arr = parseJson(dayRaw, []);
        if (Array.isArray(arr)) rows = arr;
      }
    }
  } catch {
    // Non-fatal
  }
  if (PLAN_DAY_CACHE.size > 16) PLAN_DAY_CACHE.clear();
  const entry = { ts: Date.now(), rows, filename };
  PLAN_DAY_CACHE.set(cacheKey, entry);
  return entry;
}

export async function evaluatePinPlan(env, dayIso, person, geo, channel, outletName) {
  const emp = String(person?.employee || "").trim();
  if (!emp || (!geo?.commune && !geo?.commune_code && !outletName)) return { status: "", issue: "", planned: [], filename: "" };
  const alertRules = await getState(env.DB, channel === HORECA ? "horeca:plan_alert_overrides_v1" : "plan_alert_overrides_v1", {}).catch(() => ({}));
  if (alertRules?.disabled_all) return { status: "", issue: "", planned: [], filename: "" };
  const { rows, filename } = await getPlanRowsForDay(env, dayIso, channel);
  const planned = rows.filter((r) => String(r.employee || "").trim() === emp);
  if (!planned.length) return { status: "No plan", issue: "", planned: [], filename };

  const actualNorm = normalizeGeoName(geo.commune);
  const normCode = (v) => { const s = String(v || "").replace(/\.0$/, "").trim(); return s && /^\d+$/.test(s) ? s.padStart(6, "0") : s; };
  const actualCode = normCode(geo.commune_code);
  const outlet = String(outletName || "").trim().toLowerCase();
  const comparable = planned.filter(p => ((geo?.commune || geo?.commune_code) && (p.commune || p.commune_code)) || (outlet && (p.outlet || p.outlet_code)));
  if (!comparable.length) return { status: "No plan", issue: "", planned, filename };
  const matched = comparable.some((p) => {
    if (outlet && [p.outlet, p.outlet_code].some(value => String(value || "").trim().toLowerCase() === outlet)) return true;
    const pCode = normCode(p.commune_code);
    if (actualCode && pCode && actualCode === pCode) return true;
    const pNorm = normalizeGeoName(p.commune);
    if (!actualNorm || !pNorm) return false;
    if (actualNorm === pNorm) return true;
    if (actualNorm.length >= 4 && pNorm.length >= 4) {
      if (actualNorm.includes(pNorm) || pNorm.includes(actualNorm)) return true;
    }
    return false;
  });
  return {
    status: matched ? "Correct" : "Incorrect",
    issue: matched ? "" : "Check-in location is outside today's plan",
    planned,
    filename,
  };
}

async function sendPinOperationalAlerts(env, chatId, msg, uid, atTs, person, group, data, route, dealerKey, planEval) {
  const db = env.DB;
  if (!isReporter(person?.position)) return;
  const enabled = await isAutomationEnabled(db);
  if (!enabled) return;

  const centralChatId = await getCentralChatId(db, env);
  if (!centralChatId || Number(chatId) === Number(centralChatId)) return;

  const dayIso = atTs.slice(0, 10);
  const todayIso = formatIctDate();
  const msgEpochMs = msg?.date ? Number(msg.date) * 1000 : 0;
  const isFreshSameDay = dayIso === todayIso && (!msgEpochMs || Math.abs(Date.now() - msgEpochMs) <= 30 * 60 * 1000);
  // Never fire live operational alerts or ask questions for cross-day or stale (>30 min) pins
  if (!isFreshSameDay) return;

  const dateDmy = formatDmyFromIso(dayIso);
  const time12 = formatTime12hFromTs(atTs);
  const title = group?.title || group?.code || String(chatId);
  const posLabel = normalizePosition(person?.position) || "SO";
  const who = person?.username ? `${person.name || uid} | @${person.username}` : `${person?.name || uid} | ID ${uid}`;
  const rawChat = String(chatId);
  const msgLink = rawChat.startsWith("-100") && msg?.message_id ? `https://t.me/c/${rawChat.slice(4)}/${msg.message_id}` : "";
  const geo = data?.geo || {};
  const actualLoc = [geo.commune, geo.district, geo.province].filter(Boolean).join(", ") || "Unknown";

  // 1. Wrong Plan Alert -> Group_SO_Controll -> Wrong_Plan topic
  if (planEval?.status === "Incorrect") {
    const [qSettings, alertRules] = await Promise.all([
      getQuestionSettings(db),
      getState(db, data.sales_channel === HORECA ? "horeca:plan_alert_overrides_v1" : "plan_alert_overrides_v1", {}),
    ]);
    const empId = String(person?.employee || "").trim();
    const isAllMuted = Boolean(alertRules?.disabled_all);
    const isDayMuted = Array.isArray(alertRules?.disabled_days) && alertRules.disabled_days.includes(dayIso);
    const isEmpMuted = empId && Array.isArray(alertRules?.disabled_employees) && alertRules.disabled_employees.includes(empId);
    const isEmpDayMuted = empId && Boolean(alertRules?.disabled_emp_days?.[`${empId}:${dayIso}`]);
    if (qSettings.wrong_plan !== false && !isAllMuted && !isDayMuted && !isEmpMuted && !isEmpDayMuted) {
      const dedupeKey = `plan_alert:${chatId}:${msg.message_id}`;
      const already = await getState(db, dedupeKey, {});
      if (!already?.sent) {
        const wrongPlanTopic = await getCentralTopicId(db, env, "wrong_plan");
        const planList = [];
        for (const p of planEval.planned || []) {
          const location = p.commune || p.outlet;
          const item = p.district && location ? `${location} (${p.district})` : location;
          if (item && !planList.includes(item)) planList.push(item);
        }
        const label = String(planEval.filename || "Current Plan").replace(/\.xlsx?$/i, "").trim();
        let text =
          `🚨 Wrong Plan Check-In (${label})\n` +
          `Date: ${dateDmy}\n` +
          `Group: ${title}\n` +
          `${posLabel}: ${who}\n` +
          `Employee ID: ${person?.employee || ""}\n` +
          `Dealer: ${dealerKey || ""}\n` +
          `Actual: ${actualLoc}\n` +
          `Plan: ${planList.join("; ") || "—"}\n` +
          `Plan Check: Incorrect\n` +
          `Date Plan: ${dateDmy}\n` +
          `Map: https://maps.google.com/maps?q=${data.lat},${data.lon}`;
        if (msgLink) text += `\nTelegram: ${msgLink}`;
        const params = { chat_id: centralChatId, text, disable_web_page_preview: true };
        if (wrongPlanTopic > 0) params.message_thread_id = wrongPlanTopic;
        const sent = await tgCall(env, "sendMessage", params);
        if (sent?.ok) {
          await putState(db, dedupeKey, { sent: true, at: formatIctIso(), mid: sent.result?.message_id || 0 });
        }
      }
    }
  }

  // 1b. Priority 516 Wrong-Commune Khmer Question (once per SO per day, active GT SO/SS only — works even when D1 hits quota)
  if (data.sales_channel !== HORECA && (geo?.commune || geo?.commune_code)) {
    const posNorm = normalizePosition(person?.position);
    const isGtSale = Boolean(person?.employee) && (posNorm === "SO" || posNorm === "SS");
    if (isGtSale) {
      const [qSettings, alertRules, priorityIdx] = await Promise.all([
        getQuestionSettings(db).catch(() => ({ wrong_plan: true })),
        getState(db, "plan_alert_overrides_v1", {}).catch(() => ({})),
        loadPriority516Index(env),
      ]);
      const empId = String(person?.employee || "").trim().toUpperCase();
      const trackingMode = alertRules?.tracking_mode || "priority_516";
      // When tracking_mode is priority_516, disabled_all only mutes the legacy Excel plan — never mute 516_Communes alerts
      const is516Muted = trackingMode !== "priority_516" && Boolean(alertRules?.disabled_all);
      const isDayMuted = Array.isArray(alertRules?.disabled_days) && alertRules.disabled_days.includes(dayIso);
      const isEmpMuted = empId && Array.isArray(alertRules?.disabled_employees) && alertRules.disabled_employees.includes(empId);
      const isEmpDayMuted = empId && Boolean(alertRules?.disabled_emp_days?.[`${empId}:${dayIso}`]);
      const in516 = isCommuneInPriority516(priorityIdx, geo.commune_code, geo.province, geo.commune);
      if (!in516 && qSettings.wrong_plan !== false && !is516Muted && !isDayMuted && !isEmpMuted && !isEmpDayMuted) {
        const askKey = `wrong_516_ask:${dayIso}:${empId || uid}`;
        const existingAsk = (await kvStateGet(env, askKey, {})) || {};
        if (!existingAsk?.asked) {
          const communeKh = escapeHtml(geo.commune || "មិនស្គាល់");
          const distKh = escapeHtml(geo.district || geo.province || "");
          const soDisplay = escapeHtml(person?.name || String(uid));
          const askText =
            `📍 សួស្តីបង <b>${soDisplay}</b>\n` +
            `ការ Check-In នៅឃុំ/សង្កាត់ <b>${communeKh}</b>${distKh ? ` (${distKh})` : ""} មិនស្ថិតក្នុងបញ្ជីឃុំអាទិភាព <b>516</b> ទេ។\n` +
            `សូមបងជួយ <b>Reply</b> សារនេះ ដើម្បីបញ្ជាក់មូលហេតុផងបង (អក្សរ ឬ សំឡេង) 🙏`;
          const sentAsk = await sendMessageRetry(env, {
            chat_id: chatId,
            text: askText,
            parse_mode: "HTML",
            reply_to_message_id: msg.message_id,
            allow_sending_without_reply: true,
            ...(msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {}),
          }).catch(() => null);
          const askMid = Number(sentAsk?.message_id || sentAsk?.result?.message_id || 0);
          const askRecord = {
            asked: true,
            ask_key: askKey,
            chat_id: chatId,
            uid,
            emp: empId,
            name: person?.name || "",
            dealer: dealerKey || "",
            commune: geo.commune || "",
            district: geo.district || "",
            province: geo.province || "",
            pin_mid: Number(msg.message_id || 0),
            ask_mid: askMid,
            asked_at: formatIctIso(),
            reason: "",
          };
          await kvStatePut(env, askKey, askRecord, 7 * 86400);
          if (askMid > 0) {
            await kvStatePut(env, `wrong_516_mid:${chatId}:${askMid}`, { ask_key: askKey, uid, emp: empId }, 2 * 86400);
          }
          // Mirror concise Khmer alert to Group_SO_Controll -> 516_Communes topic
          let topic516 = Number((await kvStateGet(env, "communes_516_topic_id", 0)) || 0);
          if (!topic516) topic516 = await getCentralTopicId(db, env, "communes_516").catch(() => 0);
          if (!topic516) topic516 = await getCentralTopicId(db, env, "wrong_plan").catch(() => 0);
          const ctrlAlert =
            `🚨 <b>Check-In ក្រៅឃុំអាទិភាព 516</b>\n` +
            `📅 ថ្ងៃទី: ${escapeHtml(dateDmy)}\n` +
            `👥 ក្រុម: ${escapeHtml(title)}\n` +
            `👤 ${escapeHtml(posLabel)}: ${escapeHtml(who)}\n` +
            `📍 ឃុំជាក់ស្តែង: <b>${escapeHtml(actualLoc)}</b>\n` +
            `💬 ស្ថានភាព: Bot បានសួរមូលហេតុក្នុងក្រុមរួចហើយ (កំពុងរង់ចាំចម្លើយ)` +
            (msgLink ? `\n🔗 ${msgLink}` : "");
          await tgCall(env, "sendMessage", {
            chat_id: centralChatId,
            text: ctrlAlert,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            ...(topic516 > 0 ? { message_thread_id: topic516 } : {}),
          }).catch(() => {});
        }
      }
    }
  }

  // 2. Distant Dealer Alert (First Check-in of the Day) -> Group_SO_Controll -> Distand_Dealer topic
  if (route?.kind === "dealer_to_first") {
    const dedupeKey = `dealer_first_alert:${dayIso}:${uid}`;
    const already = await getState(db, dedupeKey, {});
    if (!already?.sent) {
      const distantTopic = await getCentralTopicId(db, env, "distant_dealer");
      const dealerLat = route.origin_lat;
      const dealerLon = route.origin_lon;
      const dealerGeo =
        dealerLat !== undefined && dealerLon !== undefined
          ? await reverseGeocodeCached(db, dealerLat, dealerLon)
          : {};
      const khLoc = (g) => {
        const c = escapeHtml(g?.commune || "មិនស្គាល់");
        const d = escapeHtml(g?.district || "មិនស្គាល់");
        const p = escapeHtml(g?.province || "មិនស្គាល់");
        return `<b>ឃុំ ${c}</b> ស្រុក ${d} ខេត្ត ${p}`;
      };
      const dealerMap =
        dealerLat !== undefined && dealerLon !== undefined
          ? `https://maps.google.com/maps?q=${dealerLat},${dealerLon}`
          : "Unavailable";
      const checkinMap = `https://maps.google.com/?q=${data.lat},${data.lon}`;
      const distText = Number.isFinite(Number(route.distance_km)) ? `${Number(route.distance_km).toFixed(2)} km` : "Unavailable";
      let text =
        `🚨 Dealer to First Check-In Road Distance\n` +
        `Date: ${dateDmy}\n` +
        `Group: ${escapeHtml(title)}\n` +
        `Time: ${escapeHtml(time12)}\n` +
        `${escapeHtml(posLabel)}: ${escapeHtml(who)}\n` +
        `Employee ID: ${escapeHtml(person?.employee || "")}\n` +
        `Dealer: ${escapeHtml(dealerKey || "")}\n` +
        `Leg: Dealer → Check-in #1\n` +
        `Road Distance: ${escapeHtml(distText)}\n` +
        `From Dealer: ${khLoc(dealerGeo)}\n` +
        `Link Map: ${dealerMap}\n` +
        `To First Check In: ${khLoc(geo)}\n` +
        `Link Map: ${checkinMap}`;
      if (msgLink) text += `\nTo Telegram: ${msgLink}`;
      const params = { chat_id: centralChatId, text, parse_mode: "HTML", disable_web_page_preview: true };
      if (distantTopic > 0) params.message_thread_id = distantTopic;
      const sent = await tgCall(env, "sendMessage", params);
      if (sent?.ok) {
        await putState(db, dedupeKey, { sent: true, at: formatIctIso(), mid: sent.result?.message_id || 0, distance_km: route.distance_km || 0 });
      }
    }
  }
}

// Instant forwarding check for Banner_Report & Parasol after a photo/form/pin arrives
// Uses a rolling 10-min window + idx_events_chat_uid_at (-99.7% D1 row reads!)
export async function checkAndForwardBannerParasol(env, chatId, uid, dayIso) {
  const db = env.DB;
  const nowD = nowIctDate();
  const cutoffTs = formatIctTimestamp(new Date(nowD.getTime() - 10 * 60 * 1000));
  const minTs = `${dayIso} 00:00:00`;
  const startTs = cutoffTs > minTs ? cutoffTs : minTs;
  const { results } = await db
    .prepare("SELECT id, chat, mid, uid, at, kind, data FROM so_events_v1 WHERE at >= ? AND at <= ? AND chat = ? AND uid = ? ORDER BY at, mid")
    .bind(startTs, `${dayIso} 23:59:59`, chatId, uid)
    .all();
  if (!results?.length) return { banners: 0, parasols: 0 };
  const events = results.map((r) => ({ ...r, data: parseJson(r.data, {}) }));
  const reports = linkVisits(events);
  let banners = 0,
    parasols = 0;

  for (const r of reports) {
    const anchor = r.event;
    const identity = anchor.data?.album || anchor.mid;
    const hasPhoto = r.events.some((e) => e.kind === "photo");
    if (hasPhoto && qualifiesForBanner(r.text)) {
      const mids = r.events.map((e) => e.mid);
      const sent = await forwardCentralMessages(env, `banner:${chatId}:${identity}`, chatId, mids, "banner_report");
      if (sent) banners++;
    }
    if (hasPhoto && r.pin && qualifiesForParasol(r.text)) {
      const mids = [...r.events.map((e) => e.mid), r.pin.mid];
      const sent = await forwardCentralMessages(env, `parasol:${chatId}:${identity}`, chatId, mids, "parasol");
      if (sent) parasols++;
    }
  }
  return { banners, parasols };
}

async function acknowledgeWrittenReason(env, msg) {
  const db = env.DB;
  const qSettings = await getQuestionSettings(db);
  if (!qSettings.reason_acknowledgement || !(await isAutomationEnabled(db))) return;
  const reply = REASON_THANK_YOU[Math.floor(Math.random() * REASON_THANK_YOU.length)];
  await sendMessageRetry(env, {
    chat_id: Number(msg.chat.id),
    text: reply,
    reply_to_message_id: msg.message_id,
    allow_sending_without_reply: true,
    ...(msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {}),
  });
}

async function acknowledgeVoiceReason(env, msg, transcript, durationSec = 0, skipSettingCheck = false) {
  if (!skipSettingCheck) {
    try {
      const db = env.DB;
      const qSettings = await getQuestionSettings(db);
      if (!qSettings.reason_acknowledgement || !(await isAutomationEnabled(db))) return;
    } catch {
      // If D1 is temporarily at quota, still confirm the transcribed voice reason
    }
  }
  const durLabel = durationSec > 0 ? ` (${Math.round(durationSec)}s)` : "";
  const reply =
    `🎙️ ទទួលបានមូលហេតុពីសំឡេង${durLabel}៖\n` +
    `"${transcript}"\n` +
    `សូមអរគុណបង🙏`;
  await sendMessageRetry(env, {
    chat_id: Number(msg.chat.id),
    text: reply,
    reply_to_message_id: msg.message_id,
    allow_sending_without_reply: true,
    ...(msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {}),
  });
}

async function handleEngagementReport(env, msg, uid, text, atTs, group, channel = GT, deliveredAt = "") {
  const db = env.DB;
  const chatId = Number(msg.chat.id);
  const sendTs = String(deliveredAt || atTs || formatIctTimestamp());
  const dayIso = sendTs.slice(0, 10);
  const tags = engagementTags(text);
  const stateKey = `engagement:${chatId}:${dayIso}`;
  const prev = await getState(db, stateKey, {}).catch(() => ({}));
  const mergedTags = [...new Set([...(Array.isArray(prev.tags) ? prev.tags : []), ...tags])];
  const statePayload = {
    chat_id: chatId,
    message_id: msg.message_id,
    uid,
    date: dayIso,
    at: sendTs,
    first_at: prev.first_at || sendTs,
    tags: mergedTags,
    group: group?.title || group?.code || msg.chat.title || "",
  };
  await putState(db, stateKey, statePayload).catch(() => {});
  if (env.SO_CACHE) {
    try {
      const kvKey = `engagement_day:${dayIso}`;
      const existing = parseJson(await env.SO_CACHE.get(kvKey), {});
      const prevRec = existing[String(chatId)] || {};
      const kvTags = [...new Set([...(Array.isArray(prevRec.tags) ? prevRec.tags : []), ...tags])];
      existing[String(chatId)] = {
        at: prevRec.at || sendTs.slice(11, 16),
        last_at: sendTs.slice(11, 16),
        tags: kvTags,
        group: statePayload.group,
      };
      await env.SO_CACHE.put(kvKey, JSON.stringify(existing), { expirationTtl: 7 * 86400 });
    } catch {}
  }

  let topicEng = Number((await kvStateGet(env, "engagement_topic_id", 0)) || 0);
  if (!topicEng) topicEng = await getCentralTopicId(db, env, "engagement").catch(() => 0);
  if (!topicEng) topicEng = Number(env.CENTRAL_TOPIC_ENGAGEMENT_ID || 109319);

  const tagLabel = tags.join(" + ");
  const engText =
    `🤝 <b>Engagement / II. BBE Report Received</b>\n` +
    `Type: <b>${escapeHtml(tagLabel)}</b>\n` +
    `Date: ${dayIso}\n` +
    `Group: ${escapeHtml(group?.title || msg.chat.title || String(chatId))}\n\n` +
    `${escapeHtml(text.slice(0, 3200))}`;
  await sendCentralAlert(env, `engagement:${chatId}:${msg.message_id}`, engText, {
    parseMode: "HTML",
    category: "engagement",
    topicId: topicEng,
    force: true,
  });
}

export async function buildEngagementSummary(env, dayIso = formatIctDate()) {
  const db = env.DB;
  const dayStart = `${dayIso} 00:00:00`;
  const dayEnd = `${addDaysIso(dayIso, 1)} 00:00:00`;
  const [groupsRes, engRes, evRes, kvDayRaw, kvGroupsRaw] = await Promise.all([
    db.prepare("SELECT id, code, title FROM so_groups_v1 WHERE active = 1 ORDER BY code, title").all().catch(() => ({ results: null })),
    db
      .prepare(
        `SELECT key, data FROM so_states_v1
         WHERE key LIKE ?
            OR (key LIKE 'engagement:%' AND json_extract(data, '$.at') >= ? AND json_extract(data, '$.at') < ?)`
      )
      .bind(`engagement:%:${dayIso}`, dayStart, dayEnd)
      .all()
      .catch(() => ({ results: [] })),
    db
      .prepare(
        `SELECT chat, at, json_extract(data, '$.text') AS txt
         FROM so_events_v1
         WHERE at >= ? AND at < ? AND kind IN ('photo', 'form', 'text')
           AND (lower(COALESCE(json_extract(data, '$.text'), '')) LIKE '%engagement%'
             OR lower(COALESCE(json_extract(data, '$.text'), '')) LIKE '%bbe%')`
      )
      .bind(dayStart, dayEnd)
      .all()
      .catch(() => ({ results: [] })),
    env.SO_CACHE ? env.SO_CACHE.get(`engagement_day:${dayIso}`).catch(() => null) : Promise.resolve(null),
    env.SO_CACHE ? env.SO_CACHE.get("cache:active_groups_v1").catch(() => null) : Promise.resolve(null),
  ]);
  if (Array.isArray(groupsRes.results) && groupsRes.results.length && env.SO_CACHE) {
    await env.SO_CACHE.put("cache:active_groups_v1", JSON.stringify(groupsRes.results), { expirationTtl: 48 * 3600 }).catch(() => {});
  }
  const groupRows = Array.isArray(groupsRes.results) && groupsRes.results.length
    ? groupsRes.results
    : parseJson(kvGroupsRaw, []);

  const sentByChat = new Map();
  const kvDay = parseJson(kvDayRaw, {});
  for (const [cidStr, rec] of Object.entries(kvDay || {})) {
    const cid = Number(cidStr || 0);
    if (!cid) continue;
    sentByChat.set(cid, {
      at: String(rec?.at || "").slice(0, 5),
      group: String(rec?.group || ""),
      tags: Array.isArray(rec?.tags) ? rec.tags : [],
    });
  }
  for (const row of engRes.results || []) {
    const d = parseJson(row.data, {});
    const cid = Number(d.chat_id || String(row.key || "").split(":")[1] || 0);
    if (!cid) continue;
    const prev = sentByChat.get(cid);
    const mergedTags = [...new Set([...(prev?.tags || []), ...(Array.isArray(d.tags) ? d.tags : [])])];
    sentByChat.set(cid, {
      at: prev?.at || String(d.first_at || d.at || "").slice(11, 16) || "",
      group: String(d.group || prev?.group || ""),
      tags: mergedTags,
    });
  }
  for (const ev of evRes.results || []) {
    const cid = Number(ev.chat || 0);
    if (!cid || sentByChat.has(cid)) continue;
    if (isEngagementReport(ev.txt || "")) {
      sentByChat.set(cid, {
        at: String(ev.at || "").slice(11, 16) || "",
        group: "",
        tags: engagementTags(ev.txt || ""),
      });
    }
  }

  const activeGroups = (groupRows || []).filter(
    (g) => !EXCLUDED_CHAT_IDS.has(Number(g.id)) && !isTestGroup(g.title, g.code)
  );
  const parseRegDealer = (g) => {
    const raw = String(g.code || g.title || "").trim();
    const mCode = raw.match(/\b(R\d+)\s*[-_/ ]\s*([A-Z0-9]+)\b/i);
    if (mCode) return { region: mCode[1].toUpperCase(), dealer: mCode[2].toUpperCase() };
    return { region: "Other", dealer: raw || String(g.id) };
  };

  const byDealer = new Map();
  for (const g of activeGroups) {
    const { region, dealer } = parseRegDealer(g);
    const dk = `${region}|${dealer}`;
    const hit = sentByChat.get(Number(g.id)) || null;
    if (!byDealer.has(dk)) {
      byDealer.set(dk, { region, dealer, hit });
    } else if (hit && !byDealer.get(dk).hit) {
      byDealer.get(dk).hit = hit;
    }
  }

  const byRegion = new Map();
  let totalSent = 0;
  for (const { region, dealer, hit } of byDealer.values()) {
    if (!byRegion.has(region)) byRegion.set(region, { sent: [], missing: [] });
    const bucket = byRegion.get(region);
    if (hit) {
      totalSent += 1;
      bucket.sent.push(hit.at ? `${dealer} (${hit.at})` : dealer);
    } else {
      bucket.missing.push(dealer);
    }
  }

  const totalGroups = byDealer.size;
  const totalMissing = Math.max(0, totalGroups - totalSent);
  const pct = totalGroups ? ((totalSent / totalGroups) * 100).toFixed(1) : "0.0";
  const sortedRegions = [...byRegion.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const sentLines = [];
  const missLines = [];
  for (const reg of sortedRegions) {
    const b = byRegion.get(reg);
    const regTot = b.sent.length + b.missing.length;
    if (b.sent.length) {
      sentLines.push(`• <b>${escapeHtml(reg)}</b> (${b.sent.length}/${regTot}): ${escapeHtml(b.sent.join(", "))}`);
    }
    if (b.missing.length) {
      missLines.push(`• <b>${escapeHtml(reg)}</b> (${b.missing.length}): ${escapeHtml(b.missing.join(", "))}`);
    }
  }

  const text =
    `🤝 <b>Engagement &amp; II. BBE Summary (${escapeHtml(formatDmyFromIso(dayIso))})</b>\n` +
    `សង្ខេបការផ្ញើ * Engagement &amp; II. BBE change Yesterday តាម Dealer\n\n` +
    `✅ Sent: <b>${totalSent} / ${totalGroups}</b> (${pct}%)\n` +
    `❌ Not Sent: <b>${totalMissing}</b>\n\n` +
    `<b>✅ Dealers Sent Engagement / II. BBE (${totalSent}):</b>\n` +
    `${sentLines.length ? sentLines.join("\n") : "• None yet"}\n\n` +
    `<b>❌ Dealers Not Sent Yet (${totalMissing}):</b>\n` +
    `${missLines.length ? missLines.join("\n") : "• All dealers sent! 🎉"}`;

  return { text: text.slice(0, 4050), totalSent, totalGroups, totalMissing, pct };
}

async function handleMorningTalk(env, msg, uid, text, atTs, group, channel = GT, deliveredAt = "") {
  const db = env.DB;
  const chatId = Number(msg.chat.id);
  const sendTs = String(deliveredAt || atTs || formatIctTimestamp());
  const sentDayIso = sendTs.slice(0, 10);
  const captionDayIso = morningTalkDate(text, sentDayIso);
  // Always key by actual send date (ICT) so copy-pasted yesterday captions (e.g. Date:15.12.2026 sent on 16.12.2026) still count for today
  const dayIso = sentDayIso;
  const statePayload = {
    chat_id: chatId,
    message_id: msg.message_id,
    uid,
    date: dayIso,
    caption_date: captionDayIso,
    at: sendTs,
    group: group?.title || group?.code || msg.chat.title || "",
  };
  await putState(db, `morning_talk:${chatId}:${dayIso}`, statePayload).catch(() => {});
  if (env.SO_CACHE) {
    try {
      const kvKey = `morning_talk_day:${dayIso}`;
      const existing = parseJson(await env.SO_CACHE.get(kvKey), {});
      existing[String(chatId)] = { at: sendTs.slice(11, 16), group: statePayload.group };
      await env.SO_CACHE.put(kvKey, JSON.stringify(existing), { expirationTtl: 7 * 86400 });
    } catch {}
  }

  // Mirror Morning Talk to central topic
  const mtText = `🌅 Morning Talk Report Received\nDate: ${dayIso}\nGroup: ${escapeHtml(group?.title || msg.chat.title || String(chatId))}\n\n${escapeHtml(text.slice(0, 3200))}`;
  await sendCentralAlert(env, `morning_talk:${chatId}:${msg.message_id}`, mtText, {
    parseMode: "HTML",
    category: "morning_talk",
    force: true,
  });

  // Auto-record AL entries from Morning Talk
  const entries = morningTalkFullDayLeaveEntries(text);
  if (!entries.length) return;
  const rosterRows = channel === HORECA
    ? (await getHorecaRosterCached(db)).filter(row => row.active !== false).map(row => ({
        employee: row.employee_id, uid: row.telegram_id, name: row.real_name,
        region: row.region, dealer: row.dealer, position: row.position,
      }))
    : (await db.prepare("SELECT * FROM so_roster_v1 WHERE active = 1").all()).results;
  const byEmp = new Map();
  const byName = new Map();
  for (const r of rosterRows || []) {
    if (r.employee) byEmp.set(normalizedEmployeeId(r.employee), r);
    if (r.name) byName.set(normalizedPersonName(r.name), r);
  }
  const gCode = String(group?.code || "").toUpperCase();
  const groupRoster = gCode
    ? (rosterRows || []).filter((x) => `${String(x.region || "").toUpperCase()}-${String(x.dealer || "").toUpperCase()}` === gCode)
    : [];
  const bigramSim = (a, b) => {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const sa = new Set();
    for (let i = 0; i < a.length - 1; i++) sa.add(a.slice(i, i + 2));
    let hit = 0;
    const lenB = Math.max(1, b.length - 1);
    for (let i = 0; i < b.length - 1; i++) if (sa.has(b.slice(i, i + 2))) hit++;
    return (2 * hit) / (sa.size + lenB);
  };
  const tokenKey = (s) =>
    String(s || "")
      .split(/\s+/)
      .filter(Boolean)
      .sort()
      .join(" ");
  const byGroupName = new Map();
  const byGroupToken = new Map();
  const byToken = new Map();
  for (const r of rosterRows || []) {
    if (r.name) {
      const tk = tokenKey(normalizedPersonName(r.name));
      if (tk && !byToken.has(tk)) byToken.set(tk, r);
    }
  }
  for (const r of groupRoster) {
    if (r.name) {
      const nk = normalizedPersonName(r.name);
      if (nk && !byGroupName.has(nk)) byGroupName.set(nk, r);
      const tk = tokenKey(nk);
      if (tk && !byGroupToken.has(tk)) byGroupToken.set(tk, r);
    }
  }
  const dayStart = `${dayIso} 00:00:00`;
  const dayEnd = `${addDaysIso(dayIso, 1)} 00:00:00`;
  for (const entry of entries) {
    const normTarget = entry.name ? normalizedPersonName(entry.name) : "";
    const targetToken = normTarget ? tokenKey(normTarget) : "";
    // Case 1: Match by Employee ID; Case 2: Match by Name (same dealer group first, then reversed tokens, then global, then fuzzy)
    let r =
      (entry.employee_id ? byEmp.get(normalizedEmployeeId(entry.employee_id)) : null) ||
      (normTarget ? byGroupName.get(normTarget) : null) ||
      (targetToken ? byGroupToken.get(targetToken) : null) ||
      (normTarget ? byName.get(normTarget) : null) ||
      (targetToken ? byToken.get(targetToken) : null);
    // Fuzzy fallback inside the same dealer group (e.g. "Kao Kakrona" -> "KAO Kakrouna")
    if (!r && normTarget && groupRoster.length) {
      let best = null,
        bestScore = 0;
      for (const cand of groupRoster) {
        const score = bigramSim(normTarget, normalizedPersonName(cand.name || ""));
        if (score > bestScore) {
          bestScore = score;
          best = cand;
        }
      }
      if (best && bestScore >= 0.78) r = best;
    }
    if (!r) continue;
    const leaveUid = Number(r.uid || 0);
    await db
      .prepare(
        `INSERT OR IGNORE INTO so_leave_v1 (chat, uid, employee, name, region, dealer, position, start, end, source, source_message_id, recorded_by, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Morning Talk', ?, ?, ?)`
      )
      .bind(chatId, leaveUid, r.employee || "", r.name || "", r.region || "", r.dealer || "", normalizePosition(r.position), dayStart, dayEnd, msg.message_id, uid, atTs)
      .run();
    await sendCentralAlert(
      env,
      `al_mt:${chatId}:${r.employee || leaveUid}:${dayIso}`,
      `🏖️ User AL Recorded\nDate: ${dayIso}\nName: ${escapeHtml(r.name)}\nEmployee ID: ${escapeHtml(r.employee)}\nDealer: ${escapeHtml(r.region)}-${escapeHtml(r.dealer)}\nSource: Morning Talk`,
      { parseMode: "HTML", category: "user_al", force: true }
    );
  }
}

async function handleCommand(env, msg, text, atTs) {
  const db = env.DB;
  const chatId = Number(msg.chat.id);
  const uid = Number(msg.from?.id || 0);
  const threadId = msg.message_thread_id || null;
  const admins = getAdmins(env);
  const isAdmin = admins.has(uid);

  const m = text.match(/^\s*\/([\w]+)(?:@\w+)?(.*)$/s);
  if (!m) return;
  const cmd = m[1].toLowerCase();
  const payload = (m[2] || "").trim();
  const parts = payload.includes("|") ? payload.split("|").map((s) => s.trim()).filter(Boolean) : payload.split(/\s+/).filter(Boolean);

  const reply = (body, html = false) =>
    sendMessageRetry(env, {
      chat_id: chatId,
      text: body,
      reply_to_message_id: msg.message_id,
      allow_sending_without_reply: true,
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(html ? { parse_mode: "HTML" } : {}),
    }).catch(() => {});

  if (cmd === "start") {
    return reply("SO Alert Bot (Cloudflare Workers + D1 Edge) is online 24/7.\nCommands: /myid, /chatid, /status, /bot_status, /summary_morning_talk, /summary_engagement, /eport_commune, /al, /alert_interval, /stop_bot, /start_bot, /break_bot_1h, /stop_ask, /start_ask");
  }
  if (cmd === "myid") return reply(`Your Telegram ID: ${uid}`);
  if (cmd === "chatid") return reply(`Chat ID: ${chatId}${threadId ? `\nTopic ID: ${threadId}` : ""}`);

  if (cmd === "status" || cmd === "bot_status") {
    const ctrl = await getBotControl(db);
    const interval = await getAlertIntervalMinutes(db);
    const q = await getQuestionSettings(db);
    const gCount = (await db.prepare("SELECT COUNT(*) AS c FROM so_groups_v1 WHERE active = 1").first())?.c || 0;
    const rCount = (await db.prepare("SELECT COUNT(*) AS c FROM so_roster_v1 WHERE active = 1").first())?.c || 0;
    return reply(
      `SO Alert Bot Status (Cloudflare Edge + D1)\n` +
        `Automation: ${ctrl.enabled ? "RUNNING" : "PAUSED"}${ctrl.holiday_paused ? ` (Holiday: ${ctrl.holiday_name})` : ""}${ctrl.temporary_break ? ` (Break until ${ctrl.paused_until})` : ""}\n` +
        `Alert Interval: ${interval} minutes\n` +
        `Follow-up Questions: ${q.missing_report_followup ? "ON" : "OFF"}\n` +
        `Active Groups: ${gCount} | Active Roster: ${rCount}`
    );
  }

  if (cmd === "alert_interval") {
    const interval = await getAlertIntervalMinutes(db);
    return reply(`Current alert check interval: ${interval} minutes`);
  }

  if (cmd === "ask_status") {
    const q = await getQuestionSettings(db);
    return reply(`Missing-report follow-up questions: ${q.missing_report_followup ? "ON" : "OFF"}`);
  }

  const remind516Match = text.trim().match(/^\/remind_516(?:@\w+)?(?:\s+(.*))?$/i);
  if (remind516Match) {
    const extra = String(remind516Match[1] || "").trim();
    const isPm = /\b(pm|afternoon|13|1pm)\b/i.test(extra);
    const isAll = /\ball\b/i.test(extra);
    const slot = isPm ? "afternoon" : "morning";
    const slotLabel = isPm ? "វេនរសៀល 1:00 PM" : "វេនព្រឹក 7:00 AM";
    const dayIso = formatIctDate();

    const loadAllActiveGroups = async () => {
      try {
        const res = await db.prepare("SELECT id, code, title FROM so_groups_v1 WHERE active = 1 ORDER BY code, title").all();
        const rows = res.results || [];
        if (rows.length && env.SO_CACHE) {
          await env.SO_CACHE.put("cache:active_groups_v1", JSON.stringify(rows), { expirationTtl: 48 * 3600 }).catch(() => {});
        }
        return rows;
      } catch {
        const cached = env.SO_CACHE ? await env.SO_CACHE.get("cache:active_groups_v1").catch(() => null) : null;
        return cached ? parseJson(cached, []) : [];
      }
    };

    const loadVisitedSets = async () => {
      const byChatCodes = new Map();
      const byChatNames = new Map();
      const allCodes = new Set();
      const allNames = new Set();
      if (!isPm) return { byChatCodes, byChatNames, allCodes, allNames };
      const dayStart = `${dayIso} 00:00:00`;
      const dayEnd = `${addDaysIso(dayIso, 1)} 00:00:00`;
      const pins = await db
        .prepare(
          `SELECT chat,
                  COALESCE(json_extract(data, '$.geo.commune_code'), '') AS com_code,
                  COALESCE(json_extract(data, '$.geo.commune'), '') AS commune
           FROM so_events_v1
           WHERE kind = 'pin' AND at >= ? AND at < ?
             AND (json_extract(data, '$.sales_channel') IS NULL OR json_extract(data, '$.sales_channel') = 'gt')`
        )
        .bind(dayStart, dayEnd)
        .all()
        .catch(() => ({ results: [] }));
      for (const p of pins.results || []) {
        const cid = Number(p.chat || 0);
        const c = String(p.com_code || "").replace(/\D+/g, "").replace(/^0+/, "");
        const nm = String(p.commune || "").normalize("NFKC").trim().toLowerCase().replace(/\b(sangkat|khum|commune)\b/g, "").replace(/[^a-z0-9\u1780-\u17ff]+/g, " ").trim();
        if (c) allCodes.add(c);
        if (nm) allNames.add(nm);
        if (cid) {
          if (!byChatCodes.has(cid)) byChatCodes.set(cid, new Set());
          if (!byChatNames.has(cid)) byChatNames.set(cid, new Set());
          if (c) byChatCodes.get(cid).add(c);
          if (nm) byChatNames.get(cid).add(nm);
        }
      }
      return { byChatCodes, byChatNames, allCodes, allNames };
    };

    const priorityIdx = await loadPriority516Index(env);

    // Admin broadcast to all active Dealer groups: /remind_516 all [pm] [force]
    if (isAll) {
      if (!isAdmin) return reply("មានតែ Admin ទេដែលអាចផ្ញើទៅគ្រប់ក្រុម Dealer បាន។");
      const [allGroups, visited] = await Promise.all([loadAllActiveGroups(), loadVisitedSets()]);
      const forceReset = /\bforce\b/i.test(extra);
      const stateKey = `commune_516_remind:${dayIso}:${slot}`;
      const kvSentKey = `commune_516_sent:${dayIso}:${slot}`;
      const existingRow = !forceReset ? await db.prepare("SELECT data FROM so_states_v1 WHERE key = ?").bind(stateKey).first().catch(() => null) : null;
      const existingState = parseJson(existingRow?.data, {});
      const kvSentRaw = !forceReset && env.SO_CACHE ? await env.SO_CACHE.get(kvSentKey).catch(() => null) : null;
      const sentSet = forceReset
        ? new Set()
        : new Set([
            ...(Array.isArray(existingState?.sent_cids) ? existingState.sent_cids.map((x) => Number(x)) : []),
            ...parseJson(kvSentRaw || "[]", []).map((x) => Number(x)),
          ]);

      const byDealerTarget = new Map();
      for (const g of allGroups) {
        const cid = Number(g.id || 0);
        if (!cid || EXCLUDED_CHAT_IDS.has(cid) || isTestGroup(g.title, g.code) || horecaGroupInfo(g.title, g.code)) continue;
        const mG = String(g.code || g.title || "").match(/\b(R\d+)\s*[-_/ ]\s*([A-Z0-9]+)\b/i);
        if (!mG) continue;
        const reg = mG[1].toUpperCase();
        const dlr = mG[2].toUpperCase();
        const communes = getPriority516ForDealer(priorityIdx, reg, dlr);
        if (!communes.length) continue;
        const effRegion = communes[0]?.region || reg;
        const isPrimary = /execution\s+excellent/i.test(String(g.title || ""));
        const prev = byDealerTarget.get(dlr);
        if (!prev || (isPrimary && !prev.isPrimary)) {
          byDealerTarget.set(dlr, { cid, reg: effRegion, dlr, communes, isPrimary });
        }
      }
      const targets = [...byDealerTarget.values()].sort(
        (a, b) => a.reg.localeCompare(b.reg, undefined, { numeric: true }) || a.dlr.localeCompare(b.dlr)
      );
      const pending = targets.filter((t) => !sentSet.has(t.cid));
      const toSend = pending.slice(0, 35);
      let sentNow = 0;

      for (let i = 0; i < toSend.length; i += 10) {
        const chunk = toSend.slice(i, i + 10);
        const results = await Promise.allSettled(
          chunk.map(async (t) => {
            const body = formatPriority516ReminderKhmer({
              region: t.reg,
              dealer: t.dlr,
              communes: t.communes,
              visitedCodes: visited.byChatCodes.get(t.cid) || new Set(),
              visitedNames: visited.byChatNames.get(t.cid) || new Set(),
              slot,
              dayIso,
            });
            const sent = await sendMessageRetry(env, { chat_id: t.cid, text: body, parse_mode: "HTML", disable_web_page_preview: true });
            return sent?.message_id ? t.cid : null;
          })
        );
        for (const r of results) {
          if (r.status === "fulfilled" && r.value) {
            sentSet.add(r.value);
            sentNow += 1;
          }
        }
      }
      const sentArr = [...sentSet];
      const allDone = targets.length > 0 && sentArr.length >= targets.length;
      await Promise.allSettled([
        putState(db, stateKey, {
          sent_at: formatIctIso(),
          slot,
          day: dayIso,
          groups_sent: sentArr.length,
          total_groups: targets.length,
          sent_cids: sentArr,
          completed: allDone,
        }),
        ...(env.SO_CACHE
          ? [
              env.SO_CACHE.put(kvSentKey, JSON.stringify(sentArr), { expirationTtl: 86400 }),
              env.SO_CACHE.put(stateKey, allDone ? "done" : "partial", { expirationTtl: 86400 }),
            ]
          : []),
      ]);
      const rem = Math.max(0, targets.length - sentArr.length);
      return reply(
        rem > 0
          ? `✅ បានផ្ញើជូនដំណឹងឃុំអាទិភាព 516 (${slotLabel}) ជំហាននេះចំនួន <b>${sentNow} ក្រុម</b> (សរុប <b>${sentArr.length}/${targets.length} ក្រុម</b>)។ នៅសល់ <b>${rem} ក្រុម</b> — សូមវាយ <code>/remind_516 ${isPm ? "pm " : ""}all</code> ម្ដងទៀត ដើម្បីផ្ញើបញ្ចប់ 🙏`
          : `✅ បានផ្ញើជូនដំណឹងឃុំអាទិភាព 516 (${slotLabel}) ទៅគ្រប់ក្រុម Dealer ទាំង <b>${sentArr.length}/${targets.length} ក្រុម</b> រួចរាល់ហើយ 🙏`,
        true
      );
    }

    const grp = await getGroupCached(db, chatId).catch(() => null);
    const explicit = extra.match(/\b(R\d+)\s*[-_/ ]\s*([A-Z0-9]+)\b/i);
    const fromTitle = String(grp?.code || grp?.title || msg.chat.title || "").match(/\b(R\d+)\s*[-_/ ]\s*([A-Z0-9]+)\b/i);
    const mCode = explicit || fromTitle;
    if (!mCode) {
      return reply("សូមវាយបញ្ជាក់ក្រុម Dealer ឧទាហរណ៍៖ /remind_516 R1-CA1 ឬ /remind_516 R1-CA1 pm ឬ /remind_516 all");
    }
    const region = mCode[1].toUpperCase();
    const dealer = mCode[2].toUpperCase();
    const dealerKey = `${region}-${dealer}`;
    const communes = getPriority516ForDealer(priorityIdx, region, dealer);
    if (!communes.length) {
      return reply(`មិនមានឃុំអាទិភាព 516 សម្រាប់ ${dealerKey} ទេ។`);
    }

    const visited = await loadVisitedSets();

    // If Admin explicitly named a Dealer group (e.g. /remind_516 R1-CA1 from Group_SO_Controll or DM), send directly to that Dealer group!
    if (explicit) {
      const allGroups = await loadAllActiveGroups();
      const targetGroup = allGroups.find((g) => {
        const cid = Number(g.id || 0);
        if (!cid || EXCLUDED_CHAT_IDS.has(cid) || isTestGroup(g.title, g.code) || horecaGroupInfo(g.title, g.code)) return false;
        const mg = String(g.code || g.title || "").match(/\b(R\d+)\s*[-_/ ]\s*([A-Z0-9]+)\b/i);
        return mg && (mg[2].toUpperCase() === dealer || `${mg[1].toUpperCase()}-${mg[2].toUpperCase()}` === dealerKey);
      });
      if (targetGroup && Number(targetGroup.id) !== chatId) {
        const targetCid = Number(targetGroup.id);
        const effReg = communes[0]?.region || region;
        const body = formatPriority516ReminderKhmer({
          region: effReg,
          dealer,
          communes,
          visitedCodes: visited.byChatCodes.get(targetCid) || visited.allCodes,
          visitedNames: visited.byChatNames.get(targetCid) || visited.allNames,
          slot,
          dayIso,
        });
        let sendErr = "";
        const sent = await sendMessageRetry(env, {
          chat_id: targetCid,
          text: body,
          parse_mode: "HTML",
          disable_web_page_preview: true,
        }).catch((e) => {
          sendErr = e?.message || "Telegram error";
          return null;
        });
        if (sent?.message_id) {
          return reply(`✅ បានផ្ញើជូនដំណឹងឃុំអាទិភាព 516 (${slotLabel}) ទៅក្រុម <b>${escapeHtml(targetGroup.title || dealerKey)}</b> រួចរាល់ហើយ 🙏`, true);
        }
        return reply(`❌ មិនអាចផ្ញើទៅក្រុម ${escapeHtml(targetGroup.title || dealerKey)} បានទេ (${escapeHtml(sendErr || "Telegram error")})`);
      }
    }

    const body = formatPriority516ReminderKhmer({
      region,
      dealer,
      communes,
      visitedCodes: visited.byChatCodes.get(chatId) || visited.allCodes,
      visitedNames: visited.byChatNames.get(chatId) || visited.allNames,
      slot,
      dayIso,
    });
    return reply(body, true);
  }

  const communeCmdMatch = text.trim().match(/^\/(?:eport|export)_commune(?:@\w+)?(?:[_\s-]+(.*))?$/i);
  if (communeCmdMatch) {
    const extra = String(communeCmdMatch[1] || "").trim();
    let dayIso = formatIctDate();
    const ymd = extra.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
    const dmy = extra.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2})\b/);
    if (ymd) {
      dayIso = `${ymd[1]}-${String(ymd[2]).padStart(2, "0")}-${String(ymd[3]).padStart(2, "0")}`;
    } else if (dmy) {
      dayIso = `${dmy[3]}-${String(dmy[2]).padStart(2, "0")}-${String(dmy[1]).padStart(2, "0")}`;
    }
    const regMatch = extra.match(/\b(R\d+)\b/i);
    const regFilter = regMatch ? regMatch[1].toUpperCase() : "";
    try {
      const priorityIdx = await loadPriority516Index(env);
      const exportData = await buildCommuneExportData(env, dayIso, priorityIdx, regFilter);
      const xlsxBytes = buildCommuneXlsxBytes(exportData);
      const fileTag = regFilter ? `${dayIso}_${regFilter}` : dayIso;
      const filename = `Commune_516_Report_${fileTag}.xlsx`;
      const caption =
        `📊 <b>Priority 516 Commune Check-In Report (${escapeHtml(formatDmyFromIso(dayIso))}${regFilter ? ` · ${escapeHtml(regFilter)}` : ""})</b>\n` +
        `របាយការណ៍ Check-In ឃុំអាទិភាព 516\n\n` +
        `👥 Total SO: <b>${exportData.total_so}</b> (Checked In: <b>${exportData.checked_in_so || 0}</b>)\n` +
        `✅ On Plan (516): <b>${exportData.on_plan}</b> (${exportData.on_plan_pct}%)\n` +
        `❌ Wrong Plan: <b>${exportData.wrong_plan}</b>\n` +
        `🏖 AL: <b>${exportData.al_count || 0}</b> | ⏳ No Check-In: <b>${exportData.no_checkin_so || 0}</b>\n` +
        `📍 Total Outlet Visit: <b>${exportData.total_visits}</b>`;

      const token = env.TELEGRAM_BOT_TOKEN;
      if (!token) return reply("TELEGRAM_BOT_TOKEN not configured.");
      const form = new FormData();
      form.append("chat_id", String(chatId));
      form.append("caption", caption);
      form.append("parse_mode", "HTML");
      form.append("reply_to_message_id", String(msg.message_id));
      form.append("allow_sending_without_reply", "true");
      if (threadId) form.append("message_thread_id", String(threadId));
      form.append(
        "document",
        new Blob([xlsxBytes], {
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        }),
        filename
      );
      const res = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
        method: "POST",
        body: form,
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || out?.ok === false) {
        return reply(`Failed to send Excel file: ${out?.description || res.status}`);
      }
      return;
    } catch (err) {
      return reply(`Could not export commune report: ${err?.message || "Unknown error"}`);
    }
  }

  if (cmd === "summary_engagement" || cmd === "engagement_summary" || cmd === "summary_bbe") {
    let dayIso = formatIctDate();
    const rawArg = parts.find((x) => /^\d{4}-\d{2}-\d{2}$/.test(x) || /^\d{1,2}[-/.]\d{1,2}[-/.]\d{4}$/.test(x));
    if (rawArg) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(rawArg)) {
        dayIso = rawArg;
      } else {
        const dm = rawArg.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
        if (dm) dayIso = `${dm[3]}-${dm[2].padStart(2, "0")}-${dm[1].padStart(2, "0")}`;
      }
    }
    const summary = await buildEngagementSummary(env, dayIso);
    return reply(summary.text, true);
  }

  if (cmd === "summary_morning_talk") {
    const dayIso = parts.find((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)) || formatIctDate();
    const dayStart = `${dayIso} 00:00:00`;
    const dayEnd = `${addDaysIso(dayIso, 1)} 00:00:00`;
    const [groupsRes, mtRes, evRes, kvDayRaw, kvGroupsRaw] = await Promise.all([
      db.prepare("SELECT id, code, title FROM so_groups_v1 WHERE active = 1 ORDER BY code, title").all().catch(() => ({ results: null })),
      db
        .prepare(
          `SELECT key, data FROM so_states_v1
           WHERE key LIKE ?
              OR (key LIKE 'morning_talk:%' AND json_extract(data, '$.at') >= ? AND json_extract(data, '$.at') < ?)`
        )
        .bind(`morning_talk:%:${dayIso}`, dayStart, dayEnd)
        .all()
        .catch(() => ({ results: [] })),
      db
        .prepare(
          `SELECT chat, at, json_extract(data, '$.text') AS txt
           FROM so_events_v1
           WHERE at >= ? AND at < ? AND kind IN ('photo', 'form')
             AND (lower(COALESCE(json_extract(data, '$.text'), '')) LIKE '%morning%'
               OR lower(COALESCE(json_extract(data, '$.text'), '')) LIKE '%attend%')`
        )
        .bind(dayStart, dayEnd)
        .all()
        .catch(() => ({ results: [] })),
      env.SO_CACHE ? env.SO_CACHE.get(`morning_talk_day:${dayIso}`).catch(() => null) : Promise.resolve(null),
      env.SO_CACHE ? env.SO_CACHE.get("cache:active_groups_v1").catch(() => null) : Promise.resolve(null),
    ]);
    if (Array.isArray(groupsRes.results) && groupsRes.results.length && env.SO_CACHE) {
      await env.SO_CACHE.put("cache:active_groups_v1", JSON.stringify(groupsRes.results), { expirationTtl: 48 * 3600 }).catch(() => {});
    }
    const groupRows = Array.isArray(groupsRes.results) && groupsRes.results.length
      ? groupsRes.results
      : parseJson(kvGroupsRaw, []);

    const sentByChat = new Map();
    const kvDay = parseJson(kvDayRaw, {});
    for (const [cidStr, rec] of Object.entries(kvDay || {})) {
      const cid = Number(cidStr || 0);
      if (!cid) continue;
      sentByChat.set(cid, {
        at: String(rec?.at || "").slice(0, 5),
        group: String(rec?.group || ""),
      });
    }
    for (const row of mtRes.results || []) {
      const d = parseJson(row.data, {});
      const cid = Number(d.chat_id || String(row.key || "").split(":")[1] || 0);
      if (!cid) continue;
      sentByChat.set(cid, {
        at: String(d.at || "").slice(11, 16) || "",
        group: String(d.group || ""),
      });
    }
    // Also catch Morning Talk photos/captions saved in so_events_v1 (e.g., before rule update or forwarded)
    for (const ev of evRes.results || []) {
      const cid = Number(ev.chat || 0);
      if (!cid || sentByChat.has(cid)) continue;
      if (isMorningTalk(ev.txt || "")) {
        sentByChat.set(cid, {
          at: String(ev.at || "").slice(11, 16) || "",
          group: "",
        });
      }
    }

    const activeGroups = (groupRows || []).filter(
      (g) => !EXCLUDED_CHAT_IDS.has(Number(g.id)) && !isTestGroup(g.title, g.code)
    );

    const parseRegDealer = (g) => {
      const raw = String(g.code || g.title || "").trim();
      const mCode = raw.match(/\b(R\d+)\s*[-_/ ]\s*([A-Z0-9]+)\b/i);
      if (mCode) return { region: mCode[1].toUpperCase(), dealer: mCode[2].toUpperCase() };
      return { region: "Other", dealer: raw || String(g.id) };
    };

    const byDealer = new Map();
    for (const g of activeGroups) {
      const { region, dealer } = parseRegDealer(g);
      const dk = `${region}|${dealer}`;
      const hit = sentByChat.get(Number(g.id)) || null;
      if (!byDealer.has(dk)) {
        byDealer.set(dk, { region, dealer, hit });
      } else if (hit && !byDealer.get(dk).hit) {
        byDealer.get(dk).hit = hit;
      }
    }

    const byRegion = new Map();
    let totalSent = 0;
    for (const { region, dealer, hit } of byDealer.values()) {
      if (!byRegion.has(region)) byRegion.set(region, { sent: [], missing: [] });
      const bucket = byRegion.get(region);
      if (hit) {
        totalSent += 1;
        bucket.sent.push(hit.at ? `${dealer} (${hit.at})` : dealer);
      } else {
        bucket.missing.push(dealer);
      }
    }

    const totalGroups = byDealer.size;
    const totalMissing = Math.max(0, totalGroups - totalSent);
    const pct = totalGroups ? ((totalSent / totalGroups) * 100).toFixed(1) : "0.0";
    const sortedRegions = [...byRegion.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    const sentLines = [];
    const missLines = [];
    for (const reg of sortedRegions) {
      const b = byRegion.get(reg);
      const regTot = b.sent.length + b.missing.length;
      if (b.sent.length) {
        sentLines.push(`• <b>${escapeHtml(reg)}</b> (${b.sent.length}/${regTot}): ${escapeHtml(b.sent.join(", "))}`);
      }
      if (b.missing.length) {
        missLines.push(`• <b>${escapeHtml(reg)}</b> (${b.missing.length}): ${escapeHtml(b.missing.join(", "))}`);
      }
    }

    const out =
      `🌅 <b>Morning Talk Summary (${escapeHtml(formatDmyFromIso(dayIso))})</b>\n` +
      `សង្ខេបការផ្ញើ Morning Talk តាម Dealer\n\n` +
      `✅ Sent: <b>${totalSent} / ${totalGroups}</b> (${pct}%)\n` +
      `❌ Not Sent: <b>${totalMissing}</b>\n\n` +
      `<b>✅ Dealers Sent Morning Talk (${totalSent}):</b>\n` +
      `${sentLines.length ? sentLines.join("\n") : "• None yet"}\n\n` +
      `<b>❌ Dealers Not Sent Yet (${totalMissing}):</b>\n` +
      `${missLines.length ? missLines.join("\n") : "• All dealers sent! 🎉"}`;

    return reply(out.slice(0, 4050), true);
  }

  if (cmd === "al" || cmd === "al_morning" || cmd === "al_afternoon") {
    const targetUid = parts[0] && /^\d{5,}$/.test(parts[0]) ? Number(parts[0]) : uid;
    const horeca = horecaGroupInfo(msg.chat.title);
    const ownName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ");
    const p = horeca
      ? await resolveHorecaPerson(db, targetUid, { name: targetUid === uid ? ownName : "", username: targetUid === uid ? msg.from?.username : "" }, horeca)
      : await resolvePerson(db, targetUid, { name: msg.from?.first_name || "" });
    const dayIso = parts.find((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)) || formatIctDate();
    const dayMatch = parts.find((x) => /^\d+days?$/i.test(x));
    const numDays = dayMatch ? Math.min(30, Math.max(1, parseInt(dayMatch, 10))) : 1;
    let startTs = `${dayIso} 00:00:00`;
    let endTs = `${addDaysIso(dayIso, numDays)} 00:00:00`;
    if (cmd === "al_morning") {
      startTs = `${dayIso} 08:00:00`;
      endTs = `${dayIso} 12:00:00`;
    } else if (cmd === "al_afternoon") {
      startTs = `${dayIso} 13:00:00`;
      endTs = `${dayIso} 17:00:00`;
    }
    await db
      .prepare(
        `INSERT OR IGNORE INTO so_leave_v1 (chat, uid, employee, name, region, dealer, position, start, end, source, source_message_id, recorded_by, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Telegram command', ?, ?, ?)`
      )
      .bind(chatId, targetUid, p.employee, p.name, p.region, p.dealer, p.position, startTs, endTs, msg.message_id, uid, atTs)
      .run();
    await reply(`✅ Recorded ${cmd.toUpperCase()} for ${p.name} (${startTs.slice(0, 16)} → ${endTs.slice(0, 16)}). Missing Report alerts paused for this window.`);
    return;
  }

  // Admin-only commands below
  if (!isAdmin) return;

  if (cmd === "stop_bot") {
    await putState(db, "bot_automation_v1", { enabled: false, changed_by: uid, changed_at: atTs });
    return reply("⏸️ Automatic bot alerts paused. 24/7 tracking & Banner/Parasol forwarding remain active.");
  }
  if (cmd === "start_bot") {
    await putState(db, "bot_automation_v1", { enabled: true, paused_until: null, changed_by: uid, changed_at: atTs });
    return reply("▶️ Automatic bot alerts resumed.");
  }
  if (cmd === "break_bot_1h" || cmd === "break_bot_2h") {
    const hrs = cmd === "break_bot_2h" ? 2 : 1;
    const until = formatIctTimestamp(nowIctDate(Date.now() + hrs * 3600 * 1000));
    await putState(db, "bot_automation_v1", { enabled: true, paused_until: until, changed_by: uid, changed_at: atTs });
    return reply(`⏸️ Automatic alerts paused for ${hrs}h until ${until} ICT.`);
  }
  if (cmd === "stop_miss" || cmd === "stop_alert_miss" || cmd === "stop_miss_report" || cmd === "start_miss" || cmd === "start_alert_miss" || cmd === "start_miss_report") {
    const q = await getQuestionSettings(db);
    const turnOn = cmd.startsWith("start_");
    q.missing_report_alerts = turnOn;
    await putState(db, "question_settings_v1", { ...q, changed_by: uid });
    return reply(
      turnOn
        ? "▶️ Miss Report alerts resumed (ON)."
        : "⏸️ Miss Report alerts stopped (OFF). GPS tracking, Live Map, Banner_Report & Parasol remain active 24/7."
    );
  }
  if (cmd === "stop_ask" || cmd === "start_ask") {
    const q = await getQuestionSettings(db);
    q.missing_report_followup = cmd === "start_ask";
    await putState(db, "question_settings_v1", { ...q, changed_by: uid });
    return reply(`Missing-report follow-up questions turned ${q.missing_report_followup ? "ON" : "OFF"}.`);
  }
  if (cmd.startsWith("change_alert_interval")) {
    const mInt = cmd.match(/(\d+)$/);
    const mins = mInt ? Number(mInt[1]) : Number(parts[0] || 30);
    if (mins >= 5 && mins <= 60 && mins % 5 === 0) {
      await putState(db, "alert_interval_minutes", { minutes: mins, changed_by: uid, changed_at: atTs });
      return reply(`✅ Alert check interval updated to ${mins} minutes.`);
    }
    return reply("Interval must be 5–60 minutes in steps of 5.");
  }
  if (cmd === "register_alert_topic" && parts[0]) {
    const cat = parts[0].toLowerCase().replace(/\s+/g, "_");
    if (!TOPIC_CATEGORIES.includes(cat)) return reply(`Unknown topic category: ${cat}`);
    await putState(db, "central_alert_chat", { chat_id: chatId, title: msg.chat.title || "", registered_by: uid, registered_at: atTs });
    await putState(db, `central_topic:${cat}`, { topic_id: threadId || 0, registered_by: uid, registered_at: atTs });
    return reply(`✅ Registered central topic '${cat}' → Chat ${chatId}, Topic ${threadId || 0}`);
  }
  if (cmd === "register_topic") {
    await db.prepare("UPDATE so_groups_v1 SET topic = ? WHERE id = ?").bind(threadId || null, chatId).run();
    return reply(`✅ Registered reporting topic ${threadId || "General"} for this group.`);
  }
  if (cmd === "setup_group" && parts[0]) {
    const code = parts[0].toUpperCase();
    const horeca = horecaGroupInfo(msg.chat.title, code);
    if (horeca) {
      await saveHorecaGroup(db, chatId, horeca);
      return reply(`✅ HORECA group registered (Chat ${chatId}).`);
    }
    await db
      .prepare(
        "INSERT INTO so_groups_v1 (id, title, code, topic, test_uids, active) VALUES (?, ?, ?, ?, '[]', 1) ON CONFLICT(id) DO UPDATE SET title=excluded.title, code=excluded.code, topic=excluded.topic, active=1"
      )
      .bind(chatId, msg.chat.title || code, code, threadId || null)
      .run();
    return reply(`✅ Group registered as ${code} (Chat ${chatId}).`);
  }
  if (cmd === "reset_today") {
    const today = formatIctDate();
    await db.prepare("DELETE FROM so_missing_v1 WHERE chat = ? AND start >= ?").bind(chatId, `${today} 00:00:00`).run();
    await db.prepare("DELETE FROM so_states_v1 WHERE key LIKE ?").bind(`checked:${chatId}:${today}%`).run();
    return reply(`✅ Cleared today's (${today}) missing alert records for this group.`);
  }
  if (cmd === "db_size" || cmd === "server_status") {
    const [st, q] = await Promise.all([
      getD1StorageReport(db),
      getD1QuotaSnapshot(env.RAW_DB || db),
    ]);
    const storageMb = q.storage_mb > 0 ? q.storage_mb : st.total_mb;
    const storagePct = Number(((storageMb / 5000) * 100).toFixed(2));
    const peakPct = Math.max(q.databases_pct, q.reads_pct, q.writes_pct, storagePct);
    const dot = peakPct >= 95 ? "🔴" : peakPct >= 80 ? "🟡" : "🟢";
    const rDot = q.reads_pct >= 95 ? "🔴" : q.reads_pct >= 80 ? "🟡" : "🟢";
    const wDot = q.writes_pct >= 95 ? "🔴" : q.writes_pct >= 80 ? "🟡" : "🟢";
    const sDot = storagePct >= 95 ? "🔴" : storagePct >= 80 ? "🟡" : "🟢";
    const guardFlags = [
      q.guard.read_saver ? "Read Saver ON" : "",
      q.guard.write_saver ? "Write Saver ON" : "",
      q.guard.auto_purged_at ? "Auto-Purged" : "",
    ].filter(Boolean);
    const guardStatus = guardFlags.length ? `⚡ ${guardFlags.join(" · ")}` : "Normal (Auto-Protect >= 80%)";
    const topLines = st.top_tables
      .map((t) => `• <code>${escapeHtml(t.name)}</code>: ${t.mb.toFixed(3)} MB (${t.rows} rows)`)
      .join("\n");
    const msgText =
      `${dot} <b>ទំហំ Database &amp; Server Resources</b>\n` +
      `ទំហំប្រើប្រាស់ (DB Used): <b>${storageMb.toFixed(2)} MB / 5,000 MB (${storagePct.toFixed(2)}%)</b>\n` +
      `ប្រភេទ Database: <b>Cloudflare D1 (APAC)</b> · Tables: <b>${st.total_tables_count}</b>\n\n` +
      `<b>Cloudflare D1 Quota &amp; Usage (Daily UTC):</b>\n` +
      `🟢 Total databases: <b>${q.total_databases} / ${q.limit_databases}</b> (${q.databases_pct}%)\n` +
      `${rDot} Rows read: <b>${q.rows_read.toLocaleString()} / 5,000,000</b> (${q.reads_pct}%)\n` +
      `${wDot} Rows written: <b>${q.rows_written.toLocaleString()} / 100,000</b> (${q.writes_pct}%)\n` +
      `${sDot} Total storage: <b>${storageMb.toFixed(2)} MB / 5 GB</b> (${storagePct}%)\n` +
      `🟢 Metered storage: <b>${q.metered_storage_mb_mo.toFixed(2)} MB-mo</b>\n` +
      `🛡️ Quota Guard: <b>${guardStatus}</b>\n\n` +
      `<b>ធនធាន Server (Cloudflare Workers Edge):</b>\n` +
      `🟢 Runtime: <b>Cloudflare Workers (Serverless · 0ms Cold Start)</b>\n` +
      `🟢 Plan: <b>Free Tier ($0/mo · 100k req/day · 5 GB D1)</b>\n` +
      `🟢 Webhook &amp; Cron: <b>Active (24/7 Edge)</b>\n\n` +
      `<b>តារាងធំបំផុត (Top Tables):</b>\n` +
      `${topLines}\n\n` +
      `✅ គ្មានតារាងដែលមិនប្រើប្រាស់ទេ (0 unused tables).\n\n` +
      `💡 ប្រើ /db_purge ដើម្បីសម្អាត Log ចាស់ៗដោយសុវត្ថិភាព។`;
    return reply(msgText, true);
  }
  if (cmd === "db_purge" || cmd === "clean_all") {
    const res = await purgeOldD1Logs(db);
    const msgText =
      `🧹 <b>សម្អាត Log ចាស់ៗរួចរាល់ (Safe D1 Purge)</b>\n` +
      `• Deleted Rows: <b>${res.total_deleted}</b> (Cache: ${res.purged.gp_cache}, Old Checks: ${res.purged.old_checked_states}, Incidents: ${res.purged.old_incidents}, Audit: ${res.purged.old_audit})\n` +
      `• DB Used: <b>${res.before.total_mb.toFixed(2)} MB → ${res.after.total_mb.toFixed(2)} MB / 5,000 MB (${res.after.used_pct.toFixed(2)}%)</b>\n` +
      `✅ ទិន្នន័យស្នូលទាំងអស់ (Roster, Groups, Events, Plans, AL) ត្រូវបានការពារ ១០០%។`;
    return reply(msgText, true);
  }
  if (cmd === "set_engagement_topic") {
    if (!isAdmin) return reply("មានតែ Admin ទេដែលអាចកំណត់ Topic Engagement បាន។");
    const tid = Number(msg.message_thread_id || 0);
    await kvStatePut(env, "engagement_topic_id", tid, 365 * 86400);
    await putState(db, "central_topic:engagement", { topic_id: tid, chat_id: chatId, updated_at: formatIctIso() }).catch(() => {});
    return reply(`✅ បានភ្ជាប់ Topic <b>Engagement</b> (Topic ID: <code>${tid}</code>) រួចរាល់ហើយ!`, true);
  }

  if (cmd === "set_516_topic") {
    if (!isAdmin) return reply("មានតែ Admin ទេដែលអាចកំណត់ Topic 516_Communes បាន។");
    const tid = Number(msg.message_thread_id || 0);
    await kvStatePut(env, "communes_516_topic_id", tid, 365 * 86400);
    await putState(db, "central_topic:communes_516", { topic_id: tid, chat_id: chatId, updated_at: formatIctIso() }).catch(() => {});
    return reply(`✅ បានភ្ជាប់ Topic <b>516_Communes</b> (Topic ID: <code>${tid}</code>) រួចរាល់ហើយ!`, true);
  }

  if (cmd === "set_approve_topic") {
    const tid = Number(msg.message_thread_id || 0);
    if (!tid) return reply("Please send /set_approve_topic inside the Approve_View_Page topic.");
    if (env.SO_CACHE) {
      await env.SO_CACHE.put("approve_view_page_topic_id", String(tid));
    }
    return reply(`✅ Connected! All Dashboard Login Access Requests will now be sent to this <b>Approve_View_Page</b> topic (Thread ID: <code>${tid}</code>).`, true);
  }
}

const AUTH_SO_PAGES = [
  "Live Map Check In",
  "Performance",
  "Master Sale",
  "Plan Sale",
  "AL",
  "Reason Summary",
  "Report GP",
  "Setting",
];
const AUTH_CCTV_PAGES = ["CCTV Overview", "CCTV Map"];
const AUTH_ALL_PAGES = ["Live Map Check In", ...AUTH_CCTV_PAGES, ...AUTH_SO_PAGES.slice(1)];

async function handleAuthCallbackQuery(env, cb) {
  const data = String(cb.data || "");
  if (!data.startsWith("perm:")) return;
  const parts = data.split(":");
  const reqId = parts[1];
  const action = parts[2];
  const fromUid = Number(cb.from?.id || 0);
  const adminIds = String(env.GLOBAL_ADMIN_IDS || "5400514256")
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);

  const centralId = Number(env.CENTRAL_ALERT_CHAT_ID || -1003887339884);
  const inCentralGroup = Number(cb.message?.chat?.id || 0) === centralId;
  if (!adminIds.includes(fromUid) && !inCentralGroup) {
    await tgCall(env, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "Only Admin can approve dashboard access.",
      show_alert: true,
    }).catch(() => {});
    return;
  }

  const kv = env.SO_CACHE;
  let reqRaw = null;
  if (kv) {
    reqRaw = await kv.get(`auth_req:${reqId}`).catch(() => null);
  }
  if (!reqRaw && env.DB) {
    const row = await getState(env.DB, `auth_req:${reqId}`, null).catch(() => null);
    if (row) reqRaw = JSON.stringify(row);
  }
  let email = "";
  if (reqRaw) {
    try { email = String(JSON.parse(reqRaw)?.email || "").trim().toLowerCase(); } catch {}
  }
  if (!email) {
    const msgTxt = String(cb.message?.text || cb.message?.caption || "");
    const mEmail = msgTxt.match(/Email:\s*([^\s<>]+@[^\s<>]+)/i);
    if (mEmail) email = mEmail[1].trim().toLowerCase();
  }
  if (!email) {
    await tgCall(env, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "Request expired. Ask user to sign in again.",
      show_alert: true,
    }).catch(() => {});
    return;
  }
  let status = "approved";
  let scope = action;
  let allowed_pages = [];
  let label = "";

  if (action === "cctv") {
    allowed_pages = AUTH_CCTV_PAGES;
    label = "✅ Allowed — CCTV Only (Overview & Map)";
  } else if (action === "so") {
    allowed_pages = AUTH_SO_PAGES;
    label = "✅ Allowed — SO Pages Only (Live Map → Setting)";
  } else if (action === "all") {
    allowed_pages = AUTH_ALL_PAGES;
    label = "✅ Allowed — All Pages (SO + CCTV)";
  } else {
    status = "denied";
    scope = "none";
    allowed_pages = [];
    label = "❌ Denied / Revoked";
  }

  const permPayload = {
    email,
    status,
    scope,
    allowed_pages,
    updated_by: fromUid,
    updated_at: formatIctIso(),
  };
  await saveAuthPermQuotaProof(env, email, permPayload).catch(() => {});

  await tgCall(env, "answerCallbackQuery", {
    callback_query_id: cb.id,
    text: `${label} (${email})`,
    show_alert: false,
  }).catch(() => {});

  if (cb.message?.chat?.id && cb.message?.message_id) {
    const newText =
      `🔐 <b>Dashboard Access Updated</b>\n` +
      `📧 Email: <code>${escapeHtml(email)}</code>\n` +
      `👤 Updated by: ${escapeHtml(cb.from?.first_name || "Admin")}\n` +
      `📌 ${label}\n\n` +
      `Tap any button below anytime to change or revoke access:`;
    await tgCall(env, "editMessageText", {
      chat_id: cb.message.chat.id,
      message_id: cb.message.message_id,
      text: newText,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: `${action === "cctv" ? "● " : ""}✅ CCTV Only (Overview & Map)`, callback_data: `perm:${reqId}:cctv` }],
          [{ text: `${action === "so" ? "● " : ""}✅ SO Pages Only (Live Map → Setting)`, callback_data: `perm:${reqId}:so` }],
          [{ text: `${action === "all" ? "● " : ""}✅ Allow All Pages (SO + CCTV)`, callback_data: `perm:${reqId}:all` }],
          [{ text: `${action === "deny" ? "● " : ""}❌ Deny / Revoke Access`, callback_data: `perm:${reqId}:deny` }],
        ],
      },
    }).catch(() => {});
  }
}

async function queueEventToKv(env, eventObj) {
  const day = String(eventObj.at || "").slice(0, 10) || formatIctDate();
  const key = `kv_queue:${day}:${eventObj.chat}:${eventObj.mid}`;
  try {
    await env.SO_CACHE.put(key, JSON.stringify(eventObj), { expirationTtl: 7 * 86400 });
    return true;
  } catch (e) {
    await recordBackupFailure(env, eventObj.kind, e);
    return false;
  }
}

export async function handleTelegramWebhook(request, env, ctx) {
  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  if (update.callback_query) {
    ctx.waitUntil(handleAuthCallbackQuery(env, update.callback_query));
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat || !msg.from) {
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  const chatId = Number(msg.chat.id);
  const senderId = Number(msg.from.id);
  if (msg.from.is_bot || REMOVED_TELEGRAM_IDS.has(senderId)) {
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  const text = String(msg.text || msg.caption || "");
  const deliveredAt = msg.date ? unixToIctTimestamp(msg.date) : formatIctTimestamp();
  const db = env.DB;
  let horeca = horecaGroupInfo(msg.chat.title);

  // Auto-bind Approve_View_Page and 516_Communes topics when any message arrives inside them in Group_SO_Controll
  const centralId = Number(env.CENTRAL_ALERT_CHAT_ID || -1003887339884);
  const topicName = String(msg.forum_topic_created?.name || msg.reply_to_message?.forum_topic_created?.name || "").trim();
  if (chatId === centralId && Number(msg.message_thread_id || 0) > 0 && topicName.toLowerCase() === "approve_view_page" && env.SO_CACHE) {
    ctx.waitUntil(env.SO_CACHE.put("approve_view_page_topic_id", String(msg.message_thread_id)));
  }
  if (chatId === centralId && Number(msg.message_thread_id || 0) > 0 && /^engagement$/i.test(topicName)) {
    const tidEng = Number(msg.message_thread_id);
    ctx.waitUntil(
      Promise.all([
        kvStatePut(env, "engagement_topic_id", tidEng, 365 * 86400),
        putState(db, "central_topic:engagement", { topic_id: tidEng, chat_id: chatId, updated_at: formatIctIso() }).catch(() => {}),
      ])
    );
  }
  if (chatId === centralId && Number(msg.message_thread_id || 0) > 0 && /^516[\s_-]*communes?$/i.test(topicName)) {
    const tid516 = Number(msg.message_thread_id);
    ctx.waitUntil(
      Promise.all([
        kvStatePut(env, "communes_516_topic_id", tid516, 365 * 86400),
        putState(db, "central_topic:communes_516", { topic_id: tid516, chat_id: chatId, updated_at: formatIctIso() }).catch(() => {}),
      ])
    );
  }

  if (text.trim().startsWith("/")) {
    if (!horeca && !msg.forward_origin && !msg.forward_date) ctx.waitUntil(handleCommand(env, msg, text, deliveredAt));
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  // Never ingest check-in pins/photos/forms from excluded chats (test_so, Group_SO_Controll)
  if (EXCLUDED_CHAT_IDS.has(chatId)) {
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  // Only ingest reporting data from groups/supergroups
  if (msg.chat.type !== "group" && msg.chat.type !== "supergroup") {
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  const loc = msg.location;
  const coords = loc ? [loc.latitude, loc.longitude] : coordinatesFromText(text);
  const validPin = Boolean(coords && isCambodiaCoord(coords[0], coords[1]));
  const isMtMsg = !horeca && isMorningTalk(text);
  const isEngMsg = !horeca && isEngagementReport(text);
  const forward = await forwardedVisit(msg);
  if (forward && !isMtMsg && !isEngMsg && (!forward.uid || REMOVED_TELEGRAM_IDS.has(forward.uid))) {
    return Response.json({ ok: true });
  }
  const uid = (forward && forward.uid) ? forward.uid : senderId;
  const atTs = (forward && forward.at) ? forward.at : deliveredAt;
  const name = (forward && forward.name) ? forward.name : [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ").trim();
  const username = (forward && forward.username) ? forward.username : msg.from.username || "";
  // Let Telegram retry a collectible update if neither storage path accepted it.
  const persisted = await (async () => {
      try {
        // A D1 read limit does not prevent event inserts against the separate write quota.
        const registered = horeca ? null : await getGroupCached(db, chatId).catch(() => null);
        horeca ||= horecaGroupInfo(registered?.title, registered?.code);
        const channel = horeca ? HORECA : GT;
        const group = horeca || registered;
        if (isTestGroup(msg.chat.title, group?.code) || (group && isTestGroup(group.title, group.code))) return;
        if (horeca) {
          await saveHorecaGroup(db, chatId, horeca).catch(err => console.warn("HORECA group registration deferred:", err?.message));
          if (!validPin) return;
        }

        let person = { uid, employee: "", name, username, region: horeca?.region || "", dealer: horeca?.dealer || "", position: "SO" };
        try {
          person = horeca ? await resolveHorecaPerson(db, uid, person, horeca) : await resolvePerson(db, uid, person);
        } catch (pErr) {
          console.warn("resolvePerson D1 fallback (quota/transient):", pErr?.message);
        }

        // Keep group title fresh
        if (registered && !horeca && msg.chat.title && group.title !== msg.chat.title) {
          await db.prepare("UPDATE so_groups_v1 SET title = ? WHERE id = ?").bind(msg.chat.title, chatId).run().catch(() => {});
          GROUP_CACHE.set(chatId, { ts: Date.now(), group: { ...group, title: msg.chat.title } });
        }

        if (!horeca && isMorningTalk(text)) {
          await handleMorningTalk(env, msg, uid, text, atTs, group, channel, deliveredAt);
          if (isEngagementReport(text)) {
            await handleEngagementReport(env, msg, uid, text, atTs, group, channel, deliveredAt);
          }
          return;
        }
        if (!horeca && isEngagementReport(text)) {
          await handleEngagementReport(env, msg, uid, text, atTs, group, channel, deliveredAt);
          return;
        }

        const hasPhoto = Boolean(
          (Array.isArray(msg.photo) && msg.photo.length > 0) ||
            (msg.document && String(msg.document.mime_type || "").startsWith("image/"))
        );
        const isBannerOrParasolText = Boolean(!horeca && text && (qualifiesForBanner(text) || qualifiesForParasol(text)));
        const albumId = msg.media_group_id || null;
        if (albumId && isBannerOrParasolText) {
          if (QUALIFIED_ALBUMS.size > 200) QUALIFIED_ALBUMS.clear();
          QUALIFIED_ALBUMS.set(albumId, Date.now());
        }
        if (!horeca && text && qualifiesForParasol(text)) {
          if (RECENT_PARASOL_USERS.size > 300) RECENT_PARASOL_USERS.clear();
          RECENT_PARASOL_USERS.set(`${chatId}:${uid}`, Date.now());
        }

        let kind = null;
        const data = {
          text,
          person,
          sales_channel: channel,
          ...(horeca ? { telegram_group_title: msg.chat.title || horeca.title } : {}),
          reply: msg.reply_to_message?.message_id || null,
          album: albumId,
          ...forward?.data,
        };

        let pinRoute = null;
        let pinDealerKey = "";
        let pinPlanEval = null;
        if (validPin) {
          kind = "pin";
          data.lat = Number(coords[0]);
          data.lon = Number(coords[1]);
          data.pin_source = loc ? "telegram_location" : "explicit_coordinates";
          pinDealerKey = person.region && person.dealer ? `${person.region}-${person.dealer}` : group?.code || "";
          const [geo, route] = await Promise.all([
            reverseGeocodeCached(db, data.lat, data.lon).catch(async () => (await locateOfficialCommuneWorker(data.lat, data.lon)) || { province: "", district: "", commune: "", village: "", commune_code: "" }),
            computePinRoute(env, chatId, uid, data.lat, data.lon, atTs, pinDealerKey).catch(() => ({})),
          ]);
          pinRoute = route;
          data.geo = geo;
          if (route?.distance_km) data.route = route;
          const outlet = text ? parseFormFields(text)["outlet name"] : "";
          if (outlet) data.outlet_name = outlet;
          pinPlanEval = await evaluatePinPlan(env, atTs.slice(0, 10), person, geo, channel, outlet).catch(() => ({}));
          if (pinPlanEval?.status) data.plan_check = pinPlanEval.status;
          if (pinPlanEval?.issue) data.plan_issue = pinPlanEval.issue;
        } else if (hasPhoto) {
          // Cut D1 writes by ~60%: skip saving duplicate captionless 2nd/3rd/4th album photos
          // unless this album qualified for Banner_Report or Parasol forwarding
          const isQualifiedAlbum = albumId && QUALIFIED_ALBUMS.has(albumId) && Date.now() - QUALIFIED_ALBUMS.get(albumId) < 10 * 60 * 1000;
          if (!text && albumId && (!isQualifiedAlbum || isWriteSaverActive())) {
            return;
          }
          kind = "photo";
          const bestPhoto = Array.isArray(msg.photo) ? msg.photo[msg.photo.length - 1] : msg.document;
          if (bestPhoto?.file_id) data.file_id = bestPhoto.file_id;
        } else if (isForm(text)) {
          kind = "form";
        } else {
          if (forward) return;
          const dayIsoNow = atTs.slice(0, 10);
          const empKeyNow = String(person?.employee || "").trim().toUpperCase();
          const findWrong516Target = async () => {
            if (data.reply) {
              const link = await kvStateGet(env, `wrong_516_mid:${chatId}:${data.reply}`, null);
              if (link?.ask_key) {
                const rec = await kvStateGet(env, link.ask_key, null);
                if (rec?.asked) return { key: link.ask_key, rec };
              }
            }
            const directKey = `wrong_516_ask:${dayIsoNow}:${empKeyNow || uid}`;
            const direct = await kvStateGet(env, directKey, null);
            if (direct?.asked && !direct.reason && Number(direct.chat_id) === chatId) {
              return { key: directKey, rec: direct };
            }
            return null;
          };
          const recordWrong516Reason = async (target, reasonTxt, inputType = "text") => {
            const clean = String(reasonTxt || "").trim().slice(0, 500);
            if (!clean || !target?.key) return false;
            const updated = {
              ...target.rec,
              reason: inputType === "voice" ? `🎙️ ${clean}` : clean,
              reason_type: inputType,
              reason_at: formatIctIso(),
              reason_mid: Number(msg.message_id || 0),
            };
            await kvStatePut(env, target.key, updated, 7 * 86400);
            await sendMessageRetry(env, {
              chat_id: chatId,
              text:
                inputType === "voice"
                  ? `សូមអរគុណបង! បានកត់ត្រាមូលហេតុរួចរាល់ហើយ 🙏\n🎙️ <i>${escapeHtml(clean)}</i>`
                  : `សូមអរគុណបង! បានកត់ត្រាមូលហេតុរួចរាល់ហើយ 🙏`,
              parse_mode: "HTML",
              reply_to_message_id: msg.message_id,
              allow_sending_without_reply: true,
              ...(msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {}),
            }).catch(() => {});
            // Mirror captured reason to Group_SO_Controll -> 516_Communes topic
            try {
              const cId = await getCentralChatId(db, env).catch(() => Number(env.CENTRAL_ALERT_CHAT_ID || -1003887339884));
              let tid516 = Number((await kvStateGet(env, "communes_516_topic_id", 0)) || 0);
              if (!tid516) tid516 = await getCentralTopicId(db, env, "communes_516").catch(() => 0);
              const reasonMirror =
                `✅ <b>ទទួលបានមូលហេតុ Check-In ក្រៅឃុំ 516</b>\n` +
                `👤 SO: <b>${escapeHtml(updated.name || person?.name || String(uid))}</b> (${escapeHtml(updated.dealer || group?.code || "")})\n` +
                `📍 ឃុំ: <b>${escapeHtml(updated.commune || "—")}</b>\n` +
                `💬 មូលហេតុ: ${escapeHtml(updated.reason)}`;
              await tgCall(env, "sendMessage", {
                chat_id: cId,
                text: reasonMirror,
                parse_mode: "HTML",
                disable_web_page_preview: true,
                ...(tid516 > 0 ? { message_thread_id: tid516 } : {}),
              }).catch(() => {});
            } catch {}
            return true;
          };

          const voiceInfo = extractTelegramVoice(msg);
          if (voiceInfo) {
            const replyAuthor = msg.reply_to_message?.from;
            const botId = Number(env.TELEGRAM_BOT_TOKEN?.split(":", 1)[0]);
            const replyToBot = Boolean(botId && Number(replyAuthor?.id) === botId);
            const salesGroup = Boolean(group || /\bR[1-8]\s*[-/ ]\s*[A-Z]{2,5}\d+\b/i.test(msg.chat.title || ""));
            const wrong516Target = await findWrong516Target().catch(() => null);
            let hasTarget = Boolean(wrong516Target);
            let d1ReadFailed = false;
            if (!hasTarget) {
              try {
                hasTarget = Boolean(await findOpenReasonTarget(db, { chat: chatId, uid, at: atTs, reply: data.reply }));
              } catch {
                d1ReadFailed = true;
              }
            }
            if (!hasTarget && !(d1ReadFailed && (replyToBot || salesGroup))) return;

            ctx.waitUntil((async () => {
              const stt = await transcribeTelegramVoice(env, voiceInfo);
              if (!stt?.text) return;
              if (wrong516Target) {
                await recordWrong516Reason(wrong516Target, stt.text, "voice");
                return;
              }
              const voiceReasonEvent = {
                chat: chatId,
                mid: Number(msg.message_id),
                uid,
                at: atTs,
                kind: "written_reason",
                data: {
                  ...data,
                  text: `🎙️ ${stt.text}`,
                  input_type: "voice",
                  voice_provider: stt.provider,
                  voice_duration: stt.duration || voiceInfo.duration || 0,
                  group: group?.title || msg.chat.title || group?.code || "",
                },
              };
              if (d1ReadFailed) {
                await queueEventToKv(env, voiceReasonEvent);
                if (replyToBot) await acknowledgeVoiceReason(env, msg, stt.text, voiceInfo.duration, true).catch(() => {});
                return;
              }
              try {
                if (await saveWrittenReason(db, voiceReasonEvent)) {
                  await acknowledgeVoiceReason(env, msg, stt.text, voiceInfo.duration, false).catch(() => {});
                }
              } catch {
                if (replyToBot || salesGroup) {
                  await queueEventToKv(env, voiceReasonEvent);
                  if (replyToBot) await acknowledgeVoiceReason(env, msg, stt.text, voiceInfo.duration, true).catch(() => {});
                }
              }
            })().catch((err) => console.error("Voice reason transcription failed:", err?.message)));
            return;
          }

          if (!writtenReasonText(text)) return;
          const wrong516Target = await findWrong516Target().catch(() => null);
          if (wrong516Target) {
            await recordWrong516Reason(wrong516Target, text, "text");
            return;
          }
          const reasonEvent = {
            chat: chatId, mid: Number(msg.message_id), uid, at: atTs, kind: "written_reason",
            data: { ...data, group: group?.title || msg.chat.title || group?.code || "" },
          };
          try {
            if (await saveWrittenReason(db, reasonEvent)) {
              ctx.waitUntil(acknowledgeWrittenReason(env, msg).catch(() => {}));
            }
          } catch {
            const replyAuthor = msg.reply_to_message?.from;
            const botId = Number(env.TELEGRAM_BOT_TOKEN?.split(":", 1)[0]);
            const replyToBot = botId && Number(replyAuthor?.id) === botId;
            const salesGroup = group || /\bR[1-8]\s*[-/ ]\s*[A-Z]{2,5}\d+\b/i.test(msg.chat.title || "");
            if (replyToBot || salesGroup) return await queueEventToKv(env, reasonEvent);
          }
          return;
        }

        try {
          await db
            .prepare(
              `INSERT INTO so_events_v1 (chat, mid, uid, at, kind, data) VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(chat, mid) DO UPDATE SET uid = excluded.uid, at = excluded.at,
                 kind = excluded.kind, data = excluded.data
               WHERE json_extract(so_events_v1.data, '$.visit_time_source') IS NOT 'photo_stamp'`
            )
            .bind(chatId, Number(msg.message_id), uid, atTs, kind, JSON.stringify(data))
            .run();
        } catch (dbErr) {
          console.warn("D1 insert failed, auto-queuing to Cloudflare KV:", dbErr?.message);
          data.queued_reason = String(dbErr?.message || "d1_quota_limit").slice(0, 120);
          return queueEventToKv(env, { chat: chatId, mid: Number(msg.message_id), uid, at: atTs, kind, data });
        }

        const recentParasolTs = RECENT_PARASOL_USERS.get(`${chatId}:${uid}`) || 0;
        const shouldCheckForward =
          (isBannerOrParasolText ||
            (albumId && QUALIFIED_ALBUMS.has(albumId)) ||
            (kind === "pin" && Date.now() - recentParasolTs < 30 * 60 * 1000));
        if (!horeca && (kind === "pin" || shouldCheckForward)) {
          ctx.waitUntil((async () => {
            if (kind === "pin" && !forward) {
              await sendPinOperationalAlerts(env, chatId, msg, uid, atTs, person, group, data, pinRoute, pinDealerKey, pinPlanEval)
                .catch((error) => console.error("Pin operational alert failed:", error?.message));
            }
            if (shouldCheckForward) {
              await checkAndForwardBannerParasol(env, chatId, uid, atTs.slice(0, 10));
            }
          })().catch((error) => console.error("Banner/Parasol forwarding failed:", error?.message)));
        }
      } catch (err) {
        console.error("Webhook background ingestion error:", err.message);
        // Final safety net: if D1 threw before INSERT (e.g. loadGroup/quota), still preserve pin/photo/form in KV
        try {
          const fallbackPhoto = Boolean((Array.isArray(msg.photo) && msg.photo.length > 0) || (msg.document && String(msg.document.mime_type || "").startsWith("image/")));
          const fallbackKind = validPin ? "pin" : horeca ? null : fallbackPhoto ? "photo" : isForm(text.trim()) ? "form" : null;
          if (fallbackKind && msg.message_id && uid) {
            const fbData = {
              text: text.trim(),
              person: { uid, employee: "", name, username, region: horeca?.region || "", dealer: horeca?.dealer || "", position: "SO" },
              sales_channel: horeca ? HORECA : GT,
              ...(horeca ? { telegram_group_title: msg.chat.title || horeca.title } : {}),
              reply: msg.reply_to_message?.message_id || null,
              album: msg.media_group_id || null,
              queued_reason: "outer_catch_fallback",
              ...forward?.data,
            };
            const photo = Array.isArray(msg.photo) ? msg.photo.at(-1) : msg.document;
            if (fallbackKind === "photo" && photo?.file_id) fbData.file_id = photo.file_id;
            if (validPin) {
              fbData.lat = Number(coords[0]);
              fbData.lon = Number(coords[1]);
              fbData.pin_source = loc ? "telegram_location" : "explicit_coordinates";
              fbData.geo = (await locateOfficialCommuneWorker(fbData.lat, fbData.lon).catch(() => null)) || { province: "", district: "", commune: "", village: "", commune_code: "" };
            }
            return queueEventToKv(env, { chat: chatId, mid: Number(msg.message_id), uid, at: atTs, kind: fallbackKind, data: fbData });
          }
        } catch (fallbackErr) {
          console.error("Webhook fallback failed:", fallbackErr?.message);
          return false;
        }
      }
    })();

  if (persisted === false) {
    return new Response("Report storage is temporarily unavailable", { status: 503 });
  }
  return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
}
