import React, { useState } from "react";
import { EnvelopeSimple, ShieldCheck, ArrowRight, Key, ArrowLeft } from "@phosphor-icons/react";
import { requestVerificationCode, verifyLoginCode } from "./dashboardSession.js";

export default function LoginPage({ onSuccess }) {
  const [step, setStep] = useState("email"); // "email" | "code"
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState(null);

  async function handleRequestCode(e) {
    e?.preventDefault();
    const clean = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) {
      setError("Please enter a valid email address.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await requestVerificationCode(clean);
      setInfo(res);
      setStep("code");
      setCode("");
    } catch (err) {
      setError(err.message || "Failed to send verification code.");
    } finally {
      setBusy(false);
    }
  }

  async function handleVerify(e) {
    e?.preventDefault();
    const cleanCode = code.replace(/\D+/g, "").trim();
    if (cleanCode.length !== 6) {
      setError("Please enter the 6-digit verification code.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const sess = await verifyLoginCode(email.trim().toLowerCase(), cleanCode);
      onSuccess(sess);
    } catch (err) {
      setError(err.message || "Verification failed.");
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
              Sign in with Email & Verification Code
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

        {step === "email" ? (
          <form onSubmit={handleRequestCode} style={{ display: "flex", flexDirection: "column", gap: 13 }}>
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
              <span>{busy ? "Sending Code..." : "Send Verification Code"}</span>
              <ArrowRight size={16} weight="bold" />
            </button>
          </form>
        ) : (
          <form onSubmit={handleVerify} style={{ display: "flex", flexDirection: "column", gap: 13 }}>
            <div
              style={{
                padding: "10px 12px",
                borderRadius: 10,
                background: "#ecfdf5",
                border: "1px solid #a7f3d0",
                color: "#065f46",
                fontSize: 12.5,
              }}
            >
              <div style={{ fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                <ShieldCheck size={16} weight="duotone" />
                {info?.delivery === "email"
                  ? `Verification code sent to ${info.email}`
                  : `Verification code generated for ${info?.email || email}`}
              </div>
              {info?.verification_code && (
                <div style={{ marginTop: 6, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span>
                    Code:{" "}
                    <strong style={{ fontSize: 17, letterSpacing: 3, color: "#0f2b46" }}>
                      {info.verification_code}
                    </strong>
                  </span>
                  <button
                    type="button"
                    onClick={() => setCode(String(info.verification_code))}
                    style={{
                      border: "1px solid #156454",
                      background: "#fff",
                      color: "#156454",
                      borderRadius: 7,
                      padding: "3px 8px",
                      fontSize: 11.5,
                      fontWeight: 700,
                      cursor: "pointer",
                    }}
                  >
                    Fill Code
                  </button>
                </div>
              )}
            </div>

            <div>
              <label
                htmlFor="login-code"
                style={{ display: "block", fontSize: 12, fontWeight: 700, color: "#334155", marginBottom: 5 }}
              >
                6-Digit Verification Code
              </label>
              <div style={{ position: "relative" }}>
                <Key
                  size={17}
                  color="#64748b"
                  style={{ position: "absolute", left: 11, top: "50%", transform: "translateY(-50%)" }}
                />
                <input
                  id="login-code"
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  required
                  autoFocus
                  placeholder="Enter 6-digit code"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D+/g, "").slice(0, 6))}
                  style={{
                    width: "100%",
                    height: 44,
                    borderRadius: 10,
                    border: "1px solid #cbd5e1",
                    padding: "0 12px 0 36px",
                    fontSize: 18,
                    fontWeight: 800,
                    letterSpacing: 6,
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
              <span>{busy ? "Verifying..." : "Verify & Sign In"}</span>
              <ArrowRight size={16} weight="bold" />
            </button>

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12 }}>
              <button
                type="button"
                onClick={() => {
                  setStep("email");
                  setError("");
                  setInfo(null);
                }}
                style={{
                  border: "none",
                  background: "transparent",
                  color: "#475569",
                  fontWeight: 600,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  cursor: "pointer",
                  padding: 0,
                }}
              >
                <ArrowLeft size={13} /> Change email
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleRequestCode}
                style={{
                  border: "none",
                  background: "transparent",
                  color: "#156454",
                  fontWeight: 700,
                  cursor: "pointer",
                  padding: 0,
                }}
              >
                Resend code
              </button>
            </div>
          </form>
        )}

        <div
          style={{
            marginTop: 18,
            paddingTop: 14,
            borderTop: "1px solid #e2e8f0",
            fontSize: 11.5,
            color: "#64748b",
            lineHeight: 1.5,
          }}
        >
          All valid email addresses can sign in with a 6-digit verification code. Authorized Operations admins get full dashboard access; all other emails access <b>CCTV (Overview &amp; Map)</b>.
        </div>
      </div>
    </div>
  );
}
