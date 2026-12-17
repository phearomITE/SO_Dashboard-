import React, { useEffect, useMemo, useState } from "react";
import { DownloadSimple } from "@phosphor-icons/react";
import { sessionFetch } from "./dashboardSession.js";
import SearchableSelect from "./SearchableSelect.jsx";
import { downloadXlsx } from "./styledExcelExport.js";

function todayIct() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Phnom_Penh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function normCode(v) {
  const s = String(v || "").replace(/\.0$/, "").trim();
  return s && /^\d+$/.test(s) ? s.padStart(6, "0") : s;
}

function pipFlatRing(px, py, flat) {
  let inside = false;
  const n = flat.length >> 1;
  let j = n - 1;
  for (let i = 0; i < n; i++) {
    const xi = flat[i * 2], yi = flat[i * 2 + 1];
    const xj = flat[j * 2], yj = flat[j * 2 + 1];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi || 1e-12) + xi) {
      inside = !inside;
    }
    j = i;
  }
  return inside;
}

function mhBadgeStyle(val) {
  const low = String(val || "").toLowerCase();
  if (low === "normal") return { background: "#dcfce7", color: "#15803d" };
  if (low === "critical") return { background: "#fef3c7", color: "#b45309" };
  if (low === "emergency") return { background: "#fee2e2", color: "#b91c1c" };
  return { background: "#f1f5f9", color: "#64748b" };
}

let COMMUNES_CACHE = null;

