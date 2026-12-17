import React, { useEffect, useMemo, useState } from "react";
import { DownloadSimple, MagnifyingGlass } from "@phosphor-icons/react";
import { sessionFetch } from "./dashboardSession.js";
import { downloadXlsx } from "./styledExcelExport.js";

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
  { key: "late_830", title: "Late report after 8:30 am", short: "Late (> 8:30 AM)", color: "#d97706", tint: "rgba(245, 158, 11, 0.16)", bgSoft: "#fffbeb" },
  { key: "miss_30m", title: "Miss Report in 30 min", short: "Miss 30m (Delay 1H)", color: "#dc2626", tint: "rgba(239, 68, 68, 0.14)", bgSoft: "#fef2f2" },
  { key: "finish_before_5pm", title: "Early Finish (before 5:00 PM ICT)", short: "Early Finish (< 5:00 PM ICT)", color: "#2563eb", tint: "rgba(59, 130, 246, 0.14)", bgSoft: "#eff6ff" },
  { key: "less_20_visit", title: "Less than 20 visit", short: "Less Than 20 Visits", color: "#7c3aed", tint: "rgba(139, 92, 246, 0.14)", bgSoft: "#f5f3ff" },
];

const SECTIONS = [
  { key: "region", label: "Region Comparison" },
  { key: "dealer", label: "By Dealer (R1–R8)" },
  { key: "reasons", label: "Written Reasons" },
  { key: "summary", label: "Region Summary" },
  { key: "all", label: "All Sections" },
];

function momBadgeStyle(pct) {
  if (pct == null) return { background: "#f1f5f9", color: "#64748b" };
  if (pct >= 25) return { background: "#fee2e2", color: "#b91c1c" };
  if (pct > 0) return { background: "#fef3c7", color: "#92400e" };
  if (pct === 0) return { background: "#f1f5f9", color: "#475569" };
  return { background: "#dcfce7", color: "#15803d" };
}

function heatBg(val, maxVal, tint = "rgba(16, 185, 129, 0.16)") {
  if (!val || !maxVal) return "transparent";
  const pct = Math.min(100, Math.round((val / maxVal) * 100));
  return `linear-gradient(90deg, ${tint} ${pct}%, transparent ${pct}%)`;
}

// Compact, clean table styles that never inherit .data-table's forced min-width
const tblStyle = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: 12.5,
  fontVariantNumeric: "tabular-nums",
};
const thBase = {
  padding: "8px 10px",
  fontSize: 11,
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.04em",
  color: "#64748b",
  background: "#f8fafc",
  borderBottom: "1px solid #e2e8f0",
  whiteSpace: "nowrap",
};
const tdBase = {
  padding: "7px 10px",
  borderBottom: "1px solid #f1f5f9",
  whiteSpace: "nowrap",
};

