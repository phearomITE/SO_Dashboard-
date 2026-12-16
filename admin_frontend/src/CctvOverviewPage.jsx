import React, { useEffect, useMemo, useRef, useState } from "react";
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
  UploadSimple,
  DownloadSimple,
  Sun,
  SunHorizon,
  CaretDown,
  CaretRight,
  Wrench,
  Trash,
  ChartLineUp,
  Table,
  SquaresFour,
} from "@phosphor-icons/react";
import {
  ResponsiveContainer,
  ComposedChart,
  BarChart,
  Bar,
  Line,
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
import {
  buildMasterCodeIndex,
  canonicalBuCode,
  downloadDailyDetailTemplate,
  formatChartDateLabel,
  formatShortDate,
  matchDetailToMaster,
  normalizeDateIso,
  parseDailyAttendanceWorkbook,
} from "./cctvParser.js";

function makeBarBottomPillLabel(textColor = "#334155") {
  return function BarBottomPillLabel(props) {
    const { x, y, width, height, value } = props;
    if (value == null || value === 0 || !Number.isFinite(Number(x))) return null;
    const cx = Number(x) + Number(width || 0) / 2;
    const cy = Number(y) + Number(height || 0) - 10;
    const txt = Number(value).toLocaleString();
    const pillW = Math.max(34, txt.length * 6.5 + 10);
    return (
      <g>
        <rect
          x={cx - pillW / 2}
          y={cy - 9}
          width={pillW}
          height={17}
          rx={5}
          fill="#ffffff"
          stroke="#cbd5e1"
          strokeWidth={1}
        />
        <text
          x={cx}
          y={cy + 3}
          textAnchor="middle"
          fill={textColor}
          fontSize={10}
          fontWeight={800}
        >
          {txt}
        </text>
      </g>
    );
  };
}

function makeLineValueLabel(color, dy = -10) {
  return function LineValueLabel(props) {
    const { x, y, value } = props;
    if (value == null || !Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) return null;
    return (
      <text
        x={Number(x)}
        y={Number(y) + dy}
        textAnchor="middle"
        fill={color}
        fontSize={10.5}
        fontWeight={800}
      >
        {Number(value).toLocaleString()}
      </text>
    );
  };
}

function DailyProgressTooltip({ active, payload }) {
  if (!active || !payload || !payload.length) return null;
  const row = payload[0]?.payload;
  if (!row) return null;
  const uptime = row.total_cameras > 0 ? ((row.working / row.total_cameras) * 100).toFixed(2) : "0.00";
  return (
    <div
      style={{
        background: "#ffffff",
        border: "1px solid #d5e0ec",
        borderRadius: 10,
        padding: "9px 12px",
        boxShadow: "0 8px 24px rgba(15, 43, 70, 0.12)",
        fontSize: 12,
        minWidth: 195,
      }}
    >
      <div style={{ fontWeight: 800, color: "#0f2b46", marginBottom: 4, display: "flex", justifyContent: "space-between", gap: 10 }}>
        <span>{formatShortDate(row.date)}</span>
        <span
          style={{
            fontSize: 10.5,
            padding: "1px 6px",
            borderRadius: 999,
            background: row.shift === "afternoon" ? "#fff7ed" : "#eff6ff",
            color: row.shift === "afternoon" ? "#c2410c" : "#1d4ed8",
            fontWeight: 700,
          }}
        >
          {row.shift === "afternoon" ? "Afternoon (PM)" : "Morning (AM)"}
        </span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: "3px 14px", color: "#334155" }}>
        <span>Total Cameras:</span>
        <strong style={{ color: "#0f2b46" }}>{Number(row.total_cameras || 0).toLocaleString()}</strong>
        <span>Working:</span>
        <strong style={{ color: "#15803d" }}>{Number(row.working || 0).toLocaleString()}</strong>
        <span>Not Working:</span>
        <strong style={{ color: "#dc2626" }}>{Number(row.not_working || 0).toLocaleString()}</strong>
        <span>Uptime Rate:</span>
        <strong style={{ color: "#156454" }}>{uptime}%</strong>
        {row.detail_not_working > 0 && (
          <>
            <span>Detail Issues Logged:</span>
            <strong style={{ color: "#b45309" }}>{row.detail_not_working}</strong>
          </>
        )}
      </div>
      {row.reporter && (
        <div style={{ marginTop: 5, paddingTop: 4, borderTop: "1px solid #eef2f7", fontSize: 10.5, color: "#64748b" }}>
          Reporter: {row.reporter}
        </div>
      )}
    </div>
  );
}