export default function PerformanceLocationPage({ onSwitchSubPage }) {
  const today = todayIct();
  const [start, setStart] = useState(today);
  const [end, setEnd] = useState(today);
  const [region, setRegion] = useState("All Regions");
  const [dealer, setDealer] = useState("All Dealers");
  const [province, setProvince] = useState("All Provinces");
  const [district, setDistrict] = useState("All Districts");
  const [communeFilter, setCommuneFilter] = useState("All Communes");
  const [search, setSearch] = useState("");
  const [data, setData] = useState(null);
  const [communesPoly, setCommunesPoly] = useState(COMMUNES_CACHE);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [pageIdx, setPageIdx] = useState(1);
  const pageSize = 50;

  useEffect(() => {
    if (COMMUNES_CACHE) return;
    let alive = true;
    fetch("/static/cambodia-communes.json?v=20261203-mh2")
      .then((r) => (r.ok ? r.json() : null))
      .then((arr) => {
        if (alive && Array.isArray(arr)) {
          COMMUNES_CACHE = arr;
          setCommunesPoly(arr);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    const params = new URLSearchParams({ start, end });
    if (region !== "All Regions") params.set("region", region);
    if (dealer !== "All Dealers") params.set("dealer", dealer);
    sessionFetch(`/api/v1/admin/performance?${params}`)
      .then((r) => {
        if (!r.ok) throw new Error(`Request failed (${r.status})`);
        return r.json();
      })
      .then((d) => {
        if (alive) setData(d);
      })
      .catch((e) => {
        if (alive) setError(e.message || "Failed to load visit counts");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [start, end, region, dealer]);

  const mhByCode = useMemo(() => {
    const m = new Map();
    for (const rec of communesPoly || []) {
      if (rec.c && rec.mh) m.set(normCode(rec.c), rec.mh);
    }
    return m;
  }, [communesPoly]);

  const mhByName = useMemo(() => {
    const m = new Map();
    for (const rec of communesPoly || []) {
      if (rec.n && rec.mh) m.set(String(rec.n).trim().toLowerCase(), rec.mh);
    }
    return m;
  }, [communesPoly]);

  const locateOfficial = useMemo(() => {
    return (lat, lon) => {
      if (!communesPoly || lat == null || lon == null) return null;
      const x = Number(lon), y = Number(lat);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      for (let i = 0; i < communesPoly.length; i++) {
        const rec = communesPoly[i];
        const b = rec.b;
        if (x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]) {
          for (let k = 0; k < rec.r.length; k++) {
            if (pipFlatRing(x, y, rec.r[k])) return rec;
          }
        }
      }
      return null;
    };
  }, [communesPoly]);

  // Enrich rows with official Cambodia Commune_Actual, District, Province, Market Health Actual & Market Health Plan,
  // and re-aggregate rows that map to the same (date, employee_id, official commune)
  const enrichedRows = useMemo(() => {
    const raw = data?.commune_visits || [];
    const merged = new Map();
    for (const r of raw) {
      const hit = locateOfficial(r.lat, r.lon);
      const prov = hit?.p || r.province || "—";
      const dist = hit?.d || r.district || "—";
      const commActual = hit?.n || r.commune_actual || "—";
      const commCode = hit?.c ? normCode(hit.c) : normCode(r.commune_code);
      const mhActual = hit?.mh || mhByCode.get(commCode) || mhByName.get(String(commActual).toLowerCase()) || "—";

      // Resolve Market Health Plan from planned commune codes or names
      const planCodes = Array.isArray(r.commune_plan_codes) ? r.commune_plan_codes : [];
      const planNames = String(r.commune_plan || "")
        .split(";")
        .map((s) => s.trim())
        .filter((s) => s && s !== "No plan");
      const mhPlanSet = new Set();
      for (const pc of planCodes) {
        const mh = mhByCode.get(normCode(pc));
        if (mh) mhPlanSet.add(mh);
      }
      if (!mhPlanSet.size) {
        for (const pn of planNames) {
          const mh = mhByName.get(pn.toLowerCase());
          if (mh) mhPlanSet.add(mh);
        }
      }
      const mhPlan = mhPlanSet.size ? [...mhPlanSet].join(" / ") : "—";

      const key = `${r.date}|${r.employee_id || r.name}|${r.region}|${r.dealer}|${commCode || commActual}`.toLowerCase();
      let cur = merged.get(key);
      if (!cur) {
        cur = {
          date: r.date || start,
          employee_id: r.employee_id || "",
          name: r.name || "—",
          region: r.region || "—",
          dealer: r.dealer || "—",
          province: prov,
          district: dist,
          commune_actual: commActual,
          mh_actual: mhActual,
          commune_plan: r.commune_plan || "No plan",
          mh_plan: mhPlan,
          visits: 0,
          reasons: [],
        };
        merged.set(key, cur);
      }
      cur.visits += Number(r.visits || 0);
      if (r.reason && !cur.reasons.includes(r.reason)) cur.reasons.push(r.reason);
    }
    return [...merged.values()]
      .map((x) => ({ ...x, reason: x.reasons.join("; ") || "—" }))
      .sort((a, b) => b.date.localeCompare(a.date) || b.visits - a.visits || a.name.localeCompare(b.name));
  }, [data, locateOfficial, mhByCode, mhByName, start]);

  const dealerOptions = useMemo(
    () =>
      [...new Set(enrichedRows.filter((x) => region === "All Regions" || x.region === region).map((x) => x.dealer).filter(Boolean))].sort(),
    [enrichedRows, region]
  );
  const provinceOptions = useMemo(() => [...new Set(enrichedRows.map((x) => x.province).filter((x) => x && x !== "—"))].sort(), [enrichedRows]);
  const districtOptions = useMemo(
    () =>
      [...new Set(enrichedRows.filter((x) => province === "All Provinces" || x.province === province).map((x) => x.district).filter((x) => x && x !== "—"))].sort(),
    [enrichedRows, province]
  );
  const communeOptions = useMemo(
    () =>
      [
        ...new Set(
          enrichedRows
            .filter(
              (x) =>
                (province === "All Provinces" || x.province === province) &&
                (district === "All Districts" || x.district === district)
            )
            .map((x) => x.commune_actual)
            .filter((x) => x && x !== "—")
        ),
      ].sort(),
    [enrichedRows, province, district]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enrichedRows.filter((r) => {
      if (province !== "All Provinces" && r.province !== province) return false;
      if (district !== "All Districts" && r.district !== district) return false;
      if (communeFilter !== "All Communes" && r.commune_actual !== communeFilter) return false;
      if (!q) return true;
      return [r.date, r.name, r.employee_id, r.region, r.dealer, r.province, r.district, r.commune_actual, r.mh_actual, r.commune_plan, r.mh_plan, r.reason]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [enrichedRows, province, district, communeFilter, search]);

  useEffect(() => {
    setPageIdx(1);
  }, [start, end, region, dealer, province, district, communeFilter, search]);

  const totalVisits = useMemo(() => filtered.reduce((s, r) => s + Number(r.visits || 0), 0), [filtered]);
  const uniqueCommunes = useMemo(() => new Set(filtered.map((r) => `${r.province}|${r.district}|${r.commune_actual}`)).size, [filtered]);
  const uniqueDistricts = useMemo(() => new Set(filtered.map((r) => `${r.province}|${r.district}`)).size, [filtered]);
  const uniqueProvinces = useMemo(() => new Set(filtered.map((r) => r.province).filter((x) => x && x !== "—")).size, [filtered]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(pageIdx, pageCount);
  const pageRows = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

  const exportExcel = () => {
    const mhCell = (val) => {
      const low = String(val || "").toLowerCase();
      if (low.includes("emergency")) return { v: val || "—", bg: "#FEE2E2", color: "#B91C1C", bold: true, align: "center" };
      if (low.includes("critical")) return { v: val || "—", bg: "#FEF3C7", color: "#92400E", bold: true, align: "center" };
      if (low.includes("normal")) return { v: val || "—", bg: "#DCFCE7", color: "#166534", bold: true, align: "center" };
      return { v: val || "—", bg: "#F8FAFC", color: "#64748B", align: "center" };
    };
    const headers = [
      "#", "Date", "Name", "Region", "Dealer", "Province", "District",
      "Commune_Actual", "Market Health Actual", "Commune_Plan", "Market Health Plan",
      "Visit Count", "Reason",
    ];
    const rows = [
      [{ v: `Count Visit by Commune (${start} to ${end})`, bg: "#1E3A4C", color: "#FFFFFF", bold: true, size: 13, align: "left" }, ...Array(12).fill({ v: "", bg: "#1E3A4C" })],
      headers.map((h) => ({ v: h, bg: "#14532D", color: "#FFFFFF", bold: true, align: "center" })),
      ...filtered.map((r, i) => {
        const bg = i % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
        return [
          { v: i + 1, bg, align: "center", numFmt: "int" },
          { v: String(r.date || ""), bg, align: "center" },
          { v: String(r.name || ""), bg, bold: true },
          { v: String(r.region || ""), bg: "#ECFDF5", color: "#065F46", bold: true, align: "center" },
          { v: String(r.dealer || ""), bg: "#F0F9FF", color: "#075985", bold: true, align: "center" },
          { v: String(r.province || ""), bg },
          { v: String(r.district || ""), bg },
          { v: String(r.commune_actual || ""), bg, bold: true },
          mhCell(r.mh_actual),
          { v: String(r.commune_plan || ""), bg },
          mhCell(r.mh_plan),
          { v: Number(r.visits || 0), bg: "#F0FDF4", color: "#15803D", bold: true, align: "center", numFmt: "int" },
          { v: String(r.reason || ""), bg, color: "#475569" },
        ];
      }),
      [
        { v: `Grand Total (${filtered.length.toLocaleString()} rows)`, bg: "#E2E8F0", bold: true, align: "right" },
        ...Array(10).fill({ v: "", bg: "#E2E8F0" }),
        { v: totalVisits, bg: "#DCFCE7", color: "#166534", bold: true, align: "center", numFmt: "int" },
        { v: "", bg: "#E2E8F0" },
      ],
    ];
    downloadXlsx(`Count_Visit_by_Commune_${start}_${end}.xlsx`, [
      {
        name: "Count Visit by Commune",
        rows,
        merges: [
          [1, 1, 1, 13],
          [rows.length, 1, rows.length, 11],
        ],
        colWidths: [6, 12, 22, 9, 10, 18, 18, 22, 20, 22, 20, 12, 30],
        freeze: { rows: 2, cols: 0 },
      },
    ]);
  };

  return (
    <section className="sa-perf-page">
      <div className="plan-view-tabs" role="tablist" aria-label="Performance sub pages" style={{ marginBottom: 14 }}>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance")}>
          Operations overview
        </button>
        <button type="button" role="tab" aria-selected={true} className="selected" onClick={() => onSwitchSubPage?.("Performance Commune")}>
          Count Visit by Commune
        </button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Monthly")}>
          Monthly Visit Matrix
        </button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Comparison")}>
          Comparison Issue Monthly
        </button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Plan Coverage")}>
          Plan Coverage &amp; Visit
        </button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Progress Commune")}>
          Progress Commune
        </button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Commune Checkin")}>
          Commune First Check
        </button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance 1652 Communes")}>
          1652 Communes
        </button>
      </div>

      <div className="sa-perf-head">
        <div>
          <h2 className="sa-perf-title">Count Visit by Commune</h2>
          <p className="sa-perf-sub">Daily SO outlet visit counts comparing Commune Actual vs Commune Plan and Market Health.</p>
        </div>
        <div className="sa-perf-controls">
          <label className="sa-date-pill">
            <span>From Date</span>
            <input type="date" value={start} max={end} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label className="sa-date-pill">
            <span>To Date</span>
            <input type="date" value={end} min={start} max={today} onChange={(e) => setEnd(e.target.value)} />
          </label>
          <button type="button" className="sa-btn-emerald" onClick={exportExcel} disabled={loading || !filtered.length}>
            <DownloadSimple size={16} weight="bold" />
            <span>Export Excel</span>
          </button>
        </div>
      </div>

      {error && (
        <p className="api-error" role="alert">
          {error}
        </p>
      )}

      <div className="metrics" style={{ marginBottom: 14 }}>
        <div className="metric-card">
          <span>Total Visit Count</span>
          <strong>{totalVisits.toLocaleString()}</strong>
        </div>
        <div className="metric-card">
          <span>Unique Communes</span>
          <strong>{uniqueCommunes.toLocaleString()}</strong>
        </div>
        <div className="metric-card">
          <span>Unique Districts</span>
          <strong>{uniqueDistricts.toLocaleString()}</strong>
        </div>
        <div className="metric-card">
          <span>Provinces Covered</span>
          <strong>{uniqueProvinces.toLocaleString()}</strong>
        </div>
      </div>

      <div className="panel plan-filter-tools" style={{ marginBottom: 14 }}>
        <label className="field">
          <span>Region</span>
          <SearchableSelect
            placeholder="Search region…"
            value={region}
            onChange={(e) => {
              setRegion(e.target.value);
              setDealer("All Dealers");
            }}
          >
            <option>All Regions</option>
            {["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"].map((r) => (
              <option key={r}>{r}</option>
            ))}
          </SearchableSelect>
        </label>
        <label className="field">
          <span>Dealer</span>
          <SearchableSelect placeholder="Search dealer…" value={dealer} onChange={(e) => setDealer(e.target.value)}>
            <option>All Dealers</option>
            {dealerOptions.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </SearchableSelect>
        </label>
        <label className="field">
          <span>Province</span>
          <SearchableSelect
            placeholder="Search province…"
            value={province}
            onChange={(e) => {
              setProvince(e.target.value);
              setDistrict("All Districts");
              setCommuneFilter("All Communes");
            }}
          >
            <option>All Provinces</option>
            {provinceOptions.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </SearchableSelect>
        </label>
        <label className="field">
          <span>District</span>
          <SearchableSelect
            placeholder="Search district…"
            value={district}
            onChange={(e) => {
              setDistrict(e.target.value);
              setCommuneFilter("All Communes");
            }}
          >
            <option>All Districts</option>
            {districtOptions.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </SearchableSelect>
        </label>
        <label className="field">
          <span>Commune</span>
          <SearchableSelect placeholder="Search commune…" value={communeFilter} onChange={(e) => setCommuneFilter(e.target.value)}>
            <option>All Communes</option>
            {communeOptions.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </SearchableSelect>
        </label>
        <label className="field plan-search">
          <span>Search</span>
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, dealer, commune, reason…" />
        </label>
      </div>

      <div className="panel table-wrap">
        <div className="panel-head">
          <h2>Count Visit by Commune ({filtered.length.toLocaleString()} rows)</h2>
        </div>
        <div style={{ overflowX: "auto", width: "100%" }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>#</th>
                <th style={{ whiteSpace: "nowrap" }}>Date</th>
                <th style={{ whiteSpace: "nowrap" }}>Name</th>
                <th>Region</th>
                <th>Dealer</th>
                <th>Province</th>
                <th>District</th>
                <th style={{ whiteSpace: "nowrap" }}>Commune_Actual</th>
                <th style={{ whiteSpace: "nowrap" }}>Market Health Actual</th>
                <th style={{ whiteSpace: "nowrap" }}>Commune_Plan</th>
                <th style={{ whiteSpace: "nowrap" }}>Market Health Plan</th>
                <th style={{ textAlign: "right", whiteSpace: "nowrap" }}>Visit Count</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {loading && !data ? (
                <tr>
                  <td colSpan={13} className="empty">
                    Loading commune visit counts…
                  </td>
                </tr>
              ) : pageRows.length === 0 ? (
                <tr>
                  <td colSpan={13} className="empty">
                    No visit records match these filters.
                  </td>
                </tr>
              ) : (
                pageRows.map((r, idx) => (
                  <tr key={`${r.date}-${r.employee_id}-${r.commune_actual}-${idx}`}>
                    <td>{(safePage - 1) * pageSize + idx + 1}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{r.date}</td>
                    <td style={{ whiteSpace: "nowrap", fontWeight: 600 }}>{r.name}</td>
                    <td>{r.region}</td>
                    <td>{r.dealer}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{r.province}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{r.district}</td>
                    <td style={{ whiteSpace: "nowrap", fontWeight: 600 }}>{r.commune_actual}</td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <span
                        style={{
                          ...mhBadgeStyle(r.mh_actual),
                          display: "inline-block",
                          padding: "2px 8px",
                          borderRadius: 999,
                          fontSize: 11.5,
                          fontWeight: 700,
                        }}
                      >
                        {r.mh_actual}
                      </span>
                    </td>
                    <td style={{ whiteSpace: "nowrap" }}>{r.commune_plan}</td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <span
                        style={{
                          ...mhBadgeStyle(r.mh_plan.split("/")[0]?.trim()),
                          display: "inline-block",
                          padding: "2px 8px",
                          borderRadius: 999,
                          fontSize: 11.5,
                          fontWeight: 700,
                        }}
                      >
                        {r.mh_plan}
                      </span>
                    </td>
                    <td style={{ textAlign: "right", fontWeight: 700, color: "#0d7a5f" }}>{Number(r.visits || 0).toLocaleString()}</td>
                    <td style={{ maxWidth: 260 }}>{r.reason}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {filtered.length > pageSize && (
          <div className="plan-pagination">
            <span>
              Page {safePage} of {pageCount} ({filtered.length.toLocaleString()} rows)
            </span>
            <div>
              <button className="secondary compact" disabled={safePage <= 1} onClick={() => setPageIdx(safePage - 1)}>
                Previous
              </button>
              <button className="secondary compact" disabled={safePage >= pageCount} onClick={() => setPageIdx(safePage + 1)}>
                Next
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
