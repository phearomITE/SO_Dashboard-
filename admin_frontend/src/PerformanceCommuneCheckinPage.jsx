import React, { useEffect, useMemo, useState } from "react";
import { DownloadSimple, CheckCircle, WarningCircle, Users, MapPin, CalendarCheck, ArrowCounterClockwise } from "@phosphor-icons/react";
import { sessionFetch } from "./dashboardSession.js";
import { downloadXlsx } from "./styledExcelExport.js";

function normPersonKey(v) {
  return String(v || "").trim().toLowerCase().replace(/\s+/g, " ");
}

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
  const [rosterMap, setRosterMap] = useState({ byFull: new Map(), byName: new Map() });
  const [alMap, setAlMap] = useState({ byEmp: new Map(), byName: new Map() });
  const [payload, setPayload] = useState({
    date: todayIctIso(),
    total_so: 0,
    on_plan: 0,
    wrong_plan: 0,
    al_count: 0,
    no_checkin_so: 0,
    on_plan_pct: 0,
    total_visits: 0,
    rows: [],
    summary_by_region: [],
  });

  // Load Master Sale GT roster once to guarantee Employees ID even on KV-cached responses
  useEffect(() => {
    let active = true;
    sessionFetch("/api/v1/admin/roster")
      .then((res) => (res.ok ? res.json() : null))
      .then((d) => {
        if (!active || !Array.isArray(d?.items)) return;
        const byFull = new Map();
        const byName = new Map();
        for (const it of d.items) {
          const emp = String(it?.employee_id || "").trim();
          const name = normPersonKey(it?.real_name);
          if (!emp || !name) continue;
          const reg = String(it?.region || "").trim().toUpperCase();
          const dlr = String(it?.dealer || "").trim().toUpperCase();
          if (reg && dlr) byFull.set(`${reg}|${dlr}|${name}`, emp);
          if (!byName.has(name)) byName.set(name, emp);
        }
        setRosterMap({ byFull, byName });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    const qs = new URLSearchParams({ date });
    const alQs = new URLSearchParams({ start: date, end: date });
    Promise.all([
      sessionFetch(`/api/v1/admin/performance/commune-checkin?${qs.toString()}`).then(async (res) => {
        const d = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(d.detail || `Failed to load (${res.status})`);
        return d;
      }),
      sessionFetch(`/api/v1/admin/al?${alQs.toString()}`)
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null),
    ])
      .then(([d, alData]) => {
        if (!active) return;
        const byEmp = new Map();
        const byName = new Map();
        for (const it of alData?.items || []) {
          if (it?.status_kind !== "on_leave") continue;
          const label = it.sources ? `${it.leave_status || "AL"} (${it.sources})` : it.leave_status || "AL";
          const emp = String(it.employee_id || "").trim().toUpperCase();
          const nm = normPersonKey(it.real_name);
          if (emp && !byEmp.has(emp)) byEmp.set(emp, label);
          if (nm && !byName.has(nm)) byName.set(nm, label);
        }
        setAlMap({ byEmp, byName });
        setPayload({
          date: d.date || date,
          total_so: Number(d.total_so || 0),
          on_plan: Number(d.on_plan || 0),
          wrong_plan: Number(d.wrong_plan || 0),
          al_count: Number(d.al_count || 0),
          no_checkin_so: Number(d.no_checkin_so || 0),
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

  const enrichedRows = useMemo(() => {
    return payload.rows.map((r) => {
      const existing = String(r.employee_id || "").trim();
      const nameKey = normPersonKey(r.sale_name);
      const reg = String(r.region || "").trim().toUpperCase();
      const dlr = String(r.dealer || "").trim().toUpperCase();
      const empId =
        existing && existing !== "—"
          ? existing
          : rosterMap.byFull.get(`${reg}|${dlr}|${nameKey}`) || rosterMap.byName.get(nameKey) || "";
      const empUpper = empId.trim().toUpperCase();

      let nextStatus = r.status;
      let nextReason = r.reason || "";
      if (nextStatus === "No Check-In" && Number(r.outlet_visit || 0) === 0) {
        const alLabel = (empUpper && alMap.byEmp.get(empUpper)) || (nameKey && alMap.byName.get(nameKey)) || "";
        if (alLabel) {
          nextStatus = "AL";
          if (!nextReason) nextReason = alLabel;
        }
      }
      return {
        ...r,
        employee_id: empId || r.employee_id,
        status: nextStatus,
        reason: nextReason,
      };
    });
  }, [payload.rows, rosterMap, alMap]);

  const filterOpts = useMemo(() => {
    const regions = new Set();
    const dealers = new Set();
    for (const r of enrichedRows) {
      if (r.region) regions.add(r.region);
      if (r.dealer && (regionFilter === "ALL" || r.region === regionFilter)) {
        dealers.add(r.dealer);
      }
    }
    return {
      regions: [...regions].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
      dealers: [...dealers].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    };
  }, [enrichedRows, regionFilter]);

  useEffect(() => {
    if (dealerFilter !== "ALL" && !filterOpts.dealers.includes(dealerFilter)) {
      setDealerFilter("ALL");
    }
  }, [regionFilter, dealerFilter, filterOpts.dealers]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enrichedRows.filter((r) => {
      if (regionFilter !== "ALL" && r.region !== regionFilter) return false;
      if (dealerFilter !== "ALL" && r.dealer !== dealerFilter) return false;
      if (statusFilter !== "ALL" && r.status !== statusFilter) return false;
      if (q) {
        const hay = `${r.region} ${r.dealer} ${r.employee_id || ""} ${r.sale_name} ${r.commune_first_check} ${r.status} ${r.reason || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [enrichedRows, regionFilter, dealerFilter, statusFilter, search]);

  const kpis = useMemo(() => {
    let onPlan = 0;
    let wrongPlan = 0;
    let alCount = 0;
    let noCheckin = 0;
    let visits = 0;
    const regMap = new Map();
    for (const r of filteredRows) {
      visits += Number(r.outlet_visit || 0);
      if (r.status === "On Plan") onPlan += 1;
      else if (r.status === "Wrong Plan") wrongPlan += 1;
      else if (r.status === "AL") alCount += 1;
      else noCheckin += 1;
      let rg = regMap.get(r.region);
      if (!rg) {
        rg = { region: r.region, total_so: 0, checked_in: 0, on_plan: 0, wrong_plan: 0, al_count: 0, no_checkin: 0, outlet_visit: 0 };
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
      } else if (r.status === "AL") {
        rg.al_count += 1;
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
    return { total, checkedIn, onPlan, wrongPlan, alCount, noCheckin, pct, visits, summaryRows };
  }, [filteredRows]);

  async function handleExportExcel() {
    setExporting(true);
    setError("");
    const fileTag = regionFilter !== "ALL" ? `${date}_${regionFilter}` : date;
    try {
      const hdrStyle = { bg: "#156454", color: "#FFFFFF", bold: true, align: "center" };
      const titleStyle = { bg: "#156454", color: "#FFFFFF", bold: true, align: "center", size: 13 };
      const subStyle = { bg: "#E7F5F0", color: "#0F2B46", bold: true, align: "left", size: 10 };

      const headers = [
        "Region",
        "Dealer",
        "Employees ID",
        "Sale Name",
        "Outlet Visit",
        "First Time Check In",
        "Commune First Check",
        "Status",
        "Reason",
      ];
      const titleRow = headers.map((_, i) => ({
        v: i === 0 ? `SO FIRST CHECK-IN COMMUNE REPORT — PRIORITY 516 COMMUNES${regionFilter !== "ALL" ? ` (${regionFilter})` : ""}` : "",
        ...titleStyle,
      }));
      const subRow = headers.map((_, i) => ({
        v: i === 0
          ? `Date: ${formatDmy(date)} (ICT)  |  Total SO Roster: ${kpis.total}  |  On Plan: ${kpis.onPlan} (${kpis.pct}%)  |  Wrong Plan: ${kpis.wrongPlan}  |  AL: ${kpis.alCount}  |  No Check-In: ${kpis.noCheckin}  |  Total Outlet Visits: ${kpis.visits}`
          : "",
        ...subStyle,
      }));
      const hdrRow = headers.map((h) => ({ v: h, ...hdrStyle }));

      const bodyRows = filteredRows.map((r, idx) => {
        const bg = idx % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
        const isOn = r.status === "On Plan";
        const isWrong = r.status === "Wrong Plan";
        const isAl = r.status === "AL";
        return [
          { v: r.region || "—", bg, color: "#156454", bold: true, align: "center" },
          { v: r.dealer || "—", bg, color: "#0F2B46", bold: true, align: "center" },
          { v: r.employee_id || "—", bg, color: "#475569", bold: true, align: "center" },
          { v: r.sale_name || "—", bg, color: "#0F2B46", bold: true },
          { v: Number(r.outlet_visit || 0), bg, align: "center", numFmt: "int" },
          { v: r.first_time_checkin || "—", bg, color: "#334155", align: "center" },
          { v: r.commune_first_check || "—", bg, color: "#0F2B46" },
          {
            v: r.status || "—",
            bg: isOn ? "#DCFCE7" : isWrong ? "#FEE2E2" : isAl ? "#FEF3C7" : "#F1F5F9",
            color: isOn ? "#15803D" : isWrong ? "#B91C1C" : isAl ? "#B45309" : "#64748B",
            bold: true,
            align: "center",
          },
          { v: r.reason || "", bg, color: "#0F2B46" },
        ];
      });

      const totRow = [
        { v: "Grand Total", bg: "#E7F5F0", color: "#0F2B46", bold: true, align: "center" },
        { v: `${kpis.total} SO`, bg: "#E7F5F0", color: "#0F2B46", bold: true, align: "center" },
        { v: "", bg: "#E7F5F0" },
        { v: `On Plan: ${kpis.onPlan} (${kpis.pct}%) | Wrong: ${kpis.wrongPlan} | AL: ${kpis.alCount}`, bg: "#E7F5F0", color: "#0F2B46", bold: true },
        { v: kpis.visits, bg: "#E7F5F0", color: "#0F2B46", bold: true, align: "center", numFmt: "int" },
        { v: "", bg: "#E7F5F0" },
        { v: "", bg: "#E7F5F0" },
        { v: `${kpis.pct}% On Plan`, bg: "#DCFCE7", color: "#15803D", bold: true, align: "center" },
        { v: "", bg: "#E7F5F0" },
      ];

      const sumHeaders = ["Region", "Total SO", "SO Checked In", "On Plan (516)", "Wrong Plan", "AL", "No Check-In", "On Plan %", "Total Outlet Visit"];
      const sumTitle = sumHeaders.map((_, i) => ({
        v: i === 0 ? `PRIORITY 516 COMMUNE SUMMARY BY REGION — ${formatDmy(date)}` : "",
        ...titleStyle,
      }));
      const sumHdr = sumHeaders.map((h) => ({ v: h, ...hdrStyle }));
      const sumBody = kpis.summaryRows.map((rg, idx) => {
        const bg = idx % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
        const pct = rg.checked_in ? ((rg.on_plan / rg.checked_in) * 100).toFixed(1) : "0.0";
        return [
          { v: rg.region, bg, color: "#156454", bold: true, align: "center" },
          { v: rg.total_so, bg, bold: true, align: "center", numFmt: "int" },
          { v: rg.checked_in, bg, bold: true, align: "center", numFmt: "int" },
          { v: rg.on_plan, bg: "#DCFCE7", color: "#15803D", bold: true, align: "center", numFmt: "int" },
          { v: rg.wrong_plan, bg: rg.wrong_plan > 0 ? "#FEE2E2" : bg, color: rg.wrong_plan > 0 ? "#B91C1C" : "#64748B", bold: true, align: "center", numFmt: "int" },
          { v: rg.al_count, bg: rg.al_count > 0 ? "#FEF3C7" : bg, color: rg.al_count > 0 ? "#B45309" : "#64748B", bold: true, align: "center", numFmt: "int" },
          { v: rg.no_checkin, bg, color: "#64748B", align: "center", numFmt: "int" },
          { v: `${pct}%`, bg, bold: true, align: "center" },
          { v: rg.outlet_visit, bg, bold: true, align: "center", numFmt: "int" },
        ];
      });
      const sumTotRow = [
        { v: "Grand Total", bg: "#E7F5F0", color: "#0F2B46", bold: true, align: "center" },
        { v: kpis.total, bg: "#E7F5F0", color: "#0F2B46", bold: true, align: "center", numFmt: "int" },
        { v: kpis.checkedIn, bg: "#E7F5F0", color: "#0F2B46", bold: true, align: "center", numFmt: "int" },
        { v: kpis.onPlan, bg: "#DCFCE7", color: "#15803D", bold: true, align: "center", numFmt: "int" },
        { v: kpis.wrongPlan, bg: "#FEE2E2", color: "#B91C1C", bold: true, align: "center", numFmt: "int" },
        { v: kpis.alCount, bg: "#FEF3C7", color: "#B45309", bold: true, align: "center", numFmt: "int" },
        { v: kpis.noCheckin, bg: "#E7F5F0", color: "#64748B", bold: true, align: "center", numFmt: "int" },
        { v: `${kpis.pct}%`, bg: "#E7F5F0", color: "#156454", bold: true, align: "center" },
        { v: kpis.visits, bg: "#E7F5F0", color: "#0F2B46", bold: true, align: "center", numFmt: "int" },
      ];

      downloadXlsx(`Commune_516_Report_${fileTag}.xlsx`, [
        {
          name: "Commune Check-In Detail",
          rows: [titleRow, subRow, hdrRow, ...bodyRows, totRow],
          colWidths: [11, 13, 16, 26, 14, 20, 26, 16, 32],
          merges: [
            [1, 1, 1, 9],
            [2, 1, 2, 9],
          ],
          freeze: { rows: 3 },
        },
        {
          name: "Summary by Region",
          rows: [sumTitle, sumHdr, ...sumBody, sumTotRow],
          colWidths: [12, 13, 15, 15, 14, 11, 14, 13, 18],
          merges: [[1, 1, 1, 9]],
          freeze: { rows: 2 },
        },
      ]);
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
            <option value="AL">AL</option>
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
      <div style={{ display: "grid", gridTemplateColumns: "repeat(6, minmax(0, 1fr))", gap: 10 }}>
        {[
          { label: `Total SO Roster (${formatDmy(date)})`, value: kpis.total.toLocaleString(), color: "#0f2b46", bg: "#eef5ff", icon: Users, clickStatus: "ALL" },
          { label: `On Plan in 516 (${kpis.pct}%)`, value: kpis.onPlan.toLocaleString(), color: "#15803d", bg: "#ecfdf5", icon: CheckCircle, clickStatus: "On Plan" },
          { label: "Wrong Plan (Outside 516)", value: kpis.wrongPlan.toLocaleString(), color: "#dc2626", bg: "#fef2f2", icon: WarningCircle, clickStatus: "Wrong Plan" },
          { label: "Annual Leave (AL)", value: kpis.alCount.toLocaleString(), color: "#b45309", bg: "#fef3c7", icon: CalendarCheck, clickStatus: "AL" },
          { label: "No Check-In", value: kpis.noCheckin.toLocaleString(), color: "#64748b", bg: "#f1f5f9", icon: Users, clickStatus: "No Check-In" },
          { label: "Total Outlet Visit", value: kpis.visits.toLocaleString(), color: "#156454", bg: "#e7f5f0", icon: MapPin },
        ].map((k) => {
          const Icon = k.icon;
          const clickable = Boolean(k.clickStatus);
          const isActive =
            (k.clickStatus === "On Plan" && statusFilter === "On Plan") ||
            (k.clickStatus === "Wrong Plan" && statusFilter === "Wrong Plan") ||
            (k.clickStatus === "AL" && statusFilter === "AL") ||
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
                    const isAl = r.status === "AL";
                    const badgeBg = isOn ? "#dcfce7" : isWrong ? "#fee2e2" : isAl ? "#fef3c7" : "#f1f5f9";
                    const badgeColor = isOn ? "#15803d" : isWrong ? "#b91c1c" : isAl ? "#b45309" : "#64748b";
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
                      On Plan: {kpis.onPlan} ({kpis.pct}%) · Wrong Plan: {kpis.wrongPlan} · AL: {kpis.alCount} · No Check-In: {kpis.noCheckin}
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
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>Total SO</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>SO Checked In</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>On Plan (516)</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>Wrong Plan</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>AL</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>No Check-In</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>On Plan %</th>
                  <th style={{ padding: "9px 12px", textAlign: "center" }}>Total Outlet Visit</th>
                </tr>
              </thead>
              <tbody>
                {kpis.summaryRows.map((rg, i) => {
                  const pct = rg.checked_in ? ((rg.on_plan / rg.checked_in) * 100).toFixed(1) : "0.0";
                  return (
                    <tr key={rg.region} style={{ borderBottom: "1px solid #eef2f7", background: i % 2 === 0 ? "#ffffff" : "#f8fafc" }}>
                      <td style={{ padding: "8px 12px", fontWeight: 800, color: "#156454" }}>{rg.region}</td>
                      <td style={{ padding: "8px 12px", textAlign: "center", fontWeight: 700 }}>{rg.total_so}</td>
                      <td style={{ padding: "8px 12px", textAlign: "center", fontWeight: 700 }}>{rg.checked_in}</td>
                      <td style={{ padding: "8px 12px", textAlign: "center", fontWeight: 800, color: "#15803d" }}>{rg.on_plan}</td>
                      <td style={{ padding: "8px 12px", textAlign: "center", fontWeight: 800, color: rg.wrong_plan > 0 ? "#dc2626" : "#64748b" }}>{rg.wrong_plan}</td>
                      <td style={{ padding: "8px 12px", textAlign: "center", fontWeight: 800, color: rg.al_count > 0 ? "#b45309" : "#64748b" }}>{rg.al_count}</td>
                      <td style={{ padding: "8px 12px", textAlign: "center", fontWeight: 600, color: "#64748b" }}>{rg.no_checkin}</td>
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
                    <td style={{ padding: "9px 12px", textAlign: "center" }}>{kpis.checkedIn}</td>
                    <td style={{ padding: "9px 12px", textAlign: "center", color: "#15803d" }}>{kpis.onPlan}</td>
                    <td style={{ padding: "9px 12px", textAlign: "center", color: "#dc2626" }}>{kpis.wrongPlan}</td>
                    <td style={{ padding: "9px 12px", textAlign: "center", color: "#b45309" }}>{kpis.alCount}</td>
                    <td style={{ padding: "9px 12px", textAlign: "center", color: "#64748b" }}>{kpis.noCheckin}</td>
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
