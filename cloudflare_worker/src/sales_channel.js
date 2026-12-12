import { getState, getStatesByPrefix, putState } from "./db.js";
import { normalizePosition } from "./rules.js";

export const HORECA = "horeca";
export const GT = "gt";
export const HORECA_GROUP_PREFIX = "horeca_group:";
export const HORECA_ROSTER_PREFIX = "horeca_roster:";
const HORECA_ROSTER_OVERRIDES = "horeca_roster_edit:";

export function requestSalesChannel(request) {
  return new URL(request.url).searchParams.get("channel")?.toLowerCase() === HORECA ? HORECA : GT;
}

export function horecaGroupInfo(title, code = "") {
  const text = String(title || "").trim();
  const label = /^KA\s*[/:-]|\bHORECA\b/i.test(text) ? text : String(code);
  if (!/^KA\s*[/:-]|\bHORECA\b/i.test(label)) return null;
  const match = label.match(/\b(R\d+)\s*[-/ ]\s*([A-Z]{2,5}\d+(?:\s*[/,]\s*[A-Z]{2,5}\d+)*)/i);
  const dealers = match?.[2]?.toUpperCase().split(/\s*[/,]\s*/) || [];
  return { title: text, region: match?.[1]?.toUpperCase() || "", dealer: dealers.length === 1 ? dealers[0] : "", dealers };
}

export function eventSalesChannel(data, group = null) {
  if (data?.sales_channel === HORECA || data?.sales_channel === GT) return data.sales_channel;
  return group?.sales_channel === HORECA || horecaGroupInfo(data?.telegram_group_title || group?.title, group?.code) ? HORECA : GT;
}

export function dashboardSnapshotPrefix(channel) {
  return channel === HORECA ? "snap:horeca:" : "snap:";
}

export function prepareHorecaGroupFromEvent(db, chatId, data) {
  if (data?.sales_channel !== HORECA) return null;
  const details = horecaGroupInfo(data.telegram_group_title);
  if (!details) return null;
  return db.prepare("INSERT OR IGNORE INTO so_states_v1 (key, data) VALUES (?, ?)")
    .bind(HORECA_GROUP_PREFIX + chatId, JSON.stringify({ ...details, id: Number(chatId), active: true }));
}

const normalizeIdentity = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, " ");

export function planRosterItem(values, previous = {}) {
  return {
    employee_id: String(values["employee id"] || "").trim(),
    real_name: String(values["sale name"] || previous.real_name || "").trim(),
    telegram_id: Number(values["telegram id"]) || previous.telegram_id || null,
    username: String(values.username || previous.username || "").trim().replace(/^@/, ""),
    region: String(values.region || previous.region || "").trim().toUpperCase(),
    dealer: String(values.dealer || previous.dealer || "").trim().toUpperCase(),
    position: normalizePosition(values.position || previous.position || "SO"),
    active: true,
    source: "plan_horeca",
    status_master: "In Master",
  };
}

export async function loadHorecaRoster(db) {
  const [imported, overrides] = await Promise.all([
    getStatesByPrefix(db, HORECA_ROSTER_PREFIX),
    getStatesByPrefix(db, HORECA_ROSTER_OVERRIDES),
  ]);
  const roster = new Map(Object.values(imported).map(item => [item.employee_id, item]));
  for (const [key, item] of Object.entries(overrides)) {
    const employee = key.slice(HORECA_ROSTER_OVERRIDES.length);
    roster.set(employee, { ...roster.get(employee), ...item, employee_id: employee });
  }
  return [...roster.values()].filter(item => item.employee_id && !item.deleted);
}

export function resolveHorecaRosterItem(roster, { uid, username, name, region }) {
  const active = roster.filter(item => item.active !== false);
  const handle = normalizeIdentity(username).replace(/^@/, "");
  const fullName = normalizeIdentity(name);
  const direct = active.filter(item => item.telegram_id && Number(item.telegram_id) === Number(uid));
  if (direct.length === 1) return direct[0];
  if (direct.length > 1) return null;
  const unlinked = active.filter(item => !item.telegram_id && (!region || !item.region || item.region === region));
  const byHandle = handle && unlinked.filter(item => normalizeIdentity(item.username).replace(/^@/, "") === handle);
  if (byHandle?.length === 1) return byHandle[0];
  const byName = fullName && unlinked.filter(item => normalizeIdentity(item.real_name) === fullName);
  return byName?.length === 1 ? byName[0] : null;
}

export async function storeHorecaRosterEdit(db, current, fields) {
  const key = `${HORECA_ROSTER_OVERRIDES}${current.employee_id}`;
  const previous = await getState(db, key, {});
  await putState(db, key, { ...previous, ...fields });
}

export async function renameHorecaRosterItem(db, current, fields) {
  const upsert = db.prepare("INSERT INTO so_states_v1 (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data=excluded.data");
  await db.batch([
    upsert.bind(HORECA_ROSTER_OVERRIDES + current.employee_id, JSON.stringify({ deleted: true, active: false })),
    upsert.bind(HORECA_ROSTER_OVERRIDES + fields.employee_id, JSON.stringify({ ...current, ...fields })),
  ]);
}
