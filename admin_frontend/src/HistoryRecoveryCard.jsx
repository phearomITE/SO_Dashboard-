import React, { useEffect, useState } from "react";

function todayIctIso() {
  return new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
}

function RecoveryStatus({ status, loading, error, onRefresh }) {
  const failure = status.last_backup_failure;
  const replay = status.last_kv_replay;
  const delivery = status.telegram_delivery;
  const time = (value) => value ? `${value.replace("T", " ")} ICT` : "No record yet";
  const queued = status.kv_queued === null
    ? "Queue count unavailable"
    : `${status.kv_queued.toLocaleString()}${status.more_queued ? "+" : ""} queued`;
  const causes = {
    queue_unavailable: "Queue unavailable",
    quota_or_rate_limit: "Storage limit reached",
    write_failed: "Storage write failed",
  };
  return (
    <div className="panel sa-rules-card" style={{ marginBottom: 16 }}>
      <div className="sa-rules-card-head">
        <div>
          <h3>History recovery</h3>
          <p>Cloudflare retries queued check-ins, sales reports, and written reasons every five minutes.</p>
        </div>
        <button type="button" className="secondary compact" disabled={loading} onClick={onRefresh}>
          {loading ? "Checking…" : "Refresh status"}
        </button>
      </div>
      {error && <p className="api-error" role="alert">{error}</p>}
      <div className="settings-row">
        <div><b>{queued}</b><small>Cloudflare KV backup queue</small></div>
      </div>
      <div className="settings-row">
        <div>
          <b>Last KV replay</b>
          <small>{time(replay?.at)}{replay && ` · ${replay.inserted || 0} events and ${replay.reasons || 0} written reasons restored`}</small>
        </div>
      </div>
      <div className="settings-row">
        <div><b>Last Telethon backfill</b><small>{time(status.last_run?.at)}</small></div>
      </div>
      {failure && (
        <p className="api-error" role="status">
          Last failed KV backup · {time(failure.at)} · {failure.kind.replaceAll("_", " ")} · {causes[failure.cause] || "Storage write failed"}
        </p>
      )}
      {delivery && (delivery.pending_updates > 0 || delivery.last_error_at) && (
        <div className="settings-row">
          <div>
            <b>Telegram delivery</b>
            <small>{delivery.pending_updates} updates pending{delivery.last_error_at && ` · Last failed delivery ${time(delivery.last_error_at)}`}</small>
          </div>
        </div>
      )}
    </div>
  );
}

