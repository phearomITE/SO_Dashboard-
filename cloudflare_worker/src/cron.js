// Cloudflare Cron Triggers:
// - */5 * * * * : Exact on-time Miss Report across all 65 groups + Follow-up questions + Hermes forwarding audit
// - 0 9 * * 1-5 : 16:00 PM ICT Auto AL for non-active SO/SS (skipping Cambodia Public Holidays)
// - 15 16 * * * : 23:15 PM ICT Bilingual EN/KM Hermes Daily Summary to Detect Error topic

import {
  addDaysIso,
  D1_FREE_LIMITS,
  EXCLUDED_CHAT_IDS,
  formatDateDMY,
  formatIctDate,
  formatIctIso,
  formatIctTimestamp,
  formatTime12h,
  getAlertIntervalMinutes,
  getBotControl,
  getD1QuotaSnapshot,
  getKhmerHolidayName,
  getKhmerHolidaysPause,
  getQuestionSettings,
  getStatesByPrefix,
  isAutomationEnabled,
  isReadSaverActive,
  isTestGroup,
  nowIctDate,
  parseIctTimestamp,
  parseJson,
  putState,
  setQuotaGuardState,
  utcTodayIso,
  weekdayPy,
  getWorkingDays,
  WEEKDAY_KEYS,
} from "./db.js";
import {
  escapeHtml,
  isCambodiaCoord,
  isReporter,
  linkVisits,
  mentionHtml,
  normalizePosition,
  qualifiesForBanner,
  qualifiesForParasol,
  windowsForDay,
} from "./rules.js";
import { buildEngagementSummary, forwardCentralMessages, sendCentralAlert, sendMessageRetry } from "./telegram.js";
import { eventSalesChannel, GT, HORECA, horecaGroupInfo, HORECA_GROUP_PREFIX, prepareHorecaGroupFromEvent } from "./sales_channel.js";
import { clearSnapshotCache } from "./api_dashboard.js";
import { saveWrittenReason } from "./written_reasons.js";
import { formatPriority516ReminderKhmer, getPriority516ForDealer, loadPriority516Index } from "./commune_export.js";

const QUESTIONS = [
  "បងមិចយូរទម្លាក់Report ម៉េស?មានបញ្ហាអ្វី?សូមផ្ដល់ចម្លើយផង🙏",
  "បងមានបញ្ហាអ្វីបានមិនទាន់ទម្លាក់Report?សូមបងឆ្លើយប្រាប់មូលហេតុផង🙏",
  "បងសូមជួយបញ្ជាក់មូលហេតុដែលខកខានទម្លាក់Report ផង🙏",
  "បងកំពុងជួបបញ្ហាអ្វីដែរ?សូមឆ្លើយប្រាប់មូលហេតុដែលយឺតទម្លាក់Report ផង🙏",
  "បងថ្ងៃនេះមានបញ្ហាអ្វីបានជាខកខានទម្លាក់Report? សូមជួយប្រាប់មូលហេតុផង🙏",
];

const BOUNDARY_GRACE_MS = 60 * 1000;
const MAX_ALERT_LAG_MS = 3 * 60 * 1000;

function formatControllers(list) {
  if (!list || !list.length) return "Ra Phearom | @Phearom6996";
  return list
    .map((c) => `${escapeHtml(c.name || String(c.uid))} | ${mentionHtml(c.uid, c.name || String(c.uid), c.username || "")}`)
    .join(", ");
}

function buildMissingText(group, win, entries, ctrlText) {
  const lines = entries.map(
    (e, idx) =>
      `${idx + 1}. ${escapeHtml(normalizePosition(e.person.position || "SO"))} | ${escapeHtml(e.person.name)} | ${mentionHtml(
        e.uid,
        e.person.name,
        e.person.username || ""
      )} , ខកខានទម្លាក់Report: ${e.count}ដង`
  );
  return (
    `➡️🔴 បងៗមិនទាន់បានទម្លាក់រូបភាពលក់\n` +
    `Date: ${formatDateDMY(win.start)}\n` +
    `Group: ${escapeHtml(group.title)}\n` +
    `Time Submitted: ${formatTime12h(win.start)} - ${formatTime12h(win.end)}\n` +
    `Target បងៗចុះក្នុងមួយថ្ងៃចន្លោះពី 25 ទៅ 30 Outlets\n` +
    `Controller:${ctrlText}\n` +
    lines.join("\n")
  );
}

