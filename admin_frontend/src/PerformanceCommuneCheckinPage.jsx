import React, { useEffect, useMemo, useState } from "react";
import { DownloadSimple, CheckCircle, WarningCircle, Users, MapPin, ArrowCounterClockwise } from "@phosphor-icons/react";
import { sessionFetch } from "./dashboardSession.js";

function todayIctIso() {
  const now = new Date(Date.now() + 7 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

function formatDmy(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso || "—");
}

export default function PerformanceCommuneCheckinPage({ onSwitchSubPage }) {
  const [date, setDate] = useState(todayIctIso);
  const [regionFilter, setRegionFilter] = useState("ALL");
  const [dealerFilter, setDealerFilter] = useState("ALL");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [search, setSearch] = useState("");
  const [viewMode, setViewMode] = useState("detail"); // detail | summary
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [payload, setPayload] = useState({
    date: todayIctIso(),
    total_so: 0,
    on_plan: 0,
    wrong_plan: 0,
    on_plan_pct: 0,
    total_visits: 0,
    rows: [],
    summary_by_region: [],
  });

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    const qs = new URLSearchParams({ date });
    sessionFetch(`/api/v1/admin/performance/commune-checkin?${qs.toString()}`)
      .then(async (res) => {
        const d = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(d.detail || `Failed to load (${res.status})`);
        return d;
      })
      .then((d) => {
        if (!active) return;
        setPayload({
          date: d.date || date,
          total_so: Number(d.total_so || 0),
          on_plan: Number(d.on_plan || 0),
          wrong_plan: Number(d.wrong_plan || 0),
          on_plan_pct: Number(d.on_plan_pct || 0),
          total_visits: Number(d.total_visits || 0),
          rows: Array.isArray(d.rows) ? d.rows : [],
          summary_by_region: Array.isArray(d.summary_by_region) ? d.summary_by_region : [],
        });
      })
      .catch((err) => {
        if (active) setError(err.message || "Failed to load Commune First Check-In data.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [date]);

  const filterOpts = useMemo(() => {
    const regions = new Set();
    const dealers = new Set();
    for (const r of payload.rows) {
      if (r.region) regions.add(r.region);
      if (r.dealer && (regionFilter === "ALL" || r.region === regionFilter)) {
        dealers.add(r.dealer);
      }
    }
    return {
      regions: [...regions].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
      dealers: [...dealers].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    };
  }, [payload.rows, regionFilter]);

  useEffect(() => {
    if (dealerFilter !== "ALL" && !filterOpts.dealers.includes(dealerFilter)) {
      setDealerFilter("ALL");
    }
  }, [regionFilter, dealerFilter, filterOpts.dealers]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return payload.rows.filter((r) => {
      if (regionFilter !== "ALL" && r.region !== regionFilter) return false;
      if (dealerFilter !== "ALL" && r.dealer !== dealerFilter) return false;
      if (statusFilter !== "ALL" && r.status !== statusFilter) return false;
      if (q) {
        const hay = `${r.region} ${r.dealer} ${r.employee_id || ""} ${r.sale_name} ${r.commune_first_check} ${r.status} ${r.reason || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [payload.rows, regionFilter, dealerFilter, statusFilter, search]);

  const kpis = useMemo(() => {
    let onPlan = 0;
    let wrongPlan = 0;
    let noCheckin = 0;
    let visits = 0;
    const regMap = new Map();
    for (const r of filteredRows) {
      visits += Number(r.outlet_visit || 0);
      if (r.status === "On Plan") onPlan += 1;
      else if (r.status === "Wrong Plan") wrongPlan += 1;
      else noCheckin += 1;
      let rg = regMap.get(r.region);
      if (!rg) {
        rg = { region: r.region, total_so: 0, checked_in: 0, on_plan: 0, wrong_plan: 0, no_checkin: 0, outlet_visit: 0 };
        regMap.set(r.region, rg);
      }
      rg.total_so += 1;
      rg.outlet_visit += Number(r.outlet_visit || 0);
      if (r.status === "On Plan") {
        rg.on_plan += 1;
        rg.checked_in += 1;
      } else if (r.status === "Wrong Plan") {
        rg.wrong_plan += 1;
        rg.checked_in += 1;
      } else {
        rg.no_checkin += 1;
      }
    }
    const total = filteredRows.length;
    const checkedIn = onPlan + wrongPlan;
    const pct = checkedIn ? Number(((onPlan / checkedIn) * 100).toFixed(1)) : 0;
    const summaryRows = [...regMap.values()].sort((a, b) =>
      a.region.localeCompare(b.region, undefined, { numeric: true })
    );
    return { total, checkedIn, onPlan, wrongPlan, noCheckin, pct, visits, summaryRows };
  }, [filteredRows]);

  async function handleExportExcel() {
    setExporting(true);
    setError("");
    try {
      const qs = new URLSearchParams({ date });
      if (regionFilter !== "ALL") qs.set("region", regionFilter);
      const res = await sessionFetch(`/api/v1/admin/performance/commune-checkin/export?${qs.toString()}`);
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.detail || `Export failed (${res.status})`);
      }
      const blob = await res.blob();
      const fileTag = regionFilter !== "ALL" ? `${date}_${regionFilter}` : date;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `Commune_516_Report_${fileTag}.xlsx`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (err) {
      setError(err.message || "Failed to export Excel.");
    } finally {
      setExporting(false);
    }
  }

  function clearFilters() {
    setRegionFilter("ALL");
    setDealerFilter("ALL");
    setStatusFilter("ALL");
    setSearch("");
  }

  return (
    <div className="sa-perf-page">
      <div className="sa-perf-subtabs" role="tablist" aria-label="Performance views">
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance")}>Operations overview</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Commune")}>Count Visit by Commune</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Monthly")}>Monthly Visit Matrix</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Comparison")}>Comparison Issue Monthly</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Plan Coverage")}>Plan Coverage &amp; Visit</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Progress Commune")}>Progress Commune</button>
        <button type="button" role="tab" aria-selected={true} className="active">Commune First Check</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance 1652 Communes")}>1652 Communes</button>
      </div>

      <div className="sa-perf-header">
        <div>
          <h2 style={{ margin: 0 }}>Commune First Check · Priority 516 Communes</h2>
          <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
            Daily SO first check-in commune status (On Plan vs Wrong Plan in 516 Priority Communes) — matches Telegram <code>/eport_commune</code> export template.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <div className="reason-view-tabs" role="tablist">
            <button type="button" className={viewMode === "detail" ? "selected" : ""} onClick={() => setViewMode("detail")}>
              Commune Detail ({filteredRows.length})
            </button>
            <button type="button" className={viewMode === "summary" ? "selected" : ""} onClick={() => setViewMode("summary")}>
              Summary by Region ({kpis.summaryRows.length})
            </button>
          </div>
          <button
            type="button"
            className="primary"
            onClick={handleExportExcel}
            disabled={exporting || loading}
            style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            <DownloadSimple size={15} weight="bold" />
            {exporting ? "Exporting..." : "Export Excel (.xlsx)"}
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div
        className="panel"
        style={{
          padding: "10px 12px",
          display: "grid",
          gridTemplateColumns: "155px 140px 150px 145px minmax(160px, 1fr) auto",
          gap: 8,
          alignItems: "end",
        }}
      >
        <label className="field" style={{ margin: 0 }}>
          <span>Date (ICT)</span>
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span>Region</span>
          <select value={regionFilter} onChange={(e) => setRegionFilter(e.target.value)}>
            <option value="ALL">All Regions ({filterOpts.regions.length})</option>
            {filterOpts.regions.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span>Dealer</span>
          <select value={dealerFilter} onChange={(e) => setDealerFilter(e.target.value)}>
            <option value="ALL">All Dealers ({filterOpts.dealers.length})</option>
            {filterOpts.dealers.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span>Status (516)</span>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="ALL">All Status</option>
            <option value="On Plan">On Plan</option>
            <option value="Wrong Plan">Wrong Plan</option>
            <option value="No Check-In">No Check-In</option>
          </select>
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span>Search ID / Sale / Commune</span>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Employee ID, Sale Name, Dealer, Commune..."
          />
        </label>
        <button
          type="button"
          className="secondary"
          onClick={clearFilters}
          style={{ height: 36, display: "inline-flex", alignItems: "center", gap: 5 }}
        >
          <ArrowCounterClockwise size={14} /> Clear
        </button>
      </div>

      {error && <p className="api-error" role="alert">{error}</p>}

      {/* Clickable KPI Cards */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(5, minmax(0, 1fr))", gap: 10 }}>
        {[
          { label: `Total SO Roster (${formatDmy(date)})`, value: kpis.total.toLocaleString(), color: "#0f2b46", bg: "#eef5ff", icon: Users, clickStatus: "ALL" },
          { label: `On Plan in 516 (${kpis.pct}%)`, value: kpis.onPlan.toLocaleString(), color: "#15803d", bg: "#ecfdf5", icon: CheckCircle, clickStatus: "On Plan" },
          { label: "Wrong Plan (Outside 516)", value: kpis.wrongPlan.toLocaleString(), color: "#dc2626", bg: "#fef2f2", icon: WarningCircle, clickStatus: "Wrong Plan" },
          { label: "No Check-In", value: kpis.noCheckin.toLocaleString(), color: "#64748b", bg: "#f1f5f9", icon: Users, clickStatus: "No Check-In" },
          { label: "Total Outlet Visit", value: kpis.visits.toLocaleString(), color: "#156454", bg: "#e7f5f0", icon: MapPin },
        ].map((k) => {
          const Icon = k.icon;
          const clickable = Boolean(k.clickStatus);
          const isActive =
            (k.clickStatus === "On Plan" && statusFilter === "On Plan") ||
            (k.clickStatus === "Wrong Plan" && statusFilter === "Wrong Plan") ||
            (k.clickStatus === "No Check-In" && statusFilter === "No Check-In");
          return (
            <div
              key={k.label}
              role={clickable ? "button" : undefined}
              tabIndex={clickable ? 0 : undefined}
              onClick={() => {
                if (!clickable) return;
                if (k.clickStatus === "ALL") setStatusFilter("ALL");
                else setStatusFilter((cur) => (cur === k.clickStatus ? "ALL" : k.clickStatus));
              }}
              style={{
                background: "#fff",
                border: isActive ? `1.5px solid ${k.color}` : "1px solid #e4ebf4",
                borderRadius: 11,
                padding: "11px 14px",
                display: "flex",
                alignItems: "center",
                gap: 10,
                cursor: clickable ? "pointer" : "default",
                boxShadow: isActive ? `0 0 0 3px ${k.bg}` : "0 2px 8px rgba(22,48,82,.04)",
              }}
            >
              <div style={{ width: 34, height: 34, borderRadius: 9, background: k.bg, color: k.color, display: "grid", placeItems: "center", flexShrink: 0 }}>
                <Icon size={18} weight="duotone" />
              </div>
              <div>
                <div style={{ fontSize: 11, fontWeight: 600, color: "#64748b" }}>{k.label}</div>
                <div style={{ fontSize: 20, fontWeight: 800, color: k.color }}>{loading ? "…" : k.value}</div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Main Table Panel */}
      <div className="panel" style={{ padding: 0, overflow: "hidden" }}>
        {viewMode === "detail" ? (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
              <thead>
                <tr style={{ background: "#156454", color: "#ffffff", textAlign: "left" }}>
                  <th style={{ padding: "9px 12px" }}>Region</th>
                  <th style={{ padding: "9px 12px" }}>Dealer</th>
                  <th style={{ padding: "9px 12px" }}>Employees ID</th>
                  <th style={{ padding: "9px 12px" }}>Sale Name</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>Outlet Visit</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>First Time Check In</th>
                  <th style={{ padding: "9px 12px" }}>Commune First Check</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>Status</th>
                  <th style={{ padding: "9px 12px" }}>Reason</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={9} style={{ padding: 24, textAlign: "center", color: "#64748b" }}>
                      Loading Commune First Check-In report…
                    </td>
                  </tr>
                ) : !filteredRows.length ? (
                  <tr>
                    <td colSpan={9} style={{ padding: 24, textAlign: "center", color: "#64748b" }}>
                      No check-ins found for {formatDmy(date)}.
                    </td>
                  </tr>
                ) : (
                  filteredRows.map((r, i) => {
                    const isOn = r.status === "On Plan";
                    const isWrong = r.status === "Wrong Plan";
                    const badgeBg = isOn ? "#dcfce7" : isWrong ? "#fee2e2" : "#f1f5f9";
                    const badgeColor = isOn ? "#15803d" : isWrong ? "#b91c1c" : "#64748b";
                    return (
                      <tr
                        key={`${r.region}-${r.dealer}-${r.employee_id || r.sale_name}-${i}`}
                        style={{
                          borderBottom: "1px solid #eef2f7",
                          background: i % 2 === 0 ? "#ffffff" : "#f8fafc",
                        }}
                      >
                        <td style={{ padding: "8px 12px", fontWeight: 800, color: "#156454" }}>{r.region}</td>
                        <td style={{ padding: "8px 12px", fontWeight: 700, color: "#0f2b46" }}>{r.dealer}</td>
                        <td style={{ padding: "8px 12px", fontFamily: "monospace", fontWeight: 600, color: "#475569" }}>{r.employee_id || "—"}</td>
                        <td style={{ padding: "8px 12px", fontWeight: 600, color: "#0f2b46" }}>{r.sale_name}</td>
                        <td style={{ padding: "8px 12px", textAlign: "center", fontWeight: 700 }}>{r.outlet_visit}</td>
                        <td style={{ padding: "8px 12px", textAlign: "center", color: "#334155", fontWeight: 600 }}>{r.first_time_checkin}</td>
                        <td style={{ padding: "8px 12px", color: "#0f2b46" }}>{r.commune_first_check}</td>
                        <td style={{ padding: "8px 12px", textAlign: "center" }}>
                          <span
                            style={{
                              padding: "3px 10px",
                              borderRadius: 999,
                              fontSize: 11.5,
                              fontWeight: 800,
                              background: badgeBg,
                              color: badgeColor,
                              display: "inline-block",
                              minWidth: 88,
                            }}
                          >
                            {r.status}
                          </span>
                        </td>
                        <td style={{ padding: "8px 12px", color: r.reason ? "#0f2b46" : "#94a3b8", maxWidth: 260 }}>
                          {r.reason || "—"}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
              {filteredRows.length > 0 && (
                <tfoot>
                  <tr style={{ background: "#e7f5f0", fontWeight: 800, color: "#0f2b46", borderTop: "2px solid #156454" }}>
                    <td style={{ padding: "9px 12px" }}>Grand Total</td>
                    <td style={{ padding: "9px 12px" }}>{kpis.total} SO</td>
                    <td />
                    <td style={{ padding: "9px 12px", fontSize: 12 }}>
                      On Plan: {kpis.onPlan} ({kpis.pct}%) · Wrong Plan: {kpis.wrongPlan}
                    </td>
                    <td style={{ padding: "9px 12px", textAlign: "center" }}>{kpis.visits.toLocaleString()}</td>
                    <td colSpan={2} />
                    <td style={{ padding: "9px 12px", textAlign: "center", color: "#156454" }}>{kpis.pct}% On Plan</td>
                    <td />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
              <thead>
                <tr style={{ background: "#156454", color: "#ffffff", textAlign: "left" }}>
                  <th style={{ padding: "9px 12px" }}>Region</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>SO Checked In</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>On Plan (516)</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>Wrong Plan</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>On Plan %</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>Total Outlet Visit</th>
                </tr>
              </thead>
              <tbody>
                {kpis.summaryRows.map((rg, i) => {
                  const pct = rg.total_so ? ((rg.on_plan / rg.total_so) * 100).toFixed(1) : "0.0";
                  return (
                    <tr key={rg.region} style={{ borderBottom: "1px solid #eef2f7", background: i % 2 === 0 ? "#ffffff" : "#f8fafc" }}>
                      <td style={{ padding: "8px 12px", fontWeight: 800, color: "#156454" }}>{rg.region}</td>
                      <td style={{ padding: "8px 12px", textAlign: "center", fontWeight: 700 }}>{rg.total_so}</td>
                      <td style={{ padding: "8px 12px", textAlign: "center", fontWeight: 800, color: "#15803d" }}>{rg.on_plan}</td>
                      <td style={{ padding: "8px 12px", textAlign: "center", fontWeight: 800, color: rg.wrong_plan > 0 ? "#dc2626" : "#64748b" }}>{rg.wrong_plan}</td>
                      <td style={{ padding: "8px 12px", textAlign: "center" }}>
                        <span style={{ padding: "2px 8px", borderRadius: 999, fontSize: 11.5, fontWeight: 800, background: Number(pct) >= 80 ? "#dcfce7" : "#fef3c7", color: Number(pct) >= 80 ? "#15803d" : "#92400e" }}>
                          {pct}%
                        </span>
                      </td>
                      <td style={{ padding: "8px 12px", textAlign: "center", fontWeight: 700 }}>{rg.outlet_visit.toLocaleString()}</td>
                    </tr>
                  );
                })}
              </tbody>
              {kpis.summaryRows.length > 0 && (
                <tfoot>
                  <tr style={{ background: "#e7f5f0", fontWeight: 800, color: "#0f2b46", borderTop: "2px solid #156454" }}>
                    <td style={{ padding: "9px 12px" }}>Grand Total</td>
                    <td style={{ padding: "9px 12px", textAlign: "center" }}>{kpis.total}</td>
                    <td style={{ padding: "9px 12px", textAlign: "center", color: "#15803d" }}>{kpis.onPlan}</td>
                    <td style={{ padding: "9px 12px", textAlign: "center", color: "#dc2626" }}>{kpis.wrongPlan}</td>
                    <td style={{ padding: "9px 12px", textAlign: "center", color: "#156454" }}>{kpis.pct}%</td>
                    <td style={{ padding: "9px 12px", textAlign: "center" }}>{kpis.visits.toLocaleString()}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
