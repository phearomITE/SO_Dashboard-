import React, { useEffect, useMemo, useState } from "react";
import { DownloadSimple } from "@phosphor-icons/react";
import { sessionFetch } from "./dashboardSession.js";

async function adminApi(path) {
  let res = await sessionFetch(path);
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    await new Promise((r) => setTimeout(r, 600));
    res = await sessionFetch(path);
  }
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    throw new Error(d.detail || `Request failed (${res.status})`);
  }
  return res.json();
}

const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const METRICS = [
  { key: "late_830", title: "Late report after 8:30 am", color: "#f59e0b" },
  { key: "miss_30m", title: "Miss Report in 30 min", color: "#ef4444" },
  { key: "finish_before_5pm", title: "Finish Before 5:00 PM", color: "#3b82f6" },
  { key: "less_20_visit", title: "Less than 20 visit", color: "#8b5cf6" },
];

function momStyle(pct) {
  if (pct == null) return { background: "#f1f5f9", color: "#64748b" };
  if (pct >= 25) return { background: "#fee2e2", color: "#b91c1c" };
  if (pct > 0) return { background: "#fef3c7", color: "#92400e" };
  if (pct === 0) return { background: "#f1f5f9", color: "#475569" };
  return { background: "#dcfce7", color: "#15803d" };
}

function heatCellBg(val, maxVal, tint = "rgba(16, 185, 129, 0.22)") {
  if (!val || !maxVal) return "transparent";
  const pct = Math.min(100, Math.round((val / maxVal) * 100));
  return `linear-gradient(90deg, ${tint} ${pct}%, transparent ${pct}%)`;
}