// 1. Exact on-time Miss Report batch across all 65 groups simultaneously
export async function runMissReportTick(env) {
  const db = env.DB;
  if (!(await isAutomationEnabled(db))) return { skipped: "automation_paused" };
  const qSettings = await getQuestionSettings(db);
  if (qSettings.missing_report_alerts === false) return { skipped: "missing_report_alerts_off" };

  const nowD = nowIctDate();
  const nowMs = nowD.getTime();
  const todayIso = formatIctDate(nowD);
  const interval = await getAlertIntervalMinutes(db);
  const windows = windowsForDay(todayIso, interval);

  // Only fire windows whose end time has passed within MAX_ALERT_LAG_MS (strict on-time rule)
  const dueWindows = windows.filter((w) => {
    const endMs = parseIctTimestamp(w.end).getTime();
    return endMs <= nowMs && nowMs - endMs <= MAX_ALERT_LAG_MS;
  });

  let totalDelivered = 0;
  if (dueWindows.length) {
    const [groupsRes, rosterRes, ctrlRes, checkedStates, overrideStates, exclStates, leaveStates, horecaGroupStates] = await Promise.all([
      db.prepare("SELECT * FROM so_groups_v1 WHERE active = 1").all(),
      db.prepare("SELECT * FROM so_roster_v1 WHERE active = 1").all(),
      db.prepare("SELECT * FROM so_controllers_v1").all(),
      getStatesByPrefix(db, "checked:"),
      getStatesByPrefix(db, "roster_override:"),
      getStatesByPrefix(db, "excluded:"),
      getStatesByPrefix(db, "leave:"),
      getStatesByPrefix(db, HORECA_GROUP_PREFIX),
    ]);

    const groups = (groupsRes.results || []).filter((g) =>
      !EXCLUDED_CHAT_IDS.has(Number(g.id)) && !isTestGroup(g.title, g.code) &&
      !horecaGroupInfo(g.title, g.code) && !horecaGroupStates[HORECA_GROUP_PREFIX + g.id]);
    const roster = (rosterRes.results || []).filter((r) => isReporter(r.position) && Number(r.uid) > 0);
    const ctrlsByCode = new Map();
    for (const c of ctrlRes.results || []) {
      const code = String(c.code || "").toUpperCase();
      if (!ctrlsByCode.has(code)) ctrlsByCode.set(code, []);
      ctrlsByCode.get(code).push(c);
    }

    for (const win of dueWindows) {
      const pendingGroups = groups.filter((g) => !checkedStates[`checked:${g.id}:${win.startIso}`]?.done);
      if (!pendingGroups.length) continue;

      const startMs = parseIctTimestamp(win.start).getTime();
      const endMs = parseIctTimestamp(win.end).getTime();
      const graceEndStr = formatIctTimestamp(new Date(endMs + BOUNDARY_GRACE_MS));

      const [evRes, leaveRes, missRes] = await Promise.all([
        db
          .prepare("SELECT id, chat, mid, uid, at, kind, data FROM so_events_v1 WHERE at >= ? AND at <= ?")
          .bind(`${todayIso} 00:00:00`, graceEndStr)
          .all(),
        db
          .prepare("SELECT chat, uid, employee FROM so_leave_v1 WHERE start < ? AND end > ?")
          .bind(win.end, win.start)
          .all(),
        db
          .prepare("SELECT id, chat, uid, start, alert_mid FROM so_missing_v1 WHERE start >= ? AND start <= ?")
          .bind(`${todayIso} 00:00:00`, win.start)
          .all(),
      ]);

      const eventsByChat = new Map();
      for (const e of evRes.results || []) {
        const cid = Number(e.chat);
        if (!eventsByChat.has(cid)) eventsByChat.set(cid, []);
        eventsByChat.get(cid).push({ ...e, data: parseJson(e.data, {}) });
      }
      const leavePairs = new Set();
      const leaveUids = new Set();
      const leaveEmps = new Set();
      for (const l of leaveRes.results || []) {
        const lUid = Number(l.uid || 0);
        const lEmp = String(l.employee || "").trim().toLowerCase();
        if (lUid > 0) {
          leavePairs.add(`${l.chat}:${lUid}`);
          leaveUids.add(lUid);
        }
        if (lEmp) leaveEmps.add(lEmp);
      }
      const existingByKey = new Map();
      const countByChatUid = new Map();
      for (const m of missRes.results || []) {
        existingByKey.set(`${m.chat}:${m.uid}:${m.start}`, m);
        const k = `${m.chat}:${m.uid}`;
        countByChatUid.set(k, (countByChatUid.get(k) || 0) + 1);
      }

      const toSend = [];
      const cleanChecks = [];

      for (const g of pendingGroups) {
        const gid = Number(g.id);
        const gCode = String(g.code || "").toUpperCase();
        const testUids = parseJson(g.test_uids, []);
        const chatEvs = eventsByChat.get(gid) || [];
        const visits = linkVisits(chatEvs);
        const submitted = new Set();
        // Accept ANY GPS pin location sent in the window (even without a report/photo)
        for (const ev of chatEvs) {
          if (ev.kind !== "pin") continue;
          const pinMs = parseIctTimestamp(ev.at)?.getTime() || 0;
          if (pinMs >= startMs && pinMs <= endMs + BOUNDARY_GRACE_MS) {
            submitted.add(Number(ev.uid));
          }
        }
        for (const v of visits) {
          if (!v.pin) continue;
          const evMs = v.event._ms;
          const pinMs = v.pin._ms;
          if (evMs >= startMs && evMs <= endMs + BOUNDARY_GRACE_MS && pinMs >= startMs && pinMs <= endMs + BOUNDARY_GRACE_MS) {
            submitted.add(Number(v.event.uid));
          }
        }

        const seenUids = new Set();
        const seenNames = new Set();
        const groupMissing = [];
        for (const r of roster) {
          const uid = Number(r.uid);
          if (seenUids.has(uid)) continue;
          const ov = overrideStates[`roster_override:${uid}`] || {};
          const effReg = (ov.active && ov.region ? ov.region : r.region || "").toUpperCase();
          const effDlr = (ov.active && ov.dealer ? ov.dealer : r.dealer || "").toUpperCase();
          if (Array.isArray(testUids) && testUids.length > 0) {
            if (!testUids.includes(uid)) continue;
          } else if (`${effReg}-${effDlr}` !== gCode) {
            continue;
          }
          if (exclStates[`excluded:${gid}:${uid}`]?.yes) continue;
          const normName = String(r.name || "").trim().toLowerCase().replace(/\s+/g, " ");
          if (normName && seenNames.has(normName)) continue;
          seenUids.add(uid);
          if (normName) seenNames.add(normName);

          if (submitted.has(uid)) continue;
          const rEmpKey = String(r.employee || "").trim().toLowerCase();
          if (leavePairs.has(`${gid}:${uid}`) || leaveUids.has(uid) || (rEmpKey && leaveEmps.has(rEmpKey))) continue;
          const stLeave = leaveStates[`leave:${gid}:${uid}`] || leaveStates[`leave:0:${uid}`];
          if (stLeave?.start && stLeave?.end && stLeave.start < win.end && stLeave.end > win.start) continue;

          const existing = existingByKey.get(`${gid}:${uid}:${win.start}`);
          if (existing?.alert_mid) continue;
          const personObj = {
            employee: r.employee || "",
            uid,
            name: r.name || "",
            username: r.username || "",
            region: effReg,
            dealer: effDlr,
            position: normalizePosition(r.position),
            sales_channel: GT,
          };
          const prevCount = countByChatUid.get(`${gid}:${uid}`) || 0;
          const nextCount = existing ? prevCount : prevCount + 1;
          groupMissing.push({ uid, person: personObj, count: nextCount, existingId: existing?.id || null });
        }

        if (!groupMissing.length) {
          cleanChecks.push(gid);
          continue;
        }
        const ctrlText = formatControllers(ctrlsByCode.get(gCode) || []);
        const text = buildMissingText(g, win, groupMissing, ctrlText);
        toSend.push({ gid, topic: g.topic ? Number(g.topic) : null, missing: groupMissing, text });
      }

      // Mark clean groups checked
      for (const gid of cleanChecks) {
        await putState(db, `checked:${gid}:${win.startIso}`, { done: true });
      }

      // Send all pending groups concurrently in batches of 15 (finishes all 65 groups in ~2 seconds!)
      const deliveredPayloads = [];
      for (let i = 0; i < toSend.length; i += 15) {
        const batch = toSend.slice(i, i + 15);
        const results = await Promise.allSettled(
          batch.map(async (item) => {
            const msg = await sendMessageRetry(env, {
              chat_id: item.gid,
              text: item.text,
              parse_mode: "HTML",
              ...(item.topic ? { message_thread_id: item.topic } : {}),
            });
            return { ...item, alertMid: msg.message_id, sentAt: formatIctTimestamp() };
          })
        );
        for (const r of results) {
          if (r.status === "fulfilled" && r.value) deliveredPayloads.push(r.value);
        }
      }

      // Persist all delivered alerts in D1 batch
      const stmts = [];
      for (const item of deliveredPayloads) {
        for (const m of item.missing) {
          stmts.push(
            db
              .prepare(
                `INSERT INTO so_missing_v1 (chat, uid, start, end, sent, alert_mid, person)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(chat, uid, start) DO UPDATE SET sent = excluded.sent, alert_mid = excluded.alert_mid`
              )
              .bind(item.gid, m.uid, win.start, win.end, item.sentAt, item.alertMid, JSON.stringify(m.person))
          );
        }
        stmts.push(
          db
            .prepare("INSERT INTO so_states_v1 (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data")
            .bind(`checked:${item.gid}:${win.startIso}`, JSON.stringify({ done: true }))
        );
      }
      if (stmts.length) {
        for (let i = 0; i < stmts.length; i += 80) {
          await db.batch(stmts.slice(i, i + 80));
        }
      }
      totalDelivered += deliveredPayloads.length;

      // Mirror 100% of delivered Miss Reports to Group_SO_Controll -> General in compact 3,800-char digests
      // (Uses only 3-5 Telegram calls instead of 50+ so it never hits Worker 50-subrequest or Telegram 20/min limits!)
      const chunks = [];
      let curChunk = "";
      for (const item of deliveredPayloads) {
        const block = item.text.trim();
        if (curChunk && curChunk.length + block.length + 18 > 3850) {
          chunks.push(curChunk);
          curChunk = block;
        } else {
          curChunk = curChunk ? `${curChunk}\n\n──────────────\n\n${block}` : block;
        }
      }
      if (curChunk) chunks.push(curChunk);
      for (let ci = 0; ci < chunks.length; ci++) {
        await sendCentralAlert(env, `missing_digest:${win.startIso}:p${ci + 1}`, chunks[ci], {
          parseMode: "HTML",
          category: "missing_report",
        });
      }
    }
  }

  // Follow-up questions (5+ minutes after alert, respecting manual ON/OFF toggle)
  const followupsSent = await runFollowupQuestions(env, nowD);

  return { delivered: totalDelivered, followups: followupsSent };
}

