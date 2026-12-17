import React, { useEffect, useMemo, useState } from "react";
import { DownloadSimple, MapPin } from "@phosphor-icons/react";
import { sessionFetch } from "./dashboardSession.js";
import SearchableSelect from "./SearchableSelect.jsx";
import { downloadXlsx } from "./styledExcelExport.js";

function normGeo(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/\b(sangkat|khum|commune|khan|krong|srok|district|municipality|province|khet)\b/g, " ")
    .replace(/[^a-z0-9\u1780-\u17ff]+/g, "");
}

function normCode(c) {
  const s = String(c || "").trim().replace(/^0+/, "");
  return s;
}

export default function PerformanceCommuneProgressPage({ onSwitchSubPage, onOpenMap }) {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Phnom_Penh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

  const [start, setStart] = useState(today);
  const [end, setEnd] = useState(today);
  const [region, setRegion] = useState("All Regions");
  const [dealer, setDealer] = useState("All Dealers");
  const [province, setProvince] = useState("All Provinces");
  const [district, setDistrict] = useState("All Districts");
  const [grade, setGrade] = useState("All");
  const [status, setStatus] = useState("All");
  const [search, setSearch] = useState("");
  const [viewMode, setViewMode] = useState("communes"); // "communes" | "summary"

  const [priorityData, setPriorityData] = useState([]);
  const [visitGroups, setVisitGroups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    fetch("/static/commune-priority-516.json")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Failed to load Priority 516 list (${r.status})`))))
      .then((d) => {
        if (active) setPriorityData(Array.isArray(d.items) ? d.items : []);
      })
      .catch((e) => {
        if (active) setError(e.message || "Failed to load Priority 516 Communes");
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    if (!start || !end || end < start) return;
    setLoading(true);
    setError("");
    const q = new URLSearchParams({ start, end });
    sessionFetch(`/api/v1/admin/performance/commune-progress?${q}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Request failed (${r.status})`))))
      .then((d) => {
        if (active) setVisitGroups(Array.isArray(d.rows) ? d.rows : []);
      })
      .catch((e) => {
        if (active) {
          setVisitGroups([]);
          setError(e.message || "Failed to load visit data");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [start, end]);

  const { enrichedRows, regionOptions, dealerOptions, provinceOptions, districtOptions, gradeOptions } = useMemo(() => {
    const byCode = new Map();
    const byName = new Map();
    const byCommOnly = new Map();

    const recordVisit = (map, key, c) => {
      if (!key) return;
      let rec = map.get(key);
      if (!rec) {
        rec = { visits: 0, users: new Set(), lastAt: "" };
        map.set(key, rec);
      }
      rec.visits += Number(c.visits || 0);
      if (c.so) rec.users.add(c.so);
      const at = String(c.last_at || "");
      if (at && at > rec.lastAt) rec.lastAt = at;
    };

    for (const c of visitGroups) {
      const cc = normCode(c.com_code);
      if (cc) recordVisit(byCode, cc, c);
      if (c.commune) {
        recordVisit(byName, `${normGeo(c.province)}|${normGeo(c.commune)}`, c);
        recordVisit(byCommOnly, normGeo(c.commune), c);
      }
    }

    const rows = priorityData.map((p) => {
      const cc = normCode(p.com_code);
      const nk = `${normGeo(p.province)}|${normGeo(p.commune)}`;
      const hit = (cc && byCode.get(cc)) || byName.get(nk) || byCommOnly.get(normGeo(p.commune)) || null;
      const visits = hit ? hit.visits : 0;
      const visited = visits > 0;
      const users = hit ? [...hit.users].sort() : [];
      return {
        ...p,
        commune_cover: 1,
        commune_actual: visited ? 1 : 0,
        visited,
        status: visited ? "Visited" : "Not Visited",
        total_visits: visits,
        visited_so_count: users.length,
        visited_by: users.join(", "),
        last_visit: hit?.lastAt ? hit.lastAt.slice(0, 16) : "",
      };
    });

    const regions = ["All Regions", ...[...new Set(rows.map((r) => r.region).filter(Boolean))].sort()];
    const dealers = [
      "All Dealers",
      ...[...new Set(rows.filter((r) => region === "All Regions" || r.region === region).map((r) => r.dealer).filter(Boolean))].sort(),
    ];
    const provinces = [
      "All Provinces",
      ...[
        ...new Set(
          rows
            .filter((r) => (region === "All Regions" || r.region === region) && (dealer === "All Dealers" || r.dealer === dealer))
            .map((r) => r.province)
            .filter(Boolean)
        ),
      ].sort(),
    ];
    const districts = [
      "All Districts",
      ...[
        ...new Set(
          rows
            .filter(
              (r) =>
                (region === "All Regions" || r.region === region) &&
                (dealer === "All Dealers" || r.dealer === dealer) &&
                (province === "All Provinces" || r.province === province)
            )
            .map((r) => r.district)
            .filter(Boolean)
        ),
      ].sort(),
    ];
    const grades = ["All", ...[...new Set(rows.map((r) => r.grade).filter(Boolean))].sort()];

    return {
      enrichedRows: rows,
      regionOptions: regions,
      dealerOptions: dealers,
      provinceOptions: provinces,
      districtOptions: districts,
      gradeOptions: grades,
    };
  }, [priorityData, visitGroups, region, dealer, province]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enrichedRows
      .filter((r) => {
        if (region !== "All Regions" && r.region !== region) return false;
        if (dealer !== "All Dealers" && r.dealer !== dealer) return false;
        if (province !== "All Provinces" && r.province !== province) return false;
        if (district !== "All Districts" && r.district !== district) return false;
        if (grade !== "All" && r.grade !== grade) return false;
        if (status === "Visited" && !r.visited) return false;
        if (status === "Not Visited" && r.visited) return false;
        if (!q) return true;
        return `${r.region} ${r.dealer} ${r.province} ${r.district} ${r.commune} ${r.com_code} ${r.grade} ${r.visited_by}`.toLowerCase().includes(q);
      })
      .sort((a, b) => b.total_visits - a.total_visits || a.region.localeCompare(b.region) || a.dealer.localeCompare(b.dealer) || a.commune.localeCompare(b.commune));
  }, [enrichedRows, region, dealer, province, district, grade, status, search]);

  const summaryRows = useMemo(() => {
    const map = new Map();
    for (const r of filteredRows) {
      const k = `${r.region}|${r.dealer}`;
      let g = map.get(k);
      if (!g) {
        g = {
          region: r.region,
          dealer: r.dealer,
          provinces: new Set(),
          districts: new Set(),
          commune_cover: 0,
          commune_actual: 0,
          total_visits: 0,
          users: new Set(),
        };
        map.set(k, g);
      }
      if (r.province) g.provinces.add(r.province);
      if (r.district) g.districts.add(r.district);
      g.commune_cover += 1;
      g.commune_actual += r.commune_actual;
      g.total_visits += r.total_visits;
      if (r.visited_by) {
        r.visited_by.split(", ").forEach((u) => {
          if (u) g.users.add(u);
        });
      }
    }
    return [...map.values()]
      .map((g) => ({
        region: g.region,
        dealer: g.dealer,
        province: [...g.provinces].sort().join(", "),
        districts: g.districts.size,
        commune_cover: g.commune_cover,
        commune_actual: g.commune_actual,
        not_visited: g.commune_cover - g.commune_actual,
        progress_pct: g.commune_cover ? Math.round((g.commune_actual / g.commune_cover) * 1000) / 10 : 0,
        total_visits: g.total_visits,
        visited_so_count: g.users.size,
      }))
      .sort((a, b) => b.progress_pct - a.progress_pct || a.region.localeCompare(b.region) || a.dealer.localeCompare(b.dealer));
  }, [filteredRows]);

  const totals = useMemo(() => {
    const cover = filteredRows.length;
    const actual = filteredRows.reduce((s, r) => s + r.commune_actual, 0);
    const visits = filteredRows.reduce((s, r) => s + r.total_visits, 0);
    const soSet = new Set();
    filteredRows.forEach((r) => {
      if (r.visited_by) r.visited_by.split(", ").forEach((u) => u && soSet.add(u));
    });
    return {
      cover,
      actual,
      notVisited: cover - actual,
      pct: cover ? ((actual / cover) * 100).toFixed(1) : "0.0",
      visits,
      soCount: soSet.size,
    };
  }, [filteredRows]);

  const hasActiveFilter =
    region !== "All Regions" ||
    dealer !== "All Dealers" ||
    province !== "All Provinces" ||
    district !== "All Districts" ||
    grade !== "All" ||
    status !== "All" ||
    search.trim() !== "";

  const clearFilters = () => {
    setRegion("All Regions");
    setDealer("All Dealers");
    setProvince("All Provinces");
    setDistrict("All Districts");
    setGrade("All");
    setStatus("All");
    setSearch("");
  };

  const handleExportExcel = () => {
    const hdrStyle = { bg: "#1E293B", color: "#FFFFFF", bold: true, align: "center" };
    const titleStyle = { bg: "#0F766E", color: "#FFFFFF", bold: true, align: "left", fontSize: 13 };

    // Sheet 1: Summary by Dealer (styled like dashboard)
    const sumHeaders = ["#", "Region", "Dealer", "Province", "Districts", "Commune Cover", "Commune Actual", "Not Visited", "Progress %", "Total Visits", "Active SOs"];
    const sumTitleRow = sumHeaders.map((_, idx) => ({
      v: idx === 0 ? `Progress Commune · Priority 516 Summary by Dealer (${start} to ${end})` : "",
      ...titleStyle,
    }));
    const sumHdrRow = sumHeaders.map((h) => ({ v: h, ...hdrStyle }));
    const sumBody = summaryRows.map((r, idx) => {
      const bg = idx % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
      const pctBg = r.progress_pct >= 80 ? "#DCFCE7" : r.progress_pct >= 40 ? "#DBEAFE" : "#FEF3C7";
      const pctColor = r.progress_pct >= 80 ? "#166534" : r.progress_pct >= 40 ? "#1D4ED8" : "#92400E";
      return [
        { v: idx + 1, bg, align: "center", numFmt: "int" },
        { v: r.region, bg, bold: true, align: "center" },
        { v: r.dealer, bg, bold: true, align: "center" },
        { v: r.province, bg },
        { v: r.districts, bg, align: "center", numFmt: "int" },
        { v: r.commune_cover, bg: "#DBEAFE", color: "#1E40AF", bold: true, align: "center", numFmt: "int" },
        { v: r.commune_actual, bg: "#DCFCE7", color: "#166534", bold: true, align: "center", numFmt: "int" },
        { v: r.not_visited, bg: r.not_visited > 0 ? "#FEE2E2" : bg, color: r.not_visited > 0 ? "#991B1B" : "#64748B", bold: r.not_visited > 0, align: "center", numFmt: "int" },
        { v: `${r.progress_pct}%`, bg: pctBg, color: pctColor, bold: true, align: "center" },
        { v: r.total_visits, bg, bold: true, align: "center", numFmt: "int" },
        { v: r.visited_so_count, bg, align: "center", numFmt: "int" },
      ];
    });
    const sumTotalRow = [
      { v: "", bg: "#E2E8F0", bold: true },
      { v: "TOTAL", bg: "#E2E8F0", bold: true, align: "center" },
      { v: `${summaryRows.length} Dealers`, bg: "#E2E8F0", bold: true, align: "center" },
      { v: "", bg: "#E2E8F0", bold: true },
      { v: "", bg: "#E2E8F0", bold: true },
      { v: totals.cover, bg: "#BFDBFE", color: "#1E3A8A", bold: true, align: "center", numFmt: "int" },
      { v: totals.actual, bg: "#BBF7D0", color: "#14532D", bold: true, align: "center", numFmt: "int" },
      { v: totals.notVisited, bg: "#FECACA", color: "#7F1D1D", bold: true, align: "center", numFmt: "int" },
      { v: `${totals.pct}%`, bg: "#CCFBF1", color: "#115E59", bold: true, align: "center" },
      { v: totals.visits, bg: "#E2E8F0", bold: true, align: "center", numFmt: "int" },
      { v: totals.soCount, bg: "#E2E8F0", bold: true, align: "center", numFmt: "int" },
    ];

    // Sheet 2: Priority 516 Communes Detail (styled like dashboard)
    const detHeaders = ["#", "Region", "Dealer", "Province", "District", "Commune", "Code", "Grade", "Commune Cover", "Commune Actual", "Status", "Total Visits", "Visited By (SOs)", "Last Visit"];
    const detTitleRow = detHeaders.map((_, idx) => ({
      v: idx === 0 ? `Priority 516 Communes Detail (${start} to ${end})` : "",
      ...titleStyle,
    }));
    const detHdrRow = detHeaders.map((h) => ({ v: h, ...hdrStyle }));
    const detBody = filteredRows.map((r, idx) => {
      const bg = idx % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
      const g = String(r.grade || "");
      const gBg = g.startsWith("A") ? "#DCFCE7" : g === "B" ? "#DBEAFE" : "#FEF3C7";
      const gColor = g.startsWith("A") ? "#166534" : g === "B" ? "#1D4ED8" : "#92400E";
      return [
        { v: idx + 1, bg, align: "center", numFmt: "int" },
        { v: r.region, bg, bold: true, align: "center" },
        { v: r.dealer, bg, bold: true, align: "center" },
        { v: r.province, bg },
        { v: r.district, bg },
        { v: r.commune, bg, bold: true },
        { v: r.com_code, bg, align: "center" },
        { v: g || "—", bg: gBg, color: gColor, bold: true, align: "center" },
        { v: r.commune_cover, bg: "#DBEAFE", color: "#1E40AF", bold: true, align: "center", numFmt: "int" },
        { v: r.commune_actual, bg: r.commune_actual ? "#DCFCE7" : bg, color: r.commune_actual ? "#166534" : "#94A3B8", bold: true, align: "center", numFmt: "int" },
        { v: r.status, bg: r.visited ? "#DCFCE7" : "#FEE2E2", color: r.visited ? "#166534" : "#991B1B", bold: true, align: "center" },
        { v: r.total_visits, bg, bold: r.total_visits > 0, align: "center", numFmt: "int" },
        { v: r.visited_by || "—", bg, color: r.visited_by ? "#0F172A" : "#94A3B8" },
        { v: r.last_visit || "—", bg, align: "center", color: r.last_visit ? "#0F172A" : "#94A3B8" },
      ];
    });

    downloadXlsx(`Progress_Commune_Priority_516_${start}_${end}.xlsx`, [
      {
        name: "Summary by Dealer",
        rows: [sumTitleRow, sumHdrRow, ...sumBody, sumTotalRow],
        merges: [{ r1: 0, c1: 0, r2: 0, c2: sumHeaders.length - 1 }],
        colWidths: [6, 10, 12, 24, 11, 16, 16, 13, 13, 14, 12],
        freeze: { row: 2, col: 3 },
      },
      {
        name: "Priority 516 Communes",
        rows: [detTitleRow, detHdrRow, ...detBody],
        merges: [{ r1: 0, c1: 0, r2: 0, c2: detHeaders.length - 1 }],
        colWidths: [6, 9, 11, 20, 20, 24, 10, 9, 15, 16, 13, 13, 32, 18],
        freeze: { row: 2, col: 6 },
      },
    ]);
  };

  return (
    <div className="sa-perf-page">
      <div className="sa-perf-subtabs" role="tablist" aria-label="Performance views">
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance")}>Operations overview</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Commune")}>Count Visit by Commune</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Monthly")}>Monthly Visit Matrix</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Comparison")}>Comparison Issue Monthly</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Plan Coverage")}>Plan Coverage &amp; Visit</button>
        <button type="button" role="tab" aria-selected={true} className="active">Progress Commune</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Commune Checkin")}>Commune First Check</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance 1652 Communes")}>1652 Communes</button>
      </div>

      <div className="sa-perf-header">
        <div>
          <h2 style={{ margin: 0 }}>Progress Commune · Priority 516 Communes</h2>
          <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
            Track SO visit coverage across all 516 Priority Communes by Region, Dealer, Province, and District.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <div className="reason-view-tabs" role="tablist">
            <button type="button" className={viewMode === "communes" ? "selected" : ""} onClick={() => setViewMode("communes")}>
              Commune Detail ({filteredRows.length})
            </button>
            <button type="button" className={viewMode === "summary" ? "selected" : ""} onClick={() => setViewMode("summary")}>
              Summary by Dealer ({summaryRows.length})
            </button>
          </div>
          <button type="button" className="primary" onClick={handleExportExcel} disabled={!filteredRows.length} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <DownloadSimple size={15} weight="bold" />
            <span>Export Excel</span>
          </button>
        </div>
      </div>

      {error && <p className="api-error" role="alert">{error}</p>}

      <section className="panel sa-card-unified">
        <div className="sa-filter-bar" style={{ flexWrap: "wrap", gap: 10 }}>
          <label className="field">
            <span>From Date</span>
            <input type="date" value={start} max={end} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label className="field">
            <span>To Date</span>
            <input type="date" value={end} min={start} onChange={(e) => setEnd(e.target.value)} />
          </label>
          <label className="field">
            <span>Region</span>
            <SearchableSelect value={region} onChange={(e) => { setRegion(e.target.value); setDealer("All Dealers"); setProvince("All Provinces"); setDistrict("All Districts"); }}>
              {regionOptions.map((o) => <option key={o} value={o}>{o}</option>)}
            </SearchableSelect>
          </label>
          <label className="field">
            <span>Dealer</span>
            <SearchableSelect value={dealer} onChange={(e) => { setDealer(e.target.value); setProvince("All Provinces"); setDistrict("All Districts"); }}>
              {dealerOptions.map((o) => <option key={o} value={o}>{o}</option>)}
            </SearchableSelect>
          </label>
          <label className="field">
            <span>Province</span>
            <SearchableSelect value={province} onChange={(e) => { setProvince(e.target.value); setDistrict("All Districts"); }}>
              {provinceOptions.map((o) => <option key={o} value={o}>{o}</option>)}
            </SearchableSelect>
          </label>
          <label className="field">
            <span>District</span>
            <SearchableSelect value={district} onChange={(e) => setDistrict(e.target.value)}>
              {districtOptions.map((o) => <option key={o} value={o}>{o}</option>)}
            </SearchableSelect>
          </label>
          <label className="field">
            <span>Grade</span>
            <select value={grade} onChange={(e) => setGrade(e.target.value)}>
              {gradeOptions.map((g) => (
                <option key={g} value={g}>{g === "All" ? "All Grades" : `Grade ${g}`}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Status</span>
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="All">All Status</option>
              <option value="Visited">Visited</option>
              <option value="Not Visited">Not Visited</option>
            </select>
          </label>
          <label className="field sa-filter-search">
            <span>Search</span>
            <div style={{ position: "relative" }}>
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Commune, Dealer, SO name…" />
            </div>
          </label>
          {hasActiveFilter && (
            <button type="button" className="secondary" onClick={clearFilters} style={{ alignSelf: "flex-end", height: 36 }}>
              × Clear
            </button>
          )}
        </div>

        <div className="sa-miss-summary-bar" style={{ gridTemplateColumns: "repeat(6, minmax(0, 1fr))" }}>
          <div className="sa-miss-stat">
            <small>Commune Cover (Priority)</small>
            <strong>{totals.cover.toLocaleString()}</strong>
          </div>
          <div className="sa-miss-stat">
            <small>Commune Actual (Visited)</small>
            <strong className="sa-miss-emerald">{loading ? "…" : totals.actual.toLocaleString()}</strong>
          </div>
          <div className="sa-miss-stat">
            <small>Not Visited</small>
            <strong className="sa-miss-terracotta">{loading ? "…" : totals.notVisited.toLocaleString()}</strong>
          </div>
          <div className="sa-miss-stat">
            <small>Progress %</small>
            <strong style={{ color: "#0f766e" }}>{loading ? "…" : `${totals.pct}%`}</strong>
          </div>
          <div className="sa-miss-stat">
            <small>Total Visits (Priority)</small>
            <strong>{loading ? "…" : totals.visits.toLocaleString()}</strong>
          </div>
          <div className="sa-miss-stat">
            <small>Active SOs Visiting</small>
            <strong>{loading ? "…" : totals.soCount.toLocaleString()}</strong>
          </div>
        </div>

        <div className="table-wrap">
          {viewMode === "summary" ? (
            <table className="data-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>REGION</th>
                  <th>DEALER</th>
                  <th>PROVINCE</th>
                  <th>DISTRICTS</th>
                  <th>COMMUNE COVER</th>
                  <th>COMMUNE ACTUAL</th>
                  <th>NOT VISITED</th>
                  <th>PROGRESS %</th>
                  <th>TOTAL VISITS</th>
                  <th>ACTIVE SOs</th>
                  <th>MAP</th>
                </tr>
              </thead>
              <tbody>
                {summaryRows.map((r, i) => (
                  <tr key={`${r.region}-${r.dealer}`}>
                    <td>{i + 1}</td>
                    <td><b>{r.region}</b></td>
                    <td><b>{r.dealer}</b></td>
                    <td>{r.province}</td>
                    <td>{r.districts}</td>
                    <td><b>{r.commune_cover}</b></td>
                    <td style={{ color: "#047857", fontWeight: 700 }}>{r.commune_actual}</td>
                    <td style={{ color: r.not_visited > 0 ? "#b91c1c" : "#64748b", fontWeight: 600 }}>{r.not_visited}</td>
                    <td>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 110 }}>
                        <div style={{ flex: 1, height: 7, borderRadius: 99, background: "#e2e8f0", overflow: "hidden" }}>
                          <div style={{ width: `${Math.min(100, r.progress_pct)}%`, height: "100%", background: r.progress_pct >= 80 ? "#16a34a" : r.progress_pct >= 40 ? "#0284c7" : "#f59e0b" }} />
                        </div>
                        <b style={{ fontSize: 12, minWidth: 40, textAlign: "right" }}>{r.progress_pct}%</b>
                      </div>
                    </td>
                    <td>{r.total_visits.toLocaleString()}</td>
                    <td>{r.visited_so_count}</td>
                    <td>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => onOpenMap?.({ region: r.region, dealer: r.dealer, start, end })}
                        style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 9px", fontSize: 11.5, fontWeight: 700, whiteSpace: "nowrap" }}
                        title={`Open ${r.region} / ${r.dealer} on Map GT`}
                      >
                        <MapPin size={13} weight="fill" />
                        <span>Open Map</span>
                      </button>
                    </td>
                  </tr>
                ))}
                {!summaryRows.length && !loading && (
                  <tr><td colSpan={12} className="empty">No priority communes match these filters.</td></tr>
                )}
              </tbody>
            </table>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>REGION</th>
                  <th>DEALER</th>
                  <th>PROVINCE</th>
                  <th>DISTRICT</th>
                  <th>COMMUNE</th>
                  <th>GRADE</th>
                  <th>COMMUNE COVER</th>
                  <th>COMMUNE ACTUAL</th>
                  <th>STATUS</th>
                  <th>TOTAL VISITS</th>
                  <th>VISITED BY (SOs)</th>
                  <th>LAST VISIT</th>
                  <th>MAP</th>
                </tr>
              </thead>
              <tbody>
                {filteredRows.map((r, i) => (
                  <tr key={`${r.com_code}-${i}`}>
                    <td>{i + 1}</td>
                    <td><b>{r.region}</b></td>
                    <td><b>{r.dealer}</b></td>
                    <td>{r.province}</td>
                    <td>{r.district}</td>
                    <td><b>{r.commune}</b></td>
                    <td>
                      <span style={{ display: "inline-block", padding: "2px 7px", borderRadius: 999, fontSize: 11, fontWeight: 700, background: r.grade === "A" ? "#dcfce7" : r.grade === "B" ? "#dbeafe" : "#fef3c7", color: r.grade === "A" ? "#166534" : r.grade === "B" ? "#1d4ed8" : "#92400e" }}>
                        {r.grade || "—"}
                      </span>
                    </td>
                    <td>{r.commune_cover}</td>
                    <td style={{ fontWeight: 700, color: r.commune_actual ? "#047857" : "#94a3b8" }}>{r.commune_actual}</td>
                    <td>
                      <span style={{ display: "inline-block", padding: "2px 8px", borderRadius: 999, fontSize: 11.5, fontWeight: 700, background: r.visited ? "#dcfce7" : "#fee2e2", color: r.visited ? "#166534" : "#991b1b" }}>
                        {r.visited ? "Visited" : "Not Visited"}
                      </span>
                    </td>
                    <td><b>{r.total_visits}</b></td>
                    <td style={{ maxWidth: 260, whiteSpace: "normal", fontSize: 12 }}>{r.visited_by || "—"}</td>
                    <td className="sa-mono" style={{ fontSize: 12 }}>{r.last_visit || "—"}</td>
                    <td>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => onOpenMap?.({
                          region: r.region,
                          dealer: r.dealer,
                          province: r.province,
                          district: r.district,
                          commune: r.commune,
                          lat: r.lat,
                          lon: r.lon,
                          start,
                          end,
                        })}
                        style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 9px", fontSize: 11.5, fontWeight: 700, whiteSpace: "nowrap" }}
                        title={`Open ${r.commune} (${r.dealer}) on Map GT`}
                      >
                        <MapPin size={13} weight="fill" />
                        <span>Open Map</span>
                      </button>
                    </td>
                  </tr>
                ))}
                {!filteredRows.length && !loading && (
                  <tr><td colSpan={14} className="empty">No priority communes match these filters.</td></tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}
