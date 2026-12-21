import React, { useEffect, useMemo, useState } from "react";
import { DownloadSimple, ArrowCounterClockwise } from "@phosphor-icons/react";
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

function monthStartIso(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-\d{2}$/);
  return m ? `${m[1]}-${m[2]}-01` : iso;
}

function formatMonthLabel(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-\d{2}$/);
  if (!m) return iso || "";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mi = Math.max(0, Math.min(11, Number(m[2]) - 1));
  return `${months[mi]}-${m[1].slice(2)}`;
}

function enumerateDays(startIso, endIso) {
  const out = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startIso) || !/^\d{4}-\d{2}-\d{2}$/.test(endIso)) return out;
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const startDt = new Date(`${startIso}T00:00:00Z`);
  const endDt = new Date(`${endIso}T00:00:00Z`);
  if (Number.isNaN(startDt.getTime()) || Number.isNaN(endDt.getTime()) || endDt < startDt) return out;
  const cur = new Date(startDt.getTime());
  let guard = 0;
  while (cur <= endDt && guard < 62) {
    const iso = cur.toISOString().slice(0, 10);
    const wd = weekdays[cur.getUTCDay()];
    const dayNum = cur.getUTCDate();
    out.push({ iso, wd, dayNum, isWeekend: wd === "Sat" || wd === "Sun" });
    cur.setUTCDate(cur.getUTCDate() + 1);
    guard += 1;
  }
  return out;
}

function normCode(v) {
  const s = String(v || "").replace(/\.0$/, "").replace(/\D+/g, "").trim();
  return s ? s.replace(/^0+/, "") || "0" : "";
}

function normCode6(v) {
  const s = String(v || "").replace(/\.0$/, "").trim();
  return s && /^\d+$/.test(s) ? s.padStart(6, "0") : s;
}

