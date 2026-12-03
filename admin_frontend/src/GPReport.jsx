import { sessionFetch } from "./dashboardSession.js";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import SearchableSelect from "./SearchableSelect.jsx";

function todayIct() {
  return new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
}

function fmtInt(v) {
  const n = Math.round(Number(v) || 0);
  return n.toLocaleString();
}

function barBg(val, maxVal) {
  const n = Number(val) || 0;
  if (n <= 0 || !maxVal || maxVal <= 0) return undefined;
  const pct = Math.min(100, Math.max(8, Math.round((n / maxVal) * 100)));
  return `linear-gradient(90deg, rgba(244, 114, 132, 0.44) 0%, rgba(244, 114, 132, 0.16) ${pct}%, transparent ${pct}%)`;
}

function csvEscape(v) {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export default function GPReport({ api }) {
  const [start, setStart] = useState(() => todayIct());
  const [end, setEnd] = useState(() => todayIct());
  const [regionFilter, setRegionFilter] = useState("");
  const [dealerFilter, setDealerFilter] = useState("");
  const [search, setSearch] = useState("");
  const [viewMode, setViewMode] = useState("all"); // all | region | dealer
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [downloading, setDownloading] = useState(false);

  const loadDaily = useCallback(async (sDay, eDay, silent = false) => {
    if (!sDay) return;
    const endDay = eDay && eDay >= sDay ? eDay : sDay;
    if (!silent) setLoading(true);
    try {
      const payload = await api(
        `/api/v1/admin/gp/live-daily?start=${encodeURIComponent(sDay)}&end=${encodeURIComponent(endDay)}&_=${Date.now()}`
      );
      setData(payload);
      setError("");
    } catch (e) {
      if (!silent) setError(e.message || "Failed to load Report GP");
    } finally {
      if (!silent) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    loadDaily(start, end, false);
  }, [start, end, loadDaily]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (document.hidden) return;
      loadDaily(start, end, true);
    }, 60000);
    return () => clearInterval(timer);
  }, [start, end, loadDaily]);

  const metricGroups = data?.metric_groups || [];
  const metricCols = useMemo(() => {
    const out = [];
    for (const grp of metricGroups) {
      for (const ot of grp.outlet_types || []) {
        out.push({ key: `${grp.key}:${ot}`, groupKey: grp.key, groupLabel: grp.label, ot });
      }
    }
    return out;
  }, [metricGroups]);

  const allDealers = data?.dealers || [];
  const dealerOptions = useMemo(() => {
    return regionFilter ? allDealers.filter(d => d.region === regionFilter) : allDealers;
  }, [allDealers, regionFilter]);

  const q = search.trim().toLowerCase();

  const filteredRegions = useMemo(() => {
    const rows = data?.regions || [];
    return rows.filter(r => {
      if (regionFilter && r.region !== regionFilter) return false;
      if (q && !r.region.toLowerCase().includes(q)) {
        // Also keep region if any dealer inside it matches the search query
        const hasDealerMatch = allDealers.some(
          d => d.region === r.region && (`${d.region} ${d.dealer}`).toLowerCase().includes(q)
        );
        if (!hasDealerMatch) return false;
      }
      return true;
    });
  }, [data, regionFilter, q, allDealers]);

  const filteredDealers = useMemo(() => {
    return allDealers.filter(d => {
      if (regionFilter && d.region !== regionFilter) return false;
      if (dealerFilter && d.dealer !== dealerFilter) return false;
      if (q && !`${d.region} ${d.dealer}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [allDealers, regionFilter, dealerFilter, q]);

  const regionMax = useMemo(() => {
    const m = { total_all_so: 0, so: 0, ss: 0, al: 0, active: 0, district: 0, commune: 0, outlets: 0, avg_outlets: 0 };
    for (const c of metricCols) m[c.key] = 0;
    for (const r of filteredRegions) {
      const totSo = r.total_all_so ?? ((r.so || 0) + (r.ss || 0));
      if (totSo > m.total_all_so) m.total_all_so = totSo;
      for (const k of ["so", "ss", "al", "active", "district", "commune", "outlets", "avg_outlets"]) {
        if ((r[k] || 0) > m[k]) m[k] = r[k] || 0;
      }
      for (const c of metricCols) {
        const v = r.metrics?.[c.key] || 0;
        if (v > m[c.key]) m[c.key] = v;
      }
    }
    return m;
  }, [filteredRegions, metricCols]);

  const dealerMax = useMemo(() => {
    const m = { total_all_so: 0, so: 0, ss: 0, al: 0, active: 0, district: 0, commune: 0, outlets: 0, avg_outlets: 0 };
    for (const c of metricCols) m[c.key] = 0;
    for (const r of filteredDealers) {
      const totSo = r.total_all_so ?? ((r.so || 0) + (r.ss || 0));
      if (totSo > m.total_all_so) m.total_all_so = totSo;
      for (const k of ["so", "ss", "al", "active", "district", "commune", "outlets", "avg_outlets"]) {
        if ((r[k] || 0) > m[k]) m[k] = r[k] || 0;
      }
      for (const c of metricCols) {
        const v = r.metrics?.[c.key] || 0;
        if (v > m[c.key]) m[c.key] = v;
      }
    }
    return m;
  }, [filteredDealers, metricCols]);

  const regionTotal = useMemo(() => {
    if (!regionFilter && !q && data?.region_total) return data.region_total;
    const tot = { region: "Grand Total", total_all_so: 0, so: 0, ss: 0, al: 0, active: 0, district: 0, commune: 0, outlets: 0, avg_outlets: 0, metrics: {} };
    for (const c of metricCols) tot.metrics[c.key] = 0;
    for (const r of filteredRegions) {
      tot.so += r.so || 0;
      tot.ss += r.ss || 0;
      tot.active += r.active || 0;
      tot.district += r.district || 0;
      tot.commune += r.commune || 0;
      tot.outlets += r.outlets || 0;
      tot.avg_outlets += r.avg_outlets || 0;
      for (const c of metricCols) tot.metrics[c.key] += r.metrics?.[c.key] || 0;
    }
    tot.total_all_so = tot.so + tot.ss;
    tot.al = Math.max(0, tot.total_all_so - tot.active);
    return tot;
  }, [data, filteredRegions, regionFilter, q, metricCols]);

  const dealerTotal = useMemo(() => {
    const tot = { region: "Grand Total", dealer: "", total_all_so: 0, so: 0, ss: 0, al: 0, active: 0, district: 0, commune: 0, outlets: 0, avg_outlets: 0, metrics: {} };
    for (const c of metricCols) tot.metrics[c.key] = 0;
    for (const r of filteredDealers) {
      tot.so += r.so || 0;
      tot.ss += r.ss || 0;
      tot.active += r.active || 0;
      tot.district += r.district || 0;
      tot.commune += r.commune || 0;
      tot.outlets += r.outlets || 0;
      tot.avg_outlets += r.avg_outlets || 0;
      for (const c of metricCols) tot.metrics[c.key] += r.metrics?.[c.key] || 0;
    }
    tot.total_all_so = tot.so + tot.ss;
    tot.al = Math.max(0, tot.total_all_so - tot.active);
    return tot;
  }, [filteredDealers, metricCols]);

  async function exportExcel() {
    if (downloading) return;
    setError("");
    setDownloading(true);
    try {
      const sDay = start || todayIct();
      const eDay = end && end >= sDay ? end : sDay;
      const res = await sessionFetch(
        `/api/v1/admin/gp/live-download?start=${encodeURIComponent(sDay)}&end=${encodeURIComponent(eDay)}`
      );
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw Error(d.detail || "Excel export failed");
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = sDay === eDay ? `report_gp_${sDay}.xlsx` : `report_gp_${sDay}_to_${eDay}.xlsx`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setError(e.message || "Excel export failed");
    } finally {
      setDownloading(false);
    }
  }

  function exportCsv() {
    const rows = viewMode === "dealer" ? filteredDealers : filteredRegions;
    const isDealer = viewMode === "dealer";
    const headers = [
      "Region",
      ...(isDealer ? ["Dealer"] : []),
      "Total All SO", "SO", "SS", "AL", "Active", "District", "Commune",
      "# Outlets Visit Based on Report", "Average # of Outlets Visit",
      ...metricCols.map(c => `${c.groupLabel} (${c.ot})`),
    ];
    const lines = [headers.map(csvEscape).join(",")];
    for (const r of rows) {
      lines.push([
        r.region,
        ...(isDealer ? [r.dealer] : []),
        r.total_all_so ?? ((r.so || 0) + (r.ss || 0)),
        r.so, r.ss, r.al, r.active, r.district, r.commune,
        r.outlets, Math.round(r.avg_outlets || 0),
        ...metricCols.map(c => r.metrics?.[c.key] || 0),
      ].map(csvEscape).join(","));
    }
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `report_gp_${start || todayIct()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const summary = data?.summary || {
    sales_team: 0, so: 0, ss: 0, al: 0, active: 0,
    districts: 0, communes: 0, outlets: 0, avg_outlets: 0,
    sku_executions: 0, dealer_count: 65,
  };
  const activePct = summary.sales_team > 0 ? Math.round((summary.active / summary.sales_team) * 100) : 0;
  const dateDisplay = start === end ? start : `${start} – ${end}`;

  function renderTable({ title, subtitle, rows, totalRow, maxMap, withDealer }) {
    return (
      <section className="sa-gp-card">
        <div className="sa-gp-card-head">
          <h3>{title}</h3>
          <p>{subtitle}</p>
        </div>
        <div className="sa-gp-table-wrap">
          <table className="sa-gp-table">
            <thead>
              <tr className="sa-gp-head-top">
                <th rowSpan={3} className="sticky-col col-reg">REGION</th>
                {withDealer && <th rowSpan={3} className="sticky-col col-dlr">DEALER</th>}
                <th colSpan={5}>SALES TEAM</th>
                <th colSpan={2}>LOCATION</th>
                <th rowSpan={3} className="col-tall"># OUTLETS VISIT<br />BASED ON REPORT</th>
                <th rowSpan={3} className="col-tall">AVERAGE #<br />OF OUTLETS VISIT</th>
                <th colSpan={metricCols.length}>EXECUTION PURCHASE OUTLET BY SKU</th>
              </tr>
              <tr className="sa-gp-head-mint">
                <th colSpan={5}>TEAM STATUS</th>
                <th colSpan={2}>ACTUAL VISIT LOCATION</th>
                {metricGroups.map(grp => (
                  <th key={grp.key} colSpan={grp.outlet_types.length}>{grp.label.toUpperCase()}</th>
                ))}
              </tr>
              <tr className="sa-gp-head-sub">
                <th>TOTAL ALL SO</th>
                <th>SO</th>
                <th>SS</th>
                <th className="al-col">AL</th>
                <th>ACTIVE</th>
                <th>DISTRICT</th>
                <th>COMMUNE</th>
                {metricCols.map(c => (
                  <th key={c.key}>{c.ot}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const totAllSo = r.total_all_so ?? ((r.so || 0) + (r.ss || 0));
                return (
                <tr key={withDealer ? `${r.region}-${r.dealer}` : r.region || i}>
                  <td className="sticky-col col-reg strong">{r.region}</td>
                  {withDealer && <td className="sticky-col col-dlr strong">{r.dealer}</td>}
                  <td className="num strong" style={{ backgroundImage: barBg(totAllSo, maxMap.total_all_so) }}>{fmtInt(totAllSo)}</td>
                  <td className="num" style={{ backgroundImage: barBg(r.so, maxMap.so) }}>{fmtInt(r.so)}</td>
                  <td className="num" style={{ backgroundImage: barBg(r.ss, maxMap.ss) }}>{fmtInt(r.ss)}</td>
                  <td className="num al-num" style={{ backgroundImage: barBg(r.al, maxMap.al) }}>{fmtInt(r.al)}</td>
                  <td className="num" style={{ backgroundImage: barBg(r.active, maxMap.active) }}>{fmtInt(r.active)}</td>
                  <td className="num" style={{ backgroundImage: barBg(r.district, maxMap.district) }}>{fmtInt(r.district)}</td>
                  <td className="num" style={{ backgroundImage: barBg(r.commune, maxMap.commune) }}>{fmtInt(r.commune)}</td>
                  <td className="num strong" style={{ backgroundImage: barBg(r.outlets, maxMap.outlets) }}>{fmtInt(r.outlets)}</td>
                  <td className="num strong" style={{ backgroundImage: barBg(r.avg_outlets, maxMap.avg_outlets) }}>{fmtInt(r.avg_outlets)}</td>
                  {metricCols.map(c => {
                    const v = r.metrics?.[c.key] || 0;
                    return (
                      <td key={c.key} className="num" style={{ backgroundImage: barBg(v, maxMap[c.key]) }}>
                        {fmtInt(v)}
                      </td>
                    );
                  })}
                </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="sa-gp-total-row">
                <td className="sticky-col col-reg strong" colSpan={withDealer ? 2 : 1}>Grand Total</td>
                <td className="num">{fmtInt(totalRow.total_all_so ?? ((totalRow.so || 0) + (totalRow.ss || 0)))}</td>
                <td className="num">{fmtInt(totalRow.so)}</td>
                <td className="num">{fmtInt(totalRow.ss)}</td>
                <td className="num al-num">{fmtInt(totalRow.al)}</td>
                <td className="num">{fmtInt(totalRow.active)}</td>
                <td className="num">{fmtInt(totalRow.district)}</td>
                <td className="num">{fmtInt(totalRow.commune)}</td>
                <td className="num">{fmtInt(totalRow.outlets)}</td>
                <td className="num">{fmtInt(totalRow.avg_outlets)}</td>
                {metricCols.map(c => (
                  <td key={c.key} className="num">{fmtInt(totalRow.metrics?.[c.key] || 0)}</td>
                ))}
              </tr>
            </tfoot>
          </table>
        </div>
      </section>
    );
  }

  return (
    <div className="sa-gp-page">
      <div className="sa-gp-topbar">
        <div className="sa-gp-filters">
          <label>
            <span>From Date</span>
            <input
              type="date"
              min="2026-08-18"
              value={start}
              onChange={e => {
                const v = e.target.value;
                setStart(v);
                if (end && v && end < v) setEnd(v);
              }}
            />
          </label>
          <label>
            <span>To Date</span>
            <input
              type="date"
              min={start || "2026-08-18"}
              value={end}
              onChange={e => setEnd(e.target.value)}
            />
          </label>
          <label>
            <span>Region</span>
            <SearchableSelect
              placeholder="Search region…"
              value={regionFilter}
              onChange={e => {
                setRegionFilter(e.target.value);
                setDealerFilter("");
              }}
            >
              <option value="">All regions (R1–R8)</option>
              {["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"].map(r => (
                <option key={r} value={r}>{r}</option>
              ))}
            </SearchableSelect>
          </label>
          <label>
            <span>Dealer</span>
            <SearchableSelect placeholder="Search dealer…" value={dealerFilter} onChange={e => setDealerFilter(e.target.value)}>
              <option value="">All dealers ({dealerOptions.length || 65})</option>
              {dealerOptions.map(d => (
                <option key={d.dealer} value={d.dealer}>{d.region}-{d.dealer}</option>
              ))}
            </SearchableSelect>
          </label>
          <label className="sa-gp-search">
            <span>Search</span>
            <input
              type="search"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Region or dealer..."
            />
          </label>
        </div>

        <div className="sa-gp-actions">
          <div className="sa-gp-seg" role="tablist" aria-label="Report view">
            {[
              ["all", "All"],
              ["region", "By Region"],
              ["dealer", "By Dealer"],
            ].map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={viewMode === k}
                className={viewMode === k ? "active" : ""}
                onClick={() => setViewMode(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
          <span className="sa-gp-live-pill">
            <i />
            Live · 60s
          </span>
          <button
            type="button"
            className="sa-gp-icon-btn"
            title="Refresh now"
            onClick={() => loadDaily(start, end, false)}
          >
            ⟳
          </button>
          <button type="button" className="sa-gp-csv-btn" onClick={exportCsv} disabled={!data}>
            ↓ CSV
          </button>
          <button type="button" className="sa-gp-excel-btn" onClick={exportExcel} disabled={downloading}>
            {downloading ? "Exporting…" : "Export Excel"}
          </button>
        </div>
      </div>

      {error && (
        <div className="error-banner">
          <span>{error}</span>
          <button type="button" className="secondary compact" onClick={() => setError("")}>Dismiss</button>
        </div>
      )}

      <div className="sa-gp-kpis">
        <div className="sa-gp-kpi">
          <span className="k-label">SALES TEAM</span>
          <strong className="k-val">{fmtInt(summary.sales_team)}</strong>
          <small>SO {fmtInt(summary.so)} · SS {fmtInt(summary.ss)}</small>
        </div>
        <div className="sa-gp-kpi">
          <span className="k-label">ACTIVE SO / SS</span>
          <strong className="k-val">
            {fmtInt(summary.active)} <span className="k-muted">/ {fmtInt(summary.sales_team)}</span>
          </strong>
          <small>{activePct}% checked in</small>
        </div>
        <div className="sa-gp-kpi">
          <span className="k-label">ANNUAL LEAVE (AL)</span>
          <strong className="k-val">{fmtInt(summary.al)}</strong>
          <small>Auto at 16:00 ICT (Not Active = AL)</small>
        </div>
        <div className="sa-gp-kpi">
          <span className="k-label">VISIT COVERAGE</span>
          <strong className="k-val">
            {fmtInt(summary.districts)} <span className="k-muted">Dist</span>
          </strong>
          <small>{fmtInt(summary.communes)} Communes visited</small>
        </div>
        <div className="sa-gp-kpi">
          <span className="k-label"># OUTLETS VISIT</span>
          <strong className="k-val">{fmtInt(summary.outlets)}</strong>
          <small>Avg {fmtInt(summary.avg_outlets)} outlets / Active SO</small>
        </div>
        <div className="sa-gp-kpi">
          <span className="k-label">SKU EXECUTIONS</span>
          <strong className="k-val">{fmtInt(summary.sku_executions)}</strong>
          <small>Across {metricGroups.length || 8} Categories · {summary.dealer_count || 65} Dealers</small>
        </div>
      </div>

      {loading && !data ? (
        <div className="sa-gp-card" style={{ padding: 36, textAlign: "center", color: "#64748b" }}>
          Loading live Daily Sales Report…
        </div>
      ) : (
        <>
          {(viewMode === "all" || viewMode === "region") &&
            renderTable({
              title: "Daily Sales Report",
              subtitle: `Region: R1 to R8   Date: ${dateDisplay}   #Dealer: ${summary.dealer_count || 65}`,
              rows: filteredRegions,
              totalRow: regionTotal,
              maxMap: regionMax,
              withDealer: false,
            })}
          {(viewMode === "all" || viewMode === "dealer") &&
            renderTable({
              title: "Daily Sales Report by Dealer",
              subtitle: `Showing ${filteredDealers.length} of ${summary.dealer_count || 65} dealers   Date: ${dateDisplay}`,
              rows: filteredDealers,
              totalRow: dealerTotal,
              maxMap: dealerMax,
              withDealer: true,
            })}
        </>
      )}
    </div>
  );
}
