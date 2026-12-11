const TOKEN_KEY = "so_dash_auth_token_v1";

export function getStoredToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

export function setStoredToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore storage errors
  }
}

export async function restoreSession() {
  try {
    const res = await sessionFetch("/api/v1/auth/session", { cache: "no-store" });
    if (!res.ok) return { authenticated: false, email: null, role: null };
    return await res.json();
  } catch {
    return { authenticated: false, email: null, role: null };
  }
}

export async function loginWithEmail(email) {
  const res = await fetch("/api/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `Sign in failed (${res.status})`);
  if (data.token) setStoredToken(data.token);
  return data;
}

export async function requestVerificationCode(email) {
  const res = await fetch("/api/v1/auth/request-code", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `Failed to send code (${res.status})`);
  return data;
}

export async function verifyLoginCode(email, code) {
  const res = await fetch("/api/v1/auth/verify-code", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, code }),
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `Verification failed (${res.status})`);
  if (data.token) setStoredToken(data.token);
  return data;
}

export async function logoutSession() {
  try {
    await sessionFetch("/api/v1/auth/logout", { method: "POST" });
  } catch {
    // ignore
  }
  setStoredToken("");
}

export async function sessionFetch(path, options = {}) {
  const token = getStoredToken();
  const headers = new Headers(options.headers || {});
  if (token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return fetch(path, { ...options, headers, credentials: "same-origin" });
}
