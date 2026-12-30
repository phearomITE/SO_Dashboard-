import { formatIctTimestamp, parseIctTimestamp } from "./db.js";
import { isEngagementReport, isForm, isMorningTalk } from "./rules.js";
import { GT } from "./sales_channel.js";

export function writtenReasonText(text) {
  const clean = String(text || "").trim();
  return clean.length >= 2 && !clean.startsWith("/") && !isForm(clean) && !isMorningTalk(clean) && !isEngagementReport(clean) ? clean : "";
}

export async function findOpenReasonTarget(db, { chat, uid, at, reply = null }) {
  const timestamp = parseIctTimestamp(at);
  if (!timestamp) return null;

  if (reply) {
    const direct = await db.prepare(
      "SELECT id FROM so_missing_v1 WHERE chat = ? AND uid = ? AND (alert_mid = ? OR question_mid = ?) AND COALESCE(sent, start) <= ? ORDER BY start DESC LIMIT 1"
    ).bind(chat, uid, reply, reply, at).first();
    if (direct) return direct;
  }

  const cutoff = formatIctTimestamp(new Date(timestamp.getTime() - 4 * 3600 * 1000));
  return await db.prepare(
    "SELECT id FROM so_missing_v1 WHERE chat = ? AND uid = ? AND alert_mid IS NOT NULL AND sent BETWEEN ? AND ? AND (reason IS NULL OR trim(reason) = '') ORDER BY start DESC LIMIT 1"
  ).bind(chat, uid, cutoff, at).first();
}

export async function saveWrittenReason(db, { chat, mid, uid, at, data }, recovered = false) {
  const text = writtenReasonText(data?.text);
  const timestamp = parseIctTimestamp(at);
  if (!text || !timestamp) return false;

  const target = await findOpenReasonTarget(db, { chat, uid, at, reply: data?.reply || null });
  if (!target) return false;

  const reviewKey = `reason_review:${chat}:${mid}`;
  const person = data.person || {};
  const review = {
    date: at.slice(0, 10),
    chat_id: chat, message_id: mid, telegram_id: uid,
    employee_id: person.employee || String(uid),
    name: person.name || "", region: person.region || "", dealer: person.dealer || "",
    group: data.group || "", sales_channel: GT,
    message: text, summary: text, summary_km: text, summary_en: text,
    is_reason: true, recorded_at: at,
    ...(data.input_type ? { input_type: data.input_type } : {}),
    ...(data.voice_provider ? { voice_provider: data.voice_provider } : {}),
    ...(data.voice_duration ? { voice_duration: data.voice_duration } : {}),
    ...(recovered ? { recovery_source: "kv" } : {}),
  };
  const existingGuard = recovered ? " AND NOT EXISTS (SELECT 1 FROM so_states_v1 WHERE key = ?)" : "";
  const args = [text, at, target.id, at];
  if (recovered) args.push(reviewKey);
  const results = await db.batch([
    db.prepare("UPDATE so_missing_v1 SET reason = ?, reason_at = ? WHERE id = ? AND (reason_at IS NULL OR reason_at <= ?)" + existingGuard).bind(...args),
    db.prepare(recovered
      ? "INSERT OR IGNORE INTO so_states_v1 (key, data) VALUES (?, ?)"
      : "INSERT INTO so_states_v1 (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data")
      .bind(reviewKey, JSON.stringify(review)),
  ]);
  return Boolean(results[1]?.meta?.changes);
}
