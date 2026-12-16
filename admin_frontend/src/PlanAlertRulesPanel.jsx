import React, { useEffect, useMemo, useState } from "react";
import { Bell, BellSlash, FloppyDisk } from "@phosphor-icons/react";
import { sessionFetch } from "./dashboardSession.js";
import SearchableSelect from "./SearchableSelect.jsx";

export default function PlanAlertRulesPanel({ plan, channel }) {
  const endpoint = `/api/v1/admin/plans/alert-rules${channel === "horeca" ? "?channel=horeca" : ""}`;
  const [disabledAll, setDisabledAll] = useState(false);
  const [disabledDays, setDisabledDays] = useState([]);
  const [disabledEmps, setDisabledEmps] = useState([]);
  const [disabledEmpDays, setDisabledEmpDays] = useState({});
  const [selectedDay, setSelectedDay] = useState("All days");
  const [region, setRegion] = useState("All Regions");
  const [dealer, setDealer] = useState("All Dealers");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    setLoading(true);
    sessionFetch(endpoint)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Request failed (${r.status})`))))
      .then((d) => {
        if (!alive) return;
        setDisabledAll(Boolean(d.disabled_all));
        setDisabledDays(Array.isArray(d.disabled_days) ? d.disabled_days : []);
        setDisabledEmps(Array.isArray(d.disabled_employees) ? d.disabled_employees : []);
        setDisabledEmpDays(d.disabled_emp_days && typeof d.disabled_emp_days === "object" ? d.disabled_emp_days : {});
      })
      .catch((e) => {
        if (alive) setError(e.message || "Failed to load alert rules");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [endpoint]);

  const dates = useMemo(() => (Array.isArray(plan?.dates) ? plan.dates : []), [plan?.dates]);

  const soList = useMemo(() => {
    const byEmp = new Map();
    for (const row of plan?.items || []) {
      const v = row.values || {};
      const emp = String(v["employee id"] || "").trim();
      if (!emp) continue;
      if (!byEmp.has(emp)) {
        byEmp.set(emp, {
          employee_id: emp,
          name: String(v["sale name"] || "").trim() || emp,
          region: String(v.region || "").trim().toUpperCase(),
          dealer: String(v.dealer || "").trim().toUpperCase(),
          communes: 0,
        });
      }
      byEmp.get(emp).communes += 1;
    }
    return [...byEmp.values()].sort(
      (a, b) => a.region.localeCompare(b.region) || a.dealer.localeCompare(b.dealer) || a.name.localeCompare(b.name)
    );
  }, [plan?.items]);

  const regionOptions = useMemo(() => [...new Set(soList.map((x) => x.region).filter(Boolean))].sort(), [soList]);
  const dealerOptions = useMemo(
    () => [...new Set(soList.filter((x) => region === "All Regions" || x.region === region).map((x) => x.dealer).filter(Boolean))].sort(),
    [soList, region]
  );

  const visibleSos = useMemo(() => {
    const q = search.trim().toLowerCase();
    return soList.filter((s) => {
      if (region !== "All Regions" && s.region !== region) return false;
      if (dealer !== "All Dealers" && s.dealer !== dealer) return false;
      if (!q) return true;
      return `${s.employee_id} ${s.name} ${s.region} ${s.dealer}`.toLowerCase().includes(q);
    });
  }, [soList, region, dealer, search]);

  const disabledDaySet = useMemo(() => new Set(disabledDays), [disabledDays]);
  const disabledEmpSet = useMemo(() => new Set(disabledEmps), [disabledEmps]);

  const toggleDay = (day) => {
    setNotice("");
    setDisabledDays((prev) => (prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort()));
  };

  const toggleSo = (empId) => {
    setNotice("");
    if (selectedDay === "All days") {
      setDisabledEmps((prev) => (prev.includes(empId) ? prev.filter((e) => e !== empId) : [...prev, empId].sort()));
    } else {
      const k = `${empId}:${selectedDay}`;
      setDisabledEmpDays((prev) => {
        const next = { ...prev };
        if (next[k]) delete next[k];
        else next[k] = true;
        return next;
      });
    }
  };

  const persistRules = async (nextAll = disabledAll) => {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const res = await sessionFetch(endpoint, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disabled_all: Boolean(nextAll),
          disabled_days: disabledDays,
          disabled_employees: disabledEmps,
          disabled_emp_days: disabledEmpDays,
        }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.detail || `Save failed (${res.status})`);
      }
      setDisabledAll(Boolean(nextAll));
      setNotice(
        nextAll
          ? "⏸️ Plan Tracking STOPPED — Wrong_Plan checks and alerts are paused for all SOs."
          : `✅ Plan Tracking ACTIVE (${disabledDays.length} muted days · ${disabledEmps.length} muted SOs · ${Object.keys(disabledEmpDays).length} SO-day overrides).`
      );
    } catch (e) {
      setError(e.message || "Failed to save alert rules");
    } finally {
      setSaving(false);
    }
  };

  const saveRules = () => persistRules(disabledAll);
  const toggleStopTracking = () => persistRules(!disabledAll);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="section-title">
        <div>
          <h2>Wrong_Plan Alert Control (By Day &amp; By SO)</h2>
          <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
            Turn Plan tracking &amp; Wrong_Plan Telegram alerts ON or OFF globally, or for specific dates / Sales Officers.
          </p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            disabled={saving || loading}
            onClick={toggleStopTracking}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "8px 14px",
              borderRadius: 10,
              border: disabledAll ? "1px solid #16a34a" : "1px solid #dc2626",
              background: disabledAll ? "#16a34a" : "#dc2626",
              color: "#fff",
              fontSize: 13,
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            {disabledAll ? <Bell size={16} weight="bold" /> : <BellSlash size={16} weight="bold" />}
            <span>{saving ? "Updating…" : disabledAll ? "Resume Plan Tracking" : "Stop Plan Tracking"}</span>
          </button>
          <button type="button" className="primary" disabled={saving || loading} onClick={saveRules} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <FloppyDisk size={16} weight="bold" />
            <span>{saving ? "Saving…" : "Save Alert Rules"}</span>
          </button>
        </div>
      </div>

      {disabledAll && (
        <div style={{ padding: "10px 14px", borderRadius: 10, background: "#fef2f2", border: "1px solid #fca5a5", color: "#991b1b", fontSize: 13, fontWeight: 600 }}>
          ⏸️ Plan Tracking is currently STOPPED — SO check-ins will NOT be flagged as Wrong Plan and no Wrong_Plan Telegram alerts will be sent until you click <b>Resume Plan Tracking</b>.
        </div>
      )}

      {error && (
        <p className="api-error" role="alert">
          {error}
        </p>
      )}
      {notice && <p className="api-success">{notice}</p>}

      <div className="panel" style={{ padding: 16 }}>
        <h3 style={{ margin: "0 0 10px", fontSize: 14 }}>1. Alert ON / OFF by Date (Click a day to toggle)</h3>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {dates.slice(-21).map((day) => {
            const muted = disabledDaySet.has(day);
            return (
              <button
                key={day}
                type="button"
                onClick={() => toggleDay(day)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "6px 10px",
                  borderRadius: 9,
                  border: muted ? "1px solid #fca5a5" : "1px solid #a7f3d0",
                  background: muted ? "#fef2f2" : "#ecfdf5",
                  color: muted ? "#b91c1c" : "#047857",
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {muted ? <BellSlash size={14} weight="bold" /> : <Bell size={14} weight="bold" />}
                <span>{day}</span>
                <span style={{ fontSize: 10.5, opacity: 0.85 }}>{muted ? "OFF" : "ON"}</span>
              </button>
            );
          })}
          {!dates.length && <span className="muted">Upload a Plan Sale workbook to see dates.</span>}
        </div>
      </div>

      <div className="panel plan-filter-tools">
        <label className="field">
          <span>Apply SO Alert Scope</span>
          <SearchableSelect placeholder="Search date…" value={selectedDay} onChange={(e) => setSelectedDay(e.target.value)}>
            <option value="All days">All days (Global per SO)</option>
            {dates.map((d) => (
              <option key={d} value={d}>
                Specific date: {d}
              </option>
            ))}
          </SearchableSelect>
        </label>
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
            {regionOptions.map((r) => (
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
        <label className="field plan-search">
          <span>Search SO</span>
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Employee ID, name, dealer…" />
        </label>
      </div>

      <div className="panel table-wrap">
        <div className="panel-head">
          <h2>
            2. Alert ON / OFF by SO ({visibleSos.length} SOs · {selectedDay === "All days" ? "All Days" : selectedDay})
          </h2>
        </div>
        <table className="data-table">
          <thead>
            <tr>
              <th>Region</th>
              <th>Dealer</th>
              <th>Employee ID</th>
              <th>Sale Name</th>
              <th>Plan Communes</th>
              <th>Wrong_Plan Alert ({selectedDay})</th>
            </tr>
          </thead>
          <tbody>
            {visibleSos.map((so) => {
              const globalMuted = disabledEmpSet.has(so.employee_id);
              const dayMuted = selectedDay !== "All days" && disabledDaySet.has(selectedDay);
              const empDayMuted = selectedDay !== "All days" && Boolean(disabledEmpDays[`${so.employee_id}:${selectedDay}`]);
              const isMuted = selectedDay === "All days" ? globalMuted : globalMuted || dayMuted || empDayMuted;
              return (
                <tr key={so.employee_id}>
                  <td>{so.region}</td>
                  <td>{so.dealer}</td>
                  <td>{so.employee_id}</td>
                  <td style={{ fontWeight: 600 }}>{so.name}</td>
                  <td>{so.communes}</td>
                  <td>
                    <button
                      type="button"
                      onClick={() => toggleSo(so.employee_id)}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                        padding: "5px 12px",
                        borderRadius: 999,
                        border: isMuted ? "1px solid #fca5a5" : "1px solid #86efac",
                        background: isMuted ? "#fee2e2" : "#dcfce7",
                        color: isMuted ? "#b91c1c" : "#15803d",
                        fontSize: 12,
                        fontWeight: 700,
                        cursor: "pointer",
                      }}
                    >
                      {isMuted ? <BellSlash size={14} weight="bold" /> : <Bell size={14} weight="bold" />}
                      <span>
                        {isMuted
                          ? globalMuted
                            ? "Alert OFF (All Days)"
                            : dayMuted
                            ? "Alert OFF (Day Muted)"
                            : `Alert OFF (${selectedDay})`
                          : "Alert ON"}
                      </span>
                    </button>
                  </td>
                </tr>
              );
            })}
            {visibleSos.length === 0 && (
              <tr>
                <td colSpan={6} className="empty">
                  No matching SOs found.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