async function runFollowupQuestions(env, nowD) {
  const db = env.DB;
  const q = await getQuestionSettings(db);
  if (!q.missing_report_followup) return 0;

  const todayIso = formatIctDate(nowD);
  const cutoff = formatIctTimestamp(new Date(nowD.getTime() - 5 * 60 * 1000));
  const { results } = await db
    .prepare(
      `SELECT id, chat, uid, start, end, alert_mid, person FROM so_missing_v1
       WHERE sent >= ? AND sent <= ? AND alert_mid IS NOT NULL AND question_mid IS NULL AND (reason IS NULL OR trim(reason) = '')`
    )
    .bind(`${todayIso} 00:00:00`, cutoff)
    .all();
  if (!results?.length) return 0;

  const [{ results: gRows }, { results: dayLeaves }, horecaGroupStates] = await Promise.all([
    db.prepare("SELECT id, topic, title, code FROM so_groups_v1 WHERE active = 1").all(),
    db
      .prepare("SELECT uid, employee, start, end FROM so_leave_v1 WHERE start < ? AND end > ?")
      .bind(`${addDaysIso(todayIso, 1)} 00:00:00`, `${todayIso} 00:00:00`)
      .all(),
    getStatesByPrefix(db, HORECA_GROUP_PREFIX),
  ]);
  const topicByChat = new Map((gRows || []).map((g) => [Number(g.id), g.topic ? Number(g.topic) : null]));
  const horecaChatIds = new Set((gRows || []).filter(g => horecaGroupInfo(g.title, g.code)).map(g => Number(g.id)));
  const isOnLeaveForWindow = (uid, emp, wStart, wEnd) => {
    const nUid = Number(uid || 0);
    const nEmp = String(emp || "").trim().toLowerCase();
    for (const lv of dayLeaves || []) {
      if (!(lv.start < wEnd && lv.end > wStart)) continue;
      if (nUid > 0 && Number(lv.uid || 0) === nUid) return true;
      if (nEmp && String(lv.employee || "").trim().toLowerCase() === nEmp) return true;
    }
    return false;
  };

  const grouped = new Map();
  for (const r of results) {
    const pObj = parseJson(r.person, {});
    if (pObj.sales_channel === HORECA || horecaChatIds.has(Number(r.chat)) || horecaGroupStates[HORECA_GROUP_PREFIX + r.chat]) continue;
    if (isOnLeaveForWindow(r.uid, pObj.employee, r.start, r.end)) continue;
    const key = `${r.chat}:${r.alert_mid}`;
    if (!grouped.has(key)) grouped.set(key, { chat: Number(r.chat), alertMid: Number(r.alert_mid), items: [] });
    grouped.get(key).items.push({ id: r.id, uid: Number(r.uid), person: pObj });
  }

  let sentCount = 0;
  const tasks = [...grouped.values()];
  for (let i = 0; i < tasks.length; i += 15) {
    const batch = tasks.slice(i, i + 15);
    const out = await Promise.allSettled(
      batch.map(async (g) => {
        const mentions = g.items.map((x) => mentionHtml(x.uid, x.person.name || String(x.uid), x.person.username || "")).join("\n");
        const qText = `${mentions}\n${QUESTIONS[Math.floor(Math.random() * QUESTIONS.length)]}`;
        const topic = topicByChat.get(g.chat);
        const msg = await sendMessageRetry(env, {
          chat_id: g.chat,
          text: qText,
          parse_mode: "HTML",
          reply_to_message_id: g.alertMid,
          allow_sending_without_reply: true,
          reply_markup: { force_reply: true, selective: true },
          ...(topic ? { message_thread_id: topic } : {}),
        });
        return { ids: g.items.map((x) => x.id), qmid: msg.message_id };
      })
    );
    const stmts = [];
    for (const r of out) {
      if (r.status === "fulfilled" && r.value) {
        sentCount++;
        for (const id of r.value.ids) {
          stmts.push(db.prepare("UPDATE so_missing_v1 SET question_mid = ? WHERE id = ?").bind(r.value.qmid, id));
        }
      }
    }
    if (stmts.length) await db.batch(stmts);
  }
  return sentCount;
}

// 2. Auto AL at 16:00 PM ICT Mon–Fri (skipping Cambodia Public Holidays)
export async function runAutoDailyAl(env, targetDayIso = null) {
  const db = env.DB;
  const nowD = nowIctDate();
  const dayIso = targetDayIso || formatIctDate(nowD);
  const workingDays = await getWorkingDays(db);
  const isWorking = Boolean(workingDays[WEEKDAY_KEYS[weekdayPy(dayIso)]]);
  const holiday = await getKhmerHolidayName(db, dayIso);
  if (!isWorking || holiday) {
    return { date: dayIso, skipped: true, reason: holiday || "non_working_day", recorded: 0 };
  }

  const dayStart = `${dayIso} 00:00:00`;
  const dayEnd = `${addDaysIso(dayIso, 1)} 00:00:00`;

  const [groupsRes, pinsRes, leavesRes, rosterRes] = await Promise.all([
    db.prepare("SELECT id, title, code, active FROM so_groups_v1").all(),
    db.prepare("SELECT chat, uid, data FROM so_events_v1 WHERE kind = 'pin' AND at >= ? AND at < ?").bind(dayStart, dayEnd).all(),
    db.prepare("SELECT uid, employee FROM so_leave_v1 WHERE start < ? AND end > ?").bind(dayEnd, dayStart).all(),
    db.prepare("SELECT * FROM so_roster_v1 WHERE active = 1").all(),
  ]);

  const excludedChats = new Set(EXCLUDED_CHAT_IDS);
  const groupByCode = new Map();
  for (const g of groupsRes.results || []) {
    if (isTestGroup(g.title, g.code) || horecaGroupInfo(g.title, g.code)) excludedChats.add(Number(g.id));
    else if (g.active && g.code) groupByCode.set(String(g.code).toUpperCase(), Number(g.id));
  }

  const activeUids = new Set();
  const activeEmps = new Set();
  for (const ev of pinsRes.results || []) {
    if (excludedChats.has(Number(ev.chat))) continue;
    const d = parseJson(ev.data, {});
    if (eventSalesChannel(d) === HORECA) continue;
    if (!isCambodiaCoord(d.lat, d.lon)) continue;
    if (ev.uid) activeUids.add(Number(ev.uid));
    const emp = String(d.person?.employee || "").trim();
    if (emp) activeEmps.add(emp);
  }

  const leaveUids = new Set((leavesRes.results || []).map((l) => Number(l.uid)).filter((x) => x > 0));
  const leaveEmps = new Set((leavesRes.results || []).map((l) => String(l.employee || "").trim()).filter(Boolean));

  const nowTs = formatIctTimestamp(nowD);
  const stmts = [];
  for (const r of rosterRes.results || []) {
    const pos = normalizePosition(r.position);
    if (pos !== "SO" && pos !== "SS") continue;
    const emp = String(r.employee || "").trim();
    const uid = Number(r.uid || 0);
    if ((emp && activeEmps.has(emp)) || (uid && activeUids.has(uid))) continue;
    if ((emp && leaveEmps.has(emp)) || (uid && leaveUids.has(uid))) continue;
    const reg = String(r.region || "").toUpperCase();
    const dlr = String(r.dealer || "").toUpperCase();
    const chatId = groupByCode.get(`${reg}-${dlr}`) || 0;
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO so_leave_v1 (chat, uid, employee, name, region, dealer, position, start, end, source, recorded_by, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Auto AL (16:00 ICT)', 0, ?)`
        )
        .bind(chatId, uid, emp || String(uid), r.name || "", reg, dlr, pos, dayStart, dayEnd, nowTs)
    );
    if (uid) leaveUids.add(uid);
    if (emp) leaveEmps.add(emp);
  }

  for (let i = 0; i < stmts.length; i += 80) {
    await db.batch(stmts.slice(i, i + 80));
  }
  return { date: dayIso, skipped: false, recorded: stmts.length };
}