export default function PerformanceComparisonPage({ onSwitchSubPage }) {
  const defaultYear = Number(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Phnom_Penh", year: "numeric" }).format(new Date())
  ) || 2026;

  const [year, setYear] = useState(defaultYear);
  const [monthMode, setMonthMode] = useState("active"); // "active" | "all"
  const [dealerMetric, setDealerMetric] = useState("late_830"); // metric key or "all"
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    adminApi(`/api/v1/admin/performance/comparison?year=${year}`)
      .then((res) => { if (active) setData(res); })
      .catch((e) => { if (active) { setData(null); setError(e.message || "Failed to load"); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [year]);

  const visibleMonths = useMemo(() => {
    if (monthMode === "all") return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    const am = data?.active_months || [];
    if (!am.length) return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    const minM = Math.min(...am);
    const maxM = Math.max(...am);
    const arr = [];
    for (let m = minM; m <= maxM; m++) arr.push(m);
    return arr;
  }, [data, monthMode]);

  function exportCsv() {
    if (!data) return;
    const esc = (v) => `"${String(v ?? "").replaceAll('"', '""')}"`;
    const lines = [];
    lines.push([`Comparison Issue Monthly ${year}`]);
    for (const m of METRICS) {
      const tbl = data.by_region?.[m.key];
      if (!tbl) continue;
      lines.push([]);
      lines.push([m.title]);
      lines.push(["Region", ...visibleMonths.map((idx) => MONTH_LABELS[idx - 1]), "Total", "MoM % Change"]);
      for (const r of tbl.rows || []) {
        lines.push([
          r.region,
          ...visibleMonths.map((idx) => r.months[idx - 1] || 0),
          r.total,
          r.mom_pct != null ? `${r.mom_pct}%` : "—",
        ]);
      }
      lines.push([
        "Total",
        ...visibleMonths.map((idx) => tbl.totals[idx - 1] || 0),
        tbl.grand_total,
        tbl.total_mom_pct != null ? `${tbl.total_mom_pct}%` : "—",
      ]);
    }
    const csv = lines.map((row) => row.map(esc).join(",")).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" }));
    a.download = `Comparison_Issue_Monthly_${year}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const renderRegionCard = (metric) => {
    const tbl = data?.by_region?.[metric.key];
    const rows = tbl?.rows || [];
    const maxCell = Math.max(1, ...rows.flatMap((r) => visibleMonths.map((m) => r.months[m - 1] || 0)));
    return (
      <div key={metric.key} className="panel sa-card-unified" style={{ padding: 0, overflow: "hidden" }}>
        <div style={{ padding: "12px 16px", borderBottom: "1px solid #e2e8f0", display: "flex", alignItems: "center", justifyContent: "space-between", background: "#f8fafc" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ width: 10, height: 10, borderRadius: 99, background: metric.color }} />
            <h3 style={{ margin: 0, fontSize: 14, fontWeight: 800, color: "#0f172a" }}>{metric.title}</h3>
          </div>
          <span style={{ fontSize: 12, fontWeight: 700, color: "#475569" }}>
            Total: {(tbl?.grand_total || 0).toLocaleString()}
          </span>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table className="data-table" style={{ fontSize: 12 }}>
            <thead>
              <tr>
                <th>Region</th>
                {visibleMonths.map((m) => (
                  <th key={m} style={{ textAlign: "right" }}>{MONTH_LABELS[m - 1]}</th>
                ))}
                <th style={{ textAlign: "right" }}>Total</th>
                <th style={{ textAlign: "right" }}>MoM %</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={visibleMonths.length + 3} className="empty">Loading…</td></tr>
              ) : rows.length ? (
                <>
                  {rows.map((r) => (
                    <tr key={r.region}>
                      <td><span className="region-tag">{r.region}</span></td>
                      {visibleMonths.map((m) => {
                        const v = r.months[m - 1] || 0;
                        return (
                          <td
                            key={m}
                            style={{
                              textAlign: "right",
                              fontWeight: v > 0 ? 600 : 400,
                              color: v > 0 ? "#0f172a" : "#cbd5e1",
                              background: heatCellBg(v, maxCell),
                            }}
                          >
                            {v || ""}
                          </td>
                        );
                      })}
                      <td style={{ textAlign: "right", fontWeight: 700 }}>{r.total.toLocaleString()}</td>
                      <td style={{ textAlign: "right" }}>
                        <span style={{ display: "inline-block", padding: "2px 7px", borderRadius: 999, fontWeight: 700, fontSize: 11, ...momStyle(r.mom_pct) }}>
                          {r.mom_pct != null ? `${r.mom_pct > 0 ? "+" : ""}${r.mom_pct}%` : "—"}
                        </span>
                      </td>
                    </tr>
                  ))}
                  <tr style={{ background: "#f1f5f9", fontWeight: 800 }}>
                    <td>Total</td>
                    {visibleMonths.map((m) => (
                      <td key={m} style={{ textAlign: "right" }}>{(tbl?.totals?.[m - 1] || 0).toLocaleString()}</td>
                    ))}
                    <td style={{ textAlign: "right" }}>{(tbl?.grand_total || 0).toLocaleString()}</td>
                    <td style={{ textAlign: "right" }}>
                      <span style={{ display: "inline-block", padding: "2px 7px", borderRadius: 999, fontWeight: 700, fontSize: 11, ...momStyle(tbl?.total_mom_pct) }}>
                        {tbl?.total_mom_pct != null ? `${tbl.total_mom_pct > 0 ? "+" : ""}${tbl.total_mom_pct}%` : "—"}
                      </span>
                    </td>
                  </tr>
                </>
              ) : (
                <tr><td colSpan={visibleMonths.length + 3} className="empty">No data for {year}.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  const renderDealerSection = (metric) => {
    const byReg = data?.by_dealer?.[metric.key] || {};
    const regions = Object.keys(byReg).sort();
    return (
      <div key={`dlr-sec-${metric.key}`} style={{ marginTop: 18 }}>
        <h3 style={{ margin: "0 0 10px", fontSize: 15, fontWeight: 800, color: "#0f172a", display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ width: 10, height: 10, borderRadius: 99, background: metric.color }} />
          {metric.title} — By Dealer (R1–R8)
        </h3>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(430px, 1fr))", gap: 14 }}>
          {regions.map((reg) => {
            const box = byReg[reg];
            const maxTot = Math.max(1, ...box.rows.map((x) => x.total || 0));
            return (
              <div key={`${metric.key}-${reg}`} className="panel sa-card-unified" style={{ padding: 0, overflow: "hidden" }}>
                <div style={{ padding: "8px 14px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span className="region-tag">{reg}</span>
                  <span style={{ fontSize: 12, fontWeight: 700, color: "#475569" }}>Total: {box.grand_total.toLocaleString()}</span>
                </div>
                <div style={{ overflowX: "auto" }}>
                  <table className="data-table" style={{ fontSize: 11.5 }}>
                    <thead>
                      <tr>
                        <th>Dealer</th>
                        {visibleMonths.map((m) => (
                          <th key={m} style={{ textAlign: "right" }}>{MONTH_LABELS[m - 1]}</th>
                        ))}
                        <th style={{ textAlign: "right" }}>Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {box.rows.map((r) => (
                        <tr key={r.dealer}>
                          <td><span className="dealer-tag">{r.dealer}</span></td>
                          {visibleMonths.map((m) => {
                            const v = r.months[m - 1] || 0;
                            return (
                              <td key={m} style={{ textAlign: "right", color: v > 0 ? "#0f172a" : "#cbd5e1", fontWeight: v > 0 ? 600 : 400 }}>
                                {v || ""}
                              </td>
                            );
                          })}
                          <td style={{ textAlign: "right", fontWeight: 700, background: heatCellBg(r.total, maxTot, "rgba(239, 68, 68, 0.22)") }}>
                            {r.total.toLocaleString()}
                          </td>
                        </tr>
                      ))}
                      <tr style={{ background: "#f1f5f9", fontWeight: 800 }}>
                        <td>Total</td>
                        {visibleMonths.map((m) => (
                          <td key={m} style={{ textAlign: "right" }}>{(box.totals[m - 1] || 0).toLocaleString()}</td>
                        ))}
                        <td style={{ textAlign: "right" }}>{box.grand_total.toLocaleString()}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const selectedDealerMetrics = dealerMetric === "all" ? METRICS : METRICS.filter((m) => m.key === dealerMetric);
  const summaryRegions = Object.keys(data?.region_summary || {}).sort();
  const reasonRows = data?.reasons?.rows || [];
  const reasonMax = Math.max(1, ...reasonRows.flatMap((r) => visibleMonths.map((m) => r.months[m - 1] || 0)));

  return (
    <div className="sa-perf-page">
      <div className="plan-view-tabs" role="tablist" aria-label="Performance sub pages" style={{ marginBottom: 14 }}>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance")}>Operations overview</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Commune")}>Count Visit by Commune</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Monthly")}>Monthly Visit Matrix</button>
        <button type="button" role="tab" aria-selected={true} className="selected" onClick={() => onSwitchSubPage?.("Performance Comparison")}>Comparison Issue Monthly</button>
      </div>

      <div className="sa-perf-header">
        <div>
          <div className="sa-perf-eyebrow">— PERFORMANCE · COMPARISON ISSUE MONTHLY</div>
          <h2 className="sa-perf-title">Comparison Issue Monthly {year}</h2>
          <p className="sa-perf-sub">
            Month-over-Month comparison for Late (&gt;8:30 AM), Miss Report in 30 min (Delay 1H), Finish Before 5:00 PM, and Less Than 20 Visits.
          </p>
        </div>
        <div className="sa-perf-controls">
          <div className="tabs" style={{ margin: 0 }}>
            {[2025, 2026, 2027].map((y) => (
              <button key={y} type="button" className={year === y ? "active" : ""} onClick={() => setYear(y)}>{y}</button>
            ))}
          </div>
          <div className="tabs" style={{ margin: 0 }}>
            <button type="button" className={monthMode === "active" ? "active" : ""} onClick={() => setMonthMode("active")}>Active Months</button>
            <button type="button" className={monthMode === "all" ? "active" : ""} onClick={() => setMonthMode("all")}>Jan–Dec</button>
          </div>
          <button type="button" className="sa-btn-emerald" onClick={exportCsv} disabled={loading || !data}>
            <DownloadSimple size={16} weight="bold" />
            <span>Export CSV</span>
          </button>
        </div>
      </div>

      {error && <p className="api-error" role="alert">{error}</p>}

      {/* Section 1: 2x2 Region Comparison Grid */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(480px, 1fr))", gap: 16 }}>
        {METRICS.map(renderRegionCard)}
      </div>

      {/* Section 2: Dealer Breakdown by Region */}
      <div className="panel sa-card-unified" style={{ marginTop: 20, padding: "14px 16px" }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", justifyContent: "space-between" }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 16, fontWeight: 800 }}>Dealer Breakdown by Region (R1–R8)</h2>
            <p style={{ margin: "2px 0 0", fontSize: 12.5, color: "#64748b" }}>Switch metric or view all 4 dealer breakdowns across months.</p>
          </div>
          <div className="tabs" style={{ margin: 0 }}>
            {METRICS.map((m) => (
              <button key={m.key} type="button" className={dealerMetric === m.key ? "active" : ""} onClick={() => setDealerMetric(m.key)}>
                {m.title}
              </button>
            ))}
            <button type="button" className={dealerMetric === "all" ? "active" : ""} onClick={() => setDealerMetric("all")}>All 4</button>
          </div>
        </div>
        {selectedDealerMetrics.map(renderDealerSection)}
      </div>

      {/* Section 3: Written Reason / Issue Category Breakdown (Miss Report in 30 min) */}
      <div className="panel sa-card-unified" style={{ marginTop: 20, padding: 0, overflow: "hidden" }}>
        <div style={{ padding: "12px 16px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 800 }}>Miss Report in 30 min (Delay Report 1H) — Written Reason Breakdown</h3>
            <p style={{ margin: "2px 0 0", fontSize: 12, color: "#64748b" }}>Auto-categorized from Telegram written reasons submitted by SOs.</p>
          </div>
          <span style={{ fontSize: 12, fontWeight: 700, color: "#475569" }}>Total: {(data?.reasons?.grand_total || 0).toLocaleString()}</span>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table className="data-table" style={{ fontSize: 12 }}>
            <thead>
              <tr>
                <th>Issue / Reason Category</th>
                {visibleMonths.map((m) => (
                  <th key={m} style={{ textAlign: "right" }}>{MONTH_LABELS[m - 1]}</th>
                ))}
                <th style={{ textAlign: "right" }}>Total</th>
              </tr>
            </thead>
            <tbody>
              {reasonRows.length ? (
                <>
                  {reasonRows.map((r) => (
                    <tr key={r.issue}>
                      <td><b>{r.issue}</b></td>
                      {visibleMonths.map((m) => {
                        const v = r.months[m - 1] || 0;
                        return (
                          <td key={m} style={{ textAlign: "right", fontWeight: v > 0 ? 600 : 400, color: v > 0 ? "#0f172a" : "#cbd5e1", background: heatCellBg(v, reasonMax) }}>
                            {v || ""}
                          </td>
                        );
                      })}
                      <td style={{ textAlign: "right", fontWeight: 800 }}>{r.total.toLocaleString()}</td>
                    </tr>
                  ))}
                  <tr style={{ background: "#f1f5f9", fontWeight: 800 }}>
                    <td>Total</td>
                    {visibleMonths.map((m) => (
                      <td key={m} style={{ textAlign: "right" }}>{(data?.reasons?.totals?.[m - 1] || 0).toLocaleString()}</td>
                    ))}
                    <td style={{ textAlign: "right" }}>{(data?.reasons?.grand_total || 0).toLocaleString()}</td>
                  </tr>
                </>
              ) : (
                <tr><td colSpan={visibleMonths.length + 2} className="empty">No written reason records for {year}.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Section 4: Region Summary Cards (All 4 Metrics per Region R1–R8) */}
      <div style={{ marginTop: 20 }}>
        <h3 style={{ margin: "0 0 12px", fontSize: 16, fontWeight: 800, color: "#0f172a" }}>Region Summary — All 4 Issues (R1–R8)</h3>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(460px, 1fr))", gap: 14 }}>
          {summaryRegions.map((reg) => {
            const list = data.region_summary[reg] || [];
            const maxVal = Math.max(1, ...list.flatMap((x) => visibleMonths.map((m) => x.months[m - 1] || 0)));
            return (
              <div key={`sum-${reg}`} className="panel sa-card-unified" style={{ padding: 0, overflow: "hidden" }}>
                <div style={{ padding: "8px 14px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                  <span className="region-tag">{reg}</span>
                </div>
                <div style={{ overflowX: "auto" }}>
                  <table className="data-table" style={{ fontSize: 12 }}>
                    <thead>
                      <tr>
                        <th>Metric</th>
                        {visibleMonths.map((m) => (
                          <th key={m} style={{ textAlign: "right" }}>{MONTH_LABELS[m - 1]}</th>
                        ))}
                        <th style={{ textAlign: "right" }}>Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.map((row) => (
                        <tr key={row.key}>
                          <td><b>{row.label}</b></td>
                          {visibleMonths.map((m) => {
                            const v = row.months[m - 1] || 0;
                            return (
                              <td key={m} style={{ textAlign: "right", fontWeight: v > 0 ? 600 : 400, color: v > 0 ? "#0f172a" : "#cbd5e1", background: heatCellBg(v, maxVal) }}>
                                {v || ""}
                              </td>
                            );
                          })}
                          <td style={{ textAlign: "right", fontWeight: 800 }}>{row.total.toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
