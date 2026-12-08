import React, { useEffect, useMemo, useState } from "react";
import { DownloadSimple, MagnifyingGlass } from "@phosphor-icons/react";
import { sessionFetch } from "./dashboardSession.js";
import SearchableSelect from "./SearchableSelect.jsx";
import { downloadStyledExcel, escHtml } from "./styledExcelExport.js";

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

const DEALER_GROUPS = {
  R1: ["CA1", "CA2", "CA3", "CA4", "CA5", "CA6", "CA7", "CA8", "CA9", "PTM6"],
  R2: ["BTI6", "CPH2", "KDL1", "KHT3", "KRV5", "KSV5", "KTB1", "PKB4", "PMR5", "SVA7", "SVR4", "TAK2"],
  R3: ["CUK7", "KKG3", "KPS7", "KPT2", "KSM1", "KSP3", "KTR4", "PNP6", "SRA5", "TPG2"],
  R4: ["BTB1", "BVL6", "KCG4", "KTL6", "MRS5", "PLN4", "PPT3", "PUS5", "VVG1"],
  R5: ["BMC2", "CHK6", "KRG7", "KTH2", "KTM8", "PPR8", "PUK7", "SRP1"],
  R6: ["BTY8", "KCM1", "MMT3", "STT4", "TKM2"],
  R7: ["BKE7", "KRT1", "KSA5", "MDK2", "RTK4", "SNL6", "STR3"],
  R8: ["AVG4", "CKS1", "PVH3", "SMR5"],
};
const REGIONS = Object.keys(DEALER_GROUPS);

