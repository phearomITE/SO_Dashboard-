import React, { useEffect, useMemo, useState } from "react";
import { DownloadSimple } from "@phosphor-icons/react";
import { sessionFetch } from "./dashboardSession.js";
import SearchableSelect from "./SearchableSelect.jsx";

function todayIct() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Phnom_Penh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export default function PerformanceLocationPage({ mode = "district", onSwitchSubPage }) {
  const today = todayIct();
  const [start, setStart] = useState(today);
  const [end, setEnd] = useState(today);
  const [region, setRegion] = useState("All Regions");
  const [dealer, setDealer] = useState("All Dealers");
  const [province, setProvince] = useState("All Provinces");
  const [district, setDistrict] = useState("All Districts");
  const [search, setSearch] = useState("");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [pageIdx, setPageIdx] = useState(1);
  const pageSize = 50;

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

  const rawRows = useMemo(() => {
    if (!data) return [];
    return mode === "commune" ? data.commune_visits || [] : data.district_visits || [];
  }, [data, mode]);

  const regionOptions = useMemo(() => [...new Set(rawRows.map((x) => x.region).filter(Boolean))].sort(), [rawRows]);
  const dealerOptions = useMemo(
    () =>
      [...new Set(rawRows.filter((x) => region === "All Regions" || x.region === region).map((x) => x.dealer).filter(Boolean))].sort(),
    [rawRows, region]
  );
  const provinceOptions = useMemo(() => [...new Set(rawRows.map((x) => x.province).filter(Boolean))].sort(), [rawRows]);
  const districtOptions = useMemo(
    () =>
      [...new Set(rawRows.filter((x) => province === "All Provinces" || x.province === province).map((x) => x.district).filter(Boolean))].sort(),
    [rawRows, province]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rawRows.filter((r) => {
      if (province !== "All Provinces" && r.province !== province) return false;
      if (district !== "All Districts" && r.district !== district) return false;
      if (!q) return true;
      return [r.region, r.dealer, r.province, r.district, r.commune, r.commune_code]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [rawRows, province, district, search]);

  useEffect(() => {
    setPageIdx(1);
  }, [start, end, region, dealer, province, district, search, mode]);

  const totalVisits = useMemo(() => filtered.reduce((s, r) => s + Number(r.visits || 0), 0), [filtered]);
  const uniqueProvinces = useMemo(() => new Set(filtered.map((r) => r.province).filter((x) => x && x !== "—")).size, [filtered]);
  const uniqueDistricts = useMemo(() => new Set(filtered.map((r) => `${r.province}|${r.district}`).filter(Boolean)).size, [filtered]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(pageIdx, pageCount);
  const pageRows = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

  const exportCsv = () => {
    const headers =
      mode === "commune"
        ? ["Region", "Dealer", "Province", "District", "Commune", "Com.Code", "Visit Count", "Active SO", "Active Days"]
        : ["Region", "Dealer", "Province", "District", "Visit Count", "Active SO", "Communes Visited", "Active Days"];
    const quote = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [
      headers.map(quote).join(","),
      ...filtered.map((r) =>
        (mode === "commune"
          ? [r.region, r.dealer, r.province, r.district, r.commune, r.commune_code || "", r.visits, r.active_so, r.days]
          : [r.region, r.dealer, r.province, r.district, r.visits, r.active_so, r.communes, r.days]
        )
          .map(quote)
          .join(",")
      ),
    ];
    const url = URL.createObjectURL(new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `Count_Visit_by_${mode === "commune" ? "Commune" : "District"}_${start}_${end}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const title = mode === "commune" ? "Count Visit by Commune" : "Count Visit by District";
  const subtitle =
    mode === "commune"
      ? "Total outlet check-in visits grouped by Commune, District, Province, and Dealer."
      : "Total outlet check-in visits grouped by District, Province, and Dealer.";

  return (
    <section className="sa-perf-page">
      <div className="plan-view-tabs" role="tablist" aria-label="Performance sub pages" style={{ marginBottom: 14 }}>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance")}>
          Operations overview
        </button>
        <button type="button" role="tab" aria-selected={mode === "district"} className={mode === "district" ? "selected" : ""} onClick={() => onSwitchSubPage?.("Performance District")}>
          Count Visit by District
        </button>
        <button type="button" role="tab" aria-selected={mode === "commune"} className={mode === "commune" ? "selected" : ""} onClick={() => onSwitchSubPage?.("Performance Commune")}>
          Count Visit by Commune
        </button>
      </div>

      <div className="sa-perf-head">
        <div>
          <h2 className="sa-perf-title">{title}</h2>
          <p className="sa-perf-sub">{subtitle}</p>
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
          <button type="button" className="sa-btn-emerald" onClick={exportCsv} disabled={loading || !filtered.length}>
            <DownloadSimple size={16} weight="bold" />
            <span>Export CSV</span>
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
          <span>{mode === "commune" ? "Communes Visited" : "Districts Visited"}</span>
          <strong>{filtered.length.toLocaleString()}</strong>
        </div>
        <div className="metric-card">
          <span>Total Visit Count</span>
          <strong>{totalVisits.toLocaleString()}</strong>
        </div>
        <div className="metric-card">
          <span>Provinces Covered</span>
          <strong>{uniqueProvinces.toLocaleString()}</strong>
        </div>
        <div className="metric-card">
          <span>Districts Covered</span>
          <strong>{uniqueDistricts.toLocaleString()}</strong>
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
          <SearchableSelect placeholder="Search district…" value={district} onChange={(e) => setDistrict(e.target.value)}>
            <option>All Districts</option>
            {districtOptions.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </SearchableSelect>
        </label>
        <label className="field plan-search">
          <span>Search</span>
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={mode === "commune" ? "Province, district, commune, dealer…" : "Province, district, dealer…"}
          />
        </label>
      </div>

      <div className="panel table-wrap">
        <div className="panel-head">
          <h2>
            {title} ({filtered.length.toLocaleString()})
          </h2>
        </div>
        <table className="data-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Region</th>
              <th>Dealer</th>
              <th>Province</th>
              <th>District</th>
              {mode === "commune" && <th>Commune</th>}
              {mode === "commune" && <th>Com.Code</th>}
              <th style={{ textAlign: "right" }}>Visit Count</th>
              <th style={{ textAlign: "right" }}>Active SO</th>
              {mode === "district" && <th style={{ textAlign: "right" }}>Communes</th>}
              <th style={{ textAlign: "right" }}>Active Days</th>
            </tr>
          </thead>
          <tbody>
            {loading && !data ? (
              <tr>
                <td colSpan={mode === "commune" ? 10 : 9} className="empty">
                  Loading visit counts…
                </td>
              </tr>
            ) : pageRows.length === 0 ? (
              <tr>
                <td colSpan={mode === "commune" ? 10 : 9} className="empty">
                  No visit records match these filters.
                </td>
              </tr>
            ) : (
              pageRows.map((r, idx) => (
                <tr key={`${r.region}-${r.dealer}-${r.province}-${r.district}-${r.commune || ""}-${idx}`}>
                  <td>{(safePage - 1) * pageSize + idx + 1}</td>
                  <td>{r.region}</td>
                  <td>{r.dealer}</td>
                  <td>{r.province}</td>
                  <td>{r.district}</td>
                  {mode === "commune" && <td style={{ fontWeight: 600 }}>{r.commune}</td>}
                  {mode === "commune" && <td>{r.commune_code || "—"}</td>}
                  <td style={{ textAlign: "right", fontWeight: 700, color: "#0d7a5f" }}>{Number(r.visits || 0).toLocaleString()}</td>
                  <td style={{ textAlign: "right" }}>{r.active_so}</td>
                  {mode === "district" && <td style={{ textAlign: "right" }}>{r.communes}</td>}
                  <td style={{ textAlign: "right" }}>{r.days}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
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