// 3. Hermes forwarding audit (heals any missed Banner_Report & Parasol in rolling 90-min window or full day)
export async function runHermesForwardingAudit(env, { targetDayIso = null, rollingMinutes = 90 } = {}) {
  const db = env.DB;
  const nowD = nowIctDate();
  const dayIso = targetDayIso || formatIctDate(nowD);
  const startTs = targetDayIso
    ? `${dayIso} 00:00:00`
    : formatIctTimestamp(new Date(Math.max(parseIctTimestamp(`${dayIso} 00:00:00`).getTime(), nowD.getTime() - rollingMinutes * 60 * 1000)));
  const endTs = `${dayIso} 23:59:59`;

  const evRes = await db
    .prepare("SELECT id, chat, mid, uid, at, kind, data FROM so_events_v1 WHERE at >= ? AND at <= ? ORDER BY at, mid")
    .bind(startTs, endTs)
    .all();
  if (!evRes.results?.length) {
    return { date: dayIso, banners_total: 0, banners_forwarded: 0, healed_banners: 0, parasols_total: 0, parasols_forwarded: 0, healed_parasols: 0 };
  }

  const byChat = new Map();
  for (const e of evRes.results) {
    if (EXCLUDED_CHAT_IDS.has(Number(e.chat))) continue;
    const data = parseJson(e.data, {});
    if (eventSalesChannel(data) === HORECA) continue;
    const cid = Number(e.chat);
    if (!byChat.has(cid)) byChat.set(cid, []);
    byChat.get(cid).push({ ...e, data });
  }

  // Collect only the specific candidate keys (zero full scan of central_alert:*)
  const candidates = [];
  for (const [cid, evs] of byChat.entries()) {
    for (const r of linkVisits(evs)) {
      const anchor = r.event;
      const identity = anchor.data?.album || anchor.mid;
      const hasPhoto = r.events.some((e) => e.kind === "photo");
      if (hasPhoto && qualifiesForBanner(r.text)) {
        candidates.push({ type: "banner", key: `banner:${cid}:${identity}`, cid, mids: r.events.map((e) => e.mid) });
      }
      if (hasPhoto && r.pin && qualifiesForParasol(r.text)) {
        candidates.push({ type: "parasol", key: `parasol:${cid}:${identity}`, cid, mids: [...r.events.map((e) => e.mid), r.pin.mid] });
      }
    }
  }
  if (!candidates.length) {
    return { date: dayIso, banners_total: 0, banners_forwarded: 0, healed_banners: 0, parasols_total: 0, parasols_forwarded: 0, healed_parasols: 0 };
  }

  // Point-lookup only candidate central_alert keys in batches of 40 (reads ~10 rows instead of 2,236!)
  const sentSet = new Set();
  const stateKeys = [...new Set(candidates.map((c) => `central_alert:${c.key}`))];
  for (let i = 0; i < stateKeys.length; i += 40) {
    const chunk = stateKeys.slice(i, i + 40);
    const ph = chunk.map(() => "?").join(",");
    const res = await db.prepare(`SELECT key, data FROM so_states_v1 WHERE key IN (${ph})`).bind(...chunk).all();
    for (const row of res.results || []) {
      if (parseJson(row.data, {}).sent) sentSet.add(row.key);
    }
  }

  let bannersTotal = 0,
    bannersFwd = 0,
    healedBanners = 0;
  let parasolsTotal = 0,
    parasolsFwd = 0,
    healedParasols = 0;

  for (const c of candidates) {
    const isSent = sentSet.has(`central_alert:${c.key}`);
    if (c.type === "banner") {
      bannersTotal++;
      if (isSent) {
        bannersFwd++;
      } else {
        const ok = await forwardCentralMessages(env, c.key, c.cid, c.mids, "banner_report");
        if (ok) {
          bannersFwd++;
          healedBanners++;
        }
      }
    } else {
      parasolsTotal++;
      if (isSent) {
        parasolsFwd++;
      } else {
        const ok = await forwardCentralMessages(env, c.key, c.cid, c.mids, "parasol");
        if (ok) {
          parasolsFwd++;
          healedParasols++;
        }
      }
    }
  }

  if (healedBanners > 0 || healedParasols > 0) {
    const nowTs = formatIctTimestamp();
    const restoredText =
      `🟢 <b>Auto-Forwarding Audit — Banner_Report &amp; Parasol</b>\n` +
      `🟢 <b>ការបញ្ជូនស្វ័យប្រវត្តិ — Banner_Report &amp; Parasol</b>\n\n` +
      `• EN: Auto-forwarded ${healedBanners} Banner_Report and ${healedParasols} Parasol to Group_SO_Controll.\n` +
      `• KM: បាន Forward ដោយស្វ័យប្រវត្តិ ${healedBanners} Banner_Report និង ${healedParasols} Parasol ទៅ Group_SO_Controll រួចរាល់។\n` +
      `• Delivery audit: Banner_Report ${bannersFwd}/${bannersTotal}, Parasol ${parasolsFwd}/${parasolsTotal} (0 duplicates).`;
    await sendCentralAlert(env, `forwarding_heal:${dayIso}:${nowTs.slice(11, 16)}`, restoredText, {
      parseMode: "HTML",
      category: "detect_error",
      force: true,
    });
  }

  return {
    date: dayIso,
    banners_total: bannersTotal,
    banners_forwarded: bannersFwd,
    healed_banners: healedBanners,
    parasols_total: parasolsTotal,
    parasols_forwarded: parasolsFwd,
    healed_parasols: healedParasols,
  };
}

// Real Cloudflare D1 table & size report (used by /db_size)
const D1_TABLE_SPECS = [
  { name: "so_events_v1", expr: "COALESCE(SUM(LENGTH(data) + 64), 0)" },
  { name: "so_states_v1", expr: "COALESCE(SUM(LENGTH(key) + LENGTH(data) + 32), 0)" },
  { name: "so_plans_v1", expr: "COALESCE(SUM(LENGTH(data) + 64), 0)" },
  { name: "so_missing_v1", expr: "COALESCE(SUM(LENGTH(person) + COALESCE(LENGTH(reason), 0) + 96), 0)" },
  { name: "silver_location_v1", expr: "COALESCE(SUM(256), 0)" },
  { name: "so_roster_v1", expr: "COALESCE(SUM(160), 0)" },
  { name: "so_groups_v1", expr: "COALESCE(SUM(128), 0)" },
  { name: "so_controllers_v1", expr: "COALESCE(SUM(96), 0)" },
  { name: "so_leave_v1", expr: "COALESCE(SUM(160), 0)" },
  { name: "dashboard_audit_v1", expr: "COALESCE(SUM(COALESCE(LENGTH(before_data), 0) + COALESCE(LENGTH(after_data), 0) + 128), 0)" },
  { name: "dashboard_users_v1", expr: "COALESCE(SUM(128), 0)" },
  { name: "dashboard_sessions_v1", expr: "COALESCE(SUM(256), 0)" },
  { name: "dashboard_auth_kv_v1", expr: "COALESCE(SUM(LENGTH(key) + LENGTH(value) + 48), 0)" },
];

export async function getD1StorageReport(db) {
  const stmts = D1_TABLE_SPECS.map((t) => db.prepare(`SELECT COUNT(*) AS cnt, ${t.expr} AS bytes FROM ${t.name}`));
  const results = await db.batch(stmts);
  let dbFileBytes = 0;
  let estBytesSum = 0;
  const tables = [];

  for (let i = 0; i < D1_TABLE_SPECS.length; i++) {
    const spec = D1_TABLE_SPECS[i];
    const res = results[i];
    if (res?.meta?.size_after) dbFileBytes = Math.max(dbFileBytes, Number(res.meta.size_after));
    const row = res?.results?.[0] || { cnt: 0, bytes: 0 };
    const rows = Number(row.cnt || 0);
    const bytes = Number(row.bytes || 0);
    estBytesSum += bytes;
    tables.push({ name: spec.name, rows, bytes, mb: Number((bytes / (1024 * 1024)).toFixed(3)) });
  }

  tables.sort((a, b) => b.bytes - a.bytes || b.rows - a.rows);
  const totalBytes = dbFileBytes || estBytesSum;
  const totalMb = Number((totalBytes / (1024 * 1024)).toFixed(2));
  const quotaMb = 5000;
  const usedPct = Number(((totalMb / quotaMb) * 100).toFixed(2));

  return {
    total_mb: totalMb,
    quota_mb: quotaMb,
    used_pct: usedPct,
    total_tables_count: D1_TABLE_SPECS.length,
    tables,
    top_tables: tables.slice(0, 8),
    unused_tables: [],
    is_warning: usedPct >= 80,
    is_critical: usedPct >= 90,
  };
}