export default function PerformanceComparisonPage({ onSwitchSubPage }) {
  const defaultYear = Number(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Phnom_Penh", year: "numeric" }).format(new Date())
  ) || 2026;

  const [year, setYear] = useState(defaultYear);
  const [monthMode, setMonthMode] = useState("active"); // "active" | "all"
  const [section, setSection] = useState("region"); // "region" | "dealer" | "reasons" | "summary" | "all"
  const [dealerMetric, setDealerMetric] = useState("late_830");
  const [regionFilter, setRegionFilter] = useState("ALL");
  const [dealerSearch, setDealerSearch] = useState("");
  const [data, setData] = useState(null);
  const metrics = METRICS.filter(metric => metric.key !== "finish_before_5pm" || data?.early_finish_cutoff === "17:00");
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

  function exportExcel() {
    if (!data) return;
    const momCell = (pct) => {
      if (pct == null) return { v: "—", bg: "#F1F5F9", color: "#64748B", align: "center" };
      const st = pct >= 25
        ? { bg: "#FEE2E2", color: "#B91C1C" }
        : pct > 0
          ? { bg: "#FEF3C7", color: "#92400E" }
          : pct === 0
            ? { bg: "#F1F5F9", color: "#475569" }
            : { bg: "#DCFCE7", color: "#15803D" };
      return { v: `${pct > 0 ? "+" : ""}${pct}%`, ...st, bold: true, align: "center" };
    };
    const mCount = visibleMonths.length;
    const totalCols = mCount + 3;

    // Sheet 1: Region Comparison (all 4 metrics)
    const regRows = [
      [{ v: `Comparison Issue Monthly ${year} — By Region`, bg: "#1E3A4C", color: "#FFFFFF", bold: true, size: 13 }, ...Array(totalCols - 1).fill({ v: "", bg: "#1E3A4C" })],
    ];
    const regMerges = [[1, 1, 1, totalCols]];
    for (const m of metrics) {
      const tbl = data.by_region?.[m.key];
      if (!tbl) continue;
      regRows.push([]);
      const hdrIdx = regRows.length + 1;
      regMerges.push([hdrIdx, 1, hdrIdx, totalCols]);
      regRows.push([{ v: `${m.title} — By Region`, bg: m.color, color: "#FFFFFF", bold: true, size: 11 }, ...Array(totalCols - 1).fill({ v: "", bg: m.color })]);
      regRows.push([
        { v: "Region", bg: "#F1F5F9", bold: true, align: "center" },
        ...visibleMonths.map((idx) => ({ v: MONTH_LABELS[idx - 1], bg: "#F1F5F9", bold: true, align: "right" })),
        { v: "Total", bg: "#F1F5F9", bold: true, align: "right" },
        { v: "MoM %", bg: "#F1F5F9", bold: true, align: "center" },
      ]);
      (tbl.rows || []).forEach((r, i) => {
        const bg = i % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
        regRows.push([
          { v: r.region, bg: "#ECFDF5", color: "#065F46", bold: true, align: "center" },
          ...visibleMonths.map((idx) => ({ v: r.months[idx - 1] || 0, bg, align: "right", numFmt: "int" })),
          { v: r.total, bg: m.bgSoft, bold: true, align: "right", numFmt: "int" },
          momCell(r.mom_pct),
        ]);
      });
      regRows.push([
        { v: "Total", bg: "#E2E8F0", bold: true },
        ...visibleMonths.map((idx) => ({ v: tbl.totals[idx - 1] || 0, bg: "#E2E8F0", bold: true, align: "right", numFmt: "int" })),
        { v: tbl.grand_total, bg: "#E2E8F0", bold: true, align: "right", numFmt: "int" },
        momCell(tbl.total_mom_pct),
      ]);
    }

    // Sheet 2: Dealer Breakdown
    const dlrCols = mCount + 3;
    const dlrMap = data.by_dealer?.[activeDealerMetricObj.key] || {};
    const dlrRows = [
      [{ v: `${activeDealerMetricObj.title} — By Dealer (R1–R8) ${year}`, bg: activeDealerMetricObj.color, color: "#FFFFFF", bold: true, size: 12 }, ...Array(dlrCols - 1).fill({ v: "", bg: activeDealerMetricObj.color })],
      [
        { v: "Region", bg: "#F1F5F9", bold: true, align: "center" },
        { v: "Dealer", bg: "#F1F5F9", bold: true, align: "center" },
        ...visibleMonths.map((idx) => ({ v: MONTH_LABELS[idx - 1], bg: "#F1F5F9", bold: true, align: "right" })),
        { v: "Total", bg: "#F1F5F9", bold: true, align: "right" },
      ],
    ];
    Object.keys(dlrMap).sort().forEach((reg) => {
      (dlrMap[reg]?.rows || []).forEach((r, i) => {
        const bg = i % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
        dlrRows.push([
          { v: reg, bg: "#ECFDF5", color: "#065F46", bold: true, align: "center" },
          { v: r.dealer, bg: "#F0F9FF", color: "#075985", bold: true, align: "center" },
          ...visibleMonths.map((idx) => ({ v: r.months[idx - 1] || 0, bg, align: "right", numFmt: "int" })),
          { v: r.total, bg: activeDealerMetricObj.bgSoft, bold: true, align: "right", numFmt: "int" },
        ]);
      });
    });

    // Sheet 3: Written Reasons
    const rsnRows = [
      [{ v: `Miss Report in 30 min (Delay Report 1H) — Written Reasons ${year}`, bg: "#DC2626", color: "#FFFFFF", bold: true, size: 12 }, ...Array(totalCols - 1).fill({ v: "", bg: "#DC2626" })],
      [
        { v: "Issue / Reason Category", bg: "#F1F5F9", bold: true },
        ...visibleMonths.map((idx) => ({ v: MONTH_LABELS[idx - 1], bg: "#F1F5F9", bold: true, align: "right" })),
        { v: "Total", bg: "#F1F5F9", bold: true, align: "right" },
        { v: "Share", bg: "#F1F5F9", bold: true, align: "center" },
      ],
      ...reasonRows.map((r, i) => {
        const bg = i % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
        const share = reasonGrand > 0 ? Math.round((r.total / reasonGrand) * 100) : 0;
        return [
          { v: r.issue, bg, bold: true },
          ...visibleMonths.map((idx) => ({ v: r.months[idx - 1] || 0, bg, align: "right", numFmt: "int" })),
          { v: r.total, bg: "#FEF2F2", bold: true, align: "right", numFmt: "int" },
          { v: `${share}%`, bg, bold: true, align: "center" },
        ];
      }),
      [
        { v: "Total", bg: "#E2E8F0", bold: true },
        ...visibleMonths.map((idx) => ({ v: data?.reasons?.totals?.[idx - 1] || 0, bg: "#E2E8F0", bold: true, align: "right", numFmt: "int" })),
        { v: reasonGrand, bg: "#E2E8F0", bold: true, align: "right", numFmt: "int" },
        { v: "100%", bg: "#E2E8F0", bold: true, align: "center" },
      ],
    ];

    downloadXlsx(`Comparison_Issue_Monthly_${year}.xlsx`, [
      { name: "Region Comparison", rows: regRows, merges: regMerges, colWidths: [14, ...Array(mCount).fill(10), 12, 12], freeze: { rows: 1 } },
      { name: "Dealer Breakdown", rows: dlrRows, merges: [[1, 1, 1, dlrCols]], colWidths: [10, 12, ...Array(mCount).fill(10), 12], freeze: { rows: 2 } },
      { name: "Written Reasons", rows: rsnRows, merges: [[1, 1, 1, totalCols]], colWidths: [26, ...Array(mCount).fill(10), 12, 10], freeze: { rows: 2 } },
    ]);
  }

  const latestM = data?.latest_month || 12;
  const latestLabel = MONTH_LABELS[latestM - 1] || "";

  const renderRegionCard = (metric) => {
    const tbl = data?.by_region?.[metric.key];
    const rows = tbl?.rows || [];
    const maxCell = Math.max(1, ...rows.flatMap((r) => visibleMonths.map((m) => r.months[m - 1] || 0)));
    return (
      <div
        key={metric.key}
        className="panel sa-card-unified"
        style={{ padding: 0, overflow: "hidden", borderTop: `3px solid ${metric.color}`, minWidth: 0 }}
      >
        <div style={{ padding: "11px 14px", borderBottom: "1px solid #e2e8f0", display: "flex", alignItems: "center", justifyContent: "space-between", background: "#fff" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ width: 9, height: 9, borderRadius: 99, background: metric.color }} />
            <h3 style={{ margin: 0, fontSize: 14, fontWeight: 800, color: "#0f172a" }}>{metric.title}</h3>
          </div>
          <span style={{ fontSize: 12, fontWeight: 700, color: metric.color, background: metric.bgSoft, padding: "2px 9px", borderRadius: 999 }}>
            {(tbl?.grand_total || 0).toLocaleString()} total
          </span>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table style={tblStyle}>
            <thead>
              <tr>
                <th style={{ ...thBase, textAlign: "left" }}>Region</th>
                {visibleMonths.map((m) => (
                  <th key={m} style={{ ...thBase, textAlign: "right" }}>{MONTH_LABELS[m - 1]}</th>
                ))}
                <th style={{ ...thBase, textAlign: "right" }}>Total</th>
                <th style={{ ...thBase, textAlign: "right" }}>MoM %</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={visibleMonths.length + 3} style={{ ...tdBase, textAlign: "center", padding: 20, color: "#64748b" }}>Loading…</td></tr>
              ) : rows.length ? (
                <>
                  {rows.map((r) => (
                    <tr key={r.region}>
                      <td style={{ ...tdBase, textAlign: "left" }}><span className="region-tag">{r.region}</span></td>
                      {visibleMonths.map((m) => {
                        const v = r.months[m - 1] || 0;
                        return (
                          <td
                            key={m}
                            style={{
                              ...tdBase,
                              textAlign: "right",
                              fontWeight: v > 0 ? 600 : 400,
                              color: v > 0 ? "#0f172a" : "#cbd5e1",
                              background: heatBg(v, maxCell, metric.tint),
                            }}
                          >
                            {v ? v.toLocaleString() : "—"}
                          </td>
                        );
                      })}
                      <td style={{ ...tdBase, textAlign: "right", fontWeight: 700, color: "#0f172a" }}>{r.total.toLocaleString()}</td>
                      <td style={{ ...tdBase, textAlign: "right" }}>
                        <span style={{ display: "inline-block", minWidth: 46, textAlign: "center", padding: "2px 7px", borderRadius: 999, fontWeight: 700, fontSize: 11, ...momBadgeStyle(r.mom_pct) }}>
                          {r.mom_pct != null ? `${r.mom_pct > 0 ? "+" : ""}${r.mom_pct}%` : "—"}
                        </span>
                      </td>
                    </tr>
                  ))}
                  <tr style={{ background: "#f8fafc", fontWeight: 800 }}>
                    <td style={{ ...tdBase, borderBottom: "none", fontWeight: 800 }}>Total</td>
                    {visibleMonths.map((m) => (
                      <td key={m} style={{ ...tdBase, borderBottom: "none", textAlign: "right", fontWeight: 800 }}>
                        {(tbl?.totals?.[m - 1] || 0).toLocaleString()}
                      </td>
                    ))}
                    <td style={{ ...tdBase, borderBottom: "none", textAlign: "right", fontWeight: 800 }}>
                      {(tbl?.grand_total || 0).toLocaleString()}
                    </td>
                    <td style={{ ...tdBase, borderBottom: "none", textAlign: "right" }}>
                      <span style={{ display: "inline-block", minWidth: 46, textAlign: "center", padding: "2px 7px", borderRadius: 999, fontWeight: 800, fontSize: 11, ...momBadgeStyle(tbl?.total_mom_pct) }}>
                        {tbl?.total_mom_pct != null ? `${tbl.total_mom_pct > 0 ? "+" : ""}${tbl.total_mom_pct}%` : "—"}
                      </span>
                    </td>
                  </tr>
                </>
              ) : (
                <tr><td colSpan={visibleMonths.length + 3} style={{ ...tdBase, textAlign: "center", padding: 20, color: "#64748b" }}>No data for {year}.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  const activeDealerMetricObj = metrics.find((m) => m.key === dealerMetric) || metrics[0];
  const dealerByReg = data?.by_dealer?.[activeDealerMetricObj.key] || {};
  const allRegionKeys = Object.keys(dealerByReg).sort();
  const visibleDealerRegions = allRegionKeys.filter((r) => regionFilter === "ALL" || r === regionFilter);
  const qDealer = dealerSearch.trim().toLowerCase();

  const summaryRegions = Object.keys(data?.region_summary || {}).sort();
  const reasonRows = data?.reasons?.rows || [];
  const reasonGrand = data?.reasons?.grand_total || 0;
  const reasonMax = Math.max(1, ...reasonRows.flatMap((r) => visibleMonths.map((m) => r.months[m - 1] || 0)));

  return (
    <div className="sa-perf-page">
      {/* Top Performance Sub-page Tabs */}
      <div className="plan-view-tabs" role="tablist" aria-label="Performance sub pages" style={{ marginBottom: 14 }}>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance")}>Operations overview</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Commune")}>Count Visit by Commune</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Monthly")}>Monthly Visit Matrix</button>
        <button type="button" role="tab" aria-selected={true} className="selected" onClick={() => onSwitchSubPage?.("Performance Comparison")}>Comparison Issue Monthly</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Plan Coverage")}>Plan Coverage &amp; Visit</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Progress Commune")}>Progress Commune</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Commune Checkin")}>Commune First Check</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance 1652 Communes")}>1652 Communes</button>
      </div>

      {/* Page Header */}
      <div className="sa-perf-header">
        <div>
          <div className="sa-perf-eyebrow">— PERFORMANCE · COMPARISON ISSUE MONTHLY</div>
          <h2 className="sa-perf-title">Comparison Issue Monthly {year}</h2>
          <p className="sa-perf-sub">
            Clean MoM view for Late (&gt;8:30 AM), Miss Report in 30 min (Delay 1H), Early Finish (before 5:00 PM ICT), and Less Than 20 Visits.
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
          <button type="button" className="sa-btn-emerald" onClick={exportExcel} disabled={loading || !data}>
            <DownloadSimple size={16} weight="bold" />
            <span>Export Excel</span>
          </button>
        </div>
      </div>

      {error && <p className="api-error" role="alert">{error}</p>}

      {/* 4 Executive KPI Summary Cards */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 12, marginBottom: 16 }}>
        {metrics.map((m) => {
          const tbl = data?.by_region?.[m.key];
          const curVal = tbl?.totals?.[latestM - 1] || 0;
          const totalVal = tbl?.grand_total || 0;
          const mom = tbl?.total_mom_pct;
          return (
            <div
              key={`kpi-${m.key}`}
              className="panel sa-card-unified"
              style={{ padding: "14px 16px", borderLeft: `4px solid ${m.color}`, cursor: "pointer" }}
              onClick={() => { setDealerMetric(m.key); if (section === "reasons") setSection("region"); }}
            >
              <div style={{ fontSize: 11.5, fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                {m.short}
              </div>
              <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginTop: 6 }}>
                <span style={{ fontSize: 24, fontWeight: 800, color: "#0f172a" }}>{totalVal.toLocaleString()}</span>
                <span style={{ padding: "2px 8px", borderRadius: 999, fontSize: 11.5, fontWeight: 700, ...momBadgeStyle(mom) }}>
                  {mom != null ? `${mom > 0 ? "+" : ""}${mom}% MoM` : "—"}
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: "#64748b", marginTop: 4 }}>
                {latestLabel} {year}: <b style={{ color: "#334155" }}>{curVal.toLocaleString()}</b>
              </div>
            </div>
          );
        })}
      </div>

      {/* Section Switcher Bar */}
      <div className="panel sa-card-unified" style={{ padding: "10px 14px", marginBottom: 16, display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <div className="tabs" style={{ margin: 0 }}>
          {SECTIONS.map((s) => (
            <button key={s.key} type="button" className={section === s.key ? "active" : ""} onClick={() => setSection(s.key)}>
              {s.label}
            </button>
          ))}
        </div>
        <span style={{ fontSize: 12, color: "#64748b" }}>
          Showing <b>{visibleMonths.map((m) => MONTH_LABELS[m - 1]).join(" – ")} {year}</b>
        </span>
      </div>

      {/* SECTION 1: 2x2 Region Comparison Grid */}
      {(section === "region" || section === "all") && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 16 }}>
          {metrics.map(renderRegionCard)}
        </div>
      )}

      {/* SECTION 2: Dealer Breakdown by Region (Clean 2-col grid + Region & Search filters) */}
      {(section === "dealer" || section === "all") && (
        <div className="panel sa-card-unified" style={{ marginTop: section === "all" ? 20 : 0, padding: "16px" }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
            <div>
              <h2 style={{ margin: 0, fontSize: 15.5, fontWeight: 800, color: "#0f172a" }}>
                {activeDealerMetricObj.title} — Dealer Breakdown
              </h2>
              <p style={{ margin: "2px 0 0", fontSize: 12, color: "#64748b" }}>Filter by metric, region, or dealer code.</p>
            </div>
            <div className="tabs" style={{ margin: 0 }}>
              {metrics.map((m) => (
                <button key={m.key} type="button" className={dealerMetric === m.key ? "active" : ""} onClick={() => setDealerMetric(m.key)}>
                  {m.short}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", justifyContent: "space-between", marginBottom: 14, paddingBottom: 12, borderBottom: "1px solid #f1f5f9" }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {["ALL", ...allRegionKeys].map((reg) => (
                <button
                  key={reg}
                  type="button"
                  onClick={() => setRegionFilter(reg)}
                  style={{
                    padding: "4px 10px",
                    borderRadius: 999,
                    border: regionFilter === reg ? "1px solid #0f766e" : "1px solid #e2e8f0",
                    background: regionFilter === reg ? "#0f766e" : "#fff",
                    color: regionFilter === reg ? "#fff" : "#334155",
                    fontSize: 12,
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  {reg === "ALL" ? "All Regions" : reg}
                </button>
              ))}
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <div className="sa-inline-search" style={{ minWidth: 190 }}>
                <MagnifyingGlass size={14} />
                <input value={dealerSearch} onChange={(e) => setDealerSearch(e.target.value)} placeholder="Filter dealer (e.g. CA4)…" />
              </div>
              <button
                type="button"
                className="secondary"
                onClick={() => { setRegionFilter("ALL"); setDealerSearch(""); }}
                disabled={regionFilter === "ALL" && !dealerSearch.trim()}
                style={{ height: 34, padding: "0 12px" }}
              >
                Clear
              </button>
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: regionFilter === "ALL" ? "repeat(2, minmax(0, 1fr))" : "1fr", gap: 14 }}>
            {visibleDealerRegions.map((reg) => {
              const box = dealerByReg[reg];
              const rows = (box?.rows || []).filter((r) => !qDealer || r.dealer.toLowerCase().includes(qDealer));
              if (!rows.length) return null;
              const maxTot = Math.max(1, ...rows.map((x) => x.total || 0));
              return (
                <div key={`dlr-${reg}`} style={{ border: "1px solid #e2e8f0", borderRadius: 12, overflow: "hidden", background: "#fff", minWidth: 0 }}>
                  <div style={{ padding: "8px 12px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span className="region-tag">{reg}</span>
                    <span style={{ fontSize: 12, fontWeight: 700, color: "#475569" }}>
                      {rows.length} dealers · Total: {box.grand_total.toLocaleString()}
                    </span>
                  </div>
                  <div style={{ overflowX: "auto" }}>
                    <table style={tblStyle}>
                      <thead>
                        <tr>
                          <th style={{ ...thBase, textAlign: "left" }}>Dealer</th>
                          {visibleMonths.map((m) => (
                            <th key={m} style={{ ...thBase, textAlign: "right" }}>{MONTH_LABELS[m - 1]}</th>
                          ))}
                          <th style={{ ...thBase, textAlign: "right" }}>Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((r) => (
                          <tr key={r.dealer}>
                            <td style={{ ...tdBase, textAlign: "left" }}><span className="dealer-tag">{r.dealer}</span></td>
                            {visibleMonths.map((m) => {
                              const v = r.months[m - 1] || 0;
                              return (
                                <td key={m} style={{ ...tdBase, textAlign: "right", color: v > 0 ? "#0f172a" : "#cbd5e1", fontWeight: v > 0 ? 600 : 400 }}>
                                  {v ? v.toLocaleString() : "—"}
                                </td>
                              );
                            })}
                            <td style={{ ...tdBase, textAlign: "right", fontWeight: 700, background: heatBg(r.total, maxTot, activeDealerMetricObj.tint) }}>
                              {r.total.toLocaleString()}
                            </td>
                          </tr>
                        ))}
                        <tr style={{ background: "#f8fafc", fontWeight: 800 }}>
                          <td style={{ ...tdBase, borderBottom: "none", fontWeight: 800 }}>Total</td>
                          {visibleMonths.map((m) => (
                            <td key={m} style={{ ...tdBase, borderBottom: "none", textAlign: "right", fontWeight: 800 }}>
                              {(box.totals[m - 1] || 0).toLocaleString()}
                            </td>
                          ))}
                          <td style={{ ...tdBase, borderBottom: "none", textAlign: "right", fontWeight: 800 }}>
                            {box.grand_total.toLocaleString()}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* SECTION 3: Written Reason Breakdown */}
      {(section === "reasons" || section === "all") && (
        <div className="panel sa-card-unified" style={{ marginTop: section === "all" ? 20 : 0, padding: 0, overflow: "hidden" }}>
          <div style={{ padding: "12px 16px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div>
              <h3 style={{ margin: 0, fontSize: 15, fontWeight: 800, color: "#0f172a" }}>Miss Report in 30 min (Delay Report 1H) — Written Reason Breakdown</h3>
              <p style={{ margin: "2px 0 0", fontSize: 12, color: "#64748b" }}>Auto-categorized from Telegram written reasons submitted by SOs.</p>
            </div>
            <span style={{ fontSize: 12, fontWeight: 700, color: "#dc2626", background: "#fef2f2", padding: "3px 10px", borderRadius: 999 }}>
              {reasonGrand.toLocaleString()} reasons
            </span>
          </div>
          <div style={{ overflowX: "auto" }}>
            <table style={tblStyle}>
              <thead>
                <tr>
                  <th style={{ ...thBase, textAlign: "left" }}>Issue / Reason Category</th>
                  {visibleMonths.map((m) => (
                    <th key={m} style={{ ...thBase, textAlign: "right" }}>{MONTH_LABELS[m - 1]}</th>
                  ))}
                  <th style={{ ...thBase, textAlign: "right" }}>Total</th>
                  <th style={{ ...thBase, textAlign: "right", width: 110 }}>Share</th>
                </tr>
              </thead>
              <tbody>
                {reasonRows.length ? (
                  <>
                    {reasonRows.map((r) => {
                      const share = reasonGrand > 0 ? Math.round((r.total / reasonGrand) * 100) : 0;
                      return (
                        <tr key={r.issue}>
                          <td style={{ ...tdBase, fontWeight: 700, color: "#0f172a" }}>{r.issue}</td>
                          {visibleMonths.map((m) => {
                            const v = r.months[m - 1] || 0;
                            return (
                              <td key={m} style={{ ...tdBase, textAlign: "right", fontWeight: v > 0 ? 600 : 400, color: v > 0 ? "#0f172a" : "#cbd5e1", background: heatBg(v, reasonMax, "rgba(16, 185, 129, 0.16)") }}>
                                {v ? v.toLocaleString() : "—"}
                              </td>
                            );
                          })}
                          <td style={{ ...tdBase, textAlign: "right", fontWeight: 800 }}>{r.total.toLocaleString()}</td>
                          <td style={{ ...tdBase, textAlign: "right" }}>
                            <span style={{ display: "inline-block", padding: "2px 7px", borderRadius: 999, background: "#f1f5f9", color: "#334155", fontWeight: 700, fontSize: 11 }}>
                              {share}%
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                    <tr style={{ background: "#f8fafc", fontWeight: 800 }}>
                      <td style={{ ...tdBase, borderBottom: "none", fontWeight: 800 }}>Total</td>
                      {visibleMonths.map((m) => (
                        <td key={m} style={{ ...tdBase, borderBottom: "none", textAlign: "right", fontWeight: 800 }}>
                          {(data?.reasons?.totals?.[m - 1] || 0).toLocaleString()}
                        </td>
                      ))}
                      <td style={{ ...tdBase, borderBottom: "none", textAlign: "right", fontWeight: 800 }}>{reasonGrand.toLocaleString()}</td>
                      <td style={{ ...tdBase, borderBottom: "none", textAlign: "right", fontWeight: 800 }}>100%</td>
                    </tr>
                  </>
                ) : (
                  <tr><td colSpan={visibleMonths.length + 3} style={{ ...tdBase, textAlign: "center", padding: 20, color: "#64748b" }}>No written reason records for {year}.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* SECTION 4: Region Summary (2-col clean grid, R1–R8) */}
      {(section === "summary" || section === "all") && (
        <div style={{ marginTop: section === "all" ? 20 : 0 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 14 }}>
            {summaryRegions.map((reg) => {
              const list = (data.region_summary[reg] || []).filter(item => item.key !== "finish_before_5pm" || data?.early_finish_cutoff === "17:00");
              const maxVal = Math.max(1, ...list.flatMap((x) => visibleMonths.map((m) => x.months[m - 1] || 0)));
              const regTotal = list.reduce((s, x) => s + (x.total || 0), 0);
              return (
                <div key={`sum-${reg}`} className="panel sa-card-unified" style={{ padding: 0, overflow: "hidden", minWidth: 0 }}>
                  <div style={{ padding: "9px 14px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span className="region-tag">{reg}</span>
                    <span style={{ fontSize: 12, fontWeight: 700, color: "#475569" }}>Total issues: {regTotal.toLocaleString()}</span>
                  </div>
                  <div style={{ overflowX: "auto" }}>
                    <table style={tblStyle}>
                      <thead>
                        <tr>
                          <th style={{ ...thBase, textAlign: "left" }}>Metric</th>
                          {visibleMonths.map((m) => (
                            <th key={m} style={{ ...thBase, textAlign: "right" }}>{MONTH_LABELS[m - 1]}</th>
                          ))}
                          <th style={{ ...thBase, textAlign: "right" }}>Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {list.map((row) => (
                          <tr key={row.key}>
                            <td style={{ ...tdBase, fontWeight: 600, color: "#0f172a" }}>{row.label}</td>
                            {visibleMonths.map((m) => {
                              const v = row.months[m - 1] || 0;
                              return (
                                <td key={m} style={{ ...tdBase, textAlign: "right", fontWeight: v > 0 ? 600 : 400, color: v > 0 ? "#0f172a" : "#cbd5e1", background: heatBg(v, maxVal, "rgba(16, 185, 129, 0.16)") }}>
                                  {v ? v.toLocaleString() : "—"}
                                </td>
                              );
                            })}
                            <td style={{ ...tdBase, textAlign: "right", fontWeight: 800, color: "#0f172a" }}>{row.total.toLocaleString()}</td>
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
      )}
    </div>
  );
}