function normName(v) {
  return String(v || "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\b(sangkat|khum|commune|krong|khan|district|province|city)\b/g, "")
    .replace(/[^a-z0-9\u1780-\u17ff]+/g, " ")
    .trim();
}

function normPersonKey(v) {
  return String(v || "").trim().toLowerCase().replace(/\s+/g, " ");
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
let PRIORITY516_CACHE = null;

export default function PerformanceLocationPage({ onSwitchSubPage }) {
  const today = todayIct();
  const [start, setStart] = useState(() => monthStartIso(today));
  const [end, setEnd] = useState(today);
  const [region, setRegion] = useState("All Regions");
  const [dealer, setDealer] = useState("All Dealers");
  const [positionFilter, setPositionFilter] = useState("All Positions");
  const [search, setSearch] = useState("");
  const [viewMode, setViewMode] = useState("matrix"); // matrix | detail

  const [data, setData] = useState(null);
  const [rosterItems, setRosterItems] = useState([]);
  const [communesPoly, setCommunesPoly] = useState(COMMUNES_CACHE);
  const [p516Data, setP516Data] = useState(PRIORITY516_CACHE);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [pageIdx, setPageIdx] = useState(1);
  const pageSize = 50;

  useEffect(() => {
    let alive = true;
    if (!COMMUNES_CACHE) {
      fetch("/static/cambodia-communes.json?v=20261203-mh2")
        .then((r) => (r.ok ? r.json() : null))
        .then((arr) => {
          if (alive && Array.isArray(arr)) {
            COMMUNES_CACHE = arr;
            setCommunesPoly(arr);
          }
        })
        .catch(() => {});
    }
    if (!PRIORITY516_CACHE) {
      fetch("/static/commune-priority-516.json")
        .then((r) => (r.ok ? r.json() : null))
        .then((obj) => {
          if (alive && obj) {
            PRIORITY516_CACHE = obj;
            setP516Data(obj);
          }
        })
        .catch(() => {});
    }
    sessionFetch("/api/v1/admin/roster")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (alive && Array.isArray(d?.items)) setRosterItems(d.items);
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

  const p516Index = useMemo(() => {
    const codes = new Set();
    const provComm = new Set();
    const commOnly = new Set();
    const items = Array.isArray(p516Data?.items) ? p516Data.items : Array.isArray(p516Data) ? p516Data : [];
    for (const it of items) {
      const c = normCode(it?.com_code || it?.code || it?.c);
      if (c) codes.add(c);
      const p = normName(it?.province || it?.p);
      const cm = normName(it?.commune || it?.n);
      if (p && cm) provComm.add(`${p}|${cm}`);
      if (cm) commOnly.add(cm);
    }
    return { codes, provComm, commOnly };
  }, [p516Data]);

  const isOnPlan516 = useMemo(() => {
    return (comCode, province, commune) => {
      const c = normCode(comCode);
      if (c && p516Index.codes.has(c)) return true;
      const p = normName(province);
      const cm = normName(commune);
      if (p && cm && p516Index.provComm.has(`${p}|${cm}`)) return true;
      if (cm && p516Index.commOnly.has(cm)) return true;
      return false;
    };
  }, [p516Index]);

  const mhByCode = useMemo(() => {
    const m = new Map();
    for (const rec of communesPoly || []) {
      if (rec.c && rec.mh) m.set(normCode6(rec.c), rec.mh);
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

  const rosterLookup = useMemo(() => {
    const byEmp = new Map();
    const byFull = new Map();
    const byName = new Map();
    const activeGt = [];
    // Prefer exact active GT SO/SS roster returned by /api/v1/admin/performance (244 SOs)
    // Fall back to /api/v1/admin/roster only if performance individuals are not yet loaded.
    const sourceList =
      Array.isArray(data?.individuals) && data.individuals.length > 0 ? data.individuals : rosterItems;
    for (const it of sourceList) {
      if (it.active === false) continue;
      const pos = String(it.position || "SO").trim().toUpperCase();
      if (pos !== "SO" && pos !== "SS") continue;
      const emp = String(it.employee_id || "").trim().toUpperCase();
      const name = String(it.real_name || "").trim();
      const reg = String(it.region || "").trim().toUpperCase();
      const dlr = String(it.dealer || "").trim().toUpperCase();
      if (!reg) continue;
      if (emp && byEmp.has(emp)) continue;
      const rec = { employee_id: emp, name: name || emp, region: reg, dealer: dlr || "—", position: pos };
      activeGt.push(rec);
      if (emp) byEmp.set(emp, rec);
      const nk = normPersonKey(name);
      if (nk && reg && dlr) byFull.set(`${reg}|${dlr}|${nk}`, rec);
      if (nk && !byName.has(nk)) byName.set(nk, rec);
    }
    return { byEmp, byFull, byName, activeGt };
  }, [data?.individuals, rosterItems]);

  // Enriched commune-level rows
  const enrichedRows = useMemo(() => {
    const raw = data?.commune_visits || [];
    const merged = new Map();
    for (const r of raw) {
      const hit = locateOfficial(r.lat, r.lon);
      const prov = hit?.p || r.province || "—";
      const dist = hit?.d || r.district || "—";
      const commActual = hit?.n || r.commune_actual || "—";
      const commCode = hit?.c ? normCode6(hit.c) : normCode6(r.commune_code);
      const mhActual = hit?.mh || mhByCode.get(commCode) || mhByName.get(String(commActual).toLowerCase()) || "—";
      const empRaw = String(r.employee_id || "").trim().toUpperCase();
      const regRaw = String(r.region || "").trim().toUpperCase();
      const dlrRaw = String(r.dealer || "").trim().toUpperCase();
      const nk = normPersonKey(r.name);
      const ros =
        (empRaw && rosterLookup.byEmp.get(empRaw)) ||
        (nk && regRaw && dlrRaw && rosterLookup.byFull.get(`${regRaw}|${dlrRaw}|${nk}`)) ||
        (nk && rosterLookup.byName.get(nk)) ||
        null;

      // Match Master Sale GT: exclude non-roster / unregistered Telegram IDs (ID = "—")
      if (rosterLookup.activeGt.length > 0 && !ros) continue;

      const empId = ros?.employee_id || empRaw || "—";
      const position = ros?.position || "SO";
      const reg = ros?.region || regRaw || "—";
      const dlr = ros?.dealer || dlrRaw || "—";
      const name = ros?.name || r.name || "—";

      const onPlan =
        isOnPlan516(hit?.c, prov, commActual) ||
        isOnPlan516(r.commune_code, r.province, r.commune_actual);

      const key = `${r.date}|${empId !== "—" ? empId : name}|${reg}|${dlr}|${commCode || commActual}`.toLowerCase();
      let cur = merged.get(key);
      if (!cur) {
        cur = {
          date: r.date || start,
          employee_id: empId,
          name,
          position,
          region: reg,
          dealer: dlr,
          province: prov,
          district: dist,
          commune_actual: commActual,
          commune_code: commCode,
          mh_actual: mhActual,
          on_plan: onPlan,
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
  }, [data, locateOfficial, mhByCode, mhByName, isOnPlan516, rosterLookup, start]);

  const days = useMemo(() => enumerateDays(start, end), [start, end]);
  const monthLabel = useMemo(() => formatMonthLabel(start), [start]);

  // Build Daily Matrix rows: 1 row per SO/SS with per-day { total, onPlan, wrongPlan }
  const matrixData = useMemo(() => {
    const byPerson = new Map();

    // Seed with active Master Sale GT roster so all SO/SS appear cleanly
    for (const ros of rosterLookup.activeGt) {
      if (region !== "All Regions" && ros.region !== region) continue;
      if (dealer !== "All Dealers" && ros.dealer !== dealer) continue;
      const key = ros.employee_id || `${ros.region}|${ros.dealer}|${normPersonKey(ros.name)}`;
      if (!byPerson.has(key)) {
        byPerson.set(key, {
          key,
          region: ros.region,
          dealer: ros.dealer,
          employee_id: ros.employee_id || "—",
          name: ros.name,
          position: ros.position,
          totalVisit: 0,
          totalOnPlan: 0,
          totalWrongPlan: 0,
          byDay: {},
        });
      }
    }

    for (const r of enrichedRows) {
      if (region !== "All Regions" && r.region !== region) continue;
      if (dealer !== "All Dealers" && r.dealer !== dealer) continue;
      const key = r.employee_id && r.employee_id !== "—" ? r.employee_id : `${r.region}|${r.dealer}|${normPersonKey(r.name)}`;
      let row = byPerson.get(key);
      if (!row) {
        if (rosterLookup.activeGt.length > 0) continue; // Keep active Master Sale GT roster only
        row = {
          key,
          region: r.region,
          dealer: r.dealer,
          employee_id: r.employee_id || "—",
          name: r.name,
          position: r.position || "SO",
          totalVisit: 0,
          totalOnPlan: 0,
          totalWrongPlan: 0,
          byDay: {},
        };
        byPerson.set(key, row);
      }
      const v = Number(r.visits || 0);
      if (!row.byDay[r.date]) row.byDay[r.date] = { total: 0, onPlan: 0, wrongPlan: 0 };
      row.byDay[r.date].total += v;
      row.totalVisit += v;
      if (r.on_plan) {
        row.byDay[r.date].onPlan += v;
        row.totalOnPlan += v;
      } else {
        row.byDay[r.date].wrongPlan += v;
        row.totalWrongPlan += v;
      }
    }

    const q = search.trim().toLowerCase();
    const rows = [...byPerson.values()]
      .filter((r) => {
        if (positionFilter !== "All Positions" && r.position !== positionFilter) return false;
        if (q) {
          const hay = `${r.region} ${r.dealer} ${r.employee_id} ${r.name} ${r.position}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          a.region.localeCompare(b.region, undefined, { numeric: true }) ||
          a.dealer.localeCompare(b.dealer, undefined, { numeric: true }) ||
          a.name.localeCompare(b.name)
      );

    let grandTotal = 0;
    let grandOnPlan = 0;
    let grandWrongPlan = 0;
    const dayTotals = {};
    for (const d of days) dayTotals[d.iso] = { total: 0, onPlan: 0, wrongPlan: 0 };
    for (const r of rows) {
      grandTotal += r.totalVisit;
      grandOnPlan += r.totalOnPlan;
      grandWrongPlan += r.totalWrongPlan;
      for (const d of days) {
        const cell = r.byDay[d.iso];
        if (cell) {
          dayTotals[d.iso].total += cell.total;
          dayTotals[d.iso].onPlan += cell.onPlan;
          dayTotals[d.iso].wrongPlan += cell.wrongPlan;
        }
      }
    }

    return { rows, grandTotal, grandOnPlan, grandWrongPlan, dayTotals };
  }, [rosterLookup.activeGt, enrichedRows, region, dealer, positionFilter, search, days]);

  const dealerOptions = useMemo(() => {
    const s = new Set();
    for (const ros of rosterLookup.activeGt) {
      if (region === "All Regions" || ros.region === region) s.add(ros.dealer);
    }
    for (const r of enrichedRows) {
      if (region === "All Regions" || r.region === region) s.add(r.dealer);
    }
    return [...s].filter(Boolean).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }, [rosterLookup.activeGt, enrichedRows, region]);

  const filteredDetail = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enrichedRows.filter((r) => {
      if (positionFilter !== "All Positions" && r.position !== positionFilter) return false;
      if (!q) return true;
      return [r.date, r.employee_id, r.name, r.position, r.region, r.dealer, r.province, r.district, r.commune_actual, r.reason]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [enrichedRows, positionFilter, search]);

  useEffect(() => {
    setPageIdx(1);
  }, [start, end, region, dealer, positionFilter, search, viewMode]);

  const pageCount = Math.max(1, Math.ceil(filteredDetail.length / pageSize));
  const safePage = Math.min(pageIdx, pageCount);
  const pageDetailRows = filteredDetail.slice((safePage - 1) * pageSize, safePage * pageSize);

  const onPlanPct = matrixData.grandTotal ? ((matrixData.grandOnPlan / matrixData.grandTotal) * 100).toFixed(1) : "0.0";

  const exportExcel = () => {
    const totalCols = 6 + days.length * 3;
    const merges = [
      [1, 1, 1, 5], // Orange Month Banner (Dec-26)
    ];

    // Row 1: Orange Month Banner (A1:E1), Gray spacer (F1), Weekday headers (merged 3 cols per day)
    const row1 = [
      { v: monthLabel, bg: "#ED7D31", color: "#000000", bold: true, size: 14, align: "center" },
      { v: "", bg: "#ED7D31" },
      { v: "", bg: "#ED7D31" },
      { v: "", bg: "#ED7D31" },
      { v: "", bg: "#ED7D31" },
      { v: "", bg: "#A5A5A5" },
    ];
    // Row 2: Region..Total Visit (Light Green #E2EFDA), Day numbers (Light Blue #D9E1F2, merged 3 cols per day)
    const row2 = [
      { v: "Region", bg: "#E2EFDA", color: "#000000", bold: true, align: "center" },
      { v: "Dealer", bg: "#E2EFDA", color: "#000000", bold: true, align: "center" },
      { v: "ID", bg: "#E2EFDA", color: "#000000", bold: true, align: "center" },
      { v: "Name", bg: "#E2EFDA", color: "#000000", bold: true, align: "center" },
      { v: "Position", bg: "#E2EFDA", color: "#000000", bold: true, align: "center" },
      { v: "Total Visit", bg: "#E2EFDA", color: "#000000", bold: true, align: "center" },
    ];
    // Row 3: Grand Total in F3 + Per-day sub-headers (Total Visit, On Plan, Wrong Plan) on #FFF2CC
    const row3 = [
      { v: "", bg: "#E2EFDA" },
      { v: "", bg: "#E2EFDA" },
      { v: "", bg: "#E2EFDA" },
      { v: "", bg: "#E2EFDA" },
      { v: "", bg: "#E2EFDA" },
      { v: matrixData.grandTotal, bg: "#E2EFDA", color: "#000000", bold: true, align: "center", numFmt: "int" },
    ];

    days.forEach((d, idx) => {
      const c1 = 7 + idx * 3;
      merges.push([1, c1, 1, c1 + 2]);
      merges.push([2, c1, 2, c1 + 2]);
      const wdBg = d.isWeekend ? "#FCE4D6" : "#FFFFFF";
      row1.push(
        { v: d.wd, bg: wdBg, color: "#000000", bold: true, align: "center" },
        { v: "", bg: wdBg },
        { v: "", bg: wdBg }
      );
      row2.push(
        { v: d.dayNum, bg: "#D9E1F2", color: "#000000", bold: true, align: "center", numFmt: "int" },
        { v: "", bg: "#D9E1F2" },
        { v: "", bg: "#D9E1F2" }
      );
      row3.push(
        { v: "Total Visit", bg: "#FFF2CC", color: "#C00000", bold: true, align: "center" },
        { v: "On Plan", bg: "#FFF2CC", color: "#15803D", bold: true, align: "center" },
        { v: "Wrong Plan", bg: "#FFF2CC", color: "#0070C0", bold: true, align: "center" }
      );
    });

    const bodyRows = matrixData.rows.map((r, i) => {
      const bg = i % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
      const cells = [
        { v: r.region, bg, color: "#156454", bold: true, align: "center" },
        { v: r.dealer, bg, color: "#0F2B46", bold: true, align: "center" },
        { v: r.employee_id, bg, color: "#475569", align: "center" },
        { v: r.name, bg, color: "#0F2B46", bold: true },
        { v: r.position, bg, color: "#334155", align: "center" },
        { v: r.totalVisit, bg: "#F0FDF4", color: "#0F2B46", bold: true, align: "center", numFmt: "int" },
      ];
      for (const d of days) {
        const c = r.byDay[d.iso];
        cells.push(
          { v: c?.total || 0, bg, color: c?.total ? "#C00000" : "#CBD5E1", bold: Boolean(c?.total), align: "center", numFmt: "int" },
          { v: c?.onPlan || 0, bg, color: c?.onPlan ? "#15803D" : "#CBD5E1", bold: Boolean(c?.onPlan), align: "center", numFmt: "int" },
          { v: c?.wrongPlan || 0, bg, color: c?.wrongPlan ? "#0070C0" : "#CBD5E1", bold: Boolean(c?.wrongPlan), align: "center", numFmt: "int" }
        );
      }
      return cells;
    });

    const footerRow = [
      { v: "Grand Total", bg: "#E2EFDA", color: "#000000", bold: true, align: "center" },
      { v: `${matrixData.rows.length} SO`, bg: "#E2EFDA", color: "#000000", bold: true, align: "center" },
      { v: "", bg: "#E2EFDA" },
      { v: `On Plan: ${matrixData.grandOnPlan.toLocaleString()} (${onPlanPct}%) | Wrong Plan: ${matrixData.grandWrongPlan.toLocaleString()}`, bg: "#E2EFDA", color: "#0F2B46", bold: true },
      { v: "", bg: "#E2EFDA" },
      { v: matrixData.grandTotal, bg: "#E2EFDA", color: "#000000", bold: true, align: "center", numFmt: "int" },
    ];
    for (const d of days) {
      const dt = matrixData.dayTotals[d.iso] || { total: 0, onPlan: 0, wrongPlan: 0 };
      footerRow.push(
        { v: dt.total, bg: "#FFF2CC", color: "#C00000", bold: true, align: "center", numFmt: "int" },
        { v: dt.onPlan, bg: "#DCFCE7", color: "#15803D", bold: true, align: "center", numFmt: "int" },
        { v: dt.wrongPlan, bg: "#DBEAFE", color: "#0070C0", bold: true, align: "center", numFmt: "int" }
      );
    }

    const colWidths = [9, 10, 12, 24, 10, 12];
    for (let i = 0; i < days.length; i++) colWidths.push(10, 9, 11);

    // Sheet 2: Commune Detail
    const detHeaders = ["#", "Date", "Region", "Dealer", "ID", "Name", "Position", "Province", "District", "Commune", "Status (516)", "Visit Count", "Reason"];
    const detRows = [
      [{ v: `Count Visit by Commune Detail (${start} to ${end})`, bg: "#156454", color: "#FFFFFF", bold: true, size: 12 }, ...Array(12).fill({ v: "", bg: "#156454" })],
      detHeaders.map((h) => ({ v: h, bg: "#156454", color: "#FFFFFF", bold: true, align: "center" })),
      ...filteredDetail.map((r, i) => {
        const bg = i % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
        return [
          { v: i + 1, bg, align: "center", numFmt: "int" },
          { v: r.date, bg, align: "center" },
          { v: r.region, bg, color: "#156454", bold: true, align: "center" },
          { v: r.dealer, bg, color: "#0F2B46", bold: true, align: "center" },
          { v: r.employee_id, bg, color: "#475569", align: "center" },
          { v: r.name, bg, bold: true },
          { v: r.position, bg, align: "center" },
          { v: r.province, bg },
          { v: r.district, bg },
          { v: r.commune_actual, bg, bold: true },
          { v: r.on_plan ? "On Plan" : "Wrong Plan", bg: r.on_plan ? "#DCFCE7" : "#DBEAFE", color: r.on_plan ? "#15803D" : "#0070C0", bold: true, align: "center" },
          { v: r.visits, bg: "#F0FDF4", color: "#15803D", bold: true, align: "center", numFmt: "int" },
          { v: r.reason, bg, color: "#475569" },
        ];
      }),
    ];

    downloadXlsx(`Count_Visit_by_Commune_${monthLabel}_${start}_${end}.xlsx`, [
      {
        name: `${monthLabel} Daily Matrix`,
        rows: [row1, row2, row3, ...bodyRows, footerRow],
        merges,
        colWidths,
        freeze: { rows: 3, cols: 6 },
      },
      {
        name: "Commune Detail",
        rows: detRows,
        merges: [[1, 1, 1, 13]],
        colWidths: [6, 12, 9, 10, 12, 22, 9, 16, 18, 22, 14, 12, 28],
        freeze: { rows: 2, cols: 0 },
      },
    ]);
  };

  function clearFilters() {
    setRegion("All Regions");
    setDealer("All Dealers");
    setPositionFilter("All Positions");
    setSearch("");
  }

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
          <h2 className="sa-perf-title">Count Visit by Commune · Daily On Plan / Wrong Plan Matrix</h2>
          <p className="sa-perf-sub">
            Daily SO visit matrix by Region, Dealer, ID, Name &amp; Position — split into Total Visit, On Plan (516 Communes) and Wrong Plan per day.
          </p>
        </div>
        <div className="sa-perf-controls">
          <div className="reason-view-tabs" role="tablist">
            <button type="button" className={viewMode === "matrix" ? "selected" : ""} onClick={() => setViewMode("matrix")}>
              Daily Matrix ({matrixData.rows.length})
            </button>
            <button type="button" className={viewMode === "detail" ? "selected" : ""} onClick={() => setViewMode("detail")}>
              Commune Detail ({filteredDetail.length.toLocaleString()})
            </button>
          </div>
          <label className="sa-date-pill">
            <span>From Date</span>
            <input type="date" value={start} max={end} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label className="sa-date-pill">
            <span>To Date</span>
            <input type="date" value={end} min={start} max={today} onChange={(e) => setEnd(e.target.value)} />
          </label>
          <button type="button" className="sa-btn-emerald" onClick={exportExcel} disabled={loading || !matrixData.rows.length}>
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

      {/* KPI Strip */}
      <div className="metrics" style={{ marginBottom: 14 }}>
        <div className="metric-card">
          <span>Total Visit ({monthLabel})</span>
          <strong style={{ color: "#c00000" }}>{matrixData.grandTotal.toLocaleString()}</strong>
        </div>
        <div className="metric-card">
          <span>On Plan (516 Communes)</span>
          <strong style={{ color: "#15803d" }}>
            {matrixData.grandOnPlan.toLocaleString()} <small style={{ fontSize: 12, fontWeight: 700 }}>({onPlanPct}%)</small>
          </strong>
        </div>
        <div className="metric-card">
          <span>Wrong Plan (Outside 516)</span>
          <strong style={{ color: "#0070c0" }}>{matrixData.grandWrongPlan.toLocaleString()}</strong>
        </div>
        <div className="metric-card">
          <span>Sales Team · Days</span>
          <strong>
            {matrixData.rows.length} SO · {days.length}d
          </strong>
        </div>
      </div>

      {/* Filter Bar */}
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
          <span>Position</span>
          <select value={positionFilter} onChange={(e) => setPositionFilter(e.target.value)}>
            <option>All Positions</option>
            <option value="SO">SO</option>
            <option value="SS">SS</option>
          </select>
        </label>
        <label className="field plan-search">
          <span>Search ID / Name / Dealer</span>
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Employee ID, Name, Dealer..." />
        </label>
        <button
          type="button"
          className="secondary"
          onClick={clearFilters}
          style={{ height: 36, alignSelf: "end", display: "inline-flex", alignItems: "center", gap: 5 }}
        >
          <ArrowCounterClockwise size={14} /> Clear
        </button>
      </div>

      {viewMode === "matrix" ? (
        <div className="panel table-wrap" style={{ padding: 0, overflow: "hidden" }}>
          <div style={{ overflowX: "auto", maxHeight: "68vh", width: "100%" }}>
            <table style={{ width: "max-content", minWidth: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                {/* Row 1: Orange Month Banner (Dec-26) + Gray Spacer + Weekday per Day */}
                <tr>
                  <th
                    colSpan={5}
                    style={{
                      background: "#ED7D31",
                      color: "#000000",
                      fontSize: 15,
                      fontWeight: 800,
                      textAlign: "center",
                      padding: "8px 10px",
                      border: "1px solid #334155",
                      position: "sticky",
                      left: 0,
                      top: 0,
                      zIndex: 4,
                    }}
                  >
                    {monthLabel}
                  </th>
                  <th
                    style={{
                      background: "#A5A5A5",
                      border: "1px solid #334155",
                      position: "sticky",
                      left: 390,
                      top: 0,
                      zIndex: 4,
                    }}
                  />
                  {days.map((d) => (
                    <th
                      key={`wd-${d.iso}`}
                      colSpan={3}
                      style={{
                        background: d.isWeekend ? "#FCE4D6" : "#FFFFFF",
                        color: "#000000",
                        fontWeight: 800,
                        textAlign: "center",
                        padding: "6px 8px",
                        border: "1px solid #94A3B8",
                        position: "sticky",
                        top: 0,
                        zIndex: 2,
                      }}
                    >
                      {d.wd}
                    </th>
                  ))}
                </tr>

                {/* Row 2: Region | Dealer | ID | Name | Position | Total Visit + Day Numbers */}
                <tr>
                  {[
                    { label: "Region", w: 56, left: 0 },
                    { label: "Dealer", w: 66, left: 56 },
                    { label: "ID", w: 86, left: 122 },
                    { label: "Name", w: 126, left: 208 },
                    { label: "Position", w: 56, left: 334 },
                    { label: "Total Visit", w: 78, left: 390 },
                  ].map((col) => (
                    <th
                      key={col.label}
                      style={{
                        background: "#E2EFDA",
                        color: "#000000",
                        fontWeight: 800,
                        textAlign: "center",
                        padding: "7px 6px",
                        minWidth: col.w,
                        width: col.w,
                        border: "1px solid #64748B",
                        position: "sticky",
                        left: col.left,
                        top: 34,
                        zIndex: 4,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {col.label}
                    </th>
                  ))}
                  {days.map((d) => (
                    <th
                      key={`day-${d.iso}`}
                      colSpan={3}
                      style={{
                        background: "#D9E1F2",
                        color: "#000000",
                        fontWeight: 800,
                        textAlign: "center",
                        padding: "7px 6px",
                        border: "1px solid #64748B",
                        position: "sticky",
                        top: 34,
                        zIndex: 2,
                      }}
                      title={d.iso}
                    >
                      {d.dayNum}
                    </th>
                  ))}
                </tr>

                {/* Row 3: Grand Total in Total Visit column + Total Visit / On Plan / Wrong Plan sub-headers */}
                <tr>
                  <th
                    colSpan={5}
                    style={{
                      background: "#E2EFDA",
                      color: "#0F2B46",
                      fontWeight: 700,
                      textAlign: "right",
                      padding: "5px 8px",
                      fontSize: 11,
                      border: "1px solid #64748B",
                      position: "sticky",
                      left: 0,
                      top: 66,
                      zIndex: 4,
                    }}
                  >
                    Grand Total
                  </th>
                  <th
                    style={{
                      background: "#E2EFDA",
                      color: "#000000",
                      fontWeight: 900,
                      textAlign: "center",
                      padding: "5px 6px",
                      border: "1px solid #64748B",
                      position: "sticky",
                      left: 390,
                      top: 66,
                      zIndex: 4,
                    }}
                  >
                    {matrixData.grandTotal.toLocaleString()}
                  </th>
                  {days.map((d) => (
                    <React.Fragment key={`sub-${d.iso}`}>
                      <th
                        style={{
                          background: "#FFF2CC",
                          color: "#C00000",
                          fontWeight: 800,
                          textAlign: "center",
                          padding: "5px 5px",
                          minWidth: 56,
                          border: "1px solid #94A3B8",
                          whiteSpace: "nowrap",
                          position: "sticky",
                          top: 66,
                          zIndex: 2,
                        }}
                      >
                        Total Visit
                      </th>
                      <th
                        style={{
                          background: "#FFF2CC",
                          color: "#15803D",
                          fontWeight: 800,
                          textAlign: "center",
                          padding: "5px 5px",
                          minWidth: 52,
                          border: "1px solid #94A3B8",
                          whiteSpace: "nowrap",
                          position: "sticky",
                          top: 66,
                          zIndex: 2,
                        }}
                      >
                        On Plan
                      </th>
                      <th
                        style={{
                          background: "#FFF2CC",
                          color: "#0070C0",
                          fontWeight: 800,
                          textAlign: "center",
                          padding: "5px 5px",
                          minWidth: 62,
                          border: "1px solid #94A3B8",
                          whiteSpace: "nowrap",
                          position: "sticky",
                          top: 66,
                          zIndex: 2,
                        }}
                      >
                        Wrong Plan
                      </th>
                    </React.Fragment>
                  ))}
                </tr>
              </thead>

              <tbody>
                {loading && !data ? (
                  <tr>
                    <td colSpan={6 + days.length * 3} style={{ padding: 24, textAlign: "center", color: "#64748b" }}>
                      Loading daily visit matrix…
                    </td>
                  </tr>
                ) : matrixData.rows.length === 0 ? (
                  <tr>
                    <td colSpan={6 + days.length * 3} style={{ padding: 24, textAlign: "center", color: "#64748b" }}>
                      No records match the current filters.
                    </td>
                  </tr>
                ) : (
                  matrixData.rows.map((r, idx) => {
                    const bg = idx % 2 === 0 ? "#FFFFFF" : "#F8FAFC";
                    return (
                      <tr key={r.key} style={{ background: bg }}>
                        <td style={{ padding: "5px 6px", textAlign: "center", fontWeight: 800, color: "#156454", border: "1px solid #E2E8F0", background: bg, position: "sticky", left: 0, zIndex: 1 }}>{r.region}</td>
                        <td style={{ padding: "5px 6px", textAlign: "center", fontWeight: 700, color: "#0F2B46", border: "1px solid #E2E8F0", background: bg, position: "sticky", left: 56, zIndex: 1 }}>{r.dealer}</td>
                        <td style={{ padding: "5px 6px", textAlign: "center", fontFamily: "monospace", color: "#475569", border: "1px solid #E2E8F0", background: bg, position: "sticky", left: 122, zIndex: 1 }}>{r.employee_id}</td>
                        <td style={{ padding: "5px 7px", fontWeight: 600, color: "#0F2B46", border: "1px solid #E2E8F0", background: bg, position: "sticky", left: 208, zIndex: 1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 126 }} title={r.name}>{r.name}</td>
                        <td style={{ padding: "5px 6px", textAlign: "center", color: "#334155", fontWeight: 600, border: "1px solid #E2E8F0", background: bg, position: "sticky", left: 334, zIndex: 1 }}>{r.position}</td>
                        <td style={{ padding: "5px 6px", textAlign: "center", fontWeight: 800, color: "#0F2B46", background: "#F0FDF4", border: "1px solid #CBD5E1", position: "sticky", left: 390, zIndex: 1 }}>{r.totalVisit.toLocaleString()}</td>
                        {days.map((d) => {
                          const cell = r.byDay[d.iso];
                          return (
                            <React.Fragment key={`${r.key}-${d.iso}`}>
                              <td style={{ padding: "5px 5px", textAlign: "center", border: "1px solid #E2E8F0", fontWeight: cell?.total ? 700 : 400, color: cell?.total ? "#C00000" : "#CBD5E1" }}>
                                {cell?.total || 0}
                              </td>
                              <td style={{ padding: "5px 5px", textAlign: "center", border: "1px solid #E2E8F0", fontWeight: cell?.onPlan ? 700 : 400, color: cell?.onPlan ? "#15803D" : "#CBD5E1" }}>
                                {cell?.onPlan || 0}
                              </td>
                              <td style={{ padding: "5px 5px", textAlign: "center", border: "1px solid #E2E8F0", fontWeight: cell?.wrongPlan ? 700 : 400, color: cell?.wrongPlan ? "#0070C0" : "#CBD5E1" }}>
                                {cell?.wrongPlan || 0}
                              </td>
                            </React.Fragment>
                          );
                        })}
                      </tr>
                    );
                  })
                )}
              </tbody>

              {matrixData.rows.length > 0 && (
                <tfoot>
                  <tr>
                    <td colSpan={5} style={{ padding: "7px 8px", fontWeight: 800, background: "#E2EFDA", color: "#000000", border: "1px solid #64748B", position: "sticky", left: 0, zIndex: 2 }}>
                      Grand Total ({matrixData.rows.length} SO)
                    </td>
                    <td style={{ padding: "7px 6px", textAlign: "center", fontWeight: 900, background: "#E2EFDA", color: "#000000", border: "1px solid #64748B", position: "sticky", left: 390, zIndex: 2 }}>
                      {matrixData.grandTotal.toLocaleString()}
                    </td>
                    {days.map((d) => {
                      const dt = matrixData.dayTotals[d.iso] || { total: 0, onPlan: 0, wrongPlan: 0 };
                      return (
                        <React.Fragment key={`ft-${d.iso}`}>
                          <td style={{ padding: "7px 5px", textAlign: "center", fontWeight: 800, background: "#FFF2CC", color: "#C00000", border: "1px solid #94A3B8" }}>
                            {dt.total.toLocaleString()}
                          </td>
                          <td style={{ padding: "7px 5px", textAlign: "center", fontWeight: 800, background: "#DCFCE7", color: "#15803D", border: "1px solid #94A3B8" }}>
                            {dt.onPlan.toLocaleString()}
                          </td>
                          <td style={{ padding: "7px 5px", textAlign: "center", fontWeight: 800, background: "#DBEAFE", color: "#0070C0", border: "1px solid #94A3B8" }}>
                            {dt.wrongPlan.toLocaleString()}
                          </td>
                        </React.Fragment>
                      );
                    })}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      ) : (
        <div className="panel table-wrap">
          <div className="panel-head">
            <h2>Commune Visit Detail ({filteredDetail.length.toLocaleString()} rows)</h2>
          </div>
          <div style={{ overflowX: "auto", width: "100%" }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th style={{ whiteSpace: "nowrap" }}>Date</th>
                  <th>Region</th>
                  <th>Dealer</th>
                  <th>ID</th>
                  <th style={{ whiteSpace: "nowrap" }}>Name</th>
                  <th>Position</th>
                  <th>Province</th>
                  <th>District</th>
                  <th style={{ whiteSpace: "nowrap" }}>Commune</th>
                  <th style={{ whiteSpace: "nowrap" }}>Status (516)</th>
                  <th style={{ whiteSpace: "nowrap" }}>Market Health</th>
                  <th style={{ textAlign: "right", whiteSpace: "nowrap" }}>Visit Count</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {pageDetailRows.length === 0 ? (
                  <tr>
                    <td colSpan={14} className="empty">No visit records match these filters.</td>
                  </tr>
                ) : (
                  pageDetailRows.map((r, idx) => (
                    <tr key={`${r.date}-${r.employee_id}-${r.commune_actual}-${idx}`}>
                      <td>{(safePage - 1) * pageSize + idx + 1}</td>
                      <td style={{ whiteSpace: "nowrap" }}>{r.date}</td>
                      <td style={{ fontWeight: 700, color: "#156454" }}>{r.region}</td>
                      <td style={{ fontWeight: 700 }}>{r.dealer}</td>
                      <td style={{ fontFamily: "monospace", color: "#475569" }}>{r.employee_id}</td>
                      <td style={{ whiteSpace: "nowrap", fontWeight: 600 }}>{r.name}</td>
                      <td>{r.position}</td>
                      <td style={{ whiteSpace: "nowrap" }}>{r.province}</td>
                      <td style={{ whiteSpace: "nowrap" }}>{r.district}</td>
                      <td style={{ whiteSpace: "nowrap", fontWeight: 600 }}>{r.commune_actual}</td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        <span
                          style={{
                            background: r.on_plan ? "#dcfce7" : "#dbeafe",
                            color: r.on_plan ? "#15803d" : "#0070c0",
                            padding: "2px 8px",
                            borderRadius: 999,
                            fontSize: 11.5,
                            fontWeight: 700,
                          }}
                        >
                          {r.on_plan ? "On Plan" : "Wrong Plan"}
                        </span>
                      </td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        <span style={{ ...mhBadgeStyle(r.mh_actual), padding: "2px 8px", borderRadius: 999, fontSize: 11.5, fontWeight: 700 }}>
                          {r.mh_actual}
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
          {filteredDetail.length > pageSize && (
            <div className="plan-pagination">
              <span>
                Page {safePage} of {pageCount} ({filteredDetail.length.toLocaleString()} rows)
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
      )}
    </section>
  );
}
