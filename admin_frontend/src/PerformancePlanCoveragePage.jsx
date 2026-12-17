import React, { useEffect, useMemo, useState } from "react";
import { DownloadSimple, MagnifyingGlass } from "@phosphor-icons/react";
import { sessionFetch } from "./dashboardSession.js";
import SearchableSelect from "./SearchableSelect.jsx";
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

function barBg(val, maxVal, color) {
  if (!val || !maxVal) return "transparent";
  const pct = Math.min(100, Math.round((val / maxVal) * 100));
  return `linear-gradient(90deg, ${color} ${pct}%, transparent ${pct}%)`;
}

export default function PerformancePlanCoveragePage({ onSwitchSubPage }) {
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
    adminApi(`/api/v1/admin/performance/plan-coverage?${q}`)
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

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.rows || []).filter((r) => {
      if (position !== "All" && r.position !== position) return false;
      if (!q) return true;
      return `${r.region} ${r.dealer} ${r.employee_id} ${r.name} ${r.position} ${r.remark}`.toLowerCase().includes(q);
    });
  }, [data, position, search]);

  const hasActiveFilter = region !== "All Regions" || dealer !== "All Dealers" || position !== "All" || search.trim() !== "";
  const clearFilters = () => {
    setRegion("All Regions");
    setDealer("All Dealers");
    setPosition("All");
    setSearch("");
  };

  const days = data?.days || [];
  const monthLabel = data?.month_label || month;
  const maxPlan = useMemo(() => Math.max(1, ...filteredRows.map((r) => r.plan_commune_cover || 0)), [filteredRows]);
  const maxActual = useMemo(() => Math.max(1, ...filteredRows.map((r) => r.actual_commune_cover || 0)), [filteredRows]);

  function exportExcel() {
    if (!filteredRows.length || !days.length) return;
    const totalCols = 10 + days.length;
    const merges = [
      [1, 1, 1, 10],
      [1, 11, 1, totalCols],
    ];
    const row1 = [
      { v: monthLabel, bg: "#00B0F0", color: "#FFFFFF", bold: true, size: 13, align: "center" },
      ...Array(9).fill({ v: "", bg: "#00B0F0" }),
      { v: "Date and Visit", bg: "#FFFF00", color: "#0F172A", bold: true, size: 13, align: "center" },
      ...Array(days.length - 1).fill({ v: "", bg: "#FFFF00" }),
    ];
    const row2 = [
      { v: "Dealer", bg: "#D9D9D9", bold: true, align: "center" },
      { v: "ID", bg: "#D9D9D9", bold: true, align: "center" },
      { v: "Name", bg: "#D9D9D9", bold: true, align: "left" },
      { v: "Position", bg: "#D9D9D9", bold: true, align: "center" },
      { v: "Commune Cover", bg: "#D9D9D9", bold: true, align: "center" },
      { v: "Commune Cover", bg: "#D9D9D9", bold: true, align: "center" },
      { v: "Percentage", bg: "#D9D9D9", bold: true, align: "center" },
      { v: "Total Missed Plan", bg: "#D9D9D9", bold: true, align: "center" },
      { v: "Total Wrong Plan", bg: "#D9D9D9", bold: true, align: "center" },
      { v: "Remark", bg: "#D9D9D9", bold: true, align: "left" },
      ...days.map((d) => ({
        v: d.day,
        bg: d.is_sun ? "#FF0000" : "#D9D9D9",
        color: d.is_sun ? "#FFFFFF" : "#0F172A",
        bold: true,
        align: "center",
      })),
    ];
    const body = filteredRows.map((r, idx) => {
      const bg = idx % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
      return [
        { v: r.dealer, bg, bold: true, align: "center" },
        { v: String(r.employee_id || "—"), bg, align: "center" },
        { v: r.name, bg, bold: true },
        { v: r.position || "SO", bg, align: "center" },
        { v: r.plan_commune_cover || 0, bg: "#DBEAFE", color: "#1E40AF", bold: true, align: "center", numFmt: "int" },
        { v: r.actual_commune_cover || 0, bg: "#FEF3C7", color: "#92400E", bold: true, align: "center", numFmt: "int" },
        { v: `${r.percentage || 0}%`, bg: (r.percentage || 0) >= 100 ? "#DCFCE7" : bg, color: (r.percentage || 0) >= 100 ? "#166534" : "#0F172A", bold: true, align: "center" },
        { v: r.missed_plan > 0 ? r.missed_plan : "-", bg, color: r.missed_plan > 0 ? "#B91C1C" : "#94A3B8", bold: r.missed_plan > 0, align: "center" },
        { v: r.wrong_plan > 0 ? r.wrong_plan : "-", bg: r.wrong_plan > 0 ? "#FECACA" : bg, color: r.wrong_plan > 0 ? "#991B1B" : "#94A3B8", bold: r.wrong_plan > 0, align: "center" },
        { v: r.remark || "", bg, color: "#475569" },
        ...days.map((d) => {
          const v = r.days?.[d.day] || r.days?.[String(d.day)] || 0;
          return {
            v: v > 0 ? v : "-",
            bg: d.is_sun && !v ? "#FEF2F2" : bg,
            color: v > 0 ? "#0F172A" : "#94A3B8",
            bold: v >= 20,
            align: "center",
          };
        }),
      ];
    });
    downloadXlsx(`SO_Plan_Coverage_Visit_${month}.xlsx`, [
      {
        name: `Plan Coverage ${monthLabel}`,
        rows: [row1, row2, ...body],
        merges,
        colWidths: [9, 13, 22, 9, 14, 14, 11, 15, 15, 22, ...days.map(() => 5.5)],
        freeze: { rows: 2, cols: 4 },
      },
    ]);
  }

  const colW = { dlr: 64, id: 90, name: 160, pos: 60 };
  const left = { dlr: 0, id: colW.dlr, name: colW.dlr + colW.id, pos: colW.dlr + colW.id + colW.name };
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
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Monthly")}>Monthly Visit Matrix</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Comparison")}>Comparison Issue Monthly</button>
        <button type="button" role="tab" aria-selected={true} className="selected" onClick={() => onSwitchSubPage?.("Performance Plan Coverage")}>Plan Coverage &amp; Visit</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Progress Commune")}>Progress Commune</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Commune Checkin")}>Commune First Check</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance 1652 Communes")}>1652 Communes</button>
      </div>

      <div className="sa-perf-header">
        <div>
          <div className="sa-perf-eyebrow">— PERFORMANCE · PLAN COVERAGE &amp; VISIT</div>
          <h2 className="sa-perf-title">Plan Coverage &amp; Daily Visit ({monthLabel})</h2>
          <p className="sa-perf-sub">Commune Cover (Plan vs Actual), Percentage, Missed Plan, Wrong Plan, and daily visits across {monthLabel}.</p>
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
              fontSize: 12,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            <thead style={{ position: "sticky", top: 0, zIndex: 10 }}>
              <tr>
                <th
                  colSpan={10}
                  style={{
                    background: "#00b0f0",
                    color: "#ffffff",
                    fontWeight: 800,
                    fontSize: 14,
                    textAlign: "center",
                    padding: "7px 8px",
                    borderRight: "2px solid #64748b",
                    borderBottom: "1px solid #94a3b8",
                  }}
                >
                  {monthLabel}
                </th>
                <th
                  colSpan={days.length || 31}
                  style={{
                    background: "#ffff00",
                    color: "#0f172a",
                    fontWeight: 800,
                    fontSize: 14,
                    textAlign: "center",
                    padding: "7px 8px",
                    borderBottom: "1px solid #94a3b8",
                  }}
                >
                  Date and Visit
                </th>
              </tr>
              <tr>
                <th style={{ ...stickyCell(left.dlr, colW.dlr, "#d9d9d9"), zIndex: 12, padding: "7px 4px", textAlign: "center", fontWeight: 700, borderBottom: "2px solid #94a3b8" }}>Dealer</th>
                <th style={{ ...stickyCell(left.id, colW.id, "#d9d9d9"), zIndex: 12, padding: "7px 4px", textAlign: "center", fontWeight: 700, borderBottom: "2px solid #94a3b8" }}>ID</th>
                <th style={{ ...stickyCell(left.name, colW.name, "#d9d9d9"), zIndex: 12, padding: "7px 6px", textAlign: "left", fontWeight: 700, borderBottom: "2px solid #94a3b8" }}>Name</th>
                <th style={{ ...stickyCell(left.pos, colW.pos, "#d9d9d9"), zIndex: 12, padding: "7px 4px", textAlign: "center", fontWeight: 700, borderRight: "2px solid #94a3b8", borderBottom: "2px solid #94a3b8" }}>Position</th>
                <th style={{ background: "#d9d9d9", padding: "7px 6px", textAlign: "center", fontWeight: 700, minWidth: 86, borderRight: "1px solid #cbd5e1", borderBottom: "2px solid #94a3b8" }}>Commune Cover</th>
                <th style={{ background: "#d9d9d9", padding: "7px 6px", textAlign: "center", fontWeight: 700, minWidth: 86, borderRight: "1px solid #cbd5e1", borderBottom: "2px solid #94a3b8" }}>Commune Cover</th>
                <th style={{ background: "#d9d9d9", padding: "7px 6px", textAlign: "center", fontWeight: 700, minWidth: 74, borderRight: "1px solid #cbd5e1", borderBottom: "2px solid #94a3b8" }}>Percentage</th>
                <th style={{ background: "#d9d9d9", padding: "7px 6px", textAlign: "center", fontWeight: 700, minWidth: 86, borderRight: "1px solid #cbd5e1", borderBottom: "2px solid #94a3b8" }}>Total Missed Plan</th>
                <th style={{ background: "#d9d9d9", padding: "7px 6px", textAlign: "center", fontWeight: 700, minWidth: 86, borderRight: "1px solid #cbd5e1", borderBottom: "2px solid #94a3b8" }}>Total Wrong Plan</th>
                <th style={{ background: "#d9d9d9", padding: "7px 6px", textAlign: "left", fontWeight: 700, minWidth: 110, borderRight: "2px solid #64748b", borderBottom: "2px solid #94a3b8" }}>Remark</th>
                {days.map((d) => (
                  <th
                    key={`d-${d.day}`}
                    style={{
                      background: d.is_sun ? "#ff0000" : "#d9d9d9",
                      color: d.is_sun ? "#ffffff" : "#0f172a",
                      fontWeight: 800,
                      textAlign: "center",
                      padding: "7px 4px",
                      minWidth: 34,
                      borderRight: "1px solid #cbd5e1",
                      borderBottom: "2px solid #94a3b8",
                    }}
                  >
                    {d.day}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={9 + days.length} className="empty" style={{ padding: 24 }}>Loading plan coverage &amp; visits…</td></tr>
              ) : filteredRows.length ? (
                filteredRows.map((r, idx) => {
                  const rowBg = idx % 2 === 0 ? "#ffffff" : "#f8fafc";
                  return (
                    <tr key={`${r.dealer}-${r.employee_id}-${idx}`} style={{ background: rowBg }}>
                      <td style={{ ...stickyCell(left.dlr, colW.dlr, rowBg), textAlign: "center", padding: "5px 4px", fontWeight: 700, borderBottom: "1px solid #e2e8f0" }}>{r.dealer}</td>
                      <td style={{ ...stickyCell(left.id, colW.id, rowBg), textAlign: "center", padding: "5px 4px", fontFamily: "monospace", borderBottom: "1px solid #e2e8f0" }}>{r.employee_id || "—"}</td>
                      <td style={{ ...stickyCell(left.name, colW.name, rowBg), padding: "5px 6px", fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", borderBottom: "1px solid #e2e8f0" }} title={r.name}>{r.name}</td>
                      <td style={{ ...stickyCell(left.pos, colW.pos, rowBg), textAlign: "center", padding: "5px 4px", fontWeight: 600, borderRight: "2px solid #94a3b8", borderBottom: "1px solid #e2e8f0" }}>{r.position || "SO"}</td>
                      <td style={{ textAlign: "right", padding: "5px 8px", fontWeight: 700, background: barBg(r.plan_commune_cover, maxPlan, "rgba(59, 130, 246, 0.35)"), borderRight: "1px solid #e2e8f0", borderBottom: "1px solid #e2e8f0" }}>
                        {r.plan_commune_cover}
                      </td>
                      <td style={{ textAlign: "right", padding: "5px 8px", fontWeight: 700, background: barBg(r.actual_commune_cover, maxActual, "rgba(245, 158, 11, 0.42)"), borderRight: "1px solid #e2e8f0", borderBottom: "1px solid #e2e8f0" }}>
                        {r.actual_commune_cover}
                      </td>
                      <td style={{ textAlign: "center", padding: "5px 6px", fontWeight: 700, color: r.percentage >= 100 ? "#166534" : "#0f172a", borderRight: "1px solid #e2e8f0", borderBottom: "1px solid #e2e8f0" }}>
                        {r.percentage}%
                      </td>
                      <td style={{ textAlign: "center", padding: "5px 6px", fontWeight: r.missed_plan > 0 ? 700 : 400, color: r.missed_plan > 0 ? "#b91c1c" : "#94a3b8", borderRight: "1px solid #e2e8f0", borderBottom: "1px solid #e2e8f0" }}>
                        {r.missed_plan > 0 ? r.missed_plan : "-"}
                      </td>
                      <td style={{ textAlign: "right", padding: "5px 8px", fontWeight: r.wrong_plan > 0 ? 700 : 400, background: r.wrong_plan > 0 ? "#fecaca" : "transparent", color: r.wrong_plan > 0 ? "#991b1b" : "#94a3b8", borderRight: "1px solid #e2e8f0", borderBottom: "1px solid #e2e8f0" }}>
                        {r.wrong_plan > 0 ? r.wrong_plan : "-"}
                      </td>
                      <td style={{ padding: "5px 6px", color: "#475569", maxWidth: 160, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", borderRight: "2px solid #64748b", borderBottom: "1px solid #e2e8f0" }} title={r.remark}>
                        {r.remark}
                      </td>
                      {days.map((d) => {
                        const v = r.days?.[d.day] || r.days?.[String(d.day)] || 0;
                        return (
                          <td
                            key={`c-${idx}-${d.day}`}
                            style={{
                              textAlign: "center",
                              padding: "5px 3px",
                              fontWeight: v > 0 ? 600 : 400,
                              color: v > 0 ? "#0f172a" : "#94a3b8",
                              background: d.is_sun && !v ? "#fff5f5" : "transparent",
                              borderRight: "1px solid #e2e8f0",
                              borderBottom: "1px solid #e2e8f0",
                            }}
                          >
                            {v > 0 ? v : "-"}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })
              ) : (
                <tr><td colSpan={9 + days.length} className="empty" style={{ padding: 24 }}>No records for {monthLabel}.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