export default function CctvOverviewPage({ onOpenMap }) {
  const [items, setItems] = useState([]);
  const [masterMeta, setMasterMeta] = useState({ source: "Master Data of CCTV(12.2026).xlsx", updated_at: null });
  const [loading, setLoading] = useState(true);

  // Daily Attendance (Morning / Afternoon) state
  const [attendanceReports, setAttendanceReports] = useState([]);
  const [attendanceLoading, setAttendanceLoading] = useState(true);
  const [selectedReportId, setSelectedReportId] = useState("LATEST");
  const [uploadShift, setUploadShift] = useState(() => (new Date().getHours() >= 12 ? "afternoon" : "morning"));
  const [uploadDateOverride, setUploadDateOverride] = useState("");
  const [uploadingDaily, setUploadingDaily] = useState(false);
  const [dailyNotice, setDailyNotice] = useState(null);
  const [chartShiftMode, setChartShiftMode] = useState("split"); // split | latest | morning | afternoon
  const [visibleSeries, setVisibleSeries] = useState(() => new Set(["total_cameras", "working", "not_working"]));
  const dailyFileInputRef = useRef(null);

  // Master Filters
  const [dateFilter, setDateFilter] = useState("ALL");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [deviceTypeFilter, setDeviceTypeFilter] = useState("ALL");
  const [buFilter, setBuFilter] = useState("ALL");
  const [subLocationFilter, setSubLocationFilter] = useState("ALL");
  const [assetCodeFilter, setAssetCodeFilter] = useState("");
  const [inspectedByFilter, setInspectedByFilter] = useState("ALL");
  const [provinceFilter, setProvinceFilter] = useState("ALL");
  const [districtFilter, setDistrictFilter] = useState("ALL");
  const [communeFilter, setCommuneFilter] = useState("ALL");

  // Sub-Location Health Summary UI state (horizontal pill tabs like Performance sub-pages)
  const [healthView, setHealthView] = useState("table"); // table | inspect | detail
  const [healthBuTab, setHealthBuTab] = useState("ALL");
  const [inspectSiteKey, setInspectSiteKey] = useState("");
  const [healthSort, setHealthSort] = useState("issues"); // issues | uptime | total | name
  const [issuesOnly, setIssuesOnly] = useState(false);
  const [showAllSites, setShowAllSites] = useState(false);
  const [detailSearch, setDetailSearch] = useState("");
  const [detailProblemFilter, setDetailProblemFilter] = useState("ALL");

  // Load Master CCTV dataset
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
            _date_norm: normalizeDateIso(it.inspection_date || it.reporting_date),
            _status_norm: String(it.status || "Unknown").trim(),
          }))
        );
        setMasterMeta({
          source: data?.source || "Master Data of CCTV(12.2026).xlsx",
          updated_at: data?.updated_at || null,
        });
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // Load Daily Attendance reports (Morning & Afternoon)
  useEffect(() => {
    let active = true;
    setAttendanceLoading(true);
    sessionFetch("/api/v1/admin/cctv/attendance")
      .then((res) => (res.ok ? res.json() : fetch("/static/cctv-attendance-seed.json").then((r) => r.json())))
      .catch(() => fetch("/static/cctv-attendance-seed.json").then((r) => r.json()))
      .then((data) => {
        if (!active) return;
        const list = Array.isArray(data?.reports) ? data.reports : [];
        setAttendanceReports(list);
      })
      .finally(() => {
        if (active) setAttendanceLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const masterCodeIndex = useMemo(() => buildMasterCodeIndex(items), [items]);

  // Active selected Daily Attendance report
  const activeDailyReport = useMemo(() => {
    if (!attendanceReports.length) return null;
    if (selectedReportId && selectedReportId !== "LATEST") {
      const found = attendanceReports.find((r) => r.id === selectedReportId);
      if (found) return found;
    }
    return attendanceReports[attendanceReports.length - 1];
  }, [attendanceReports, selectedReportId]);

  // Map Detail issues from active Daily Report by master asset_code & track any unmatched Detail rows
  const { dailyIssueByCode, unmatchedDailyDetails } = useMemo(() => {
    const map = new Map();
    const unmatched = [];
    if (!activeDailyReport?.details) return { dailyIssueByCode: map, unmatchedDailyDetails: unmatched };
    for (const d of activeDailyReport.details) {
      const matched = matchDetailToMaster(d, masterCodeIndex);
      if (matched?.asset_code) {
        map.set(matched.asset_code.toUpperCase(), d);
      } else {
        unmatched.push(d);
      }
      if (d.code_no) {
        map.set(String(d.code_no).trim().toUpperCase(), d);
      }
    }
    return { dailyIssueByCode: map, unmatchedDailyDetails: unmatched };
  }, [activeDailyReport, masterCodeIndex]);

  // Chart data for Daily Progress Visualization (Total Cameras, Working, Not Working)
  const dailyChartData = useMemo(() => {
    if (!attendanceReports.length) return [];
    let list = [...attendanceReports];
    if (chartShiftMode === "morning") {
      list = list.filter((r) => r.shift === "morning");
    } else if (chartShiftMode === "afternoon") {
      list = list.filter((r) => r.shift === "afternoon");
    } else if (chartShiftMode === "latest") {
      const byDate = new Map();
      for (const r of list) {
        const cur = byDate.get(r.date);
        if (!cur || r.shift === "afternoon") byDate.set(r.date, r);
      }
      list = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
    }
    return list.map((r) => {
      const shortDay = formatChartDateLabel(r.date);
      const shiftTag = r.shift === "afternoon" ? "PM" : "AM";
      const masterTotal = items.length > 0 ? items.length : Number(r.total_cameras || 0);
      const nwCount = Number(r.detail_not_working || r.not_working || 0);
      const wrkCount = Math.max(0, masterTotal - nwCount);
      return {
        ...r,
        total_cameras: masterTotal,
        working: wrkCount,
        not_working: nwCount,
        label: chartShiftMode === "split" ? `${shortDay} ${shiftTag}` : shortDay,
        uptime_pct: masterTotal > 0 ? Number(((wrkCount / masterTotal) * 100).toFixed(2)) : 0,
      };
    });
  }, [attendanceReports, chartShiftMode, items.length]);

  // Compare Morning vs Afternoon for the active report's date
  const activeDayShiftPair = useMemo(() => {
    if (!activeDailyReport) return { am: null, pm: null };
    const day = activeDailyReport.date;
    return {
      am: attendanceReports.find((r) => r.date === day && r.shift === "morning") || null,
      pm: attendanceReports.find((r) => r.date === day && r.shift === "afternoon") || null,
    };
  }, [attendanceReports, activeDailyReport]);

  // Effective items: Master starts 100% Working, then active Daily Report Detail issues mark Not Working cameras
  const effectiveItems = useMemo(() => {
    return items.map((it) => {
      const matchedDaily = it.asset_code ? dailyIssueByCode.get(it.asset_code.toUpperCase()) : null;
      return {
        ...it,
        _dailyIssue: matchedDaily || null,
        _status_norm: matchedDaily ? "Not Working" : "Working",
      };
    });
  }, [items, dailyIssueByCode]);

  const opts = useMemo(() => {
    const dates = new Set();
    const statuses = new Set();
    const deviceTypes = new Map();
    const bus = new Set();
    const subLocs = new Map();
    const inspectors = new Set();
    const provinces = new Set();
    const districts = new Set();
    const communes = new Set();
    for (const it of effectiveItems) {
      if (it._date_norm) dates.add(it._date_norm);
      if (it._status_norm) statuses.add(it._status_norm);
      if (it.device_type) deviceTypes.set(it.device_type, (deviceTypes.get(it.device_type) || 0) + 1);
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
      deviceTypes: [...deviceTypes.entries()].sort((a, b) => b[1] - a[1]),
      bus: [...bus].sort(),
      subLocations: [...subLocs.entries()].sort((a, b) => a[0].localeCompare(b[0])),
      inspectors: [...inspectors].sort(),
      provinces: [...provinces].sort(),
      districts: [...districts].sort(),
      communes: [...communes].sort(),
    };
  }, [effectiveItems, buFilter, provinceFilter, districtFilter]);

  const filtered = useMemo(() => {
    const q = assetCodeFilter.trim().toLowerCase();
    return effectiveItems.filter((it) => {
      if (dateFilter !== "ALL" && it._date_norm !== dateFilter) return false;
      if (statusFilter !== "ALL" && it._status_norm.toLowerCase() !== statusFilter.toLowerCase()) return false;
      if (deviceTypeFilter !== "ALL" && String(it.device_type || "").toLowerCase() !== deviceTypeFilter.toLowerCase()) return false;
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
  }, [effectiveItems, dateFilter, statusFilter, deviceTypeFilter, buFilter, subLocationFilter, inspectedByFilter, provinceFilter, districtFilter, communeFilter, assetCodeFilter]);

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
        key: sk,
        bu,
        sub_location: it.sub_location || it.location || "Unknown",
        province: it.province || "—",
        district: it.district || "—",
        commune: it.commune || "—",
        working: 0,
        notWorking: 0,
        total: 0,
        latestDate: "",
        cameras: [],
        dailyIssues: [],
      };
      sRec.total++;
      if (ok) sRec.working++;
      else sRec.notWorking++;
      if (it._date_norm && it._date_norm > sRec.latestDate) sRec.latestDate = it._date_norm;
      const matchedDaily = it.asset_code ? dailyIssueByCode.get(it.asset_code.toUpperCase()) : null;
      if (matchedDaily) sRec.dailyIssues.push(matchedDaily);
      sRec.cameras.push({ ...it, _dailyIssue: matchedDaily || null });
      bySite.set(sk, sRec);
    }

    const isScopeUnfiltered =
      dateFilter === "ALL" &&
      deviceTypeFilter === "ALL" &&
      buFilter === "ALL" &&
      subLocationFilter === "ALL" &&
      inspectedByFilter === "ALL" &&
      provinceFilter === "ALL" &&
      districtFilter === "ALL" &&
      communeFilter === "ALL" &&
      !assetCodeFilter.trim();

    const includeUnmatched =
      isScopeUnfiltered && (statusFilter === "ALL" || statusFilter.toLowerCase() === "not working");
    const extraUnmatched = includeUnmatched ? unmatchedDailyDetails.length : 0;
    let total = filtered.length;
    if (extraUnmatched > 0) {
      notWorking += extraUnmatched;
      if (statusFilter === "ALL") {
        working = Math.max(0, working - extraUnmatched);
      } else {
        total += extraUnmatched;
      }
    }

    const pct = total ? ((working / total) * 100).toFixed(1) : "0.0";
    const buData = [...byBu.values()].sort((a, b) => b.total - a.total);
    const provData = [...byProv.values()].sort((a, b) => b.total - a.total);
    const allSites = [...bySite.values()].map((s) => ({
      ...s,
      uptime: s.total ? (s.working / s.total) * 100 : 0,
      issueCount: Math.max(s.notWorking, s.dailyIssues.length),
    }));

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
      allSites,
      pieData,
    };
  }, [filtered, dailyIssueByCode, unmatchedDailyDetails, dateFilter, statusFilter, deviceTypeFilter, buFilter, subLocationFilter, inspectedByFilter, provinceFilter, districtFilter, communeFilter, assetCodeFilter]);

  // Sorted & filtered sites for Sub-Location Health Summary
  const displayedSites = useMemo(() => {
    let list = analytics.allSites;
    if (healthBuTab !== "ALL") {
      list = list.filter((s) => s.bu === healthBuTab);
    }
    if (issuesOnly) {
      list = list.filter((s) => s.notWorking > 0 || s.dailyIssues.length > 0);
    }
    list = [...list].sort((a, b) => {
      if (healthSort === "uptime") return a.uptime - b.uptime || b.notWorking - a.notWorking;
      if (healthSort === "total") return b.total - a.total || b.notWorking - a.notWorking;
      if (healthSort === "name") return a.bu.localeCompare(b.bu) || a.sub_location.localeCompare(b.sub_location);
      return b.notWorking - a.notWorking || b.dailyIssues.length - a.dailyIssues.length || b.total - a.total;
    });
    return showAllSites ? list : list.slice(0, 20);
  }, [analytics.allSites, healthBuTab, issuesOnly, healthSort, showAllSites]);

  // Active site for Equipment Inspection tab
  const inspectedSite = useMemo(() => {
    if (!analytics.allSites.length) return null;
    if (inspectSiteKey) {
      const exact = analytics.allSites.find((s) => s.key === inspectSiteKey);
      if (exact) return exact;
    }
    return displayedSites[0] || analytics.allSites[0];
  }, [analytics.allSites, displayedSites, inspectSiteKey]);

  // Filtered Daily Detail rows (from active Daily Report)
  const dailyDetailsFiltered = useMemo(() => {
    const rows = activeDailyReport?.details || [];
    const q = detailSearch.trim().toLowerCase();
    return rows.filter((d) => {
      if (buFilter !== "ALL") {
        const cBu = canonicalBuCode(d.company_code);
        if (cBu !== buFilter && d.company_code !== buFilter) return false;
      }
      if (detailProblemFilter !== "ALL" && (d.problem || "Unspecified") !== detailProblemFilter) return false;
      if (q) {
        const hay = `${d.company_code} ${d.name_of_bu} ${d.location} ${d.code_no} ${d.brand} ${d.problem} ${d.responsible} ${d.fix_repair}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activeDailyReport, buFilter, detailProblemFilter, detailSearch]);

  const problemSummary = useMemo(() => {
    const counts = new Map();
    for (const d of activeDailyReport?.details || []) {
      const p = String(d.problem || "Unspecified").trim() || "Unspecified";
      counts.set(p, (counts.get(p) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [activeDailyReport]);

  function clearFilters() {
    setDateFilter("ALL");
    setStatusFilter("ALL");
    setDeviceTypeFilter("ALL");
    setBuFilter("ALL");
    setSubLocationFilter("ALL");
    setAssetCodeFilter("");
    setInspectedByFilter("ALL");
    setProvinceFilter("ALL");
    setDistrictFilter("ALL");
    setCommuneFilter("ALL");
  }

  function toggleSeries(key) {
    setVisibleSeries((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        if (next.size > 1) next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  async function handleDailyUpload(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploadingDaily(true);
    setDailyNotice(null);
    try {
      const parsed = await parseDailyAttendanceWorkbook(file, items.length);
      const finalDate = uploadDateOverride && /^\d{4}-\d{2}-\d{2}$/.test(uploadDateOverride)
        ? uploadDateOverride
        : parsed.date;
      const payload = {
        ...parsed,
        date: finalDate,
        shift: uploadShift,
      };
      const res = await sessionFetch("/api/v1/admin/cctv/attendance/upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.detail || `Upload failed (${res.status})`);
      }
      const saved = await res.json();
      const rec = saved.report || { ...payload, id: `${finalDate}_${uploadShift}`, uploaded_at: new Date().toISOString() };
      setAttendanceReports((prev) => {
        const next = prev.filter((r) => r.id !== rec.id);
        next.push(rec);
        const rank = (s) => (s === "morning" ? 0 : 1);
        next.sort((a, b) => a.date.localeCompare(b.date) || rank(a.shift) - rank(b.shift));
        return next;
      });
      setSelectedReportId(rec.id);
      setDailyNotice({
        type: "ok",
        text: `Uploaded ${formatShortDate(rec.date)} (${rec.shift === "afternoon" ? "Afternoon" : "Morning"}): Total ${rec.total_cameras.toLocaleString()} · Working ${rec.working.toLocaleString()} · Not Working ${rec.not_working.toLocaleString()} (${rec.details?.length || 0} Detail rows).`,
      });
    } catch (err) {
      setDailyNotice({ type: "error", text: err.message || "Failed to parse Daily Attendance file." });
    } finally {
      setUploadingDaily(false);
    }
  }

  async function handleDeleteReport(id) {
    if (!id) return;
    try {
      const res = await sessionFetch("/api/v1/admin/cctv/attendance/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (!res.ok) throw new Error(`Delete failed (${res.status})`);
      setAttendanceReports((prev) => prev.filter((r) => r.id !== id));
      if (selectedReportId === id) setSelectedReportId("LATEST");
      setDailyNotice({ type: "ok", text: `Removed attendance upload ${id}.` });
    } catch (err) {
      setDailyNotice({ type: "error", text: err.message });
    }
  }

  function exportDailyDetailCsv() {
    if (!dailyDetailsFiltered.length) return;
    const headers = [
      "Nº", "Date", "Company Code", "Name of BUs", "Location", "Code No", "Brand",
      "Not working", "Broken-Day", "Check-Day", "Repaire Period", "Complete Date",
      "Status", "Problem", "Responsible", "Fix-Repair",
    ];
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [headers.join(",")];
    for (const d of dailyDetailsFiltered) {
      lines.push(
        [
          d.no, d.date, d.company_code, d.name_of_bu, d.location, d.code_no, d.brand,
          d.not_working, d.broken_day, d.check_day, d.repair_period, d.complete_date,
          d.status_text, d.problem, d.responsible, d.fix_repair,
        ].map(esc).join(",")
      );
    }
    const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `CCTV_Daily_Detail_${activeDailyReport?.date || "export"}_${activeDailyReport?.shift || "am"}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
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
      {/* Compact 10-Filter Row */}
      <div
        style={{
          ...cardStyle,
          padding: "7px 9px",
          display: "grid",
          gridTemplateColumns: "repeat(10, minmax(78px, 1fr)) auto",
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
          <label style={labelStyle}>Device Type</label>
          <SearchableSelect placeholder="Device type…" style={{ width: "100%", minWidth: 0 }} value={deviceTypeFilter} onChange={(e) => setDeviceTypeFilter(e.target.value)}>
            <option value="ALL">All Devices ({opts.deviceTypes.length})</option>
            {opts.deviceTypes.map(([dt, cnt]) => <option key={dt} value={dt}>{dt} ({cnt.toLocaleString()})</option>)}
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
          { label: "Total CCTV (Master)", value: analytics.total.toLocaleString(), sub: masterMeta.source.replace(/\.xlsx$/i, ""), color: "#0f2b46", bg: "#eef5ff", icon: VideoCamera, clickStatus: "ALL" },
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

      {/* Device Type Quick Filter Pills (NVR / Camera / DVR) */}
      {opts.deviceTypes.length > 0 && (
        <div style={{ ...cardStyle, padding: "7px 12px", display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <span style={{ fontSize: 11, fontWeight: 800, color: "#475569", marginRight: 2 }}>Device Type:</span>
            <button
              type="button"
              onClick={() => setDeviceTypeFilter("ALL")}
              style={{
                height: 26,
                padding: "0 10px",
                borderRadius: 999,
                border: deviceTypeFilter === "ALL" ? "1.5px solid #0f2b46" : "1px solid #d5e0ec",
                background: deviceTypeFilter === "ALL" ? "#0f2b46" : "#fff",
                color: deviceTypeFilter === "ALL" ? "#fff" : "#334155",
                fontSize: 11,
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              All ({effectiveItems.length.toLocaleString()})
            </button>
            {opts.deviceTypes.map(([dt, cnt]) => {
              const on = deviceTypeFilter.toLowerCase() === dt.toLowerCase();
              const pct = effectiveItems.length ? ((cnt / effectiveItems.length) * 100).toFixed(1) : "0.0";
              const palette =
                dt.toUpperCase() === "NVR"
                  ? { c: "#1d4ed8", bg: "#eff6ff" }
                  : dt.toUpperCase() === "CAMERA"
                  ? { c: "#156454", bg: "#e7f5f0" }
                  : { c: "#b45309", bg: "#fffbeb" };
              return (
                <button
                  key={dt}
                  type="button"
                  onClick={() => setDeviceTypeFilter(on ? "ALL" : dt)}
                  style={{
                    height: 26,
                    padding: "0 10px",
                    borderRadius: 999,
                    border: on ? `1.5px solid ${palette.c}` : "1px solid #d5e0ec",
                    background: on ? palette.bg : "#fff",
                    color: on ? palette.c : "#334155",
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                  }}
                >
                  <span style={{ width: 7, height: 7, borderRadius: "50%", background: palette.c }} />
                  <span>{dt}: {cnt.toLocaleString()}</span>
                  <span style={{ fontSize: 10, color: "#64748b", fontWeight: 600 }}>({pct}%)</span>
                </button>
              );
            })}
          </div>
          <span style={{ fontSize: 11, color: "#64748b" }}>
            Showing <strong>{analytics.total.toLocaleString()}</strong> devices
            {deviceTypeFilter !== "ALL" ? ` (${deviceTypeFilter})` : ""}
          </span>
        </div>
      )}

      {/* Daily CCTV Attendance Upload & Progress Visualization (Morning & Afternoon — 2x/day) */}
      <div style={{ ...cardStyle, padding: "12px 14px", display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ width: 30, height: 30, borderRadius: 8, background: "#eef5ff", color: "#1d4ed8", display: "grid", placeItems: "center" }}>
              <ChartLineUp size={16} weight="duotone" />
            </div>
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 800, color: "#0f2b46" }}>
                Daily CCTV Attendance Progress (Morning & Afternoon)
              </div>
              <div style={{ fontSize: 11, color: "#64748b" }}>
                Upload Daily Attendance Report (<code>Detail</code> sheet) 2 times/day · Tracks Total Cameras, Working & Not Working by day
              </div>
            </div>
          </div>

          {/* Upload Controls: Date (optional) + Morning/Afternoon Shift + Upload + Template */}
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <input
              type="date"
              value={uploadDateOverride}
              onChange={(e) => setUploadDateOverride(e.target.value)}
              title="Optional date override (leave blank to auto-detect from Excel)"
              style={{ height: 30, border: "1px solid #d5e0ec", borderRadius: 7, padding: "0 7px", fontSize: 11.5, color: "#0f2b46", background: "#fff" }}
            />
            <div style={{ display: "inline-flex", border: "1px solid #d5e0ec", borderRadius: 7, overflow: "hidden", background: "#f8fafc" }}>
              {[
                { id: "morning", label: "Morning", icon: Sun, activeBg: "#eff6ff", activeColor: "#1d4ed8" },
                { id: "afternoon", label: "Afternoon", icon: SunHorizon, activeBg: "#fff7ed", activeColor: "#c2410c" },
              ].map((sh) => {
                const Icon = sh.icon;
                const active = uploadShift === sh.id;
                return (
                  <button
                    key={sh.id}
                    type="button"
                    onClick={() => setUploadShift(sh.id)}
                    style={{
                      height: 28,
                      padding: "0 9px",
                      border: "none",
                      background: active ? sh.activeBg : "transparent",
                      color: active ? sh.activeColor : "#64748b",
                      fontSize: 11.5,
                      fontWeight: active ? 800 : 600,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      cursor: "pointer",
                    }}
                  >
                    <Icon size={13} weight={active ? "fill" : "regular"} />
                    {sh.label}
                  </button>
                );
              })}
            </div>
            <input
              ref={dailyFileInputRef}
              type="file"
              accept=".xlsx,.xls"
              onChange={handleDailyUpload}
              style={{ display: "none" }}
            />
            <button
              type="button"
              disabled={uploadingDaily}
              onClick={() => dailyFileInputRef.current?.click()}
              style={{
                height: 30,
                padding: "0 11px",
                borderRadius: 7,
                border: "none",
                background: "#156454",
                color: "#fff",
                fontSize: 11.5,
                fontWeight: 700,
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                cursor: uploadingDaily ? "wait" : "pointer",
                opacity: uploadingDaily ? 0.7 : 1,
              }}
            >
              <UploadSimple size={13} weight="bold" />
              {uploadingDaily ? "Uploading..." : `Upload ${uploadShift === "afternoon" ? "Afternoon" : "Morning"}`}
            </button>
            <button
              type="button"
              onClick={() => downloadDailyDetailTemplate()}
              title="Download Excel template matching the Detail sheet format"
              style={{
                height: 30,
                padding: "0 9px",
                borderRadius: 7,
                border: "1px solid #d5e0ec",
                background: "#fff",
                color: "#334155",
                fontSize: 11.5,
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                cursor: "pointer",
              }}
            >
              <DownloadSimple size={13} /> Template
            </button>
          </div>
        </div>

        {dailyNotice && (
          <div
            style={{
              padding: "7px 11px",
              borderRadius: 8,
              fontSize: 11.5,
              fontWeight: 600,
              background: dailyNotice.type === "error" ? "#fef2f2" : "#ecfdf5",
              color: dailyNotice.type === "error" ? "#b91c1c" : "#15803d",
              border: `1px solid ${dailyNotice.type === "error" ? "#fecaca" : "#bbf7d0"}`,
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <span>{dailyNotice.text}</span>
            <button
              type="button"
              onClick={() => setDailyNotice(null)}
              style={{ border: "none", background: "transparent", cursor: "pointer", color: "inherit", fontWeight: 800, fontSize: 13 }}
            >
              ×
            </button>
          </div>
        )}

        {/* Shift Filter + Series Toggles + AM/PM Snapshot Strip */}
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {[
              { id: "split", label: "AM & PM Split" },
              { id: "latest", label: "By Day (Latest)" },
              { id: "morning", label: "Morning Only" },
              { id: "afternoon", label: "Afternoon Only" },
            ].map((m) => {
              const on = chartShiftMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setChartShiftMode(m.id)}
                  style={{
                    height: 25,
                    padding: "0 9px",
                    borderRadius: 999,
                    border: on ? "1px solid #156454" : "1px solid #d5e0ec",
                    background: on ? "#e7f5f0" : "#fff",
                    color: on ? "#156454" : "#475569",
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  {m.label}
                </button>
              );
            })}
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {[
              { key: "total_cameras", label: "Total Cameras", color: "#64748b" },
              { key: "working", label: "Working", color: "#15803d" },
              { key: "not_working", label: "Not Working", color: "#dc2626" },
            ].map((s) => {
              const on = visibleSeries.has(s.key);
              return (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => toggleSeries(s.key)}
                  style={{
                    height: 25,
                    padding: "0 9px",
                    borderRadius: 999,
                    border: `1px solid ${on ? s.color : "#d5e0ec"}`,
                    background: on ? "#fff" : "#f8fafc",
                    color: on ? "#0f172a" : "#94a3b8",
                    fontSize: 11,
                    fontWeight: 700,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    cursor: "pointer",
                    opacity: on ? 1 : 0.65,
                  }}
                >
                  <span style={{ width: 8, height: 8, borderRadius: "50%", background: s.color }} />
                  {s.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Composed Smooth Line + Bar Progress Chart */}
        <div style={{ width: "100%", height: 265 }}>
          {attendanceLoading ? (
            <div style={{ height: "100%", display: "grid", placeItems: "center", color: "#64748b", fontSize: 12 }}>
              Loading daily attendance progress...
            </div>
          ) : !dailyChartData.length ? (
            <div style={{ height: "100%", display: "grid", placeItems: "center", color: "#64748b", fontSize: 12 }}>
              No daily attendance reports uploaded yet for this shift view. Upload a Morning or Afternoon Excel file above.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={dailyChartData} margin={{ top: 24, right: 26, left: 6, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e6eeea" vertical={false} />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: "#334155", fontWeight: 700 }} />
                <YAxis
                  yAxisId="cameras"
                  tick={{ fontSize: 11, fill: "#475569" }}
                  allowDecimals={false}
                  domain={[0, (m) => Math.max(100, Math.ceil((m || 2800) * 1.15))]}
                />
                <YAxis
                  yAxisId="issues"
                  orientation="right"
                  tick={{ fontSize: 11, fill: "#dc2626" }}
                  allowDecimals={false}
                  domain={[0, (m) => Math.max(20, Math.ceil((m || 80) * 1.35))]}
                />
                <Tooltip content={<DailyProgressTooltip />} />
                <Legend wrapperStyle={{ fontSize: 11.5 }} />
                {visibleSeries.has("total_cameras") && (
                  <Bar
                    yAxisId="cameras"
                    dataKey="total_cameras"
                    name="Total Cameras"
                    fill="#e2e8f0"
                    barSize={38}
                    radius={[5, 5, 0, 0]}
                  >
                    <LabelList dataKey="total_cameras" content={makeBarBottomPillLabel("#334155")} />
                  </Bar>
                )}
                {visibleSeries.has("working") && (
                  <Line
                    yAxisId="cameras"
                    type="monotone"
                    dataKey="working"
                    name="Working"
                    stroke="#15803d"
                    strokeWidth={2.5}
                    dot={{ r: 4, fill: "#15803d", stroke: "#fff", strokeWidth: 1.5 }}
                    activeDot={{ r: 6 }}
                  >
                    <LabelList dataKey="working" content={makeLineValueLabel("#15803d", -11)} />
                  </Line>
                )}
                {visibleSeries.has("not_working") && (
                  <Line
                    yAxisId="issues"
                    type="monotone"
                    dataKey="not_working"
                    name="Not Working"
                    stroke="#dc2626"
                    strokeWidth={2.5}
                    dot={{ r: 4, fill: "#dc2626", stroke: "#fff", strokeWidth: 1.5 }}
                    activeDot={{ r: 6 }}
                  >
                    <LabelList dataKey="not_working" content={makeLineValueLabel("#dc2626", -11)} />
                  </Line>
                )}
              </ComposedChart>
            </ResponsiveContainer>
          )}
        </div>

        {/* Uploaded Sessions Strip (click to switch active Daily Detail report) */}
        {attendanceReports.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, paddingTop: 6, borderTop: "1px solid #eef2f7" }}>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: "#64748b", marginRight: 2 }}>Uploaded Reports:</span>
              {attendanceReports.slice(-12).reverse().map((r) => {
                const isSel = activeDailyReport?.id === r.id;
                const isPm = r.shift === "afternoon";
                return (
                  <div
                    key={r.id}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      borderRadius: 999,
                      border: isSel ? "1.5px solid #156454" : "1px solid #d5e0ec",
                      background: isSel ? "#e7f5f0" : "#f8fafc",
                      overflow: "hidden",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedReportId(r.id)}
                      style={{
                        border: "none",
                        background: "transparent",
                        padding: "3px 8px",
                        fontSize: 11,
                        fontWeight: 700,
                        color: isSel ? "#156454" : "#334155",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                      }}
                    >
                      <span>{formatShortDate(r.date)}</span>
                      <span
                        style={{
                          fontSize: 9.5,
                          padding: "0 5px",
                          borderRadius: 999,
                          background: isPm ? "#ffedd5" : "#dbeafe",
                          color: isPm ? "#c2410c" : "#1d4ed8",
                        }}
                      >
                        {isPm ? "PM" : "AM"}
                      </span>
                      <span style={{ color: "#dc2626" }}>({r.not_working})</span>
                    </button>
                    {attendanceReports.length > 1 && (
                      <button
                        type="button"
                        title={`Delete ${r.id}`}
                        onClick={() => handleDeleteReport(r.id)}
                        style={{
                          border: "none",
                          borderLeft: "1px solid #e2e8f0",
                          background: "transparent",
                          padding: "3px 6px",
                          color: "#94a3b8",
                          cursor: "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                        }}
                      >
                        <Trash size={11} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {activeDailyReport && (
              <div style={{ fontSize: 11, color: "#475569", display: "flex", alignItems: "center", gap: 10 }}>
                <span>
                  Active Report: <strong>{formatShortDate(activeDailyReport.date)} ({activeDailyReport.shift === "afternoon" ? "Afternoon" : "Morning"})</strong>
                </span>
                {activeDayShiftPair.am && activeDayShiftPair.pm && (
                  <span
                    style={{
                      padding: "2px 7px",
                      borderRadius: 999,
                      background: activeDayShiftPair.pm.not_working <= activeDayShiftPair.am.not_working ? "#ecfdf5" : "#fef2f2",
                      color: activeDayShiftPair.pm.not_working <= activeDayShiftPair.am.not_working ? "#15803d" : "#dc2626",
                      fontWeight: 700,
                    }}
                  >
                    AM→PM Not Working: {activeDayShiftPair.pm.not_working - activeDayShiftPair.am.not_working > 0 ? "+" : ""}
                    {activeDayShiftPair.pm.not_working - activeDayShiftPair.am.not_working}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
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

      {/* Sub-Location Health Summary & Equipment Inspection (Horizontal Pill Tab Bar) */}
      <div style={{ ...cardStyle, overflow: "hidden" }}>
        <div
          style={{
            padding: "12px 14px",
            borderBottom: "1px solid #e4ebf4",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 800, color: "#0f2b46" }}>
                Sub-Location Health Summary & Equipment Inspection
              </div>
              <div style={{ fontSize: 11, color: "#64748b" }}>
                {loading
                  ? "Loading..."
                  : `${analytics.subLocations} sites · ${analytics.total.toLocaleString()} cameras · Click any site to inspect individual cameras & repair status`}
              </div>
            </div>

            {healthView !== "detail" && (
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                <select
                  value={healthSort}
                  onChange={(e) => setHealthSort(e.target.value)}
                  style={{ height: 30, border: "1px solid #d5e0ec", borderRadius: 8, padding: "0 8px", fontSize: 11.5, color: "#0f2b46", background: "#fff" }}
                >
                  <option value="issues">Sort: Most Not Working</option>
                  <option value="uptime">Sort: Lowest Uptime %</option>
                  <option value="total">Sort: Most Cameras</option>
                  <option value="name">Sort: BU / Name</option>
                </select>
                <button
                  type="button"
                  onClick={() => setIssuesOnly((v) => !v)}
                  style={{
                    height: 30,
                    padding: "0 10px",
                    borderRadius: 8,
                    border: issuesOnly ? "1px solid #dc2626" : "1px solid #d5e0ec",
                    background: issuesOnly ? "#fef2f2" : "#fff",
                    color: issuesOnly ? "#dc2626" : "#475569",
                    fontSize: 11.5,
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  Issues Only
                </button>
                {healthView === "table" && (
                  <button
                    type="button"
                    onClick={() => setShowAllSites((v) => !v)}
                    style={{
                      height: 30,
                      padding: "0 10px",
                      borderRadius: 8,
                      border: "1px solid #d5e0ec",
                      background: "#f8fafc",
                      color: "#334155",
                      fontSize: 11.5,
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    {showAllSites ? "Top 20" : `Show All (${analytics.subLocations})`}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Horizontal Rounded Pill Tab Bar (styled like Operations Overview / Monthly Visit Matrix) */}
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            <div
              style={{
                display: "inline-flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 4,
                padding: 4,
                borderRadius: 11,
                background: "#f2f5f4",
                border: "1px solid #e5ece9",
              }}
            >
              {[
                { id: "table", label: "Sub-Location Summary" },
                { id: "inspect", label: "Equipment Inspection" },
                { id: "detail", label: `Daily Repair Log (${activeDailyReport?.details?.length || 0})` },
              ].map((t) => {
                const active = healthView === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setHealthView(t.id)}
                    style={{
                      height: 32,
                      padding: "0 14px",
                      borderRadius: 8,
                      border: "none",
                      background: active ? "#156454" : "transparent",
                      color: active ? "#ffffff" : "#475569",
                      fontSize: 12,
                      fontWeight: active ? 700 : 600,
                      cursor: "pointer",
                      boxShadow: active ? "0 2px 6px rgba(21,100,84,.22)" : "none",
                      transition: "all .15s ease",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>

            {/* Horizontal BU Pill Tabs */}
            {healthView !== "detail" && analytics.buData.length > 0 && (
              <div
                style={{
                  display: "inline-flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: 3,
                  padding: 4,
                  borderRadius: 11,
                  background: "#f2f5f4",
                  border: "1px solid #e5ece9",
                }}
              >
                <button
                  type="button"
                  onClick={() => setHealthBuTab("ALL")}
                  style={{
                    height: 28,
                    padding: "0 11px",
                    borderRadius: 7,
                    border: "none",
                    background: healthBuTab === "ALL" ? "#156454" : "transparent",
                    color: healthBuTab === "ALL" ? "#ffffff" : "#475569",
                    fontSize: 11.5,
                    fontWeight: healthBuTab === "ALL" ? 700 : 600,
                    cursor: "pointer",
                    boxShadow: healthBuTab === "ALL" ? "0 2px 5px rgba(21,100,84,.2)" : "none",
                  }}
                >
                  All BUs
                </button>
                {analytics.buData.map((b) => {
                  const active = healthBuTab === b.name;
                  return (
                    <button
                      key={b.name}
                      type="button"
                      onClick={() => setHealthBuTab(b.name)}
                      style={{
                        height: 28,
                        padding: "0 10px",
                        borderRadius: 7,
                        border: "none",
                        background: active ? "#156454" : "transparent",
                        color: active ? "#ffffff" : "#475569",
                        fontSize: 11.5,
                        fontWeight: active ? 700 : 600,
                        cursor: "pointer",
                        boxShadow: active ? "0 2px 5px rgba(21,100,84,.2)" : "none",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                      }}
                    >
                      <span>{b.name}</span>
                      {b["Not Working"] > 0 && (
                        <span
                          style={{
                            fontSize: 10,
                            padding: "0 5px",
                            borderRadius: 999,
                            background: active ? "rgba(255,255,255,.22)" : "#fee2e2",
                            color: active ? "#ffffff" : "#dc2626",
                            fontWeight: 800,
                          }}
                        >
                          {b["Not Working"]}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* TAB 1: Clean Sub-Location Summary Table */}
        {healthView === "table" && (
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
                  <th style={{ padding: "8px 10px", borderBottom: "1px solid #e4ebf4", minWidth: 130 }}>Health</th>
                  <th style={{ padding: "8px 10px", borderBottom: "1px solid #e4ebf4" }}>Uptime</th>
                  <th style={{ padding: "8px 10px", borderBottom: "1px solid #e4ebf4" }}>Latest Inspection</th>
                </tr>
              </thead>
              <tbody>
                {!displayedSites.length ? (
                  <tr>
                    <td colSpan={9} style={{ padding: 20, textAlign: "center", color: "#64748b" }}>
                      No sub-locations match the current filters.
                    </td>
                  </tr>
                ) : (
                  displayedSites.map((s) => {
                    const up = s.total ? ((s.working / s.total) * 100).toFixed(1) : "0.0";
                    return (
                      <tr
                        key={s.key}
                        onClick={() => {
                          setInspectSiteKey(s.key);
                          setHealthView("inspect");
                        }}
                        style={{ borderBottom: "1px solid #eef2f7", cursor: "pointer" }}
                        title="Click to inspect individual cameras"
                      >
                        <td style={{ padding: "7px 12px", fontWeight: 700, color: "#156454" }}>{s.bu}</td>
                        <td style={{ padding: "7px 10px", fontWeight: 700, color: "#0f2b46" }}>
                          {s.sub_location}
                          {s.dailyIssues.length > 0 && (
                            <span style={{ marginLeft: 6, fontSize: 10, padding: "1px 6px", borderRadius: 999, background: "#fff7ed", color: "#c2410c", border: "1px solid #fed7aa", fontWeight: 700 }}>
                              {s.dailyIssues.length} log
                            </span>
                          )}
                        </td>
                        <td style={{ padding: "7px 10px", color: "#475569" }}>{`${s.province} / ${s.district} / ${s.commune}`}</td>
                        <td style={{ padding: "7px 10px", fontWeight: 700 }}>{s.total}</td>
                        <td style={{ padding: "7px 10px", color: "#15803d", fontWeight: 700 }}>{s.working}</td>
                        <td style={{ padding: "7px 10px", color: s.notWorking > 0 ? "#dc2626" : "#64748b", fontWeight: 700 }}>{s.notWorking}</td>
                        <td style={{ padding: "7px 10px" }}>
                          <div style={{ width: "100%", height: 8, borderRadius: 999, background: "#f1f5f9", overflow: "hidden", display: "flex" }}>
                            <div style={{ width: `${s.uptime}%`, background: "#15803d" }} />
                            {s.notWorking > 0 && <div style={{ width: `${Math.max(100 - s.uptime, 4)}%`, background: "#dc2626" }} />}
                          </div>
                        </td>
                        <td style={{ padding: "7px 10px" }}>
                          <span style={{ padding: "2px 7px", borderRadius: 999, fontSize: 11, fontWeight: 700, background: s.notWorking === 0 ? "#ecfdf5" : "#fef2f2", color: s.notWorking === 0 ? "#15803d" : "#dc2626" }}>
                            {up}%
                          </span>
                        </td>
                        <td style={{ padding: "7px 10px", color: "#64748b" }}>{formatShortDate(s.latestDate)}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* TAB 2: Equipment Inspection Sheet (modeled after Excel BU Attendance sheet) */}
        {healthView === "inspect" && (
          <div style={{ display: "flex", flexDirection: "column" }}>
            <div style={{ padding: "9px 14px", background: "#f8fafc", borderBottom: "1px solid #e4ebf4", display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 11.5, fontWeight: 700, color: "#475569" }}>Select Sub-Location:</span>
                <select
                  value={inspectedSite?.key || ""}
                  onChange={(e) => setInspectSiteKey(e.target.value)}
                  style={{ height: 30, minWidth: 240, border: "1px solid #d5e0ec", borderRadius: 8, padding: "0 10px", fontSize: 12, fontWeight: 700, color: "#0f2b46", background: "#fff" }}
                >
                  {(healthBuTab === "ALL" ? analytics.allSites : analytics.allSites.filter((x) => x.bu === healthBuTab))
                    .slice()
                    .sort((a, b) => b.notWorking - a.notWorking || a.sub_location.localeCompare(b.sub_location))
                    .map((s) => (
                      <option key={s.key} value={s.key}>
                        [{s.bu}] {s.sub_location} — {s.working}/{s.total} OK{s.notWorking > 0 ? ` (${s.notWorking} Not Working)` : ""}
                      </option>
                    ))}
                </select>
              </div>
              {inspectedSite && (
                <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 11.5, fontWeight: 700 }}>
                  <span style={{ color: "#0f2b46" }}>Total: {inspectedSite.total}</span>
                  <span style={{ color: "#15803d" }}>Working: {inspectedSite.working}</span>
                  <span style={{ color: inspectedSite.notWorking > 0 ? "#dc2626" : "#64748b" }}>Not Working: {inspectedSite.notWorking}</span>
                  <span style={{ padding: "2px 8px", borderRadius: 999, background: inspectedSite.notWorking === 0 ? "#ecfdf5" : "#fef2f2", color: inspectedSite.notWorking === 0 ? "#15803d" : "#dc2626" }}>
                    {inspectedSite.total ? ((inspectedSite.working / inspectedSite.total) * 100).toFixed(1) : "0.0"}%
                  </span>
                </div>
              )}
            </div>

            {!inspectedSite ? (
              <div style={{ padding: 24, textAlign: "center", color: "#64748b", fontSize: 12 }}>
                No site selected.
              </div>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11.5 }}>
                  <thead>
                    <tr style={{ background: "#156454", color: "#ffffff", textAlign: "left" }}>
                      <th style={{ padding: "7px 8px" }}>Nº</th>
                      <th style={{ padding: "7px 8px" }}>Date</th>
                      <th style={{ padding: "7px 8px" }}>Company Code</th>
                      <th style={{ padding: "7px 8px" }}>Name of BUs</th>
                      <th style={{ padding: "7px 8px" }}>Location</th>
                      <th style={{ padding: "7px 8px" }}>Code No</th>
                      <th style={{ padding: "7px 8px" }}>Brand</th>
                      <th style={{ padding: "7px 8px", textAlign: "center" }}>Not working</th>
                      <th style={{ padding: "7px 8px" }}>Broken-Day</th>
                      <th style={{ padding: "7px 8px" }}>Check-Day</th>
                      <th style={{ padding: "7px 8px", textAlign: "center" }}>Repaire Period</th>
                      <th style={{ padding: "7px 8px" }}>Complete Date</th>
                      <th style={{ padding: "7px 8px" }}>Problem</th>
                      <th style={{ padding: "7px 8px" }}>Responsible</th>
                      <th style={{ padding: "7px 8px" }}>Fix-Repair</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...inspectedSite.cameras]
                      .sort((a, b) => {
                        const aBad = a._status_norm.toLowerCase() !== "working" || a._dailyIssue ? 0 : 1;
                        const bBad = b._status_norm.toLowerCase() !== "working" || b._dailyIssue ? 0 : 1;
                        return aBad - bBad || String(a.asset_code || "").localeCompare(String(b.asset_code || ""));
                      })
                      .map((cam, idx) => {
                        const isBad = cam._status_norm.toLowerCase() !== "working" || Boolean(cam._dailyIssue);
                        const d = cam._dailyIssue;
                        return (
                          <tr
                            key={`${cam.asset_code}-${idx}`}
                            style={{
                              borderBottom: "1px solid #e2e8f0",
                              background: isBad ? "#fef2f2" : idx % 2 === 0 ? "#ffffff" : "#f8fafc",
                            }}
                          >
                            <td style={{ padding: "6px 8px", fontWeight: 700, color: "#64748b" }}>{idx + 1}</td>
                            <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>{formatShortDate(d?.date || activeDailyReport?.date || cam._date_norm)}</td>
                            <td style={{ padding: "6px 8px", fontWeight: 800, color: "#156454" }}>{d?.company_code || inspectedSite.bu}</td>
                            <td style={{ padding: "6px 8px", fontWeight: 700, color: "#0f2b46" }}>{d?.name_of_bu || inspectedSite.sub_location}</td>
                            <td style={{ padding: "6px 8px", color: "#0f2b46" }}>{d?.location || cam.physical_location || cam.location || "—"}</td>
                            <td style={{ padding: "6px 8px", fontWeight: 700, color: "#0f2b46", whiteSpace: "nowrap" }}>{cam.asset_code || d?.code_no || "—"}</td>
                            <td style={{ padding: "6px 8px", color: "#475569" }}>{d?.brand || cam.brand || "—"}</td>
                            <td style={{ padding: "6px 8px", textAlign: "center", fontWeight: 800, color: isBad ? "#dc2626" : "#94a3b8" }}>
                              {isBad ? (d?.not_working || 1) : ""}
                            </td>
                            <td style={{ padding: "6px 8px", whiteSpace: "nowrap", color: "#475569" }}>{d?.broken_day ? formatShortDate(d.broken_day) : "—"}</td>
                            <td style={{ padding: "6px 8px", whiteSpace: "nowrap", color: "#475569" }}>{d?.check_day ? formatShortDate(d.check_day) : "—"}</td>
                            <td style={{ padding: "6px 8px", textAlign: "center", fontWeight: 700, color: (d?.repair_period || 0) > 14 ? "#dc2626" : "#475569" }}>
                              {d ? `${d.repair_period}d` : "—"}
                            </td>
                            <td style={{ padding: "6px 8px", whiteSpace: "nowrap", color: "#475569" }}>{d?.complete_date || (isBad ? "N/A" : "—")}</td>
                            <td style={{ padding: "6px 8px" }}>
                              {isBad ? (
                                <span style={{ padding: "2px 6px", borderRadius: 5, background: "#fee2e2", color: "#b91c1c", fontWeight: 700, fontSize: 10.5 }}>
                                  {d?.problem || cam.remarks || "Not Working"}
                                </span>
                              ) : (
                                <span style={{ color: "#15803d", fontWeight: 600 }}>Working</span>
                              )}
                            </td>
                            <td style={{ padding: "6px 8px", whiteSpace: "nowrap", color: "#475569" }}>{d?.responsible || cam.inspected_by || "—"}</td>
                            <td style={{ padding: "6px 8px", color: "#334155" }}>{d?.fix_repair || "—"}</td>
                          </tr>
                        );
                      })}
                  </tbody>
                  <tfoot>
                    <tr style={{ background: "#f1f5f9", fontWeight: 800, color: "#0f2b46", borderTop: "1.5px solid #cbd5e1" }}>
                      <td colSpan={7} style={{ padding: "7px 10px", textAlign: "right" }}>Total ({inspectedSite.sub_location}): {inspectedSite.total} cameras</td>
                      <td style={{ padding: "7px 8px", textAlign: "center", color: inspectedSite.notWorking > 0 ? "#dc2626" : "#15803d" }}>
                        {inspectedSite.notWorking}
                      </td>
                      <td colSpan={7} style={{ padding: "7px 10px", color: "#15803d" }}>
                        Working: {inspectedSite.working} ({inspectedSite.total ? ((inspectedSite.working / inspectedSite.total) * 100).toFixed(1) : "0.0"}%)
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </div>
        )}

        {/* VIEW 3: Daily Attendance Detail Sheet Log (exact 16-column format) */}
        {healthView === "detail" && (
          <div style={{ display: "flex", flexDirection: "column" }}>
            <div style={{ padding: "8px 12px", background: "#f8fafc", borderBottom: "1px solid #e4ebf4", display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
                <button
                  type="button"
                  onClick={() => setDetailProblemFilter("ALL")}
                  style={{
                    height: 24,
                    padding: "0 8px",
                    borderRadius: 999,
                    border: detailProblemFilter === "ALL" ? "1px solid #0f2b46" : "1px solid #d5e0ec",
                    background: detailProblemFilter === "ALL" ? "#0f2b46" : "#fff",
                    color: detailProblemFilter === "ALL" ? "#fff" : "#475569",
                    fontSize: 10.5,
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  All Problems ({activeDailyReport?.details?.length || 0})
                </button>
                {problemSummary.map(([prob, cnt]) => {
                  const on = detailProblemFilter === prob;
                  return (
                    <button
                      key={prob}
                      type="button"
                      onClick={() => setDetailProblemFilter(on ? "ALL" : prob)}
                      style={{
                        height: 24,
                        padding: "0 8px",
                        borderRadius: 999,
                        border: on ? "1px solid #dc2626" : "1px solid #fecaca",
                        background: on ? "#dc2626" : "#fef2f2",
                        color: on ? "#fff" : "#b91c1c",
                        fontSize: 10.5,
                        fontWeight: 700,
                        cursor: "pointer",
                      }}
                    >
                      {prob} ({cnt})
                    </button>
                  );
                })}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  type="text"
                  placeholder="Search Code No, BU, Problem, Responsible..."
                  value={detailSearch}
                  onChange={(e) => setDetailSearch(e.target.value)}
                  style={{ height: 28, width: 220, border: "1px solid #d5e0ec", borderRadius: 7, padding: "0 8px", fontSize: 11.5 }}
                />
                <button
                  type="button"
                  onClick={exportDailyDetailCsv}
                  disabled={!dailyDetailsFiltered.length}
                  style={{
                    height: 28,
                    padding: "0 9px",
                    borderRadius: 7,
                    border: "1px solid #d5e0ec",
                    background: "#fff",
                    color: "#0f2b46",
                    fontSize: 11,
                    fontWeight: 700,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    cursor: "pointer",
                  }}
                >
                  <DownloadSimple size={12} /> Export CSV
                </button>
              </div>
            </div>

            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11.5 }}>
                <thead>
                  <tr style={{ background: "#f1f5f9", textAlign: "left", color: "#334155" }}>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Nº</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Date</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Company Code</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Name of BUs</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Location</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Code No</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Brand</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4", textAlign: "center" }}>Not Working</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Broken-Day</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Check-Day</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4", textAlign: "center" }}>Repair Period</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Complete Date</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Problem</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Responsible</th>
                    <th style={{ padding: "7px 8px", borderBottom: "1px solid #e4ebf4" }}>Fix-Repair</th>
                  </tr>
                </thead>
                <tbody>
                  {!dailyDetailsFiltered.length ? (
                    <tr>
                      <td colSpan={15} style={{ padding: 20, textAlign: "center", color: "#64748b" }}>
                        No broken camera rows in the selected daily report.
                      </td>
                    </tr>
                  ) : (
                    dailyDetailsFiltered.map((d, i) => (
                      <tr key={`${d.code_no}-${d.no}-${i}`} style={{ borderBottom: "1px solid #eef2f7", background: i % 2 === 0 ? "#fff" : "#fafcff" }}>
                        <td style={{ padding: "6px 8px", fontWeight: 700, color: "#64748b" }}>{d.no}</td>
                        <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>{formatShortDate(d.date)}</td>
                        <td style={{ padding: "6px 8px", fontWeight: 800, color: "#156454" }}>{d.company_code}</td>
                        <td style={{ padding: "6px 8px", fontWeight: 700, color: "#0f2b46" }}>{d.name_of_bu}</td>
                        <td style={{ padding: "6px 8px" }}>{d.location}</td>
                        <td style={{ padding: "6px 8px", fontWeight: 700, color: "#0f2b46", whiteSpace: "nowrap" }}>{d.code_no}</td>
                        <td style={{ padding: "6px 8px" }}>{d.brand}</td>
                        <td style={{ padding: "6px 8px", textAlign: "center", fontWeight: 800, color: "#dc2626" }}>{d.not_working}</td>
                        <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>{formatShortDate(d.broken_day)}</td>
                        <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>{formatShortDate(d.check_day)}</td>
                        <td style={{ padding: "6px 8px", textAlign: "center", fontWeight: 700, color: d.repair_period > 14 ? "#dc2626" : "#334155" }}>
                          {d.repair_period}d
                        </td>
                        <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>{d.complete_date || "N/A"}</td>
                        <td style={{ padding: "6px 8px" }}>
                          <span style={{ padding: "2px 6px", borderRadius: 5, background: "#fef2f2", color: "#b91c1c", fontWeight: 700, fontSize: 10.5 }}>
                            {d.problem || "—"}
                          </span>
                        </td>
                        <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>{d.responsible || "—"}</td>
                        <td style={{ padding: "6px 8px", color: "#334155" }}>{d.fix_repair || "—"}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
