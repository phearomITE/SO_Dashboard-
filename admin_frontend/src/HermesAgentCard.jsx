import React, { useEffect, useState } from "react";

export default function HermesAgentCard({ api }) {
  const [st, setSt] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [err, setErr] = useState("");

  async function load() {
    try {
      const data = await api("/api/v1/admin/hermes/status");
      setSt(data);
    } catch (e) {
      setErr(e.message || "Failed to load Hermes AI status.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function runAudit() {
    if (busy) return;
    setBusy("audit");
    setErr("");
    setNotice("");
    try {
      const res = await api("/api/v1/admin/hermes/audit-now", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      setNotice(
        `Hermes Audit OK (${res.date}): Banner_Report ${res.banners_forwarded}/${res.banners_total} ` +
        `(+${res.healed_banners} healed), Parasol ${res.parasols_forwarded}/${res.parasols_total} (+${res.healed_parasols} healed).`
      );
      await load();
    } catch (e) {
      setErr(e.message || "Audit failed.");
    } finally {
      setBusy("");
    }
  }

  async function sendSummary() {
    if (busy) return;
    setBusy("summary");
    setErr("");
    setNotice("");
    try {
      const res = await api("/api/v1/admin/hermes/send-summary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      setNotice(
        `Daily Bilingual Summary sent to Detect Error topic (${res.date}): ` +
        `Banner ${res.banner_forwarded}/${res.banner_total}, Parasol ${res.parasol_forwarded}/${res.parasol_total}.`
      );
      await load();
    } catch (e) {
      setErr(e.message || "Could not send summary.");
    } finally {
      setBusy("");
    }
  }

  async function purgeOldData() {
    if (busy) return;
    setBusy("purge");
    setErr("");
    setNotice("");
    try {
      const res = await api("/api/v1/admin/hermes/clean-all", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keep_image_days: 1, keep_etl_days: 14 }),
      });
      setNotice(
        `DB & RAM Cleaned! Freed ~${res.freed_db_mb} MB DB ` +
        `(Images purged: ${res.purged?.report_images || 0}, Compressed: ${res.purged?.compressed_images || 0}, DQ cleaned: ${res.purged?.quality_issues || 0}) ` +
        `& RAM ${res.ram?.before_ram_mb || 0} → ${res.ram?.after_ram_mb || 0} MB. ` +
        `DB now: ${res.after_db?.total_mb || 0} MB / 500 MB (${res.after_db?.used_pct || 0}%).`
      );
      await load();
    } catch (e) {
      setErr(e.message || "Purge failed.");
    } finally {
      setBusy("");
    }
  }

  async function dropUnusedTables() {
    if (busy) return;
    const unused = st?.storage?.unused_tables || [];
    if (!unused.length) return;
    if (!window.confirm(`Safely drop ${unused.length} unused tables NOT used by this dashboard?\n\n${unused.join(", ")}\n\nAll 22 active project tables are strictly protected.`)) {
      return;
    }
    setBusy("drop_unused");
    setErr("");
    setNotice("");
    try {
      const res = await api("/api/v1/admin/hermes/drop-unused-tables", {
        method: "POST",
      });
      setNotice(
        `Dropped ${res.dropped_count} unused tables (Freed ~${res.freed_mb} MB). ` +
        `Active tables remaining: ${res.remaining_tables_count}. DB size: ${res.after_mb} MB / 500 MB.`
      );
      await load();
    } catch (e) {
      setErr(e.message || "Could not drop unused tables.");
    } finally {
      setBusy("");
    }
  }

  const incidents = st?.recent_incidents || [];

  return (
    <div className="panel sa-rules-card" style={{ marginBottom: 16 }}>
      <div className="sa-rules-card-head">
        <div>
          <h3>Hermes AI Self-Healing &amp; Second-Brain Memory</h3>
          <p>
            Auto-detects &amp; self-heals errors using <b>Semantic Vector Memory (≥80%)</b> &amp; <b>Multi-Step Sub-Task Planner (3/3 Proof)</b>, runs 1-min autonomous audits (Banner/Parasol 100% delivery, DB photo compression/VACUUM, Linux RAM relief &amp; Holiday Auto-Skip guard), and sends Bilingual Khmer + English alerts to <b>Detect Error</b> topic.
          </p>
        </div>
        <span className="sa-status-pill active">
          <i />
          {loading ? "Loading…" : "Active 24/7 · EN + KM"}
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

      {st && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10, marginTop: 12 }}>
          <div style={{ padding: "10px 12px", borderRadius: 10, background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b", textTransform: "uppercase" }}>Banner_Report Today</div>
            <div style={{ fontSize: 20, fontWeight: 800, color: "#0f172a", marginTop: 2 }}>
              {st.banner_forwarded} / {st.banner_total}
            </div>
          </div>
          <div style={{ padding: "10px 12px", borderRadius: 10, background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b", textTransform: "uppercase" }}>Parasol Today</div>
            <div style={{ fontSize: 20, fontWeight: 800, color: "#0f172a", marginTop: 2 }}>
              {st.parasol_forwarded} / {st.parasol_total}
            </div>
          </div>
          <div style={{ padding: "10px 12px", borderRadius: 10, background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b", textTransform: "uppercase" }}>Auto-Fixed Today</div>
            <div style={{ fontSize: 20, fontWeight: 800, color: "#15803d", marginTop: 2 }}>
              {st.auto_fixed_today} / {st.incidents_today}
            </div>
          </div>
          <div style={{ padding: "10px 12px", borderRadius: 10, background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b", textTransform: "uppercase" }}>Learned Playbooks</div>
            <div style={{ fontSize: 20, fontWeight: 800, color: "#0f172a", marginTop: 2 }}>
              {st.learned_playbooks_count}
            </div>
          </div>
          <div style={{ padding: "10px 12px", borderRadius: 10, background: st?.storage?.is_critical ? "#fef2f2" : st?.storage?.is_warning ? "#fffbeb" : "#f8fafc", border: `1px solid ${st?.storage?.is_critical ? "#fca5a5" : st?.storage?.is_warning ? "#fcd34d" : "#e2e8f0"}` }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: st?.storage?.is_critical ? "#b91c1c" : st?.storage?.is_warning ? "#b45309" : "#64748b", textTransform: "uppercase" }}>
              DB Storage ({st?.storage?.used_pct ?? 0}%) · {st?.storage?.total_tables_count ?? 0} Tables
            </div>
            <div style={{ fontSize: 18, fontWeight: 800, color: st?.storage?.is_critical ? "#b91c1c" : st?.storage?.is_warning ? "#b45309" : "#0f172a", marginTop: 2 }}>
              {st?.storage?.total_mb ?? 0} / 500 MB
            </div>
          </div>
          <div style={{ padding: "10px 12px", borderRadius: 10, background: (st?.resources?.ram_warning || st?.resources?.cpu_warning) ? "#fffbeb" : "#f8fafc", border: `1px solid ${(st?.resources?.ram_warning || st?.resources?.cpu_warning) ? "#fcd34d" : "#e2e8f0"}` }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: (st?.resources?.ram_warning || st?.resources?.cpu_warning) ? "#b45309" : "#64748b", textTransform: "uppercase" }}>
              Server CPU · RAM
            </div>
            <div style={{ fontSize: 18, fontWeight: 800, color: (st?.resources?.ram_warning || st?.resources?.cpu_warning) ? "#b45309" : "#0f172a", marginTop: 2 }}>
              {st?.resources?.cpu_pct ?? 0}% · {st?.resources?.ram_pct ?? 0}%
            </div>
          </div>
          <div style={{ padding: "10px 12px", borderRadius: 10, background: st?.canary?.ok === false ? "#fef2f2" : "#f8fafc", border: `1px solid ${st?.canary?.ok === false ? "#fca5a5" : "#e2e8f0"}` }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b", textTransform: "uppercase" }}>
              Shield · E2E Canary
            </div>
            <div style={{ fontSize: 15, fontWeight: 800, color: st?.canary?.ok === false ? "#b91c1c" : "#15803d", marginTop: 4 }}>
              🛡️ {st?.security?.active_blocked_ips ?? 0} ban · {st?.canary?.passed ?? 3}/{st?.canary?.total ?? 3} ({st?.canary?.db_latency_ms ?? 0}ms)
            </div>
          </div>
        </div>
      )}

      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", marginTop: 12 }}>
        <button type="button" className="sa-add-holiday-btn" disabled={Boolean(busy)} onClick={runAudit}>
          {busy === "audit" ? "Auditing…" : "Audit Banner & Parasol Now"}
        </button>
        <button type="button" className="secondary compact" disabled={Boolean(busy)} onClick={sendSummary}>
          {busy === "summary" ? "Sending…" : "Send Daily Summary → Detect Error"}
        </button>
        <button type="button" className="secondary compact" disabled={Boolean(busy)} onClick={purgeOldData}>
          {busy === "purge" ? "Cleaning DB + RAM…" : "Clean DB + Compress Photos + Free RAM"}
        </button>
        {(st?.storage?.unused_tables?.length || 0) > 0 && (
          <button type="button" className="secondary compact" disabled={Boolean(busy)} onClick={dropUnusedTables} style={{ color: "#b91c1c", borderColor: "#fca5a5" }}>
            {busy === "drop_unused" ? "Dropping…" : `Drop Unused Tables (${st.storage.unused_tables.length})`}
          </button>
        )}
        <span style={{ fontSize: 12, color: "#64748b", marginLeft: "auto" }}>
          Register topic in Group_SO_Controll: <code>/register_alert_topic | Detect Error</code>
        </span>
      </div>

      {incidents.length > 0 && (
        <div style={{ marginTop: 14, borderTop: "1px solid #e2e8f0", paddingTop: 10 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "#334155", marginBottom: 6 }}>
            Recent Second-Brain Incidents ({incidents.length})
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 190, overflowY: "auto" }}>
            {incidents.slice(0, 6).map(item => (
              <div key={item.id} style={{ display: "flex", justifyContent: "space-between", gap: 10, padding: "7px 10px", borderRadius: 8, background: "#f8fafc", border: "1px solid #e2e8f0", fontSize: 12 }}>
                <div style={{ minWidth: 0 }}>
                  <b style={{ color: item.status === "recovered" ? "#15803d" : "#b91c1c" }}>
                    {item.status === "recovered" ? "🟢" : "🔴"} {item.component}
                  </b>{" "}
                  <span style={{ color: "#475569" }}>— {item.fix_action}</span>
                  {item.used_learned_playbook && (
                    <span style={{ marginLeft: 6, padding: "1px 6px", borderRadius: 999, background: "#dcfce7", color: "#166534", fontSize: 11, fontWeight: 700 }}>
                      Fast Playbook
                    </span>
                  )}
                  <div style={{ color: "#64748b", fontSize: 11.5, marginTop: 2 }}>{item.verification || item.symptoms}</div>
                </div>
                <span style={{ whiteSpace: "nowrap", color: "#64748b", fontSize: 11 }}>
                  {Number(item.duration_seconds || 0).toFixed(1)}s
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
