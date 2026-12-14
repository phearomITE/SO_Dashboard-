const ISSUER = "https://token.actions.githubusercontent.com";
const AUDIENCE = "https://so-dashboard.so-alert-bot.workers.dev/api/v1/admin/history-recovery/backfill";
const WORKFLOW = "phearomITE/SO_Dashboard-/.github/workflows/daily-telethon-recovery.yml@refs/heads/main";
let cached;

function decode(value) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
}

export async function recoveryWorkflowError(request) {
  const token = /^Bearer ([\w.-]{1,12000})$/.exec(request.headers.get("Authorization") || "")?.[1];
  if (!token) return "missing identity token";
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return "invalid identity token";
    const [head, body, signature] = parts;
    const decoder = new TextDecoder();
    const { kid, alg } = JSON.parse(decoder.decode(decode(head)));
    const claims = JSON.parse(decoder.decode(decode(body)));
    const now = Math.floor(Date.now() / 1000);
    if (alg !== "RS256" || !kid || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
        claims.workflow_ref !== WORKFLOW || claims.ref !== "refs/heads/main" ||
        !["workflow_dispatch", "schedule"].includes(claims.event_name)) return "unexpected workflow identity";
    if (!Number.isInteger(claims.exp) || claims.exp <= now ||
        (claims.nbf != null && (!Number.isInteger(claims.nbf) || claims.nbf > now + 30))) return "identity token outside its validity window";

    if (!cached || cached.until < now) {
      const reply = await fetch(`${ISSUER}/.well-known/jwks`, { redirect: "error" });
      if (!reply.ok) return `signing key service returned HTTP ${reply.status}`;
      cached = { until: now + 300, keys: (await reply.json()).keys };
    }
    const jwk = cached.keys.find(key => key.kid === kid && key.kty === "RSA");
    if (!jwk) return "identity token signing key missing";
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e }, algorithm, false, ["verify"]);
    const valid = await crypto.subtle.verify(algorithm, key, decode(signature), new TextEncoder().encode(`${head}.${body}`));
    return valid ? "" : "invalid identity token signature";
  } catch {
    return "identity verification unavailable";
  }
}
