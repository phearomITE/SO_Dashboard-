import React, { useState } from "react";
import { EnvelopeSimple, ArrowRight } from "@phosphor-icons/react";
import { loginWithEmail } from "./dashboardSession.js";

export default function LoginPage({ onSuccess }) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function handleLogin(e) {
    e?.preventDefault();
    const clean = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) {
      setError("Please enter a valid email address.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const sess = await loginWithEmail(clean);
      onSuccess(sess);
    } catch (err) {
      setError(err.message || "Sign in failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "grid",
        placeItems: "center",
        padding: 20,
        background: "linear-gradient(145deg, #f3f7f6 0%, #e7f1ee 50%, #f8fafc 100%)",
        fontFamily: "'DM Sans', 'Kantumruy Pro', sans-serif",
      }}
    >
      <div
        style={{
          width: "100%",
          maxWidth: 420,
          background: "#fff",
          borderRadius: 18,
          border: "1px solid #dce7e3",
          boxShadow: "0 20px 50px rgba(15, 43, 70, 0.10)",
          padding: "28px 26px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 18 }}>
          <img
            src="/assets/cmfb-logo.png"
            alt="Chip Mong FoodBev"
            style={{ width: 46, height: 46, objectFit: "contain", borderRadius: 10 }}
          />
          <div>
            <h1 style={{ margin: 0, fontSize: 19, fontWeight: 800, color: "#0f2b46" }}>
              Operations Workspace
            </h1>
            <div style={{ fontSize: 12.5, color: "#64748b", marginTop: 2 }}>
              Sign in with Email
            </div>
          </div>
        </div>

        {error && (
          <div
            style={{
              marginBottom: 14,
              padding: "9px 12px",
              borderRadius: 9,
              background: "#fef2f2",
              border: "1px solid #fecaca",
              color: "#b91c1c",
              fontSize: 12.5,
              fontWeight: 600,
            }}
          >
            {error}
          </div>
        )}

        <form onSubmit={handleLogin} style={{ display: "flex", flexDirection: "column", gap: 13 }}>
          <div>
            <label
              htmlFor="login-email"
              style={{ display: "block", fontSize: 12, fontWeight: 700, color: "#334155", marginBottom: 5 }}
            >
              Email Address (All Emails Supported)
            </label>
            <div style={{ position: "relative" }}>
              <EnvelopeSimple
                size={17}
                color="#64748b"
                style={{ position: "absolute", left: 11, top: "50%", transform: "translateY(-50%)" }}
              />
              <input
                id="login-email"
                type="email"
                required
                autoFocus
                placeholder="name@company.com or gmail.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                style={{
                  width: "100%",
                  height: 42,
                  borderRadius: 10,
                  border: "1px solid #cbd5e1",
                  padding: "0 12px 0 36px",
                  fontSize: 13.5,
                  color: "#0f2b46",
                  boxSizing: "border-box",
                }}
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={busy}
            style={{
              height: 42,
              borderRadius: 10,
              border: "none",
              background: "#156454",
              color: "#fff",
              fontSize: 13.5,
              fontWeight: 700,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              cursor: busy ? "wait" : "pointer",
            }}
          >
            <span>{busy ? "Signing In..." : "Sign In"}</span>
            <ArrowRight size={16} weight="bold" />
          </button>
        </form>

        <p style={{ margin: "16px 0 0", fontSize: 11.5, color: "#64748b", lineHeight: 1.5 }}>
          All valid email addresses can sign in directly. Authorized Operations admins get full dashboard access; new emails require Telegram admin approval.
        </p>
      </div>
    </div>
  );
}