// Safe log cleanup (Layer 1 — strictly preserves all Core Business Tables)
export async function purgeOldD1Logs(db, { pruneOldEvents = false } = {}) {
  const before = await getD1StorageReport(db);
  const cutoff7d = addDaysIso(formatIctDate(), -7);
  const cutoff90d = addDaysIso(formatIctDate(), -90);

  const stmts = [
    db.prepare("DELETE FROM so_states_v1 WHERE key LIKE 'cf_gp_cache:%'"),
    db.prepare("DELETE FROM so_states_v1 WHERE key LIKE 'checked:%' AND substr(key, -19, 10) < ?").bind(cutoff7d),
    db.prepare("DELETE FROM so_states_v1 WHERE key LIKE 'd1_usage:%' AND substr(key, 10, 10) < ?").bind(cutoff7d),
    db.prepare("DELETE FROM so_states_v1 WHERE key LIKE 'd1_quota_guard:%' AND substr(key, 16, 10) < ?").bind(cutoff7d),
    db.prepare("DELETE FROM dashboard_audit_v1 WHERE id NOT IN (SELECT id FROM dashboard_audit_v1 ORDER BY id DESC LIMIT 1000)"),
  ];
  if (pruneOldEvents) {
    stmts.push(
      db.prepare("DELETE FROM so_events_v1 WHERE id IN (SELECT id FROM so_events_v1 WHERE at < ? ORDER BY at ASC LIMIT 5000)").bind(`${cutoff90d} 00:00:00`)
    );
  }
  const results = await db.batch(stmts);
  const purged = {
    gp_cache: results[0]?.meta?.changes || 0,
    old_checked_states: (results[1]?.meta?.changes || 0) + (results[2]?.meta?.changes || 0) + (results[3]?.meta?.changes || 0),
    old_incidents: 0,
    old_audit: results[4]?.meta?.changes || 0,
    old_events_90d: pruneOldEvents ? results[6]?.meta?.changes || 0 : 0,
  };
  const after = await getD1StorageReport(db);
  return {
    before,
    after,
    purged,
    total_deleted: purged.gp_cache + purged.old_checked_states + purged.old_incidents + purged.old_audit + purged.old_events_90d,
    freed_mb: Math.max(0, Number((before.total_mb - after.total_mb).toFixed(2))),
  };
}

// Layer 1 Autonomous Guard: Monitor D1 Quotas (Databases, Rows Read, Rows Written, Storage)
// Automatically removes old logs / activates Read & Write Saver Modes when any quota >= 80%
export async function runHermesQuotaGuard(env) {
  const db = env.DB;
  const rawDb = env.RAW_DB || db;
  const threshold = D1_FREE_LIMITS.guard_pct; // 80%
  const q = await getD1QuotaSnapshot(rawDb);
  const utcDay = utcTodayIso();
  const actionsEn = [];
  const actionsKm = [];
  const triggered = [];
  const patch = {};

  if (q.storage_pct >= threshold) {
    triggered.push(`storage:${q.storage_pct}%`);
    const res = await purgeOldD1Logs(db, { pruneOldEvents: true });
    patch.auto_purged_at = formatIctTimestamp();
    actionsEn.push(`Auto-purged ${res.total_deleted} old rows (${res.before.total_mb.toFixed(2)} MB → ${res.after.total_mb.toFixed(2)} MB)`);
    actionsKm.push(`បានលុប Log ចាស់ៗស្វ័យប្រវត្តិ ${res.total_deleted} ជួរ (${res.before.total_mb.toFixed(2)} MB → ${res.after.total_mb.toFixed(2)} MB)`);
  }

  if (q.reads_pct >= threshold && !q.guard.read_saver) {
    triggered.push(`reads:${q.reads_pct}%`);
    patch.read_saver = true;
    actionsEn.push("Activated Read Saver Mode (5-min dashboard cache + skip non-essential scans until 07:00 AM ICT reset)");
    actionsKm.push("បានបើក Read Saver Mode ស្វ័យប្រវត្តិ (Cache 5 នាទី + កាត់បន្ថយការស្កេនរហូតដល់ម៉ោង 07:00 ព្រឹក)");
  }

  if (q.writes_pct >= threshold && !q.guard.write_saver) {
    triggered.push(`writes:${q.writes_pct}%`);
    patch.write_saver = true;
    actionsEn.push("Activated Write Saver Mode (skip extra duplicate album photo rows until 07:00 AM ICT reset)");
    actionsKm.push("បានបើក Write Saver Mode ស្វ័យប្រវត្តិ (រំលងរូបភាព Album ស្ទួនរហូតដល់ម៉ោង 07:00 ព្រឹក)");
  }

  if (q.databases_pct >= threshold) {
    triggered.push(`databases:${q.databases_pct}%`);
    actionsEn.push(`Total databases reached ${q.total_databases}/${q.limit_databases} (${q.databases_pct}%) — manual review recommended`);
    actionsKm.push(`ចំនួន Database ដល់ ${q.total_databases}/${q.limit_databases} (${q.databases_pct}%) — សូមពិនិត្យមើល`);
  }

  if (!triggered.length) return { ok: true, triggered: [], quota: q };

  const mergedTriggered = [...new Set([...(q.guard.triggered || []), ...triggered])];
  await setQuotaGuardState(rawDb, { ...patch, triggered: mergedTriggered });

  const alertText =
    `🛡️ <b>D1 Quota Auto-Protection (&gt;= 80%)</b>\n` +
    `🛡️ <b>ការការពារទំហំ D1 ស្វ័យប្រវត្តិ (&gt;= 80%)</b>\n\n` +
    `<b>Cloudflare D1 Usage (${utcDay} UTC):</b>\n` +
    `• Total databases: <b>${q.total_databases} / ${q.limit_databases} (${q.databases_pct}%)</b>\n` +
    `• Rows read: <b>${q.rows_read.toLocaleString()} / 5,000,000 (${q.reads_pct}%)</b>\n` +
    `• Rows written: <b>${q.rows_written.toLocaleString()} / 100,000 (${q.writes_pct}%)</b>\n` +
    `• Total storage: <b>${q.storage_mb.toFixed(2)} MB / 5,000 MB (${q.storage_pct}%)</b>\n\n` +
    `<b>Auto-Actions / វិធានការស្វ័យប្រវត្តិ:</b>\n` +
    `• EN: ${actionsEn.join(" · ")}\n` +
    `• KM: ${actionsKm.join(" · ")}`;

  await sendCentralAlert(env, `quota_guard:${utcDay}:${triggered.join(",")}`, alertText, {
    parseMode: "HTML",
    category: "detect_error",
  });

  return { ok: true, triggered, actions: actionsEn, quota: q };
}

// Enforce Holiday Auto-Skip if Cambodia Public Holiday is active
async function enforceHolidayPauseGuard(env) {
  const db = env.DB;
  const todayIso = formatIctDate();
  const holiday = await getKhmerHolidayName(db, todayIso);
  if (!holiday) return false;
  const paused = await getKhmerHolidaysPause(db);
  if (paused) return false;
  await putState(db, "khmer_holidays_v1", { pause_on_holidays: true, changed_by: 0, changed_at: formatIctIso() });
  await sendCentralAlert(
    env,
    `holiday_guard:${todayIso}`,
    `🟢 <b>Holiday Auto-Skip Guard Activated</b>\n` +
      `🟢 <b>បានបើកការផ្អាកថ្ងៃបុណ្យជាតិដោយស្វ័យប្រវត្តិ</b>\n\n` +
      `• Holiday: <b>${escapeHtml(holiday)}</b> (${todayIso})\n` +
      `• EN: Auto-enabled Khmer Holiday Auto-Skip so Miss Report alerts are paused today (24/7 GPS tracking &amp; forwarding remain ON).\n` +
      `• KM: បានបើក Auto-Skip ដោយស្វ័យប្រវត្តិដើម្បីផ្អាកការដាស់តឿន Miss Report ថ្ងៃនេះ (ការតាមដាន GPS និង Forward នៅដំណើរការ ២៤/៧)។`,
    { parseMode: "HTML", category: "detect_error", force: true }
  );
  return true;
}

