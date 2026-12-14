import { unixToIctTimestamp } from "./db.js";

export async function forwardedVisit(message) {
  const origin = message.forward_origin || (message.forward_date ? {
    date: message.forward_date,
    sender_user: message.forward_from,
    sender_user_name: message.forward_sender_name,
    type: message.forward_from ? "user" : "hidden_user",
  } : null);
  if (!origin) return null;

  const user = origin.type === "user" ? origin.sender_user : null;
  const hiddenName = origin.type === "hidden_user" ? String(origin.sender_user_name || "").trim() : "";
  const date = Number(origin.date);
  if ((!user?.id && !hiddenName) || user?.is_bot || !date || date > Number(message.date)) return {};

  let uid = Number(user?.id || 0);
  if (!uid) {
    // Telegram gives a display name only when the account hides its forward link.
    const key = `${message.chat.id}:${hiddenName.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase()}`;
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    uid = -1 - new DataView(hash).getUint32(0) * 65536 - new DataView(hash).getUint16(4);
  }
  return {
    uid,
    name: user ? [user.first_name, user.last_name].filter(Boolean).join(" ").trim() : hiddenName,
    username: user?.username || "",
    at: unixToIctTimestamp(date),
    data: {
      forwarded_at: unixToIctTimestamp(message.date),
      original_at: unixToIctTimestamp(date),
      visit_time_source: "telegram_original",
    },
  };
}
