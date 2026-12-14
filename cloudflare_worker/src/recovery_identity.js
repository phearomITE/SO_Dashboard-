const ISSUER = "https://token.actions.githubusercontent.com";
const AUDIENCE = "https://so-dashboard.so-alert-bot.workers.dev/api/v1/admin/history-recovery/backfill";
const WORKFLOW = "phearomITE/SO_Dashboard-/.github/workflows/daily-telethon-recovery.yml@refs/heads/main";
let cached;

function decode(value) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
}

export async function isRecoveryWorkflow(request) {
  const token = /^Bearer ([\w.-]{1,12000})$/.exec(request.headers.get("Authorization") || "")?.[1];
  if (!token) return false;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [head, body, signature] = parts;
    const decoder = new TextDecoder();
    const { kid, alg } = JSON.parse(decoder.decode(decode(head)));
    const claims = JSON.parse(decoder.decode(decode(body)));
    const now = Math.floor(Date.now() / 1000);
    if (alg !== "RS256" || !kid || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
        claims.workflow_ref !== WORKFLOW || claims.ref !== "refs/heads/main" ||
        !["workflow_dispatch", "schedule"].includes(claims.event_name) ||
        !Number.isInteger(claims.exp) || claims.exp <= now ||
        !Number.isInteger(claims.nbf) || claims.nbf > now + 30) return false;

    if (!cached || cached.until < now) {
      const reply = await fetch(`${ISSUER}/.well-known/jwks`, { redirect: "error" });
      if (!reply.ok) return false;
      cached = { until: now + 300, keys: (await reply.json()).keys };
    }
    const jwk = cached.keys.find(key => key.kid === kid && key.kty === "RSA");
    if (!jwk) return false;
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
    return await crypto.subtle.verify(algorithm, key, decode(signature), new TextEncoder().encode(`${head}.${body}`));
  } catch {
    return false;
  }
}
