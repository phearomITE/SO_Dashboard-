import React, { useEffect, useMemo, useState } from "react";
import SearchableSelect from "./SearchableSelect.jsx";
import {
  VideoCamera,
  CheckCircle,
  WarningCircle,
  MapPin,
  Buildings,
  ArrowCounterClockwise,
  MagnifyingGlass,
  ArrowRight,
} from "@phosphor-icons/react";
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  CartesianGrid,
  XAxis,
  YAxis,
  Tooltip,
  LabelList,
  Legend,
  PieChart,
  Pie,
  Cell,
} from "recharts";
import { sessionFetch } from "./dashboardSession.js";

function normalizeDateDisplay(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  return s;
}

function formatShortDate(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso || "—");
}

export default function CctvOverviewPage({ onOpenMap }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);

  const [dateFilter, setDateFilter] = useState("ALL");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [buFilter, setBuFilter] = useState("ALL");
  const [subLocationFilter, setSubLocationFilter] = useState("ALL");
  const [assetCodeFilter, setAssetCodeFilter] = useState("");
  const [inspectedByFilter, setInspectedByFilter] = useState("ALL");
  const [provinceFilter, setProvinceFilter] = useState("ALL");
  const [districtFilter, setDistrictFilter] = useState("ALL");
  const [communeFilter, setCommuneFilter] = useState("ALL");

  useEffect(() => {
    let active = true;
    setLoading(true);
    sessionFetch("/api/v1/admin/cctv/data")
      .then((res) => (res.ok ? res.json() : fetch("/static/cctv-master.json").then((r) => r.json())))
      .catch(() => fetch("/static/cctv-master.json").then((r) => r.json()))
      .then((data) => {
        if (!active) return;
        const list = Array.isArray(data?.items) ? data.items : [];
        setItems(
          list.map((it) => ({
            ...it,
            _date_norm: normalizeDateDisplay(it.inspection_date || it.reporting_date),
            _status_norm: String(it.status || "Unknown").trim(),
          }))
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const opts = useMemo(() => {
    const dates = new Set();
    const statuses = new Set();
    const bus = new Set();
    const subLocs = new Map();
    const inspectors = new Set();
    const provinces = new Set();
    const districts = new Set();
    const communes = new Set();
    for (const it of items) {
      if (it._date_norm) dates.add(it._date_norm);
      if (it._status_norm) statuses.add(it._status_norm);
      if (it.bu) bus.add(it.bu);
      if (it.inspected_by) inspectors.add(it.inspected_by);
      if (it.sub_location && (buFilter === "ALL" || it.bu === buFilter)) {
        subLocs.set(it.sub_location, (subLocs.get(it.sub_location) || 0) + 1);
      }
      if (it.province) provinces.add(it.province);
      if (it.district && (provinceFilter === "ALL" || it.province === provinceFilter)) districts.add(it.district);
      if (
        it.commune &&
        (provinceFilter === "ALL" || it.province === provinceFilter) &&
        (districtFilter === "ALL" || it.district === districtFilter)
      ) {
        communes.add(it.commune);
      }
    }
    return {
      dates: [...dates].sort((a, b) => b.localeCompare(a)),
      statuses: [...statuses].sort(),
      bus: [...bus].sort(),
      subLocations: [...subLocs.entries()].sort((a, b) => a[0].localeCompare(b[0])),
      inspectors: [...inspectors].sort(),
      provinces: [...provinces].sort(),
      districts: [...districts].sort(),
      communes: [...communes].sort(),
    };
  }, [items, buFilter, provinceFilter, districtFilter]);

  const filtered = useMemo(() => {
    const q = assetCodeFilter.trim().toLowerCase();
    return items.filter((it) => {
      if (dateFilter !== "ALL" && it._date_norm !== dateFilter) return false;
      if (statusFilter !== "ALL" && it._status_norm.toLowerCase() !== statusFilter.toLowerCase()) return false;
      if (buFilter !== "ALL" && it.bu !== buFilter) return false;
      if (subLocationFilter !== "ALL" && it.sub_location !== subLocationFilter) return false;
      if (inspectedByFilter !== "ALL" && it.inspected_by !== inspectedByFilter) return false;
      if (provinceFilter !== "ALL" && it.province !== provinceFilter) return false;
      if (districtFilter !== "ALL" && it.district !== districtFilter) return false;
      if (communeFilter !== "ALL" && it.commune !== communeFilter) return false;
      if (q) {
        const hay = `${it.asset_code} ${it.physical_location} ${it.sub_location} ${it.location} ${it.brand} ${it.province || ""} ${it.district || ""} ${it.commune || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, dateFilter, statusFilter, buFilter, subLocationFilter, inspectedByFilter, provinceFilter, districtFilter, communeFilter, assetCodeFilter]);

  const analytics = useMemo(() => {
    let working = 0;
    let notWorking = 0;
    const byBu = new Map();
    const byProv = new Map();
    const bySite = new Map();
    const gpsSet = new Set();

    for (const it of filtered) {
      const ok = it._status_norm.toLowerCase() === "working";
      if (ok) working++;
      else notWorking++;
      if (it.lat != null && it.lon != null) gpsSet.add(`${it.lat.toFixed(5)},${it.lon.toFixed(5)}`);

      const bu = it.bu || "Other";
      const bRec = byBu.get(bu) || { name: bu, Working: 0, "Not Working": 0, total: 0 };
      bRec.total++;
      if (ok) bRec.Working++;
      else bRec["Not Working"]++;
      byBu.set(bu, bRec);

      const prov = it.province || "Unknown";
      const pRec = byProv.get(prov) || { name: prov, Working: 0, "Not Working": 0, total: 0 };
      pRec.total++;
      if (ok) pRec.Working++;
      else pRec["Not Working"]++;
      byProv.set(prov, pRec);

      const sk = `${bu}|${it.sub_location || it.location || "Unknown"}`;
      const sRec = bySite.get(sk) || {
        bu,
        sub_location: it.sub_location || it.location || "Unknown",
        province: it.province || "—",
        district: it.district || "—",
        commune: it.commune || "—",
        working: 0,
        notWorking: 0,
        total: 0,
        latestDate: "",
      };
      sRec.total++;
      if (ok) sRec.working++;
      else sRec.notWorking++;
      if (it._date_norm && it._date_norm > sRec.latestDate) sRec.latestDate = it._date_norm;
      bySite.set(sk, sRec);
    }

    const total = filtered.length;
    const pct = total ? ((working / total) * 100).toFixed(1) : "0.0";
    const buData = [...byBu.values()].sort((a, b) => b.total - a.total);
    const provData = [...byProv.values()].sort((a, b) => b.total - a.total);
    const siteIssues = [...bySite.values()]
      .sort((a, b) => b.notWorking - a.notWorking || b.total - a.total)
      .slice(0, 15);
    const pieData = [
      { name: "Working", value: working, color: "#15803d" },
      { name: "Not Working", value: notWorking, color: "#dc2626" },
    ];

    return {
      total,
      working,
      notWorking,
      pct,
      gpsSites: gpsSet.size,
      subLocations: bySite.size,
      bus: byBu.size,
      provinces: byProv.size,
      buData,
      provData,
      siteIssues,
      pieData,
    };
  }, [filtered]);

  function clearFilters() {
    setDateFilter("ALL");
    setStatusFilter("ALL");
    setBuFilter("ALL");
    setSubLocationFilter("ALL");
    setAssetCodeFilter("");
    setInspectedByFilter("ALL");
    setProvinceFilter("ALL");
    setDistrictFilter("ALL");
    setCommuneFilter("ALL");
  }

  const cardStyle = {
    background: "#fff",
    border: "1px solid #e4ebf4",
    borderRadius: 11,
    boxShadow: "0 2px 8px rgba(22,48,82,.04)",
  };
  const inputStyle = {
    width: "100%",
    height: 30,
    border: "1px solid #d5e0ec",
    borderRadius: 7,
    padding: "0 8px",
    fontSize: 12,
    background: "#fff",
    color: "#0f2b46",
  };
  const labelStyle = {
    display: "block",
    fontSize: 10,
    fontWeight: 700,
    color: "#64748b",
    marginBottom: 3,
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {/* Compact 9-Filter Row */}
      <div
        style={{
          ...cardStyle,
          padding: "7px 9px",
          display: "grid",
          gridTemplateColumns: "repeat(9, minmax(85px, 1fr)) auto",
          gap: 6,
          alignItems: "end",
        }}
      >
        <div>
          <label style={labelStyle}>Date</label>
          <SearchableSelect placeholder="Search date…" style={{ width: "100%", minWidth: 0 }} value={dateFilter} onChange={(e) => setDateFilter(e.target.value)}>
            <option value="ALL">All Dates ({opts.dates.length})</option>
            {opts.dates.map((d) => <option key={d} value={d}>{formatShortDate(d)}</option>)}
          </SearchableSelect>
        </div>
        <div>
          <label style={labelStyle}>Status</label>
          <SearchableSelect placeholder="Search status…" style={{ width: "100%", minWidth: 0 }} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="ALL">All Status</option>
            {opts.statuses.map((s) => <option key={s} value={s}>{s}</option>)}
          </SearchableSelect>
        </div>
        <div>
          <label style={labelStyle}>BU</label>
          <SearchableSelect placeholder="Search BU…" style={{ width: "100%", minWidth: 0 }} value={buFilter} onChange={(e) => setBuFilter(e.target.value)}>
            <option value="ALL">All BU ({opts.bus.length})</option>
            {opts.bus.map((b) => <option key={b} value={b}>{b}</option>)}
          </SearchableSelect>
        </div>
        <div>
          <label style={labelStyle}>Sub-Location</label>
          <SearchableSelect placeholder="Search sub-location…" style={{ width: "100%", minWidth: 0 }} value={subLocationFilter} onChange={(e) => setSubLocationFilter(e.target.value)}>
            <option value="ALL">All Sub-Loc ({opts.subLocations.length})</option>
            {opts.subLocations.map(([loc, cnt]) => <option key={loc} value={loc}>{loc} ({cnt})</option>)}
          </SearchableSelect>
        </div>
        <div>
          <label style={labelStyle}>Asset Code</label>
          <div style={{ position: "relative" }}>
            <MagnifyingGlass size={12} color="#64748b" style={{ position: "absolute", left: 7, top: "50%", transform: "translateY(-50%)" }} />
            <input type="text" placeholder="Asset Code..." value={assetCodeFilter} onChange={(e) => setAssetCodeFilter(e.target.value)} style={{ ...inputStyle, paddingLeft: 23 }} />
          </div>
        </div>
        <div>
          <label style={labelStyle}>Inspected by</label>
          <SearchableSelect placeholder="Search inspector…" style={{ width: "100%", minWidth: 0 }} value={inspectedByFilter} onChange={(e) => setInspectedByFilter(e.target.value)}>
            <option value="ALL">All Insp ({opts.inspectors.length})</option>
            {opts.inspectors.map((ins) => <option key={ins} value={ins}>{ins}</option>)}
          </SearchableSelect>
        </div>
        <div>
          <label style={labelStyle}>Province</label>
          <SearchableSelect placeholder="Search province…" style={{ width: "100%", minWidth: 0 }} value={provinceFilter} onChange={(e) => setProvinceFilter(e.target.value)}>
            <option value="ALL">All Prov ({opts.provinces.length})</option>
            {opts.provinces.map((p) => <option key={p} value={p}>{p}</option>)}
          </SearchableSelect>
        </div>
        <div>
          <label style={labelStyle}>District</label>
          <SearchableSelect placeholder="Search district…" style={{ width: "100%", minWidth: 0 }} value={districtFilter} onChange={(e) => setDistrictFilter(e.target.value)}>
            <option value="ALL">All Dist ({opts.districts.length})</option>
            {opts.districts.map((d) => <option key={d} value={d}>{d}</option>)}
          </SearchableSelect>
        </div>
        <div>
          <label style={labelStyle}>Commune</label>
          <SearchableSelect placeholder="Search commune…" style={{ width: "100%", minWidth: 0 }} value={communeFilter} onChange={(e) => setCommuneFilter(e.target.value)}>
            <option value="ALL">All Comm ({opts.communes.length})</option>
            {opts.communes.map((c) => <option key={c} value={c}>{c}</option>)}
          </SearchableSelect>
        </div>
        <div style={{ display: "flex", gap: 5 }}>
          <button
            type="button"
            onClick={clearFilters}
            style={{ height: 30, padding: "0 8px", borderRadius: 7, border: "1px solid #d5e0ec", background: "#f8fafc", color: "#475569", fontSize: 11.5, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}
          >
            <ArrowCounterClockwise size={12} /> Clear
          </button>
          {onOpenMap && (
            <button
              type="button"
              onClick={onOpenMap}
              style={{ height: 30, padding: "0 10px", borderRadius: 7, border: "none", background: "#156454", color: "#fff", fontSize: 11.5, fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer", whiteSpace: "nowrap" }}
            >
              Open Map <ArrowRight size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Compact Clickable KPI Row */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(6, minmax(0, 1fr))", gap: 8 }}>
        {[
          { label: "Total CCTV", value: analytics.total.toLocaleString(), color: "#0f2b46", bg: "#eef5ff", icon: VideoCamera, clickStatus: "ALL" },
          { label: `Working (${analytics.pct}%)`, value: analytics.working.toLocaleString(), color: "#15803d", bg: "#ecfdf5", icon: CheckCircle, clickStatus: "Working" },
          { label: "Not Working", value: analytics.notWorking.toLocaleString(), color: "#dc2626", bg: "#fef2f2", icon: WarningCircle, clickStatus: "Not Working" },
          { label: "GPS Sites", value: analytics.gpsSites.toLocaleString(), color: "#0369a1", bg: "#f0f9ff", icon: MapPin },
          { label: "Sub-Locations", value: analytics.subLocations.toLocaleString(), color: "#156454", bg: "#e7f5f0", icon: Buildings },
          { label: "Provinces", value: analytics.provinces.toLocaleString(), color: "#4338ca", bg: "#eef2ff", icon: Buildings },
        ].map((k) => {
          const Icon = k.icon;
          const clickable = Boolean(k.clickStatus);
          const isActive =
            (k.clickStatus === "Working" && statusFilter === "Working") ||
            (k.clickStatus === "Not Working" && statusFilter === "Not Working");
          const handleClick = () => {
            if (!clickable) return;
            if (k.clickStatus === "ALL") setStatusFilter("ALL");
            else setStatusFilter((cur) => (cur === k.clickStatus ? "ALL" : k.clickStatus));
          };
          return (
            <div
              key={k.label}
              role={clickable ? "button" : undefined}
              tabIndex={clickable ? 0 : undefined}
              onClick={handleClick}
              onKeyDown={(e) => { if (clickable && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); handleClick(); } }}
              title={clickable ? (isActive ? "Click to show all statuses" : `Click to filter ${k.clickStatus}`) : undefined}
              style={{
                ...cardStyle,
                padding: "8px 10px",
                display: "flex",
                alignItems: "center",
                gap: 8,
                cursor: clickable ? "pointer" : "default",
                border: isActive ? `1.5px solid ${k.color}` : cardStyle.border,
                boxShadow: isActive ? `0 0 0 3px ${k.bg}` : cardStyle.boxShadow,
                transition: "border-color .15s, box-shadow .15s, transform .12s",
              }}
            >
              <div style={{ width: 28, height: 28, borderRadius: 7, background: k.bg, color: k.color, display: "grid", placeItems: "center", flexShrink: 0 }}>
                <Icon size={15} weight="duotone" />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 10.5, fontWeight: 600, color: "#64748b", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{k.label}</div>
                <div style={{ fontSize: 16, fontWeight: 800, color: k.color }}>{k.value}</div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Charts Row */}
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.4fr) minmax(260px, 0.8fr) minmax(0, 1.1fr)", gap: 10 }}>
        <div style={{ ...cardStyle, padding: "12px 14px" }}>
          <div style={{ fontSize: 13, fontWeight: 800, color: "#0f2b46", marginBottom: 8 }}>Cameras by Business Unit (BU)</div>
          <div style={{ width: "100%", height: 230 }}>
            <ResponsiveContainer>
              <BarChart data={analytics.buData} margin={{ top: 22, right: 10, left: -12, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#eef2f7" />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar dataKey="Working" stackId="a" fill="#15803d" radius={[0, 0, 0, 0]}>
                  <LabelList dataKey="Working" position="center" style={{ fontSize: 10, fontWeight: 700, fill: "#ffffff" }} formatter={(v) => (v > 0 ? v : "")} />
                </Bar>
                <Bar dataKey="Not Working" stackId="a" fill="#dc2626" radius={[4, 4, 0, 0]}>
                  <LabelList dataKey="Not Working" position="top" offset={4} style={{ fontSize: 10, fontWeight: 700, fill: "#b91c1c" }} formatter={(v) => (v > 0 ? v : "")} />
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div style={{ ...cardStyle, padding: "12px 14px" }}>
          <div style={{ fontSize: 13, fontWeight: 800, color: "#0f2b46", marginBottom: 8 }}>Status Distribution</div>
          <div style={{ width: "100%", height: 230 }}>
            <ResponsiveContainer>
              <PieChart>
                <Pie data={analytics.pieData} dataKey="value" nameKey="name" cx="50%" cy="46%" innerRadius={48} outerRadius={76} paddingAngle={2}>
                  {analytics.pieData.map((entry) => (
                    <Cell key={entry.name} fill={entry.color} />
                  ))}
                </Pie>
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 11 }} />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div style={{ ...cardStyle, padding: "12px 14px" }}>
          <div style={{ fontSize: 13, fontWeight: 800, color: "#0f2b46", marginBottom: 8 }}>Cameras by Province</div>
          <div style={{ width: "100%", height: 230 }}>
            <ResponsiveContainer>
              <BarChart data={analytics.provData} layout="vertical" margin={{ top: 5, right: 28, left: 12, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#eef2f7" />
                <XAxis type="number" tick={{ fontSize: 11 }} />
                <YAxis type="category" dataKey="name" width={92} tick={{ fontSize: 11 }} />
                <Tooltip />
                <Bar dataKey="Working" stackId="p" fill="#156454">
                  <LabelList dataKey="Working" position="insideRight" style={{ fontSize: 10, fontWeight: 700, fill: "#ffffff" }} formatter={(v) => (v > 0 ? v : "")} />
                </Bar>
                <Bar dataKey="Not Working" stackId="p" fill="#dc2626" radius={[0, 4, 4, 0]}>
                  <LabelList dataKey="Not Working" position="right" offset={4} style={{ fontSize: 10, fontWeight: 700, fill: "#b91c1c" }} formatter={(v) => (v > 0 ? v : "")} />
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* Priority Site Breakdown Table */}
      <div style={{ ...cardStyle, overflow: "hidden" }}>
        <div style={{ padding: "10px 14px", borderBottom: "1px solid #e4ebf4", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ fontSize: 13, fontWeight: 800, color: "#0f2b46" }}>
            Sub-Location Health Summary (Top 15 Priority Sites)
          </div>
          <span style={{ fontSize: 11.5, color: "#64748b" }}>
            {loading ? "Loading..." : `${analytics.subLocations} sites · ${analytics.total.toLocaleString()} cameras`}
          </span>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
            <thead>
              <tr style={{ background: "#f8fafc", textAlign: "left", color: "#475569" }}>
                <th style={{ padding: "8px 12px", borderBottom: "1px solid #e4ebf4" }}>BU</th>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #e4ebf4" }}>Sub-Location</th>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #e4ebf4" }}>Province / District / Commune</th>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #e4ebf4" }}>Total</th>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #e4ebf4" }}>Working</th>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #e4ebf4" }}>Not Working</th>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #e4ebf4" }}>Uptime</th>
                <th style={{ padding: "8px 10px", borderBottom: "1px solid #e4ebf4" }}>Latest Inspection</th>
              </tr>
            </thead>
            <tbody>
              {analytics.siteIssues.map((s) => {
                const up = s.total ? ((s.working / s.total) * 100).toFixed(1) : "0.0";
                return (
                  <tr key={`${s.bu}-${s.sub_location}`} style={{ borderBottom: "1px solid #eef2f7" }}>
                    <td style={{ padding: "7px 12px", fontWeight: 700, color: "#156454" }}>{s.bu}</td>
                    <td style={{ padding: "7px 10px", fontWeight: 700, color: "#0f2b46" }}>{s.sub_location}</td>
                    <td style={{ padding: "7px 10px", color: "#475569" }}>{`${s.province} / ${s.district} / ${s.commune}`}</td>
                    <td style={{ padding: "7px 10px", fontWeight: 700 }}>{s.total}</td>
                    <td style={{ padding: "7px 10px", color: "#15803d", fontWeight: 700 }}>{s.working}</td>
                    <td style={{ padding: "7px 10px", color: s.notWorking > 0 ? "#dc2626" : "#64748b", fontWeight: 700 }}>{s.notWorking}</td>
                    <td style={{ padding: "7px 10px" }}>
                      <span style={{ padding: "2px 7px", borderRadius: 999, fontSize: 11, fontWeight: 700, background: s.notWorking === 0 ? "#ecfdf5" : "#fef2f2", color: s.notWorking === 0 ? "#15803d" : "#dc2626" }}>
                        {up}%
                      </span>
                    </td>
                    <td style={{ padding: "7px 10px", color: "#64748b" }}>{formatShortDate(s.latestDate)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
