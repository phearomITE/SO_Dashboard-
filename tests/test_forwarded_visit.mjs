import assert from "node:assert/strict";
import test from "node:test";
import { forwardedVisit } from "../cloudflare_worker/src/forwarded_visit.js";

const message = { chat: { id: -100123 }, date: Date.parse("2026-12-14T00:17:00Z") / 1000, from: { id: 12 } };
const originalDate = Date.parse("2026-12-12T03:49:00Z") / 1000;

test("forwarded messages use the original Telegram user and timestamp in ICT", async () => {
  const result = await forwardedVisit({ ...message, forward_origin: {
    type: "user", date: originalDate, sender_user: { id: 42, first_name: "Original", last_name: "Rep" },
  } });
  assert.equal(result.uid, 42);
  assert.equal(result.name, "Original Rep");
  assert.equal(result.at, "2026-12-12 10:49:00");
  assert.equal(result.data.forwarded_at, "2026-12-14 07:17:00");
});

test("hidden authors get a stable internal ID without borrowing the forwarding account", async () => {
  const origin = { type: "hidden_user", date: originalDate, sender_user_name: "Original Rep" };
  const result = await forwardedVisit({ ...message, forward_origin: origin });
  assert.ok(result.uid < 0);
  assert.equal(result.name, "Original Rep");
  const repeat = await forwardedVisit({ ...message, from: { id: 43 }, forward_origin: origin });
  assert.equal(result.uid, repeat.uid);
});

test("a channel origin supplies no salesperson and direct messages keep their normal path", async () => {
  assert.deepEqual(await forwardedVisit({ ...message, forward_origin: { type: "channel", date: originalDate } }), {});
  assert.equal(await forwardedVisit(message), null);
});
