import { formatIctIso, getState, putState, unixToIctTimestamp } from "./db.js";

const BACKUP_FAILURE_KEY = "recovery:last_kv_backup_failure";
let latestFailure = null;
let lastPersistAttempt = 0;
let deliveryCheck = null;

export async function recordBackupFailure(env, kind, error) {
  const message = String(error?.message || "");
  let cause = "write_failed";
  if (!env.SO_CACHE) cause = "queue_unavailable";
  else if (/quota|daily|limit/i.test(message)) cause = "quota_or_rate_limit";
  latestFailure = { at: formatIctIso(), kind, cause };
  console.error({ event: "recovery_kv_backup_failed", ...latestFailure });
  if (env.DB && Date.now() - lastPersistAttempt >= 60_000) {
    lastPersistAttempt = Date.now();
    await putState(env.DB, BACKUP_FAILURE_KEY, latestFailure).catch(() => {});
  }
}

export async function latestBackupFailure(db) {
  const saved = await getState(db, BACKUP_FAILURE_KEY, null).catch(() => null);
  return latestFailure && (!saved || latestFailure.at >= saved.at) ? latestFailure : saved;
}

export function telegramDeliveryStatus(env, telegramCall) {
  if (!env.TELEGRAM_BOT_TOKEN) return null;
  const now = Date.now();
  if (!deliveryCheck || now - deliveryCheck.at >= 60_000) {
    const result = telegramCall(env, "getWebhookInfo").then(info => ({
      pending_updates: Number(info.pending_update_count || 0),
      last_error_at: info.last_error_date ? unixToIctTimestamp(info.last_error_date).replace(" ", "T") : null,
    })).catch(() => null);
    deliveryCheck = { at: now, result };
  }
  return deliveryCheck.result;
}