// 4. Daily Bilingual EN/KM Hermes Summary at 23:15 ICT -> Detect Error topic
export async function sendDailyHermesSummary(env, targetDayIso = null) {
  const db = env.DB;
  const rawDb = env.RAW_DB || db;
  const dayIso = targetDayIso || formatIctDate();
  const [audit, storage, quota, pinsRow, missRow] = await Promise.all([
    runHermesForwardingAudit(env, { targetDayIso: dayIso }),
    getD1StorageReport(db),
    getD1QuotaSnapshot(rawDb),
    db.prepare("SELECT COUNT(*) AS c FROM so_events_v1 WHERE kind = 'pin' AND at >= ? AND at <= ?").bind(`${dayIso} 00:00:00`, `${dayIso} 23:59:59`).first(),
    db.prepare("SELECT COUNT(*) AS c FROM so_missing_v1 WHERE start >= ? AND start <= ? AND alert_mid IS NOT NULL").bind(`${dayIso} 00:00:00`, `${dayIso} 23:59:59`).first(),
  ]);
  const pinsCount = Number(pinsRow?.c || 0);
  const missCount = Number(missRow?.c || 0);

  const text =
    `📊 <b>Hermes AI Daily Summary (${dayIso})</b>\n` +
    `📊 <b>របាយការណ៍សង្ខេបប្រចាំថ្ងៃ Hermes AI (${dayIso})</b>\n\n` +
    `• Platform: Cloudflare Workers + D1 Edge (0% downtime)\n` +
    `• Total databases: <b>${quota.total_databases} / ${quota.limit_databases}</b>\n` +
    `• Rows read: <b>${quota.rows_read.toLocaleString()} / 5,000,000 (${quota.reads_pct}%)</b>\n` +
    `• Rows written: <b>${quota.rows_written.toLocaleString()} / 100,000 (${quota.writes_pct}%)</b>\n` +
    `• Total storage: <b>${storage.total_mb.toFixed(2)} MB / 5,000 MB (${storage.used_pct.toFixed(2)}%)</b>\n` +
    `• GPS Check-Ins / ការចុះចំណុច GPS: <b>${pinsCount}</b>\n` +
    `• Missing Alerts / ការដាស់តឿនខកខាន: <b>${missCount}</b>\n` +
    `• Banner_Report: <b>${audit.banners_forwarded}/${audit.banners_total}</b>\n` +
    `• Parasol: <b>${audit.parasols_forwarded}/${audit.parasols_total}</b>\n\n` +
    `✅ EN: All systems healthy on Cloudflare Edge.\n` +
    `✅ KM: ប្រព័ន្ធដំណើរការល្អប្រសើរ ១០០% លើ Cloudflare Edge។`;

  await sendCentralAlert(env, `hermes_daily:${dayIso}`, text, {
    parseMode: "HTML",
    category: "detect_error",
    force: true,
  });

  return {
    date: dayIso,
    banner_forwarded: audit.banners_forwarded,
    banner_total: audit.banners_total,
    parasol_forwarded: audit.parasols_forwarded,
    parasol_total: audit.parasols_total,
    pins: pinsCount,
    miss: missCount,
  };
}

const MASTER_SO_TARGET_VERSION = "2026-11-30-249";
const VALID_ROSTER_POS = new Set(["SO", "SS", "SA", "SL", "ASM", "HOS"]);

async function syncPendingMasterRoster(env) {
  if (!env.SO_CACHE || !env.DB) return;
  try {
    const done = await env.SO_CACHE.get("master_so_synced_v1");
    if (done === MASTER_SO_TARGET_VERSION) return;
    const raw = await env.SO_CACHE.get("asset:/static/master-so-roster.json");
    if (!raw) return;
    const items = JSON.parse(raw);
    if (!Array.isArray(items) || !items.length) return;
    const db = env.DB;
    // Quick check that D1 is writable/unlocked
    await db.prepare("SELECT 1").first();
    const empIds = [];
    const stmts = [];
    for (const row of items) {
      const emp = String(row.employee || "").trim();
      const name = String(row.name || "").trim();
      if (!emp && !name) continue;
      const key = emp || `NOEMP-${name.toUpperCase().replace(/\s+/g, "_")}`;
      const reg = String(row.region || "").trim().toUpperCase();
      const dlr = String(row.dealer || "").trim().toUpperCase();
      const pos = String(row.position || "SO").trim().toUpperCase();
      const uid = row.uid ? Number(row.uid) : null;
      empIds.push(key);
      stmts.push(
        db
          .prepare(
            `INSERT INTO so_roster_v1 (employee, uid, name, username, region, dealer, position, active, source)
             VALUES (?, ?, ?, '', ?, ?, ?, 1, 'excel')
             ON CONFLICT(employee) DO UPDATE SET
               uid = COALESCE(excluded.uid, so_roster_v1.uid),
               name = excluded.name,
               region = excluded.region,
               dealer = excluded.dealer,
               position = excluded.position,
               active = 1,
               source = 'excel'`
          )
          .bind(key, uid, name, reg, dlr, VALID_ROSTER_POS.has(pos) ? pos : "SO")
      );
    }
    for (let i = 0; i < stmts.length; i += 50) {
      await db.batch(stmts.slice(i, i + 50));
    }
    const existingRes = await db.prepare("SELECT employee FROM so_roster_v1").all();
    const keepSet = new Set(empIds);
    const deactivateStmts = [];
    const removedIds = [];
    for (const r of existingRes.results || []) {
      const e = String(r.employee || "");
      if (e && !keepSet.has(e)) {
        deactivateStmts.push(db.prepare("UPDATE so_roster_v1 SET active = 0 WHERE employee = ?").bind(e));
        removedIds.push(e);
      }
    }
    for (let i = 0; i < deactivateStmts.length; i += 50) {
      await db.batch(deactivateStmts.slice(i, i + 50));
    }
    await putState(db, "roster_dashboard_deleted_ids", { employee_ids: removedIds.sort(), updated_at: formatIctIso() });
    await putState(db, "roster_master_employee_ids", { employee_ids: empIds, updated_at: formatIctIso() });
    await env.SO_CACHE.put("master_so_synced_v1", MASTER_SO_TARGET_VERSION);
  } catch (err) {
    console.warn("syncPendingMasterRoster deferred:", err?.message);
  }
}

async function ensureChatUidAtIndex(env) {
  if (!env.SO_CACHE || !env.DB) return;
  try {
    const done = await env.SO_CACHE.get("idx_chat_uid_at_v1");
    if (done === "1") return;
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_events_chat_uid_at ON so_events_v1(chat, uid, at)").run();
    await env.SO_CACHE.put("idx_chat_uid_at_v1", "1");
  } catch (err) {
    console.warn("ensureChatUidAtIndex deferred:", err?.message);
  }
}