export default function PerformanceMonthlyPage({ onSwitchSubPage }) {
  const defaultMonth = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Phnom_Penh",
    year: "numeric",
    month: "2-digit",
  }).format(new Date());

  const [month, setMonth] = useState(defaultMonth);
  const [region, setRegion] = useState("All Regions");
  const [dealer, setDealer] = useState("All Dealers");
  const [position, setPosition] = useState("All");
  const [search, setSearch] = useState("");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const q = new URLSearchParams({ month });
    if (region !== "All Regions") q.set("region", region);
    if (dealer !== "All Dealers") q.set("dealer", dealer);
    setLoading(true);
    setError("");
    adminApi(`/api/v1/admin/performance/monthly?${q}`)
      .then((res) => { if (active) setData(res); })
      .catch((e) => { if (active) { setData(null); setError(e.message || "Failed to load"); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [month, region, dealer]);

  const dealerOptions = useMemo(() => {
    const base = region !== "All Regions" ? (DEALER_GROUPS[region] || []) : Object.values(DEALER_GROUPS).flat();
    const extra = (data?.rows || []).map((r) => r.dealer).filter(Boolean);
    return ["All Dealers", ...[...new Set([...base, ...extra])].sort()];
  }, [region, data]);

  const hasActiveFilter = region !== "All Regions" || dealer !== "All Dealers" || position !== "All" || search.trim() !== "";
  const clearFilters = () => {
    setRegion("All Regions");
    setDealer("All Dealers");
    setPosition("All");
    setSearch("");
  };

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.rows || []).filter((r) => {
      if (position !== "All" && r.position !== position) return false;
      if (q) {
        const hay = `${r.region} ${r.dealer} ${r.employee_id} ${r.name} ${r.position}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data, position, search]);

  const totals = useMemo(() => filteredRows.reduce((acc, r) => ({
    less_20_visit: acc.less_20_visit + (r.less_20_visit || 0),
    over_20_visit: acc.over_20_visit + (r.over_20_visit || 0),
    total_visit: acc.total_visit + (r.total_visit || 0),
    late_visit_830: acc.late_visit_830 + (r.late_visit_830 || 0),
    early_visit_430: acc.early_visit_430 + (r.early_visit_430 || 0),
  }), { less_20_visit: 0, over_20_visit: 0, total_visit: 0, late_visit_830: 0, early_visit_430: 0 }), [filteredRows]);

  const days = data?.days || [];
  const monthLabel = data?.month_label || month;

  function exportExcel() {
    if (!filteredRows.length || !days.length) return;
    const row1 = `<tr>
      <th colspan="5" style="background:#ea580c;color:#ffffff;font-weight:bold;font-size:12pt;text-align:center;">${escHtml(monthLabel)}</th>
      <th colspan="5" style="background:#64748b;color:#ffffff;font-weight:bold;text-align:center;">Monthly Summary</th>
      ${days.map((d) => `<th colspan="3" style="background:${d.is_sun ? "#fee2e2" : "#f8fafc"};color:${d.is_sun ? "#b91c1c" : "#334155"};font-weight:bold;text-align:center;">${escHtml(d.dow)}</th>`).join("")}
    </tr>`;
    const row2 = `<tr>
      <th style="background:#e2e8d8;font-weight:bold;text-align:center;">Region</th>
      <th style="background:#e2e8d8;font-weight:bold;text-align:center;">Dealer</th>
      <th style="background:#e2e8d8;font-weight:bold;text-align:center;">ID</th>
      <th style="background:#e2e8d8;font-weight:bold;text-align:left;">Name</th>
      <th style="background:#e2e8d8;font-weight:bold;text-align:center;">Position</th>
      <th style="background:#e2e8d8;font-weight:bold;text-align:center;">Less 20 Visit</th>
      <th style="background:#e2e8d8;font-weight:bold;text-align:center;">Over 20 Visit</th>
      <th style="background:#e2e8d8;font-weight:bold;text-align:center;">Total Visit</th>
      <th style="background:#e2e8d8;color:#b91c1c;font-weight:bold;text-align:center;">Late Visit (8:30am)</th>
      <th style="background:#e2e8d8;color:#b91c1c;font-weight:bold;text-align:center;">Early Visit (4:30pm)</th>
      ${days.map((d) => `<th colspan="3" style="background:${d.is_sun ? "#fecaca" : "#cbd5e1"};color:${d.is_sun ? "#991b1b" : "#0f172a"};font-weight:bold;text-align:center;">${d.day}</th>`).join("")}
    </tr>`;
    const row3 = `<tr>
      <th colspan="5" style="background:#f1f5f9;color:#475569;font-weight:bold;text-align:right;">Total (${filteredRows.length} SO)</th>
      <th class="num" style="background:#fef2f2;color:#b91c1c;font-weight:bold;text-align:center;">${totals.less_20_visit}</th>
      <th class="num" style="background:#f0fdf4;color:#15803d;font-weight:bold;text-align:center;">${totals.over_20_visit}</th>
      <th class="num" style="background:#f8fafc;color:#0f172a;font-weight:bold;text-align:center;">${totals.total_visit}</th>
      <th class="num" style="background:#fffbeb;color:#b45309;font-weight:bold;text-align:center;">${totals.late_visit_830}</th>
      <th class="num" style="background:#fef2f2;color:#b91c1c;font-weight:bold;text-align:center;">${totals.early_visit_430}</th>
      ${days.map(() => `<th style="background:#fef3c7;color:#92400e;font-weight:bold;text-align:center;">Visit</th><th style="background:#f0fdf4;color:#166534;font-weight:bold;text-align:center;">Start</th><th style="background:#e0f2fe;color:#075985;font-weight:bold;text-align:center;">Finish</th>`).join("")}
    </tr>`;
    const body = filteredRows.map((r, idx) => {
      const bg = idx % 2 === 0 ? "#ffffff" : "#f8fafc";
      const dayCells = days.map((d) => {
        const c = r.days?.[d.day] || r.days?.[String(d.day)];
        const v = c?.v || 0;
        const s = c?.s || "";
        const f = c?.f || "";
        const isAl = Boolean(c?.al && v === 0);
        const isLate = v > 0 && s > "08:30";
        const isEarly = v > 0 && f < "16:30";
        const vBg = isAl ? "#eff6ff" : v >= 20 ? "#dcfce7" : v > 0 ? "#fee2e2" : d.is_sun ? "#fafafa" : bg;
        const vColor = isAl ? "#1d4ed8" : v >= 20 ? "#166534" : v > 0 ? "#b91c1c" : "#94a3b8";
        return `<td style="background:${vBg};color:${vColor};font-weight:${v > 0 || isAl ? "bold" : "normal"};text-align:center;">${isAl ? "AL" : v > 0 ? v : ""}</td>`
          + `<td class="txt" style="background:${d.is_sun && !v ? "#fafafa" : bg};color:${isLate ? "#dc2626" : "#334155"};font-weight:${isLate ? "bold" : "normal"};text-align:center;">${escHtml(s)}</td>`
          + `<td class="txt" style="background:${d.is_sun && !v ? "#fafafa" : bg};color:${isEarly ? "#dc2626" : "#334155"};font-weight:${isEarly ? "bold" : "normal"};text-align:center;">${escHtml(f)}</td>`;
      }).join("");
      return `<tr>
        <td style="background:${bg};font-weight:bold;text-align:center;">${escHtml(r.region)}</td>
        <td style="background:${bg};font-weight:bold;text-align:center;">${escHtml(r.dealer)}</td>
        <td class="txt" style="background:${bg};text-align:center;">${escHtml(r.employee_id || "—")}</td>
        <td style="background:${bg};font-weight:bold;">${escHtml(r.name)}</td>
        <td style="background:${bg};text-align:center;">${escHtml(r.position)}</td>
        <td class="num" style="background:${bg};color:${r.less_20_visit > 0 ? "#b91c1c" : "#94a3b8"};font-weight:bold;text-align:center;">${r.less_20_visit}</td>
        <td class="num" style="background:${bg};color:${r.over_20_visit > 0 ? "#15803d" : "#94a3b8"};font-weight:bold;text-align:center;">${r.over_20_visit}</td>
        <td class="num" style="background:${bg};color:#0f172a;font-weight:bold;text-align:center;">${r.total_visit}</td>
        <td class="num" style="background:${bg};color:${r.late_visit_830 > 0 ? "#b45309" : "#94a3b8"};font-weight:bold;text-align:center;">${r.late_visit_830}</td>
        <td class="num" style="background:${bg};color:${r.early_visit_430 > 0 ? "#b91c1c" : "#94a3b8"};font-weight:bold;text-align:center;">${r.early_visit_430}</td>
        ${dayCells}
      </tr>`;
    }).join("");
    downloadStyledExcel({
      filename: `SO_Monthly_Visit_Matrix_${month}.xls`,
      sheetName: `Matrix ${monthLabel}`,
      tableHtml: `<table><thead>${row1}${row2}${row3}</thead><tbody>${body}</tbody></table>`,
    });
  }

  // Sticky left column offsets (px)
  const colW = { reg: 54, dlr: 64, id: 88, name: 150, pos: 56 };
  const left = {
    reg: 0,
    dlr: colW.reg,
    id: colW.reg + colW.dlr,
    name: colW.reg + colW.dlr + colW.id,
    pos: colW.reg + colW.dlr + colW.id + colW.name,
  };
  const stickyCell = (l, w, bg, extra = {}) => ({
    position: "sticky",
    left: l,
    minWidth: w,
    maxWidth: w,
    width: w,
    background: bg,
    zIndex: 2,
    borderRight: "1px solid #cbd5e1",
    ...extra,
  });

  return (
    <div className="sa-perf-page">
      <div className="plan-view-tabs" role="tablist" aria-label="Performance sub pages" style={{ marginBottom: 14 }}>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance")}>Operations overview</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Commune")}>Count Visit by Commune</button>
        <button type="button" role="tab" aria-selected={true} className="selected" onClick={() => onSwitchSubPage?.("Performance Monthly")}>Monthly Visit Matrix</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Comparison")}>Comparison Issue Monthly</button>
      </div>

      <div className="sa-perf-header">
        <div>
          <div className="sa-perf-eyebrow">— PERFORMANCE · MONTHLY VISIT MATRIX</div>
          <h2 className="sa-perf-title">Monthly Visit Matrix ({monthLabel})</h2>
          <p className="sa-perf-sub">Daily SO Visit, Start, and Finish tracker with Less/Over 20 Visit, Late (8:30 AM), and Early (4:30 PM) summary.</p>
        </div>
        <div className="sa-perf-controls">
          <label className="sa-date-pill">
            <span>Month</span>
            <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
          </label>
          <button type="button" className="sa-btn-emerald" onClick={exportExcel} disabled={loading || !filteredRows.length}>
            <DownloadSimple size={16} weight="bold" />
            <span>Export Excel</span>
          </button>
        </div>
      </div>

      {error && <p className="api-error" role="alert">{error}</p>}

      <div className="panel sa-card-unified" style={{ marginBottom: 14, padding: "12px 16px", overflow: "visible", position: "relative", zIndex: 20 }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
          <div style={{ minWidth: 150, position: "relative", zIndex: 30 }}>
            <SearchableSelect
              value={region}
              onChange={(v) => { setRegion(v); setDealer("All Dealers"); }}
              options={["All Regions", ...REGIONS]}
              placeholder="All Regions"
            />
          </div>
          <div style={{ minWidth: 155, position: "relative", zIndex: 29 }}>
            <SearchableSelect
              value={dealer}
              onChange={setDealer}
              options={dealerOptions}
              placeholder="All Dealers"
            />
          </div>
          <div className="tabs" style={{ margin: 0 }}>
            {["All", "SO", "SS"].map((p) => (
              <button key={p} type="button" className={position === p ? "active" : ""} onClick={() => setPosition(p)}>{p}</button>
            ))}
          </div>
          <div className="sa-inline-search" style={{ minWidth: 220, marginLeft: "auto" }}>
            <MagnifyingGlass size={15} />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search ID, name, dealer…" />
          </div>
          <button type="button" className="secondary" onClick={clearFilters} disabled={!hasActiveFilter} style={{ height: 36, padding: "0 12px" }}>
            Clear
          </button>
        </div>
      </div>

      <div className="panel sa-card-unified" style={{ overflow: "hidden" }}>
        <div style={{ overflowX: "auto", maxHeight: "72vh", overflowY: "auto" }}>
          <table
            style={{
              borderCollapse: "separate",
              borderSpacing: 0,
              width: "max-content",
              fontSize: 11.5,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            <thead style={{ position: "sticky", top: 0, zIndex: 10 }}>
              {/* Header Row 1: Month label | Summary | Weekdays */}
              <tr>
                <th
                  colSpan={5}
                  style={{
                    position: "sticky",
                    left: 0,
                    zIndex: 12,
                    background: "#ea580c",
                    color: "#fff",
                    fontWeight: 800,
                    fontSize: 13,
                    textAlign: "center",
                    padding: "7px 8px",
                    borderRight: "2px solid #94a3b8",
                    borderBottom: "1px solid #cbd5e1",
                  }}
                >
                  {monthLabel}
                </th>
                <th
                  colSpan={5}
                  style={{
                    background: "#94a3b8",
                    color: "#fff",
                    fontWeight: 700,
                    textAlign: "center",
                    padding: "7px 8px",
                    borderRight: "2px solid #64748b",
                    borderBottom: "1px solid #cbd5e1",
                  }}
                >
                  Monthly Summary
                </th>
                {days.map((d) => (
                  <th
                    key={`dow-${d.day}`}
                    colSpan={3}
                    style={{
                      background: d.is_sun ? "#fee2e2" : "#f8fafc",
                      color: d.is_sun ? "#b91c1c" : "#334155",
                      fontWeight: 700,
                      textAlign: "center",
                      padding: "6px 4px",
                      borderRight: "2px solid #cbd5e1",
                      borderBottom: "1px solid #cbd5e1",
                    }}
                  >
                    {d.dow}
                  </th>
                ))}
              </tr>

              {/* Header Row 2: Column Titles | Day Numbers 1..31 */}
              <tr>
                <th style={{ ...stickyCell(left.reg, colW.reg, "#e2e8d8"), zIndex: 12, padding: "6px 4px", textAlign: "center", fontWeight: 700, borderBottom: "1px solid #cbd5e1" }}>Region</th>
                <th style={{ ...stickyCell(left.dlr, colW.dlr, "#e2e8d8"), zIndex: 12, padding: "6px 4px", textAlign: "center", fontWeight: 700, borderBottom: "1px solid #cbd5e1" }}>Dealer</th>
                <th style={{ ...stickyCell(left.id, colW.id, "#e2e8d8"), zIndex: 12, padding: "6px 4px", textAlign: "center", fontWeight: 700, borderBottom: "1px solid #cbd5e1" }}>ID</th>
                <th style={{ ...stickyCell(left.name, colW.name, "#e2e8d8"), zIndex: 12, padding: "6px 6px", textAlign: "left", fontWeight: 700, borderBottom: "1px solid #cbd5e1" }}>Name</th>
                <th style={{ ...stickyCell(left.pos, colW.pos, "#e2e8d8"), zIndex: 12, padding: "6px 4px", textAlign: "center", fontWeight: 700, borderRight: "2px solid #94a3b8", borderBottom: "1px solid #cbd5e1" }}>Position</th>
                <th style={{ background: "#e2e8d8", padding: "6px 6px", textAlign: "center", fontWeight: 700, minWidth: 74, borderRight: "1px solid #cbd5e1", borderBottom: "1px solid #cbd5e1" }}>Less 20 Visit</th>
                <th style={{ background: "#e2e8d8", padding: "6px 6px", textAlign: "center", fontWeight: 700, minWidth: 74, borderRight: "1px solid #cbd5e1", borderBottom: "1px solid #cbd5e1" }}>Over 20 Visit</th>
                <th style={{ background: "#e2e8d8", padding: "6px 6px", textAlign: "center", fontWeight: 700, minWidth: 74, borderRight: "1px solid #cbd5e1", borderBottom: "1px solid #cbd5e1" }}>Total Visit</th>
                <th style={{ background: "#e2e8d8", padding: "6px 6px", textAlign: "center", fontWeight: 700, minWidth: 82, color: "#b91c1c", borderRight: "1px solid #cbd5e1", borderBottom: "1px solid #cbd5e1" }}>Late Visit (8:30am)</th>
                <th style={{ background: "#e2e8d8", padding: "6px 6px", textAlign: "center", fontWeight: 700, minWidth: 82, color: "#b91c1c", borderRight: "2px solid #64748b", borderBottom: "1px solid #cbd5e1" }}>Early Visit (4:30pm)</th>
                {days.map((d) => (
                  <th
                    key={`num-${d.day}`}
                    colSpan={3}
                    style={{
                      background: d.is_sun ? "#fecaca" : "#cbd5e1",
                      color: d.is_sun ? "#991b1b" : "#0f172a",
                      fontWeight: 800,
                      textAlign: "center",
                      padding: "6px 4px",
                      borderRight: "2px solid #94a3b8",
                      borderBottom: "1px solid #94a3b8",
                    }}
                  >
                    {d.day}
                  </th>
                ))}
              </tr>

              {/* Header Row 3: Grand Totals | Visit / Start / Finish */}
              <tr>
                <th colSpan={5} style={{ position: "sticky", left: 0, zIndex: 12, background: "#f1f5f9", padding: "5px 8px", textAlign: "right", fontWeight: 700, color: "#475569", borderRight: "2px solid #94a3b8", borderBottom: "2px solid #94a3b8" }}>
                  Total ({filteredRows.length} SO)
                </th>
                <th style={{ background: "#fef2f2", color: "#b91c1c", fontWeight: 800, textAlign: "center", padding: "5px 4px", borderRight: "1px solid #cbd5e1", borderBottom: "2px solid #94a3b8" }}>{totals.less_20_visit.toLocaleString()}</th>
                <th style={{ background: "#f0fdf4", color: "#15803d", fontWeight: 800, textAlign: "center", padding: "5px 4px", borderRight: "1px solid #cbd5e1", borderBottom: "2px solid #94a3b8" }}>{totals.over_20_visit.toLocaleString()}</th>
                <th style={{ background: "#f8fafc", color: "#0f172a", fontWeight: 800, textAlign: "center", padding: "5px 4px", borderRight: "1px solid #cbd5e1", borderBottom: "2px solid #94a3b8" }}>{totals.total_visit.toLocaleString()}</th>
                <th style={{ background: "#fffbeb", color: "#b45309", fontWeight: 800, textAlign: "center", padding: "5px 4px", borderRight: "1px solid #cbd5e1", borderBottom: "2px solid #94a3b8" }}>{totals.late_visit_830.toLocaleString()}</th>
                <th style={{ background: "#fef2f2", color: "#b91c1c", fontWeight: 800, textAlign: "center", padding: "5px 4px", borderRight: "2px solid #64748b", borderBottom: "2px solid #94a3b8" }}>{totals.early_visit_430.toLocaleString()}</th>
                {days.map((d) => (
                  <React.Fragment key={`sub-${d.day}`}>
                    <th style={{ background: "#fef3c7", color: "#92400e", fontWeight: 700, textAlign: "center", padding: "5px 4px", minWidth: 38, borderRight: "1px solid #e2e8f0", borderBottom: "2px solid #94a3b8" }}>Visit</th>
                    <th style={{ background: "#f0fdf4", color: "#166534", fontWeight: 700, textAlign: "center", padding: "5px 4px", minWidth: 44, borderRight: "1px solid #e2e8f0", borderBottom: "2px solid #94a3b8" }}>Start</th>
                    <th style={{ background: "#e0f2fe", color: "#075985", fontWeight: 700, textAlign: "center", padding: "5px 4px", minWidth: 44, borderRight: "2px solid #94a3b8", borderBottom: "2px solid #94a3b8" }}>Finish</th>
                  </React.Fragment>
                ))}
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={10 + days.length * 3} className="empty" style={{ padding: 24 }}>Loading monthly visit matrix…</td></tr>
              ) : filteredRows.length ? (
                filteredRows.map((r, idx) => {
                  const rowBg = idx % 2 === 0 ? "#ffffff" : "#f8fafc";
                  return (
                    <tr key={`${r.region}-${r.dealer}-${r.employee_id}-${idx}`} style={{ background: rowBg }}>
                      <td style={{ ...stickyCell(left.reg, colW.reg, rowBg), textAlign: "center", padding: "5px 4px", fontWeight: 700, borderBottom: "1px solid #e2e8f0" }}>{r.region}</td>
                      <td style={{ ...stickyCell(left.dlr, colW.dlr, rowBg), textAlign: "center", padding: "5px 4px", fontWeight: 600, borderBottom: "1px solid #e2e8f0" }}>{r.dealer}</td>
                      <td style={{ ...stickyCell(left.id, colW.id, rowBg), textAlign: "center", padding: "5px 4px", fontFamily: "monospace", borderBottom: "1px solid #e2e8f0" }}>{r.employee_id || "—"}</td>
                      <td style={{ ...stickyCell(left.name, colW.name, rowBg), padding: "5px 6px", fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", borderBottom: "1px solid #e2e8f0" }} title={r.name}>{r.name}</td>
                      <td style={{ ...stickyCell(left.pos, colW.pos, rowBg), textAlign: "center", padding: "5px 4px", borderRight: "2px solid #94a3b8", borderBottom: "1px solid #e2e8f0" }}>{r.position}</td>

                      <td style={{ textAlign: "center", padding: "5px 4px", fontWeight: 700, color: r.less_20_visit > 0 ? "#b91c1c" : "#94a3b8", borderRight: "1px solid #e2e8f0", borderBottom: "1px solid #e2e8f0" }}>{r.less_20_visit}</td>
                      <td style={{ textAlign: "center", padding: "5px 4px", fontWeight: 700, color: r.over_20_visit > 0 ? "#15803d" : "#94a3b8", borderRight: "1px solid #e2e8f0", borderBottom: "1px solid #e2e8f0" }}>{r.over_20_visit}</td>
                      <td style={{ textAlign: "center", padding: "5px 4px", fontWeight: 800, color: "#0f172a", borderRight: "1px solid #e2e8f0", borderBottom: "1px solid #e2e8f0" }}>{r.total_visit}</td>
                      <td style={{ textAlign: "center", padding: "5px 4px", fontWeight: 700, color: r.late_visit_830 > 0 ? "#b45309" : "#94a3b8", borderRight: "1px solid #e2e8f0", borderBottom: "1px solid #e2e8f0" }}>{r.late_visit_830}</td>
                      <td style={{ textAlign: "center", padding: "5px 4px", fontWeight: 700, color: r.early_visit_430 > 0 ? "#b91c1c" : "#94a3b8", borderRight: "2px solid #64748b", borderBottom: "1px solid #e2e8f0" }}>{r.early_visit_430}</td>

                      {days.map((d) => {
                        const c = r.days?.[d.day] || r.days?.[String(d.day)];
                        const v = c?.v || 0;
                        const s = c?.s || "";
                        const f = c?.f || "";
                        const isAl = Boolean(c?.al && v === 0);
                        const isLate = v > 0 && s > "08:30";
                        const isEarly = v > 0 && f < "16:30";
                        const vBg = isAl ? "#eff6ff" : v >= 20 ? "#dcfce7" : v > 0 ? "#fee2e2" : d.is_sun ? "#fafafa" : "transparent";
                        const vColor = isAl ? "#1d4ed8" : v >= 20 ? "#166534" : v > 0 ? "#b91c1c" : "#cbd5e1";
                        return (
                          <React.Fragment key={`cell-${idx}-${d.day}`}>
                            <td style={{ textAlign: "center", padding: "4px 3px", fontWeight: v > 0 || isAl ? 700 : 400, background: vBg, color: vColor, borderRight: "1px solid #f1f5f9", borderBottom: "1px solid #e2e8f0" }}>
                              {isAl ? "AL" : v > 0 ? v : ""}
                            </td>
                            <td style={{ textAlign: "center", padding: "4px 3px", color: isLate ? "#dc2626" : "#334155", fontWeight: isLate ? 700 : 400, background: d.is_sun && !v ? "#fafafa" : "transparent", borderRight: "1px solid #f1f5f9", borderBottom: "1px solid #e2e8f0" }}>
                              {s}
                            </td>
                            <td style={{ textAlign: "center", padding: "4px 3px", color: isEarly ? "#dc2626" : "#334155", fontWeight: isEarly ? 700 : 400, background: d.is_sun && !v ? "#fafafa" : "transparent", borderRight: "2px solid #cbd5e1", borderBottom: "1px solid #e2e8f0" }}>
                              {f}
                            </td>
                          </React.Fragment>
                        );
                      })}
                    </tr>
                  );
                })
              ) : (
                <tr><td colSpan={10 + days.length * 3} className="empty" style={{ padding: 24 }}>No SO records for {monthLabel}.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