export default function HistoryRecoveryCard({ api }) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [dateVal, setDateVal] = useState(() => todayIctIso());
  const [fromTime, setFromTime] = useState("06:00");
  const [toTime, setToTime] = useState("23:00");
  const [running, setRunning] = useState(false);
  const [savingToggle, setSavingToggle] = useState(false);
  const [notice, setNotice] = useState("");
  const [err, setErr] = useState("");

  // Optional in-app Telethon session setup
  const [showSetup, setShowSetup] = useState(false);
  const [apiId, setApiId] = useState("30341245");
  const [apiHash, setApiHash] = useState("");
  const [sessionInput, setSessionInput] = useState("");
  const [phone, setPhone] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [twoFaPassword, setTwoFaPassword] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [setupBusy, setSetupBusy] = useState(false);

  async function loadStatus() {
    setLoading(true);
    setErr("");
    try {
      const res = await api("/api/v1/admin/history-recovery/status");
      setStatus(res);
      if (res?.api_id) setApiId(String(res.api_id));
    } catch (e) {
      setErr(e.message || "Failed to load Telethon recovery status.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadStatus();
  }, []);

  async function toggleAutoRecovery() {
    if (!status || savingToggle) return;
    setErr("");
    setNotice("");
    setSavingToggle(true);
    try {
      const next = !status.auto_enabled;
      const res = await api("/api/v1/admin/history-recovery/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auto_enabled: next }),
      });
      setStatus(res);
      setNotice(next ? "Automatic 23:00 ICT daily history recovery enabled." : "Automatic 23:00 ICT daily history recovery paused.");
    } catch (e) {
      setErr(e.message || "Could not update auto-recovery setting.");
    } finally {
      setSavingToggle(false);
    }
  }

  async function runRecovery(e) {
    e.preventDefault();
    if (running) return;
    setErr("");
    setNotice("");
    setRunning(true);
    try {
      const summary = await api("/api/v1/admin/history-recovery/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: dateVal, from_time: fromTime, to_time: toTime }),
      });
      setNotice(
        `Recovered ${summary.recovered_pins || 0} pin(s), ${summary.recovered_forms || 0} form(s), ` +
        `${summary.recovered_photos || 0} photo(s), ${summary.recovered_banners || 0} Banner_Report, ` +
        `${summary.recovered_parasols || 0} Parasol across ${summary.groups_scanned || 0} group(s) ` +
        `(${summary.skipped_existing || 0} already tracked).`
      );
      await loadStatus();
    } catch (e) {
      setErr(e.message || "History recovery failed.");
    } finally {
      setRunning(false);
    }
  }

  async function saveManualSession(e) {
    e.preventDefault();
    if (setupBusy) return;
    setErr("");
    setNotice("");
    setSetupBusy(true);
    try {
      const res = await api("/api/v1/admin/history-recovery/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_id: apiId.trim(),
          api_hash: apiHash.trim() || undefined,
          string_session: sessionInput.trim(),
        }),
      });
      setStatus(res);
      setSessionInput("");
      setShowSetup(false);
      setNotice("Telethon session saved. Manual & 23:00 ICT auto-recovery are now ready.");
    } catch (e) {
      setErr(e.message || "Could not save Telethon session.");
    } finally {
      setSetupBusy(false);
    }
  }

  async function handleSendCode() {
    if (setupBusy) return;
    setErr("");
    setNotice("");
    setSetupBusy(true);
    try {
      const res = await api("/api/v1/admin/history-recovery/send-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: phone.trim(), api_id: apiId.trim(), api_hash: apiHash.trim() }),
      });
      setCodeSent(true);
      setNotice(res.message || "Verification code sent to Telegram.");
    } catch (e) {
      setErr(e.message || "Failed to send Telegram login code.");
    } finally {
      setSetupBusy(false);
    }
  }

  async function handleVerifyCode() {
    if (setupBusy) return;
    setErr("");
    setNotice("");
    setSetupBusy(true);
    try {
      const res = await api("/api/v1/admin/history-recovery/verify-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: phone.trim(), code: otpCode.trim(), password: twoFaPassword }),
      });
      setStatus(res.status || null);
      setCodeSent(false);
      setOtpCode("");
      setTwoFaPassword("");
      setShowSetup(false);
      setNotice("Telethon session connected and saved! Manual & 23:00 ICT auto-recovery are active.");
    } catch (e) {
      setErr(e.message || "Failed to verify Telegram code.");
    } finally {
      setSetupBusy(false);
    }
  }

  const configured = Boolean(status?.configured);
  const autoOn = status ? Boolean(status.auto_enabled) : true;
  const lastRun = status?.last_run || null;

  if (status?.runtime === "cloudflare-workers") {
    return <RecoveryStatus status={status} loading={loading} error={err} onRefresh={loadStatus} />;
  }

  return (
    <div className="panel sa-rules-card" style={{ marginBottom: 16 }}>
      <div className="sa-rules-card-head">
        <div>
          <h3>History recovery (Telethon)</h3>
          <p>Backfill missed pins, reports, Banner_Report, and Parasol forwards to Group_SO_Controll across all groups.</p>
        </div>
        <span className={`sa-status-pill ${configured ? "active" : ""}`}>
          <i />
          {loading ? "Checking…" : configured ? `Auto ${status?.auto_time || "23:00"} ICT · ${autoOn ? "ON" : "OFF"}` : "Session required"}
        </span>
      </div>

      {err && (
        <div className="error-banner" style={{ margin: "10px 0" }}>
          <span>{err}</span>
          <button type="button" className="secondary compact" onClick={() => setErr("")}>Dismiss</button>
        </div>
      )}
      {notice && (
        <div style={{ margin: "10px 0", padding: "10px 14px", borderRadius: 10, background: "#ecfdf5", border: "1px solid #a7f3d0", color: "#065f46", fontSize: 13 }}>
          {notice}
        </div>
      )}

      <form onSubmit={runRecovery} style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-end", marginTop: 12 }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, fontWeight: 600, color: "#475569" }}>
          <span>Date</span>
          <input type="date" value={dateVal} onChange={e => setDateVal(e.target.value)} required style={{ minWidth: 160 }} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, fontWeight: 600, color: "#475569" }}>
          <span>From</span>
          <input type="time" value={fromTime} onChange={e => setFromTime(e.target.value)} required style={{ minWidth: 110 }} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, fontWeight: 600, color: "#475569" }}>
          <span>To</span>
          <input type="time" value={toTime} onChange={e => setToTime(e.target.value)} required style={{ minWidth: 110 }} />
        </label>
        <button type="submit" className="sa-add-holiday-btn" disabled={running || !configured}>
          {running ? "Recovering…" : "Recover missed data"}
        </button>
        <button
          type="button"
          className="secondary compact"
          onClick={() => setShowSetup(v => !v)}
          style={{ marginLeft: "auto" }}
        >
          {showSetup ? "Hide Telethon Setup" : configured ? "Update Telethon Session" : "Connect Telethon Session"}
        </button>
      </form>

      {!loading && configured && (
        <p style={{ marginTop: 10, fontSize: 12.5, color: "#047857", fontWeight: 600 }}>
          Telethon session is configured and ready.
        </p>
      )}
      {!loading && !configured && (
        <p style={{ marginTop: 10, fontSize: 12.5, color: "#64748b" }}>
          Configure <code>TELETHON_API_ID</code>, <code>TELETHON_API_HASH</code>, and <code>TELETHON_STRING_SESSION</code> on the server (or click <b>Connect Telethon Session</b> above) to enable web &amp; 23:00 ICT automatic recovery.
        </p>
      )}

      <div className="settings-row" style={{ marginTop: 14, paddingTop: 14, borderTop: "1px solid #e2e8f0" }}>
        <div>
          <b>Auto-recover missed data daily at 23:00 (Cambodia time)</b>
          <small>Automatically scans 06:00 – 23:00 across all R1–R8 groups every night at 23:00 ICT and silently backfills any missed pins or reports into the dashboard (zero duplicate records, zero group alerts).</small>
        </div>
        <button
          type="button"
          disabled={savingToggle || loading}
          className={"toggle " + (autoOn ? "on" : "")}
          onClick={toggleAutoRecovery}
          aria-pressed={autoOn}
        >
          <span />
        </button>
      </div>

      {lastRun && (
        <div style={{ marginTop: 10, padding: "8px 12px", borderRadius: 8, background: "#f8fafc", border: "1px solid #e2e8f0", fontSize: 12, color: "#475569" }}>
          <b>Last recovery ({lastRun.trigger || "run"}):</b> {lastRun.date} ({lastRun.from_time}–{lastRun.to_time}) ·{" "}
          {lastRun.groups_scanned || 0} groups scanned · <b>{lastRun.recovered_pins || 0} pins</b>,{" "}
          <b>{lastRun.recovered_forms || 0} forms</b>, <b>{lastRun.recovered_photos || 0} photos</b>,{" "}
          <b>{lastRun.recovered_banners || 0} Banner_Report</b>, <b>{lastRun.recovered_parasols || 0} Parasol</b> recovered ·{" "}
          {lastRun.skipped_existing || 0} already tracked
        </div>
      )}

      {showSetup && (
        <div style={{ marginTop: 14, padding: 14, borderRadius: 10, background: "#f8fafc", border: "1px solid #cbd5e1" }}>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8, color: "#0f172a" }}>
            Connect Telethon Account (Generate &amp; Save StringSession)
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span>TELETHON_API_ID</span>
              <input value={apiId} onChange={e => setApiId(e.target.value)} placeholder="30341245" />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span>TELETHON_API_HASH</span>
              <input type="password" value={apiHash} onChange={e => setApiHash(e.target.value)} placeholder={status?.has_api_hash ? "Saved on server" : "Enter API Hash"} />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span>Telegram Phone (e.g. +855...)</span>
              <input value={phone} onChange={e => setPhone(e.target.value)} placeholder="+85512345678" />
            </label>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", marginTop: 10 }}>
            <button type="button" className="secondary compact" disabled={setupBusy || !phone.trim()} onClick={handleSendCode}>
              {setupBusy ? "Sending…" : "1. Send Login Code"}
            </button>
            {codeSent && (
              <>
                <input value={otpCode} onChange={e => setOtpCode(e.target.value)} placeholder="Telegram OTP code" style={{ width: 150 }} />
                <input type="password" value={twoFaPassword} onChange={e => setTwoFaPassword(e.target.value)} placeholder="2FA password (if enabled)" style={{ width: 180 }} />
                <button type="button" className="sa-add-holiday-btn" disabled={setupBusy || !otpCode.trim()} onClick={handleVerifyCode}>
                  2. Verify &amp; Save Session
                </button>
              </>
            )}
          </div>
          <form onSubmit={saveManualSession} style={{ marginTop: 12, paddingTop: 12, borderTop: "1px dashed #cbd5e1", display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
            <input
              type="password"
              value={sessionInput}
              onChange={e => setSessionInput(e.target.value)}
              placeholder="Or paste existing TELETHON_STRING_SESSION here…"
              style={{ flex: 1, minWidth: 260 }}
            />
            <button type="submit" className="secondary compact" disabled={setupBusy || !sessionInput.trim()}>
              Save StringSession
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