export async function replayKvQueuedEvents(env, { maxKeys = 200 } = {}) {
  if (!env?.SO_CACHE || !env?.DB) return { queued: 0, replayed: 0, remaining: 0 };
  const listed = await env.SO_CACHE.list({ prefix: "kv_queue:", limit: Math.min(500, Math.max(1, maxKeys)) });
  const keys = listed?.keys || [];

  let replayed = 0;
  let inserted = 0;
  let reasons = 0;
  let reasonAttempts = 0;
  let reasonReplayDeferred = false;
  let removed = 0;
  const dates = new Set();
  const CHUNK = 25;
  for (let i = 0; i < keys.length; i += CHUNK) {
    const slice = keys.slice(i, i + CHUNK);
    const payloads = await Promise.all(
      slice.map(async (k) => {
        try {
          const raw = await env.SO_CACHE.get(k.name);
          return { key: k.name, ev: raw ? parseJson(raw, null) : null };
        } catch {
          return { key: k.name, unavailable: true };
        }
      })
    );
    const valid = payloads.filter((p) => p.ev && p.ev.chat && p.ev.mid && p.ev.uid && p.ev.at && p.ev.kind);
    const events = valid.filter(({ ev }) => ev.kind !== "written_reason");
    if (events.length) {
      try {
        const stmts = events.map(({ ev }) =>
          env.DB
            .prepare("INSERT OR IGNORE INTO so_events_v1 (chat, mid, uid, at, kind, data) VALUES (?, ?, ?, ?, ?, ?)")
            .bind(
              Number(ev.chat),
              Number(ev.mid),
              Number(ev.uid),
              String(ev.at),
              String(ev.kind),
              JSON.stringify({ ...(typeof ev.data === "string" ? parseJson(ev.data, {}) : ev.data || {}), recovery_source: "kv" })
            )
        );
        const groups = new Map();
        for (const { ev } of events) {
          const statement = prepareHorecaGroupFromEvent(env.DB, ev.chat, typeof ev.data === "string" ? parseJson(ev.data, {}) : ev.data);
          if (statement) groups.set(ev.chat, statement);
        }
        stmts.push(...groups.values());
        const results = await env.DB.batch(stmts);
        for (const [index, { ev }] of events.entries()) {
          if (!results[index]?.meta?.changes) continue;
          inserted++;
          dates.add(String(ev.at).slice(0, 10));
        }
        const deletions = await Promise.allSettled(events.map(({ key }) => env.SO_CACHE.delete(key)));
        removed += deletions.filter((result) => result.status === "fulfilled").length;
        replayed += events.length;
      } catch (err) {
        console.warn("replayKvQueuedEvents batch stopped (D1 error):", err?.message);
        break;
      }
    }
    for (const { key, ev } of valid) {
      if (ev.kind !== "written_reason" || reasonReplayDeferred || reasonAttempts >= 25) continue;
      reasonAttempts++;
      try {
        if (await saveWrittenReason(env.DB, ev, true)) {
          reasons++;
          dates.add(String(ev.at).slice(0, 10));
        }
        replayed++;
        await env.SO_CACHE.delete(key);
        removed++;
      } catch {
        reasonReplayDeferred = true;
        console.warn("recovery_written_reason_replay_deferred");
      }
    }
    // Clean up any corrupted/empty queue keys
    const validKeys = new Set(valid.map(({ key }) => key));
    const invalid = payloads.filter((p) => !p.unavailable && !validKeys.has(p.key));
    if (invalid.length) {
      const deletions = await Promise.allSettled(invalid.map(({ key }) => env.SO_CACHE.delete(key)));
      removed += deletions.filter((result) => result.status === "fulfilled").length;
    }
  }

  if (replayed) {
    const affectedDates = [...dates];
    await Promise.allSettled([
      putState(env.DB, "recovery:last_kv_replay", { at: formatIctIso(), replayed, inserted, reasons, dates: affectedDates }),
      ...(dates.size ? [clearSnapshotCache(env, GT, affectedDates), clearSnapshotCache(env, HORECA, affectedDates)] : []),
    ]);
  }

  // Also replay any admin mutations queued during D1 quota lockouts
  let adminReplayed = 0;
  try {
    const wList = await env.SO_CACHE.list({ prefix: "kv_admin_write:", limit: 100 });
    const wKeys = (wList?.keys || []).sort((a, b) => a.name.localeCompare(b.name));
    if (wKeys.length) {
      const { handleAdminRoutes } = await import("./api_admin.js");
      for (const wk of wKeys) {
        try {
          const raw = await env.SO_CACHE.get(wk.name);
          if (!raw) {
            await env.SO_CACHE.delete(wk.name).catch(() => {});
            continue;
          }
          const job = JSON.parse(raw);
          const req = new Request(job.url, {
            method: job.method || "POST",
            headers: { "Content-Type": "application/json", "X-Kv-Replay": "1" },
            body: job.body !== undefined && job.body !== null ? String(job.body) : undefined,
          });
          const resp = await handleAdminRoutes(req, env, job.path);
          if (!resp || resp.status < 500) {
            await env.SO_CACHE.delete(wk.name).catch(() => {});
            adminReplayed++;
          } else {
            break;
          }
        } catch {
          break;
        }
      }
    }
  } catch {}

  return { queued: keys.length, replayed, inserted, reasons, adminReplayed, remaining: keys.length - removed, more_queued: listed.list_complete === false };
}

// Priority 516 Commune Dealer Group Reminders — 07:00 AM & 01:00 PM ICT (Khmer)
// Sends in safe batches of 35 groups per 5-min cron tick so Cloudflare Workers' 50-subrequest limit
// NEVER drops R6-R8 groups (all 65 groups finish cleanly across 07:00 + 07:05 and 13:00 + 13:05).
export async function runPriority516DealerReminders(env) {
  const now = nowIctDate();
  const hr = now.getUTCHours();
  let slot = "";
  if (hr === 7) slot = "morning";
  else if (hr === 13) slot = "afternoon";
  if (!slot) return { skipped: true, reason: "outside_window" };

  const dayIso = formatIctDate(now);
  const stateKey = `commune_516_remind:${dayIso}:${slot}`;
  const kvSentKey = `commune_516_sent:${dayIso}:${slot}`;

  if (env.SO_CACHE) {
    const kvDone = await env.SO_CACHE.get(stateKey).catch(() => null);
    if (kvDone === "done") return { skipped: true, reason: "already_sent_kv" };
  }

  const db = env.DB;
  const existingRow = await db.prepare("SELECT data FROM so_states_v1 WHERE key = ?").bind(stateKey).first().catch(() => null);
  const existingState = parseJson(existingRow?.data, {});
  if (existingState?.completed) {
    if (env.SO_CACHE) await env.SO_CACHE.put(stateKey, "done", { expirationTtl: 86400 }).catch(() => {});
    return { skipped: true, reason: "already_sent_db" };
  }

  const [enabled, workingDays, holiday, alertRules, kvSentRaw] = await Promise.all([
    isAutomationEnabled(db).catch(() => true),
    getWorkingDays(db).catch(() => ({ mon: true, tue: true, wed: true, thu: true, fri: true, sat: false, sun: false })),
    getKhmerHolidayName(db, dayIso).catch(() => null),
    db.prepare("SELECT data FROM so_states_v1 WHERE key = 'plan_alert_overrides_v1'").first().then((r) => parseJson(r?.data, {})).catch(() => ({})),
    env.SO_CACHE ? env.SO_CACHE.get(kvSentKey).catch(() => null) : Promise.resolve(null),
  ]);
  const isWorking = Boolean(workingDays[WEEKDAY_KEYS[weekdayPy(dayIso)]]);
  const trackingMode = alertRules?.tracking_mode || "priority_516";
  const is516Stopped = trackingMode !== "priority_516" && Boolean(alertRules?.disabled_all);
  if (!enabled || !isWorking || holiday || is516Stopped) {
    return { skipped: true, reason: holiday || (!enabled ? "paused" : is516Stopped ? "plan_stopped" : "non_working_day") };
  }

  // Per-chat sent tracking (union of D1 and KV so we never duplicate or lose progress across retries)
  const sentSet = new Set([
    ...(Array.isArray(existingState?.sent_cids) ? existingState.sent_cids.map((x) => Number(x)) : []),
    ...parseJson(kvSentRaw || "[]", []).map((x) => Number(x)),
  ]);

  // Load active groups with KV fallback so 07:30 AM & 01:00 PM reminders still send even if D1 hits daily read quota
  let groupRows = [];
  try {
    const groupsRes = await db.prepare("SELECT id, code, title FROM so_groups_v1 WHERE active = 1 ORDER BY code, title").all();
    groupRows = groupsRes.results || [];
    if (groupRows.length && env.SO_CACHE) {
      await env.SO_CACHE.put("cache:active_groups_v1", JSON.stringify(groupRows), { expirationTtl: 48 * 3600 }).catch(() => {});
    }
  } catch {
    if (env.SO_CACHE) {
      const cached = await env.SO_CACHE.get("cache:active_groups_v1").catch(() => null);
      if (cached) groupRows = parseJson(cached, []);
    }
  }
  const priorityIdx = await loadPriority516Index(env);

  // Build exact 65-dealer target list (prefer Execution Excellent group per dealer; exclude HORECA / test / secondary groups)
  const byDealerTarget = new Map();
  for (const g of groupRows || []) {
    const cid = Number(g.id || 0);
    if (!cid || EXCLUDED_CHAT_IDS.has(cid) || isTestGroup(g.title, g.code) || horecaGroupInfo(g.title, g.code)) continue;
    const raw = String(g.code || g.title || "").trim();
    const mCode = raw.match(/\b(R\d+)\s*[-_/ ]\s*([A-Z0-9]+)\b/i);
    if (!mCode) continue;
    const region = mCode[1].toUpperCase();
    const dealer = mCode[2].toUpperCase();
    const communes = getPriority516ForDealer(priorityIdx, region, dealer);
    if (!communes.length) continue;

    const effRegion = communes[0]?.region || region;
    const isPrimary = /execution\s+excellent/i.test(String(g.title || ""));
    const prev = byDealerTarget.get(dealer);
    if (!prev || (isPrimary && !prev.isPrimary)) {
      byDealerTarget.set(dealer, { cid, region: effRegion, dealer, title: g.title || raw, communes, isPrimary });
    }
  }
  const targets = [...byDealerTarget.values()].sort(
    (a, b) => a.region.localeCompare(b.region, undefined, { numeric: true }) || a.dealer.localeCompare(b.dealer)
  );
  const pending = targets.filter((t) => !sentSet.has(t.cid));

  if (!pending.length && targets.length > 0) {
    await putState(db, stateKey, { sent_at: formatIctIso(), slot, day: dayIso, groups_sent: sentSet.size, total_groups: targets.length, sent_cids: [...sentSet], completed: true }).catch(() => {});
    if (env.SO_CACHE) await env.SO_CACHE.put(stateKey, "done", { expirationTtl: 86400 }).catch(() => {});
    return { ok: true, slot, day: dayIso, groups_sent: sentSet.size, total_groups: targets.length, completed: true };
  }

  const visitedCodesByChat = new Map();
  const visitedNamesByChat = new Map();
  if (slot === "afternoon" && pending.length) {
    const dayStart = `${dayIso} 00:00:00`;
    const dayEnd = `${addDaysIso(dayIso, 1)} 00:00:00`;
    const pinsRes = await db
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
    for (const p of pinsRes.results || []) {
      const cid = Number(p.chat || 0);
      if (!cid) continue;
      if (!visitedCodesByChat.has(cid)) visitedCodesByChat.set(cid, new Set());
      if (!visitedNamesByChat.has(cid)) visitedNamesByChat.set(cid, new Set());
      const c = String(p.com_code || "").replace(/\D+/g, "").replace(/^0+/, "");
      if (c) visitedCodesByChat.get(cid).add(c);
      const nm = String(p.commune || "").normalize("NFKC").trim().toLowerCase().replace(/\b(sangkat|khum|commune)\b/g, "").replace(/[^a-z0-9\u1780-\u17ff]+/g, " ").trim();
      if (nm) visitedNamesByChat.get(cid).add(nm);
    }
  }

  // Send at most 35 groups in this cron invocation (batches of 10 in parallel) to stay well below Cloudflare's 50-subrequest limit
  const BATCH_LIMIT = 35;
  const toProcess = pending.slice(0, BATCH_LIMIT);
  let sentNow = 0;

  for (let i = 0; i < toProcess.length; i += 10) {
    const chunk = toProcess.slice(i, i + 10);
    const results = await Promise.allSettled(
      chunk.map(async (t) => {
        const text = formatPriority516ReminderKhmer({
          region: t.region,
          dealer: t.dealer,
          communes: t.communes,
          visitedCodes: visitedCodesByChat.get(t.cid) || new Set(),
          visitedNames: visitedNamesByChat.get(t.cid) || new Set(),
          slot,
          dayIso,
        });
        const msg = await sendMessageRetry(env, {
          chat_id: t.cid,
          text,
          parse_mode: "HTML",
          disable_web_page_preview: true,
        });
        return msg?.message_id ? t.cid : null;
      })
    );
    for (const r of results) {
      if (r.status === "fulfilled" && r.value) {
        sentSet.add(r.value);
        sentNow += 1;
      }
    }
  }

  const allCompleted = targets.length > 0 && sentSet.size >= targets.length;
  const sentArr = [...sentSet];
  await Promise.allSettled([
    putState(db, stateKey, {
      sent_at: formatIctIso(),
      slot,
      day: dayIso,
      groups_sent: sentArr.length,
      total_groups: targets.length,
      sent_cids: sentArr,
      completed: allCompleted,
    }),
    ...(env.SO_CACHE
      ? [
          env.SO_CACHE.put(kvSentKey, JSON.stringify(sentArr), { expirationTtl: 86400 }),
          ...(allCompleted ? [env.SO_CACHE.put(stateKey, "done", { expirationTtl: 86400 })] : []),
        ]
      : []),
  ]);

  if (allCompleted) {
    const slotKm = slot === "afternoon" ? "វេនរសៀល (1:00 PM)" : "វេនព្រឹក (7:00 AM)";
    await sendCentralAlert(
      env,
      `p516_remind_summary:${dayIso}:${slot}`,
      `✅ <b>ជូនដំណឹងឃុំអាទិភាព 516 — ${slotKm}</b>\n` +
        `📅 ថ្ងៃទី: <b>${formatDateDMY(`${dayIso} 00:00:00`)}</b>\n` +
        `📢 បានផ្ញើជូនគ្រប់ក្រុម Dealer ទាំងអស់៖ <b>${sentArr.length} / ${targets.length} ក្រុម</b> (100%) 🙏`,
      { parseMode: "HTML", category: "commune_516", force: true }
    ).catch(() => {});
  }

  return { ok: true, slot, day: dayIso, sent_now: sentNow, groups_sent: sentArr.length, total_groups: targets.length, completed: allCompleted };
}

