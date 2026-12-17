import React, { useEffect, useMemo, useState } from "react";
import {
  DownloadSimple,
  MapPin,
  Compass,
  Buildings,
  CheckCircle,
  Star,
  ArrowCounterClockwise,
  ArrowSquareOut,
} from "@phosphor-icons/react";
import SearchableSelect from "./SearchableSelect.jsx";
import { downloadXlsx } from "./styledExcelExport.js";

function distStyle(km) {
  if (km == null || !Number.isFinite(km)) return { bg: "#f8fafc", color: "#64748b" };
  if (km <= 15) return { bg: "#dcfce7", color: "#15803d" };
  if (km <= 40) return { bg: "#dbeafe", color: "#1d4ed8" };
  return { bg: "#fef3c7", color: "#92400e" };
}

function statusStyle(status) {
  if (status === "First Priority") return { bg: "#dcfce7", color: "#15803d" };
  if (status === "Second Priority") return { bg: "#dbeafe", color: "#1d4ed8" };
  return { bg: "#f1f5f9", color: "#475569" };
}

export default function PerformanceCommunes1652Page({ onSwitchSubPage }) {
  const [items, setItems] = useState([]);
  const [factory, setFactory] = useState({ name: "CMFB", lat: 11.49108, lon: 104.897841 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [region, setRegion] = useState("ALL");
  const [dealer, setDealer] = useState("ALL");
  const [district, setDistrict] = useState("ALL");
  const [status, setStatus] = useState("ALL");
  const [search, setSearch] = useState("");
  const [viewMode, setViewMode] = useState("communes"); // communes | summary
  const [page, setPage] = useState(1);
  const pageSize = 100;

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    fetch("/static/communes-1652-distance.json")
      .then(async (res) => {
        if (!res.ok) throw new Error(`Failed to load 1,652 communes dataset (${res.status})`);
        return res.json();
      })
      .then((d) => {
        if (!active) return;
        setItems(Array.isArray(d?.items) ? d.items : []);
        if (d?.factory) setFactory(d.factory);
      })
      .catch((err) => {
        if (active) setError(err.message || "Failed to load 1,652 communes data.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const opts = useMemo(() => {
    const regions = new Set();
    const dealers = new Set();
    const districts = new Set();
    for (const r of items) {
      if (r.region) regions.add(r.region);
      if (r.dealer && (region === "ALL" || r.region === region)) dealers.add(r.dealer);
      if (
        r.district &&
        (region === "ALL" || r.region === region) &&
        (dealer === "ALL" || r.dealer === dealer)
      ) {
        districts.add(r.district);
      }
    }
    return {
      regions: [...regions].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
      dealers: [...dealers].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
      districts: [...districts].sort(),
    };
  }, [items, region, dealer]);

  useEffect(() => {
    if (dealer !== "ALL" && !opts.dealers.includes(dealer)) setDealer("ALL");
  }, [region, dealer, opts.dealers]);

  useEffect(() => {
    if (district !== "ALL" && !opts.districts.includes(district)) setDistrict("ALL");
  }, [region, dealer, district, opts.districts]);

  useEffect(() => {
    setPage(1);
  }, [region, dealer, district, status, search]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((r) => {
      if (region !== "ALL" && r.region !== region) return false;
      if (dealer !== "ALL" && r.dealer !== dealer) return false;
      if (district !== "ALL" && r.district !== district) return false;
      if (status !== "ALL" && r.status !== status) return false;
      if (q) {
        const hay = `${r.region} ${r.dealer} ${r.district_code} ${r.district} ${r.commune_code} ${r.commune} ${r.status}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, region, dealer, district, status, search]);

  const stats = useMemo(() => {
    let firstPriority = 0;
    let secondPriority = 0;
    let normal = 0;
    let cmfbSum = 0;
    let cmfbN = 0;
    let dlrSum = 0;
    let dlrN = 0;
    const byDealer = new Map();

    for (const r of filtered) {
      if (r.status === "First Priority") firstPriority += 1;
      else if (r.status === "Second Priority") secondPriority += 1;
      else normal += 1;

      if (r.cmfb_km != null) {
        cmfbSum += r.cmfb_km;
        cmfbN += 1;
      }
      if (r.dealer_km != null) {
        dlrSum += r.dealer_km;
        dlrN += 1;
      }

      const key = `${r.region}|${r.dealer}`;
      let g = byDealer.get(key);
      if (!g) {
        g = {
          region: r.region,
          dealer: r.dealer,
          total: 0,
          firstPriority: 0,
          secondPriority: 0,
          normal: 0,
          cmfbSum: 0,
          cmfbN: 0,
          dlrSum: 0,
          dlrN: 0,
          dlrMax: 0,
        };
        byDealer.set(key, g);
      }
      g.total += 1;
      if (r.status === "First Priority") g.firstPriority += 1;
      else if (r.status === "Second Priority") g.secondPriority += 1;
      else g.normal += 1;
      if (r.cmfb_km != null) {
        g.cmfbSum += r.cmfb_km;
        g.cmfbN += 1;
      }
      if (r.dealer_km != null) {
        g.dlrSum += r.dealer_km;
        g.dlrN += 1;
        if (r.dealer_km > g.dlrMax) g.dlrMax = r.dealer_km;
      }
    }

    const summaryRows = [...byDealer.values()]
      .map((g) => ({
        region: g.region,
        dealer: g.dealer,
        total: g.total,
        firstPriority: g.firstPriority,
        secondPriority: g.secondPriority,
        normal: g.normal,
        avgCmfb: g.cmfbN ? Number((g.cmfbSum / g.cmfbN).toFixed(2)) : 0,
        avgDealer: g.dlrN ? Number((g.dlrSum / g.dlrN).toFixed(2)) : 0,
        maxDealer: Number(g.dlrMax.toFixed(2)),
      }))
      .sort((a, b) => a.region.localeCompare(b.region, undefined, { numeric: true }) || a.dealer.localeCompare(b.dealer));

    return {
      total: filtered.length,
      firstPriority,
      secondPriority,
      normal,
      avgCmfb: cmfbN ? (cmfbSum / cmfbN).toFixed(2) : "0.00",
      avgDealer: dlrN ? (dlrSum / dlrN).toFixed(2) : "0.00",
      summaryRows,
    };
  }, [filtered]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const pagedRows = useMemo(() => {
    const startIdx = (page - 1) * pageSize;
    return filtered.slice(startIdx, startIdx + pageSize);
  }, [filtered, page]);

  function clearFilters() {
    setRegion("ALL");
    setDealer("ALL");
    setDistrict("ALL");
    setStatus("ALL");
    setSearch("");
  }

  function handleExportExcel() {
    const hdrStyle = { bg: "#156454", color: "#FFFFFF", bold: true, align: "center" };
    const titleStyle = { bg: "#0F2B46", color: "#FFFFFF", bold: true, align: "left", size: 13 };
    const subStyle = { bg: "#E7F5F0", color: "#0F2B46", bold: true, align: "left", size: 10 };

    // Sheet 1: "1652 commune" (11 columns with colored dashboard styling + clickable Google Maps route links)
    const headers = [
      "Region",
      "Dealer",
      "District Code",
      "District",
      "Commune Code",
      "Commune",
      "Status",
      "From CMFB to Commune",
      "From Dealer to Commune",
      "Google Maps Route CMFB",
      "Google Maps Route Dealer",
    ];
    const titleRow = headers.map((_, i) => ({
      v: i === 0 ? `1,652 Communes Distance & Route Matrix — Factory CMFB (${factory.lat}, ${factory.lon}) & 65 Dealers` : "",
      ...titleStyle,
    }));
    const subRow = headers.map((_, i) => ({
      v:
        i === 0
          ? `Total: ${stats.total.toLocaleString()}  |  First Priority: ${stats.firstPriority.toLocaleString()}  |  Second Priority: ${stats.secondPriority.toLocaleString()}  |  Normal: ${stats.normal.toLocaleString()}  |  Avg CMFB→Commune: ${stats.avgCmfb} km  |  Avg Dealer→Commune: ${stats.avgDealer} km`
          : "",
      ...subStyle,
    }));
    const hdrRow = headers.map((h) => ({ v: h, ...hdrStyle }));

    const bodyRows = filtered.map((r, idx) => {
      const bg = idx % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
      const st = statusStyle(r.status);
      const ds = distStyle(r.dealer_km);
      return [
        { v: r.region || "—", bg, color: "#156454", bold: true, align: "center" },
        { v: r.dealer || "—", bg, color: "#0F2B46", bold: true, align: "center" },
        { v: r.district_code || "—", bg, color: "#475569", align: "center" },
        { v: r.district || "—", bg, color: "#0F2B46" },
        { v: r.commune_code || "—", bg, color: "#475569", align: "center" },
        { v: r.commune || "—", bg, color: "#0F2B46", bold: r.status === "First Priority" },
        { v: r.status, bg: st.bg, color: st.color, bold: true, align: "center" },
        {
          v: r.cmfb_km != null ? `${r.cmfb_km.toFixed(2)} km` : "—",
          bg: "#F0FDFA",
          color: "#0F766E",
          bold: true,
          align: "center",
        },
        {
          v: r.dealer_km != null ? `${r.dealer_km.toFixed(2)} km` : "—",
          bg: ds.bg,
          color: ds.color,
          bold: true,
          align: "center",
        },
        r.cmfb_route_url
          ? { v: "Open CMFB Route", href: r.cmfb_route_url, bg: "#EFF6FF", color: "#1D4ED8", bold: true, align: "center" }
          : { v: "—", bg, color: "#94A3B8", align: "center" },
        r.dealer_route_url
          ? { v: "Open Dealer Route", href: r.dealer_route_url, bg: "#ECFDF5", color: "#0F766E", bold: true, align: "center" }
          : { v: "—", bg, color: "#94A3B8", align: "center" },
      ];
    });

    const totalRow = [
      { v: "TOTAL / AVG", bg: "#E7F5F0", color: "#0F2B46", bold: true, align: "center" },
      { v: `${stats.summaryRows.length} Dealers`, bg: "#E7F5F0", color: "#0F2B46", bold: true, align: "center" },
      { v: "", bg: "#E7F5F0" },
      { v: "", bg: "#E7F5F0" },
      { v: "", bg: "#E7F5F0" },
      { v: `${stats.total.toLocaleString()} Communes`, bg: "#E7F5F0", color: "#0F2B46", bold: true },
      { v: `1st: ${stats.firstPriority} | 2nd: ${stats.secondPriority} | N: ${stats.normal}`, bg: "#DCFCE7", color: "#15803D", bold: true, align: "center" },
      { v: `Avg ${stats.avgCmfb} km`, bg: "#CCFBF1", color: "#115E59", bold: true, align: "center" },
      { v: `Avg ${stats.avgDealer} km`, bg: "#DBEAFE", color: "#1D4ED8", bold: true, align: "center" },
      { v: "", bg: "#E7F5F0" },
      { v: "", bg: "#E7F5F0" },
    ];

    // Sheet 2: Summary by Dealer
    const sumHeaders = [
      "Region",
      "Dealer",
      "Total Communes",
      "First Priority",
      "Second Priority",
      "Normal",
      "Avg CMFB to Commune (km)",
      "Avg Dealer to Commune (km)",
      "Max Dealer to Commune (km)",
    ];
    const sumTitle = sumHeaders.map((_, i) => ({
      v: i === 0 ? "Summary by Dealer — 1,652 Communes Distance & Priority" : "",
      ...titleStyle,
    }));
    const sumHdr = sumHeaders.map((h) => ({ v: h, ...hdrStyle }));
    const sumBody = stats.summaryRows.map((g, idx) => {
      const bg = idx % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
      return [
        { v: g.region, bg, color: "#156454", bold: true, align: "center" },
        { v: g.dealer, bg, color: "#0F2B46", bold: true, align: "center" },
        { v: g.total, bg, bold: true, align: "center", numFmt: "int" },
        { v: g.firstPriority, bg: "#DCFCE7", color: "#15803D", bold: true, align: "center", numFmt: "int" },
        { v: g.secondPriority, bg: "#DBEAFE", color: "#1D4ED8", bold: true, align: "center", numFmt: "int" },
        { v: g.normal, bg: "#F1F5F9", color: "#475569", align: "center", numFmt: "int" },
        { v: `${g.avgCmfb.toFixed(2)} km`, bg: "#F0FDFA", color: "#0F766E", bold: true, align: "center" },
        { v: `${g.avgDealer.toFixed(2)} km`, bg: "#DBEAFE", color: "#1D4ED8", bold: true, align: "center" },
        { v: `${g.maxDealer.toFixed(2)} km`, bg: g.maxDealer > 50 ? "#FEF3C7" : bg, color: g.maxDealer > 50 ? "#92400E" : "#334155", bold: true, align: "center" },
      ];
    });

    const todayTag = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
    downloadXlsx(`1652_Communes_Distance_${todayTag}.xlsx`, [
      {
        name: "1652 commune",
        rows: [titleRow, subRow, hdrRow, ...bodyRows, totalRow],
        colWidths: [10, 12, 14, 24, 15, 26, 17, 22, 22, 24, 24],
        merges: [
          [1, 1, 1, 11],
          [2, 1, 2, 11],
        ],
        freeze: { rows: 3 },
      },
      {
        name: "Summary by Dealer",
        rows: [sumTitle, sumHdr, ...sumBody],
        colWidths: [12, 14, 16, 15, 16, 13, 24, 24, 24],
        merges: [[1, 1, 1, 9]],
        freeze: { rows: 2 },
      },
    ]);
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
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Commune Checkin")}>Commune First Check</button>
        <button type="button" role="tab" aria-selected={true} className="active">1652 Communes</button>
      </div>

      <div className="sa-perf-header">
        <div>
          <h2 style={{ margin: 0 }}>1,652 Communes · Distance &amp; Route Matrix (CMFB &amp; 65 Dealers)</h2>
          <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
            Factory CMFB: <code>({factory.lat}, {factory.lon})</code> · Priority Status from <strong>Commune Priority1</strong> (First Priority / Second Priority / Normal) with direct Google Maps routes.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <div className="reason-view-tabs" role="tablist">
            <button type="button" className={viewMode === "communes" ? "selected" : ""} onClick={() => setViewMode("communes")}>
              1652 Commune ({filtered.length.toLocaleString()})
            </button>
            <button type="button" className={viewMode === "summary" ? "selected" : ""} onClick={() => setViewMode("summary")}>
              Summary by Dealer ({stats.summaryRows.length})
            </button>
          </div>
          <button
            type="button"
            className="primary"
            onClick={handleExportExcel}
            disabled={loading || !filtered.length}
            style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            <DownloadSimple size={15} weight="bold" /> Export Excel (.xlsx)
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div
        className="panel"
        style={{
          padding: "10px 12px",
          display: "grid",
          gridTemplateColumns: "130px 140px 170px 155px minmax(160px, 1fr) auto",
          gap: 8,
          alignItems: "end",
        }}
      >
        <label className="field" style={{ margin: 0 }}>
          <span>Region</span>
          <SearchableSelect value={region} onChange={(e) => setRegion(e.target.value)} style={{ width: "100%" }}>
            <option value="ALL">All Regions ({opts.regions.length})</option>
            {opts.regions.map((r) => <option key={r} value={r}>{r}</option>)}
          </SearchableSelect>
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span>Dealer</span>
          <SearchableSelect value={dealer} onChange={(e) => setDealer(e.target.value)} style={{ width: "100%" }}>
            <option value="ALL">All Dealers ({opts.dealers.length})</option>
            {opts.dealers.map((d) => <option key={d} value={d}>{d}</option>)}
          </SearchableSelect>
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span>District</span>
          <SearchableSelect value={district} onChange={(e) => setDistrict(e.target.value)} style={{ width: "100%" }}>
            <option value="ALL">All Districts ({opts.districts.length})</option>
            {opts.districts.map((d) => <option key={d} value={d}>{d}</option>)}
          </SearchableSelect>
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span>Status</span>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="ALL">All Status</option>
            <option value="First Priority">First Priority</option>
            <option value="Second Priority">Second Priority</option>
            <option value="Normal">Normal</option>
          </select>
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span>Search Code / Commune / District</span>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Commune, District, Code, Dealer..."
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

      {/* Clickable 6-Card KPI Row */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(6, minmax(0, 1fr))", gap: 9 }}>
        {[
          { label: "Total Communes", value: stats.total.toLocaleString(), color: "#0f2b46", bg: "#eef5ff", icon: MapPin, clickStatus: "ALL" },
          { label: "First Priority", value: stats.firstPriority.toLocaleString(), color: "#15803d", bg: "#dcfce7", icon: CheckCircle, clickStatus: "First Priority" },
          { label: "Second Priority", value: stats.secondPriority.toLocaleString(), color: "#1d4ed8", bg: "#dbeafe", icon: Star, clickStatus: "Second Priority" },
          { label: "Normal", value: stats.normal.toLocaleString(), color: "#475569", bg: "#f1f5f9", icon: Buildings, clickStatus: "Normal" },
          { label: "Avg CMFB → Com", value: `${stats.avgCmfb} km`, color: "#0f766e", bg: "#f0fdfa", icon: Compass },
          { label: "Avg Dealer → Com", value: `${stats.avgDealer} km`, color: "#1d4ed8", bg: "#eff6ff", icon: Compass },
        ].map((k) => {
          const Icon = k.icon;
          const clickable = Boolean(k.clickStatus);
          const active = clickable && k.clickStatus !== "ALL" && status === k.clickStatus;
          return (
            <div
              key={k.label}
              role={clickable ? "button" : undefined}
              tabIndex={clickable ? 0 : undefined}
              onClick={() => {
                if (!clickable) return;
                if (k.clickStatus === "ALL") setStatus("ALL");
                else setStatus((cur) => (cur === k.clickStatus ? "ALL" : k.clickStatus));
              }}
              style={{
                background: "#fff",
                border: active ? `1.5px solid ${k.color}` : "1px solid #e4ebf4",
                borderRadius: 11,
                padding: "9px 11px",
                display: "flex",
                alignItems: "center",
                gap: 9,
                cursor: clickable ? "pointer" : "default",
                boxShadow: active ? `0 0 0 3px ${k.bg}` : "0 2px 8px rgba(22,48,82,.04)",
              }}
            >
              <div style={{ width: 30, height: 30, borderRadius: 8, background: k.bg, color: k.color, display: "grid", placeItems: "center", flexShrink: 0 }}>
                <Icon size={16} weight="duotone" />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 10.5, fontWeight: 600, color: "#64748b", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{k.label}</div>
                <div style={{ fontSize: 16.5, fontWeight: 800, color: k.color, whiteSpace: "nowrap" }}>{loading ? "…" : k.value}</div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Main Data Table */}
      <div className="panel" style={{ padding: 0, overflow: "hidden" }}>
        {viewMode === "communes" ? (
          <>
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.2 }}>
                <thead>
                  <tr style={{ background: "#156454", color: "#ffffff", textAlign: "left" }}>
                    <th style={{ padding: "9px 8px", textAlign: "center", whiteSpace: "nowrap" }}>Region</th>
                    <th style={{ padding: "9px 8px", textAlign: "center", whiteSpace: "nowrap" }}>Dealer</th>
                    <th style={{ padding: "9px 8px", textAlign: "center", whiteSpace: "nowrap" }}>District Code</th>
                    <th style={{ padding: "9px 8px", whiteSpace: "nowrap" }}>District</th>
                    <th style={{ padding: "9px 8px", textAlign: "center", whiteSpace: "nowrap" }}>Commune Code</th>
                    <th style={{ padding: "9px 8px", whiteSpace: "nowrap" }}>Commune</th>
                    <th style={{ padding: "9px 8px", textAlign: "center", whiteSpace: "nowrap" }}>Status</th>
                    <th style={{ padding: "9px 8px", textAlign: "center", whiteSpace: "nowrap" }}>From CMFB to Commune</th>
                    <th style={{ padding: "9px 8px", textAlign: "center", whiteSpace: "nowrap" }}>From Dealer to Commune</th>
                    <th style={{ padding: "9px 8px", textAlign: "center", whiteSpace: "nowrap" }}>Google Maps Route CMFB</th>
                    <th style={{ padding: "9px 8px", textAlign: "center", whiteSpace: "nowrap" }}>Google Maps Route Dealer</th>
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    <tr>
                      <td colSpan={11} style={{ padding: 24, textAlign: "center", color: "#64748b" }}>
                        Loading 1,652 communes distance &amp; route matrix…
                      </td>
                    </tr>
                  ) : !pagedRows.length ? (
                    <tr>
                      <td colSpan={11} style={{ padding: 24, textAlign: "center", color: "#64748b" }}>
                        No communes match the current filters.
                      </td>
                    </tr>
                  ) : (
                    pagedRows.map((r, i) => {
                      const st = statusStyle(r.status);
                      const ds = distStyle(r.dealer_km);
                      return (
                        <tr
                          key={`${r.commune_code}-${i}`}
                          style={{
                            borderBottom: "1px solid #eef2f7",
                            background: i % 2 === 0 ? "#ffffff" : "#f8fafc",
                          }}
                        >
                          <td style={{ padding: "7px 8px", textAlign: "center", fontWeight: 800, color: "#156454" }}>{r.region || "—"}</td>
                          <td style={{ padding: "7px 8px", textAlign: "center", fontWeight: 700, color: "#0f2b46" }}>{r.dealer || "—"}</td>
                          <td style={{ padding: "7px 8px", textAlign: "center", color: "#475569", fontFamily: "monospace" }}>{r.district_code}</td>
                          <td style={{ padding: "7px 8px", color: "#0f2b46" }}>{r.district}</td>
                          <td style={{ padding: "7px 8px", textAlign: "center", color: "#475569", fontFamily: "monospace" }}>{r.commune_code}</td>
                          <td style={{ padding: "7px 8px", fontWeight: r.status === "First Priority" ? 700 : 500, color: "#0f2b46" }}>{r.commune}</td>
                          <td style={{ padding: "7px 8px", textAlign: "center", whiteSpace: "nowrap" }}>
                            <span
                              style={{
                                padding: "2px 9px",
                                borderRadius: 999,
                                fontSize: 11,
                                fontWeight: 800,
                                background: st.bg,
                                color: st.color,
                                display: "inline-block",
                              }}
                            >
                              {r.status}
                            </span>
                          </td>
                          <td style={{ padding: "7px 8px", textAlign: "center", whiteSpace: "nowrap" }}>
                            <span
                              style={{
                                padding: "2px 8px",
                                borderRadius: 6,
                                fontSize: 11.5,
                                fontWeight: 700,
                                background: "#f0fdfa",
                                color: "#0f766e",
                              }}
                            >
                              {r.cmfb_km != null ? `${r.cmfb_km.toFixed(2)} km` : "—"}
                            </span>
                          </td>
                          <td style={{ padding: "7px 8px", textAlign: "center", whiteSpace: "nowrap" }}>
                            <span
                              style={{
                                padding: "2px 8px",
                                borderRadius: 6,
                                fontSize: 11.5,
                                fontWeight: 700,
                                background: ds.bg,
                                color: ds.color,
                              }}
                            >
                              {r.dealer_km != null ? `${r.dealer_km.toFixed(2)} km` : "—"}
                            </span>
                          </td>
                          <td style={{ padding: "7px 8px", textAlign: "center", whiteSpace: "nowrap" }}>
                            {r.cmfb_route_url ? (
                              <a
                                href={r.cmfb_route_url}
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 4,
                                  padding: "3px 9px",
                                  borderRadius: 6,
                                  background: "#eff6ff",
                                  color: "#1d4ed8",
                                  fontWeight: 700,
                                  fontSize: 11,
                                  textDecoration: "none",
                                  border: "1px solid #bfdbfe",
                                }}
                                title={`Open driving route from CMFB to ${r.commune}`}
                              >
                                Route <ArrowSquareOut size={12} weight="bold" />
                              </a>
                            ) : "—"}
                          </td>
                          <td style={{ padding: "7px 8px", textAlign: "center", whiteSpace: "nowrap" }}>
                            {r.dealer_route_url ? (
                              <a
                                href={r.dealer_route_url}
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 4,
                                  padding: "3px 9px",
                                  borderRadius: 6,
                                  background: "#ecfdf5",
                                  color: "#0f766e",
                                  fontWeight: 700,
                                  fontSize: 11,
                                  textDecoration: "none",
                                  border: "1px solid #a7f3d0",
                                }}
                                title={`Open driving route from Dealer ${r.dealer} to ${r.commune}`}
                              >
                                Route <ArrowSquareOut size={12} weight="bold" />
                              </a>
                            ) : "—"}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {filtered.length > pageSize && (
              <div style={{ padding: "10px 14px", borderTop: "1px solid #e4ebf4", display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12, color: "#475569" }}>
                <span>
                  Showing <strong>{((page - 1) * pageSize + 1).toLocaleString()}</strong>–<strong>{Math.min(page * pageSize, filtered.length).toLocaleString()}</strong> of <strong>{filtered.length.toLocaleString()}</strong> communes
                </span>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <button type="button" className="secondary" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                    Prev
                  </button>
                  <span>Page {page} / {totalPages}</span>
                  <button type="button" className="secondary" disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>
                    Next
                  </button>
                </div>
              </div>
            )}
          </>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
              <thead>
                <tr style={{ background: "#156454", color: "#ffffff", textAlign: "left" }}>
                  <th style={{ padding: "9px 10px", textAlign: "center" }}>Region</th>
                  <th style={{ padding: "9px 10px", textAlign: "center" }}>Dealer</th>
                  <th style={{ padding: "9px 10px", textAlign: "center" }}>Total Communes</th>
                  <th style={{ padding: "9px 10px", textAlign: "center" }}>First Priority</th>
                  <th style={{ padding: "9px 10px", textAlign: "center" }}>Second Priority</th>
                  <th style={{ padding: "9px 10px", textAlign: "center" }}>Normal</th>
                  <th style={{ padding: "9px 10px", textAlign: "center" }}>Avg CMFB → Commune</th>
                  <th style={{ padding: "9px 10px", textAlign: "center" }}>Avg Dealer → Commune</th>
                  <th style={{ padding: "9px 10px", textAlign: "center" }}>Max Dealer → Commune</th>
                </tr>
              </thead>
              <tbody>
                {stats.summaryRows.map((g, i) => (
                  <tr
                    key={`${g.region}-${g.dealer}`}
                    onClick={() => {
                      setRegion(g.region);
                      setDealer(g.dealer);
                      setViewMode("communes");
                    }}
                    style={{ borderBottom: "1px solid #eef2f7", background: i % 2 === 0 ? "#ffffff" : "#f8fafc", cursor: "pointer" }}
                    title="Click to inspect this Dealer's communes"
                  >
                    <td style={{ padding: "8px 10px", textAlign: "center", fontWeight: 800, color: "#156454" }}>{g.region}</td>
                    <td style={{ padding: "8px 10px", textAlign: "center", fontWeight: 700, color: "#0f2b46" }}>{g.dealer}</td>
                    <td style={{ padding: "8px 10px", textAlign: "center", fontWeight: 700 }}>{g.total}</td>
                    <td style={{ padding: "8px 10px", textAlign: "center", fontWeight: 800, color: "#15803d" }}>{g.firstPriority}</td>
                    <td style={{ padding: "8px 10px", textAlign: "center", fontWeight: 800, color: "#1d4ed8" }}>{g.secondPriority}</td>
                    <td style={{ padding: "8px 10px", textAlign: "center", color: "#64748b" }}>{g.normal}</td>
                    <td style={{ padding: "8px 10px", textAlign: "center", fontWeight: 700, color: "#0f766e" }}>{g.avgCmfb.toFixed(2)} km</td>
                    <td style={{ padding: "8px 10px", textAlign: "center", fontWeight: 700, color: "#1d4ed8" }}>{g.avgDealer.toFixed(2)} km</td>
                    <td style={{ padding: "8px 10px", textAlign: "center", fontWeight: 700, color: g.maxDealer > 50 ? "#b45309" : "#334155" }}>{g.maxDealer.toFixed(2)} km</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