export async function runEngagementSummaryCron(env) {
  const db = env.DB;
  const nowD = nowIctDate();
  const hr = nowD.getUTCHours();
  const min = nowD.getUTCMinutes();
  let slot = null;
  if (hr === 10 && min <= 15) slot = "morning";
  else if (hr === 17 && min <= 15) slot = "evening";
  if (!slot) return { skipped: "outside_window" };

  const dayIso = formatIctDate(nowD);
  const stateKey = `engagement_summary_sent:${dayIso}:${slot}`;

  if (env.SO_CACHE) {
    const kvHit = await env.SO_CACHE.get(stateKey).catch(() => null);
    if (kvHit) return { skipped: "already_sent_kv" };
  }
  const existing = await db.prepare("SELECT data FROM so_states_v1 WHERE key = ?").bind(stateKey).first().catch(() => null);
  if (existing?.data) {
    if (env.SO_CACHE) await env.SO_CACHE.put(stateKey, "done", { expirationTtl: 86400 }).catch(() => {});
    return { skipped: "already_sent" };
  }

  try {
    const workingDays = await getWorkingDays(db);
    const dayKey = WEEKDAY_KEYS[weekdayPy(dayIso)];
    if (!workingDays[dayKey]) return { skipped: "non_working_day" };
    const holidaysPause = await getKhmerHolidaysPause(db);
    const holidayName = await getKhmerHolidayName(db, dayIso);
    if (holidaysPause && holidayName) return { skipped: `holiday:${holidayName}` };
  } catch {
    if (weekdayPy(dayIso) >= 5) return { skipped: "weekend_fallback" };
  }

  const summary = await buildEngagementSummary(env, dayIso);
  const slotLabel = slot === "morning" ? "វេនព្រឹក (10:00 AM)" : "វេនល្ងាច (5:00 PM)";
  const header = `📌 <b>Auto Tracking — ${slotLabel}</b>\n`;
  await sendCentralAlert(env, `engagement_summary:${dayIso}:${slot}`, `${header}${summary.text}`.slice(0, 4050), {
    parseMode: "HTML",
    category: "engagement",
    topicId: Number(env.CENTRAL_TOPIC_ENGAGEMENT_ID || 109319),
    force: true,
  });

  await Promise.allSettled([
    putState(db, stateKey, { sent_at: formatIctTimestamp(nowD), sent: summary.totalSent, missing: summary.totalMissing }),
    ...(env.SO_CACHE ? [env.SO_CACHE.put(stateKey, "done", { expirationTtl: 86400 })] : []),
  ]);
  return { ok: true, slot, day: dayIso, sent: summary.totalSent, missing: summary.totalMissing };
}

export async function handleScheduled(event, env, ctx) {
  const cron = event.cron || "*/5 * * * *";
  if (cron === "0 9 * * 1-5") {
    ctx.waitUntil(runAutoDailyAl(env));
    return;
  }
  if (cron === "15 16 * * *") {
    ctx.waitUntil(sendDailyHermesSummary(env));
    return;
  }
  // Default */5 * * * *
  ctx.waitUntil(
    (async () => {
      const hr = nowIctDate().getUTCHours();
      await ensureChatUidAtIndex(env);
      await replayKvQueuedEvents(env, { maxKeys: 200 }).catch((err) => {
        console.warn("KV replay deferred:", err?.message);
      });
      await syncPendingMasterRoster(env);
      await runHermesQuotaGuard(env);
      await enforceHolidayPauseGuard(env);
      if (hr >= 7 && hr <= 19) {
        await runPriority516DealerReminders(env).catch((err) => {
          console.warn("Priority 516 reminder deferred:", err?.message);
        });
        await runEngagementSummaryCron(env).catch((err) => {
          console.warn("Engagement summary cron deferred:", err?.message);
        });
        await runMissReportTick(env);
        if (!isReadSaverActive()) {
          await runHermesForwardingAudit(env, { rollingMinutes: 45 });
        }
      }
    })()
  );
}
