import TelegramConnections from './TelegramConnections.jsx';
import { sessionFetch, restoreSession, logoutSession } from "./dashboardSession.js";
import ActualPlan from "./ActualPlan.jsx";
import { parsePlanWorkbookFile } from "./planExcelParser.js";
import SearchableSelect from "./SearchableSelect.jsx";
import PerformanceLocationPage from "./PerformanceLocationPage.jsx";
import PerformanceMonthlyPage from "./PerformanceMonthlyPage.jsx";
import PerformanceComparisonPage from "./PerformanceComparisonPage.jsx";
import PerformancePlanCoveragePage from "./PerformancePlanCoveragePage.jsx";
import PlanAlertRulesPanel from "./PlanAlertRulesPanel.jsx";
import ReasonSummaryPage from './ReasonSummaryPage.jsx';
import DashboardErrorBoundary from './DashboardErrorBoundary.jsx';
import GPReport from './GPReport.jsx';
import HistoryRecoveryCard from './HistoryRecoveryCard.jsx';
import CctvMapPage from './CctvMapPage.jsx';
import CctvOverviewPage from './CctvOverviewPage.jsx';
import LoginPage from './LoginPage.jsx';
import React, { useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  MapPin,
  ChartBar,
  Stack,
  CalendarBlank,
  Storefront,
  Gear,
  SquaresFour,
  Bell,
  UserCircle,
  UsersThree,
  WarningCircle,
  CheckCircle,
  Path,
  Plus,
  PencilSimple,
  FloppyDisk,
  UploadSimple,
  TrendUp,
  UserMinus,
  MagnifyingGlass,
  DownloadSimple,
  List,
  X,
  Check,
  VideoCamera,
  CaretDown,
  CaretRight,
  SignOut,
  ChartPieSlice,
  Trash,
} from "@phosphor-icons/react";
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  CartesianGrid,
  XAxis,
  YAxis,
  Tooltip,
  LineChart,
  Line,
  ComposedChart,
  LabelList,
  Legend,
  PieChart,
  Pie,
  Cell,
} from "recharts";

async function adminApi(path, options = {}) {
  let response = await sessionFetch(path, options);
  const isGet = !options.method || options.method.toUpperCase() === "GET";
  for (const waitMs of [700, 1500]) {
    if (!(response.status === 502 || response.status === 503 || response.status === 504) || !isGet) break;
    await new Promise((r) => setTimeout(r, waitMs));
    response = await sessionFetch(path, options);
  }
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new Error(detail.detail || `Request failed (${response.status})`);
  }
  return response.status === 204 ? null : response.json();
}


const dealerGroups = {
  R1: ["CA1", "CA2", "CA3", "CA4", "CA5", "CA6", "CA7", "CA8", "CA9", "PTM6"],
  R2: [
    "BTI6",
    "CPH2",
    "KDL1",
    "KHT3",
    "KRV5",
    "KSV5",
    "KTB1",
    "PKB4",
    "PMR5",
    "SVA7",
    "SVR4",
    "TAK2",
  ],
  R3: [
    "CUK7",
    "KKG3",
    "KPS7",
    "KPT2",
    "KSM1",
    "KSP3",
    "KTR4",
    "PNP6",
    "SRA5",
    "TPG2",
  ],
  R4: ["BTB1", "BVL6", "KCG4", "KTL6", "MRS5", "PLN4", "PPT3", "PUS5", "VVG1"],
  R5: ["BMC2", "CHK6", "KRG7", "KTH2", "KTM8", "PPR8", "PUK7", "SRP1"],
  R6: ["BTY8", "KCM1", "MMT3", "STT4", "TKM2"],
  R7: ["BKE7", "KRT1", "KSA5", "MDK2", "SNL6", "STR3", "RTK4"],
  R8: ["CKS1", "AVG4", "PVH3", "SMR5"],
};
const dealers = Object.entries(dealerGroups).flatMap(([region, list]) =>
  list.map((code) => ({ region, code })),
);
const nav = [
  ["Live Map Check In", MapPin],
  ["CCTV", VideoCamera],
  ["Performance", ChartBar],
  ["Master Sale", Stack],
  ["Plan Sale", CalendarBlank],
  ["AL", UserMinus],
  ["Reason Summary", WarningCircle],
  ["Report GP", CalendarBlank],
  ["Setting", Gear],
];

const CCTV_SUBPAGES = [
  ["CCTV Overview", "Overview", ChartPieSlice],
  ["CCTV Map", "Map", MapPin],
];

const PERFORMANCE_SUBPAGES = [
  ["Performance", "Operations overview", ChartBar],
  ["Performance Commune", "Count Visit by Commune", MapPin],
  ["Performance Monthly", "Monthly Visit Matrix", CalendarBlank],
  ["Performance Comparison", "Comparison Issue Monthly", TrendUp],
  ["Performance Plan Coverage", "Plan Coverage & Visit", CheckCircle],
];

function cambodiaMapPosition(latitude, longitude) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) ||
      lat < 9.8 || lat > 14.75 || lon < 102.3 || lon > 107.7) return null;
  return {
    left: `${((lon - 102.3) / (107.7 - 102.3) * 100).toFixed(2)}%`,
    top: `${((14.75 - lat) / (14.75 - 9.8) * 100).toFixed(2)}%`,
  };
}

function Header({ page, apiHealth, onOpenAlert, isAdmin }) {
  const [now, setNow] = useState(() => new Date());
  const [firstCheckAlerts, setFirstCheckAlerts] = useState(null);
  const [notificationOpen, setNotificationOpen] = useState(false);
  const notificationRef = useRef(null);
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 15000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!isAdmin) return undefined;
    let active = true;
    const refresh = () => adminApi("/api/v1/admin/first-check-alerts")
      .then(result => { if (active) setFirstCheckAlerts(result); })
      .catch(() => { if (active) setFirstCheckAlerts({ error: true, count: 0, items: [] }); });
    refresh();
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 120000);
    return () => { active = false; clearInterval(timer); };
  }, [isAdmin]);
  useEffect(() => {
    if (!notificationOpen) return undefined;
    const closeOnOutsideClick = event => {
      if (!notificationRef.current?.contains(event.target)) setNotificationOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    return () => document.removeEventListener("pointerdown", closeOnOutsideClick);
  }, [notificationOpen]);
  const timeLabel = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Phnom_Penh", weekday: "short", day: "2-digit", month: "short",
    year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(now);
  return (
    <header className="header">
      <div className="sa-breadcrumb" aria-label="Breadcrumb">
        <span className="sa-crumb-root">Workspace</span>
        <span className="sa-crumb-sep" aria-hidden="true">›</span>
        <strong className="sa-crumb-current">{page}</strong>
      </div>
      <div className="header-tools">
        <span className="time">
          <b>●</b>Cambodia Time (ICT) · {timeLabel}
        </span>
        <input className="search" placeholder="Search SO, dealer, location…" />
        {isAdmin && (
          <div className="notification-wrap" ref={notificationRef}>
            <button className="icon-btn notification-button" aria-label={`${firstCheckAlerts?.count || 0} first-check alerts`}
              aria-expanded={notificationOpen} onClick={() => setNotificationOpen(value => !value)}>
              <Bell size={18} />
              {firstCheckAlerts?.count > 0 && <span className="notification-count">{firstCheckAlerts.count > 99 ? "99+" : firstCheckAlerts.count}</span>}
            </button>
            {notificationOpen && <section className="notification-popover" role="dialog" aria-label="First check-in alerts">
              <div className="notification-heading"><div><b>Late check-ins (after 9:00 AM)</b><small>First check-in 9:01 AM+ · {firstCheckAlerts?.date || "Today"}</small></div>
                <span className={firstCheckAlerts?.count ? "notification-total is-alert" : "notification-total"}>{firstCheckAlerts?.count || 0}</span></div>
              {firstCheckAlerts?.error ? <p className="notification-empty">Alerts could not be loaded. Try again shortly.</p> :
                firstCheckAlerts?.deadline_passed === false ? <p className="notification-empty">Late check-in monitoring starts after 9:00 AM ICT.</p> :
                firstCheckAlerts?.items?.length ? <div className="notification-list">{firstCheckAlerts.items.map(item => <button type="button" className="notification-item notification-action" key={`${item.employee_id}-${item.telegram_id || ""}`} onClick={() => { onOpenAlert(item); setNotificationOpen(false); }} aria-label={`Show ${item.real_name || item.employee_id} on live map`}>
                  <div className="notification-item-top"><b>{item.real_name || "Sales user"}</b><span className="notification-kind is-late">Late ({item.first_check_time})</span></div>
                  <small>{item.employee_id} · {item.region} / {item.dealer} · {item.telegram_group}</small>
                  <p>First check-in at {item.first_check_time}{item.minutes_late ? ` (${item.minutes_late} min late)` : ""}<span className="notification-open-map">View on map ↗</span></p>
                </button>)}</div> : <p className="notification-empty">No late check-ins after 9:00 AM.</p>}
            </section>}
          </div>
        )}
        <span className={`sa-conn-pill ${apiHealth !== "ready" ? "is-warn" : ""}`}>
          <i aria-hidden="true" />
          {apiHealth === "ready" ? "Database connected" : apiHealth === "checking" ? "Checking…" : "Unavailable"}
        </span>
      </div>
    </header>
  );
}
function Sidebar({ page, setPage, apiHealth, session, onLogout }) {
  const allowedSet = useMemo(() => new Set(session?.allowed_pages || []), [session?.allowed_pages]);
  const hasCctv = allowedSet.has("CCTV Overview") || allowedSet.has("CCTV Map");
  const isAdmin = allowedSet.has("Live Map Check In");
  const [cctvOpen, setCctvOpen] = useState(true);
  const [perfOpen, setPerfOpen] = useState(true);
  const workspaceItems = nav.filter(([name]) => {
    if (name === "Setting") return false;
    if (name === "CCTV") return hasCctv;
    return allowedSet.has(name);
  });
  const managementItems = nav.filter(([name]) => name === "Setting" && allowedSet.has("Setting"));
  const isCctvActive = page === "CCTV Overview" || page === "CCTV Map";
  const isPerfActive = page === "Performance" || page === "Performance Commune" || page === "Performance Monthly" || page === "Performance Comparison" || page === "Performance Plan Coverage";
  const userInitials = (session?.email || "SO").slice(0, 2).toUpperCase();
  const roleLabel =
    session?.scope === "all"
      ? "All Pages"
      : session?.scope === "so"
      ? "SO Pages"
      : "CCTV Access";

  return (
    <aside className="sidebar">
      <div className="sa-brand-logo">
        <img src="/assets/cmfb-logo.png" alt="Chip Mong FoodBev" />
      </div>
      <div className="sa-workspace-card">
        <span className="sa-workspace-icon"><SquaresFour size={18} weight="duotone" /></span>
        <div>
          <b>{isAdmin ? "SO Alert Bot" : "CCTV Monitor"}</b>
          <small>{isAdmin ? "Operations workspace" : "CCTV workspace"}</small>
        </div>
      </div>
      <nav className="nav" aria-label="Workspace navigation">
        <h2 className="sa-nav-group">WORKSPACE</h2>
        {workspaceItems.map(([name, Icon]) => {
          if (name === "CCTV") {
            return (
              <div key="CCTV" style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <motion.button
                  whileHover={{ x: 2 }}
                  whileTap={{ scale: 0.99 }}
                  className={isCctvActive ? "active" : ""}
                  aria-expanded={cctvOpen}
                  onClick={() => {
                    setCctvOpen((v) => !v);
                    if (!isCctvActive) setPage("CCTV Overview");
                  }}
                >
                  {cctvOpen ? <CaretDown size={14} weight="bold" /> : <CaretRight size={14} weight="bold" />}
                  <Icon size={18} />
                  <span>CCTV</span>
                </motion.button>
                {cctvOpen && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 2, paddingLeft: 20 }}>
                    {CCTV_SUBPAGES.map(([pageId, label, SubIcon]) => (
                      <motion.button
                        whileHover={{ x: 2 }}
                        whileTap={{ scale: 0.99 }}
                        key={pageId}
                        className={page === pageId ? "active" : ""}
                        aria-label={label}
                        title={`CCTV ${label}`}
                        aria-current={page === pageId ? "page" : undefined}
                        onClick={() => setPage(pageId)}
                        style={{ paddingTop: 7, paddingBottom: 7, fontSize: 13 }}
                      >
                        <SubIcon size={16} />
                        <span>{label}</span>
                        {page === pageId && <i className="sa-nav-dot" aria-hidden="true" />}
                      </motion.button>
                    ))}
                  </div>
                )}
              </div>
            );
          }
          if (name === "Performance") {
            return (
              <div key="Performance" style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <motion.button
                  whileHover={{ x: 2 }}
                  whileTap={{ scale: 0.99 }}
                  className={isPerfActive ? "active" : ""}
                  aria-expanded={perfOpen}
                  onClick={() => {
                    setPerfOpen((v) => !v);
                    if (!isPerfActive) setPage("Performance");
                  }}
                >
                  {perfOpen ? <CaretDown size={14} weight="bold" /> : <CaretRight size={14} weight="bold" />}
                  <Icon size={18} />
                  <span>Performance</span>
                </motion.button>
                {perfOpen && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 2, paddingLeft: 20 }}>
                    {PERFORMANCE_SUBPAGES.map(([pageId, label, SubIcon]) => (
                      <motion.button
                        whileHover={{ x: 2 }}
                        whileTap={{ scale: 0.99 }}
                        key={pageId}
                        className={page === pageId ? "active" : ""}
                        aria-label={label}
                        title={`Performance · ${label}`}
                        aria-current={page === pageId ? "page" : undefined}
                        onClick={() => setPage(pageId)}
                        style={{ paddingTop: 7, paddingBottom: 7, fontSize: 12.5 }}
                      >
                        <SubIcon size={15} />
                        <span>{label}</span>
                        {page === pageId && <i className="sa-nav-dot" aria-hidden="true" />}
                      </motion.button>
                    ))}
                  </div>
                )}
              </div>
            );
          }
          return (
            <motion.button
              whileHover={{ x: 2 }}
              whileTap={{ scale: 0.99 }}
              key={name}
              className={page === name ? "active" : ""}
              aria-label={name} title={name} aria-current={page === name ? "page" : undefined}
              onClick={() => setPage(name)}
            >
              <Icon size={18} />
              <span>{name}</span>
              {page === name && <i className="sa-nav-dot" aria-hidden="true" />}
            </motion.button>
          );
        })}
        {managementItems.length > 0 && (
          <>
            <h2 className="sa-nav-group sa-nav-group-spaced">MANAGEMENT</h2>
            {managementItems.map(([name, Icon]) => (
              <motion.button
                whileHover={{ x: 2 }}
                whileTap={{ scale: 0.99 }}
                key={name}
                className={page === name ? "active" : ""}
                aria-label={name} title={name} aria-current={page === name ? "page" : undefined}
                onClick={() => setPage(name)}
              >
                <Icon size={18} />
                <span>{name}</span>
                {page === name && <i className="sa-nav-dot" aria-hidden="true" />}
              </motion.button>
            ))}
          </>
        )}
      </nav>
      <div className="sa-side-footer" style={{ justifyContent: "space-between", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
          <span className="sa-side-avatar">{userInitials}</span>
          <div style={{ minWidth: 0 }}>
            <b style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12 }}>
              {session?.email || "User"}
            </b>
            <small>{roleLabel}</small>
          </div>
        </div>
        <button
          type="button"
          onClick={onLogout}
          title="Sign out"
          aria-label="Sign out"
          style={{
            border: "1px solid #d5e0ec",
            background: "#fff",
            color: "#475569",
            borderRadius: 7,
            width: 30,
            height: 30,
            display: "grid",
            placeItems: "center",
            cursor: "pointer",
            flexShrink: 0,
          }}
        >
          <SignOut size={15} />
        </button>
      </div>
    </aside>
  );
}
function Metric({ name, value, delta }) {
  return (
    <motion.div className="metric" whileHover={{ y: -1 }}>
      <div className="top">
        <small>{name}</small>
      </div>
      <strong>{value}</strong>

    </motion.div>
  );
}
function RegionDealerFilters({ region, setRegion, dealer, setDealer }) {
  const list =
    region === "All Regions"
      ? dealers
      : dealers.filter((d) => d.region === region);
  return (
    <>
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
          {Object.keys(dealerGroups).map((r) => (
            <option key={r}>{r}</option>
          ))}
        </SearchableSelect>
      </label>
      <label className="field">
        <span>Dealer</span>
        <SearchableSelect placeholder="Search dealer…" value={dealer} onChange={(e) => setDealer(e.target.value)}>
          <option>All Dealers</option>
          {Object.entries(dealerGroups).map(([r, codes]) => (
            <optgroup label={r} key={r}>
              {codes
                .filter((c) => list.some((x) => x.code === c))
                .map((c) => (
                  <option key={c}>{c}</option>
                ))}
            </optgroup>
          ))}
        </SearchableSelect>
      </label>
    </>
  );
}
function LiveMap({ target }) {
  const [fullMap, setFullMap] = useState(false);
  useEffect(() => {
    const onMsg = (ev) => {
      if (ev?.data?.type === "sa-full-map") setFullMap(Boolean(ev.data.active));
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, []);
  const params = new URLSearchParams({embedded:"1"});
  if (target?.employee_id) params.set("employee_id", String(target.employee_id));
  params.set("ui", "20261120-connections");
  if (target?.telegram_id) params.set("telegram_id", String(target.telegram_id));
  if (target?.region) params.set("region", String(target.region));
  if (target?.dealer) params.set("dealer", String(target.dealer));
  if (target?.alert_type) params.set("alert", String(target.alert_type));
  return (
    <div
      className={`live-map-shell${fullMap ? " is-full-map" : ""}`}
      style={fullMap ? { position: "fixed", inset: 0, zIndex: 9999, width: "100vw", height: "100vh", background: "#fff" } : undefined}
    >
      <iframe
        title="Live check-in map"
        src={`/static/dashboard.html?${params}`}
        loading="eager"
        allowFullScreen
        style={fullMap ? { width: "100%", height: "100%", border: 0 } : undefined}
      />
    </div>
  );
}
function Performance({ onSwitchSubPage }) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Phnom_Penh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const [region, setRegion] = useState("All Regions");
  const [dealer, setDealer] = useState("All Dealers");
  const [granularity, setGranularity] = useState("Daily");
  const [tab, setTab] = useState("SO Summary");
  const [search, setSearch] = useState("");
  const [pageIdx, setPageIdx] = useState(1);
  const [end, setEnd] = useState(today);
  const [start, setStart] = useState(() => {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(1);
    return d.toISOString().slice(0, 10);
  });
  const [report, setReport] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    const q = new URLSearchParams({ start, end, summary: "1" });
    if (region !== "All Regions") q.set("region", region);
    if (dealer !== "All Dealers") q.set("dealer", dealer);
    setLoading(true);
    setError("");
    setReport(null);
    adminApi(`/api/v1/admin/performance?${q}`)
      .then((data) => { if (active) setReport(data); })
      .catch((e) => { if (active) { setReport(null); setError(e.message); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [start, end, region, dealer]);

  useEffect(() => { setPageIdx(1); }, [tab, search, region, dealer, start, end]);

  const eyebrowDate = useMemo(() => {
    try {
      return new Intl.DateTimeFormat("en-US", {
        timeZone: "Asia/Phnom_Penh",
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
      }).format(new Date()).toUpperCase();
    } catch {
      return today;
    }
  }, [today]);

  const fmtDMY = (iso) => {
    if (!iso || iso.length < 10) return iso || "";
    const [y, m, d] = iso.slice(0, 10).split("-");
    return `${d}/${m}/${y}`;
  };

  const summary = useMemo(
    () => (report?.by_region || []).filter((x) => region === "All Regions" || x.region === region),
    [report, region],
  );
  const dealerRows = useMemo(
    () => (report?.by_dealer || []).filter((x) => (region === "All Regions" || x.region === region) && (dealer === "All Dealers" || x.dealer === dealer)),
    [report, region, dealer],
  );
  const individualRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (report?.individuals || []).filter((x) => {
      if (region !== "All Regions" && x.region !== region) return false;
      if (dealer !== "All Dealers" && x.dealer !== dealer) return false;
      if (q) {
        const hay = [x.employee_id, x.telegram_id, x.real_name, x.region, x.dealer, x.telegram_group, x.controller].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [report, region, dealer, search]);

  const trendSeries = useMemo(() => {
    const raw = (report?.timeline || []).map((pt) => {
      const over20 = Number(pt.over_20_visit || 0);
      const less20 = pt.less_20_visit != null
        ? Number(pt.less_20_visit)
        : Math.max(0, Number(pt.active_sale || 0) - over20);
      return { ...pt, less_20_visit: less20, over_20_visit: over20 };
    });
    if (granularity === "Daily") return raw;
    const buckets = new Map();
    for (const pt of raw) {
      const d = new Date(`${pt.date}T00:00:00Z`);
      let key = pt.date;
      let label = pt.label;
      if (granularity === "Weekly") {
        const dayOfWeek = (d.getUTCDay() + 6) % 7;
        d.setUTCDate(d.getUTCDate() - dayOfWeek);
        key = d.toISOString().slice(0, 10);
        label = `Wk ${d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`;
      } else {
        key = pt.date.slice(0, 7);
        label = d.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
      }
      const cur = buckets.get(key) || {
        date: key,
        label,
        checkins: 0,
        miss_reports: 0,
        al_count: 0,
        less_20_visit: 0,
        over_20_visit: 0,
      };
      cur.checkins += Number(pt.checkins || 0);
      cur.miss_reports += Number(pt.miss_reports || 0);
      cur.al_count += Number(pt.al_count || 0);
      cur.less_20_visit += Number(pt.less_20_visit || 0);
      cur.over_20_visit += Number(pt.over_20_visit || 0);
      buckets.set(key, cur);
    }
    return [...buckets.values()];
  }, [report, granularity]);

  const visitTierTotals = useMemo(() => trendSeries.reduce((acc, pt) => ({
    visits: acc.visits + Number(pt.checkins || 0),
    less20: acc.less20 + Number(pt.less_20_visit || 0),
    over20: acc.over20 + Number(pt.over_20_visit || 0),
  }), { visits: 0, less20: 0, over20: 0 }), [trendSeries]);

  const makeBarBottomPillLabel = (textColor = "#dc2626") => (props) => {
    const { x, y, width, height, value } = props;
    const num = Number(value || 0);
    if (!num) return null;
    const labelTxt = num.toLocaleString();
    const cx = Number(x || 0) + Number(width || 0) / 2;
    const bottomY = Number(y || 0) + Number(height || 0);
    const pillY = Math.max(Number(y || 0) + 6, bottomY - 14);
    const boxW = Math.max(32, labelTxt.length * 6.8 + 8);
    return (
      <g pointerEvents="none">
        <rect x={cx - boxW / 2} y={pillY - 10} width={boxW} height={16} rx={4} fill="#ffffff" fillOpacity={0.94} stroke="#fecaca" strokeWidth={1} />
        <text x={cx} y={pillY + 1} textAnchor="middle" fill={textColor} fontSize={10.5} fontWeight={800}>
          {labelTxt}
        </text>
      </g>
    );
  };

  const makeNonOverlapLineLabel = (seriesKey, otherKeys, color) => (props) => {
    const { x, y, value, index } = props;
    if (value == null) return null;
    const row = trendSeries[index];
    if (!row) return null;
    const curVal = Number(value || 0);
    if (seriesKey === "al_count" && curVal === 0) return null;
    let rankAbove = 0;
    for (const ok of otherKeys) {
      const ov = Number(row[ok] || 0);
      if (ov > curVal || (ov === curVal && ok < seriesKey)) rankAbove++;
    }
    // Highest value sits cleanly above its dot (-10); lower value sits below (+16) so numbers never collide
    const dy = rankAbove === 0 ? -10 : rankAbove === 1 ? 16 : 26;
    const txt = curVal.toLocaleString();
    return (
      <text
        x={x}
        y={Number(y) + dy}
        textAnchor="middle"
        fill={color}
        fontSize={10.5}
        fontWeight={700}
        stroke="#ffffff"
        strokeWidth={3.5}
        paintOrder="stroke"
      >
        {txt}
      </text>
    );
  };

  const totalCheckins = Number(report?.totals?.checkins ?? 0);
  const totalMiss = Number(report?.totals?.miss_reports ?? 0);
  const totalAL = Number(report?.totals?.al_days ?? report?.al_estimate ?? 0);
  const overallMix = useMemo(() => {
    const total = totalCheckins + totalMiss + totalAL;
    const pct = (v) => (total > 0 ? `${((v / total) * 100).toFixed(1)}%` : "0%");
    return [
      { name: "Check In", value: totalCheckins, color: "#0353a4", pct: pct(totalCheckins) },
      { name: "Miss Report", value: totalMiss, color: "#d96b43", pct: pct(totalMiss) },
      { name: "Annual Leave", value: totalAL, color: "#6366f1", pct: pct(totalAL) },
    ];
  }, [totalCheckins, totalMiss, totalAL]);

  const PIE_COLORS = ["#156454", "#0353a4", "#d96b43", "#6366f1", "#16796c", "#e09f3e", "#7a9e9f", "#8d5b4c"];
  const buildBreakdown = (field) => {
    const source = region === "All Regions" ? summary : dealerRows;
    const rows = source
      .map((r) => ({ name: region === "All Regions" ? r.region : `${r.region}-${r.dealer}`, value: Number(r[field] || 0) }))
      .filter((r) => r.value > 0)
      .sort((a, b) => b.value - a.value);
    const total = rows.reduce((s, r) => s + r.value, 0);
    return rows.slice(0, 6).map((r, i) => ({
      ...r,
      color: PIE_COLORS[i % PIE_COLORS.length],
      pct: total > 0 ? `${((r.value / total) * 100).toFixed(1)}%` : "0%",
    }));
  };

  const checkinBreakdown = useMemo(() => buildBreakdown("checkins"), [summary, dealerRows, region]);
  const missBreakdown = useMemo(() => buildBreakdown("miss_reports"), [summary, dealerRows, region]);
  const alBreakdown = useMemo(() => buildBreakdown("al_count"), [summary, dealerRows, region]);

  const filteredDealers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return dealerRows.filter((x) => {
      if (!q) return true;
      return `${x.region} ${x.dealer}`.toLowerCase().includes(q);
    });
  }, [dealerRows, search]);

  const regionTotals = useMemo(() => summary.reduce((acc, r) => ({
    roster: acc.roster + Number(r.roster_count || 0),
    active: acc.active + Number(r.active_sale || 0),
    visits: acc.visits + Number(r.checkins || 0),
    late830: acc.late830 + Number(r.late_after_830 || 0),
    before5: acc.before5 + Number(r.finish_before_5pm || 0),
    less20: acc.less20 + Number(r.less_than_20_visits || 0),
  }), { roster: 0, active: 0, visits: 0, late830: 0, before5: 0, less20: 0 }), [summary]);

  const dealerTotals = useMemo(() => filteredDealers.reduce((acc, r) => ({
    roster: acc.roster + Number(r.roster_count || 0),
    active: acc.active + Number(r.active_sale || 0),
    visits: acc.visits + Number(r.checkins || 0),
    late830: acc.late830 + Number(r.late_after_830 || 0),
    before5: acc.before5 + Number(r.finish_before_5pm || 0),
    less20: acc.less20 + Number(r.less_than_20_visits || 0),
  }), { roster: 0, active: 0, visits: 0, late830: 0, before5: 0, less20: 0 }), [filteredDealers]);

  function exportRows(targetTab = "By Dealer") {
    const isReg = targetTab === "By Region";
    const items = isReg ? summary : filteredDealers;
    if (!items.length) return;
    const headers = isReg
      ? ["Region", "Roster", "Active SO", "Total Visits", "Late Report (> 8:30 AM)", "Finish Before 5:00 PM", "Less Than 20 Visits"]
      : ["Region", "Dealer", "Roster", "Active SO", "Total Visits", "Late Report (> 8:30 AM)", "Finish Before 5:00 PM", "Less Than 20 Visits"];
    const toRow = (x) => isReg
      ? [x.region, x.roster_count, x.active_sale, x.checkins, x.late_after_830 || 0, x.finish_before_5pm || 0, x.less_than_20_visits || 0]
      : [x.region, x.dealer, x.roster_count, x.active_sale, x.checkins, x.late_after_830 || 0, x.finish_before_5pm || 0, x.less_than_20_visits || 0];
    const csv = [headers.join(","), ...items.map((x) => toRow(x).map((v) => `"${String(v ?? "").replaceAll('"', '""')}"`).join(","))].join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" }));
    a.download = `SO_Compliance_${targetTab.replaceAll(" ", "_")}_${start}_${end}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <div className="sa-perf-page">
      <div className="plan-view-tabs" role="tablist" aria-label="Performance sub pages" style={{ marginBottom: 14 }}>
        <button type="button" role="tab" aria-selected={true} className="selected" onClick={() => onSwitchSubPage?.("Performance")}>Operations overview</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Commune")}>Count Visit by Commune</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Monthly")}>Monthly Visit Matrix</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Comparison")}>Comparison Issue Monthly</button>
        <button type="button" role="tab" aria-selected={false} onClick={() => onSwitchSubPage?.("Performance Plan Coverage")}>Plan Coverage &amp; Visit</button>
      </div>
      <div className="sa-perf-header">
        <div>
          <div className="sa-perf-eyebrow">— {eyebrowDate}</div>
          <h2 className="sa-perf-title">Operations overview</h2>
          <p className="sa-perf-sub">A live view of your field team and reporting activity.</p>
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
          <button type="button" className="sa-btn-emerald" onClick={() => exportRows("By Dealer")} disabled={loading || !report}>
            <DownloadSimple size={16} weight="bold" />
            <span>Export report</span>
          </button>
        </div>
      </div>

      {error && <p className="api-error" role="alert">{error}</p>}

      <div className="sa-analyst-bar">
        <div>
          <h3 className="sa-analyst-heading">Performance Analyst</h3>
          <p className="sa-analyst-sub">{fmtDMY(start)} – {fmtDMY(end)} · Check In, Miss Report &amp; Annual Leave</p>
        </div>
        <div className="sa-analyst-filters">
          <RegionDealerFilters {...{ region, setRegion, dealer, setDealer }} />
          <div className="sa-analyst-pill-group" role="tablist" aria-label="Time granularity">
            {["Daily", "Weekly", "Monthly"].map((g) => (
              <button key={g} type="button" role="tab" aria-selected={granularity === g}
                className={`sa-analyst-pill ${granularity === g ? "active" : ""}`}
                onClick={() => setGranularity(g)}>{g}</button>
            ))}
          </div>
        </div>
      </div>

      <div className="sa-analyst-main-grid">
        <div className="panel sa-card-unified">
          <div className="panel-head">
            <div>
              <h2>Activity Trend ({granularity})</h2>
              <p>Check In, Miss Report &amp; Annual Leave over time</p>
            </div>
          </div>
          <div className="chart-wrap">
            {loading ? <div className="empty" role="status">Loading performance trend…</div> : error ? <div className="empty">Data unavailable.</div> : (
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={trendSeries} margin={{ top: 26, right: 20, left: 8, bottom: 16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e6eeea" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: "#677975" }} />
                  <YAxis tick={{ fontSize: 11, fill: "#677975" }} padding={{ top: 18, bottom: 18 }} />
                  <Tooltip />
                  <Legend />
                  <Line type="monotone" dataKey="checkins" name="Check In" stroke="#0353a4" strokeWidth={2.5} dot={{ r: 3.5 }}>
                    <LabelList dataKey="checkins" content={makeNonOverlapLineLabel("checkins", ["miss_reports", "al_count"], "#0353a4")} />
                  </Line>
                  <Line type="monotone" dataKey="miss_reports" name="Miss Report" stroke="#d96b43" strokeWidth={2.5} dot={{ r: 3.5 }}>
                    <LabelList dataKey="miss_reports" content={makeNonOverlapLineLabel("miss_reports", ["checkins", "al_count"], "#d96b43")} />
                  </Line>
                  <Line type="monotone" dataKey="al_count" name="Annual Leave" stroke="#6366f1" strokeWidth={2.5} dot={{ r: 3.5 }}>
                    <LabelList dataKey="al_count" content={makeNonOverlapLineLabel("al_count", ["checkins", "miss_reports"], "#6366f1")} />
                  </Line>
                </LineChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        <div className="panel sa-card-unified">
          <div className="panel-head">
            <div>
              <h2>Overall Mix · Pie Chart</h2>
              <p>Share of Check In, Miss Report &amp; Annual Leave</p>
            </div>
          </div>
          <div className="sa-mix-body">
            {loading ? <div className="empty" role="status">Loading mix…</div> : error ? <div className="empty">Data unavailable.</div> : (
              <>
                <div className="sa-pie-box">
                  <ResponsiveContainer width="100%" height={220}>
                    <PieChart>
                      <Pie data={overallMix} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={48} outerRadius={78} paddingAngle={2} label={({ value }) => (value > 0 ? value.toLocaleString() : "")} labelLine={false}>
                        {overallMix.map((entry) => <Cell key={entry.name} fill={entry.color} />)}
                      </Pie>
                      <Tooltip />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
                <div className="sa-mix-legend">
                  {overallMix.map((item) => (
                    <div className="sa-mix-row" key={item.name}>
                      <span className="sa-mix-dot" style={{ background: item.color }} />
                      <span className="sa-mix-name">{item.name}</span>
                      <strong className="sa-mix-val">{item.value.toLocaleString()}</strong>
                      <span className="sa-mix-pct">{item.pct}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="panel sa-card-unified" style={{ marginTop: 16 }}>
        <div className="panel-head sa-recent-head">
          <div>
            <h2>Outlet Visit &amp; Visit Performance (20 Visits · {granularity})</h2>
            <p>
              Outlet Visit: <b>{visitTierTotals.visits.toLocaleString()}</b> · Less 20 Visit: <b>{visitTierTotals.less20.toLocaleString()} Case</b> · Over 20 Visit: <b>{visitTierTotals.over20.toLocaleString()} Case</b>
            </p>
          </div>
        </div>
        <div style={{ width: "100%", height: 320, padding: "8px 16px 8px" }}>
          {loading ? <div className="empty" role="status">Loading visit chart…</div> : error ? <div className="empty">Data unavailable.</div> : (
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={trendSeries} margin={{ top: 28, right: 20, left: 6, bottom: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e6eeea" vertical={false} />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: "#334155", fontWeight: 600 }} />
                <YAxis yAxisId="cases" tick={{ fontSize: 11, fill: "#475569" }} allowDecimals={false} padding={{ top: 24, bottom: 38 }} />
                <YAxis yAxisId="visits" orientation="right" tick={{ fontSize: 11, fill: "#64748b" }} allowDecimals={false} domain={[0, (m) => Math.max(10, Math.ceil((m || 100) * 1.15))]} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Bar yAxisId="visits" dataKey="checkins" name="Outlet Visit" fill="#e2e8f0" barSize={32} radius={[4, 4, 0, 0]}>
                  <LabelList dataKey="checkins" content={makeBarBottomPillLabel("#dc2626")} />
                </Bar>
                <Line yAxisId="cases" type="monotone" dataKey="less_20_visit" name="Less 20 Visit" stroke="#ea580c" strokeWidth={2.5} dot={{ r: 4, fill: "#ea580c" }}>
                  <LabelList dataKey="less_20_visit" content={makeNonOverlapLineLabel("less_20_visit", ["over_20_visit"], "#ea580c")} />
                </Line>
                <Line yAxisId="cases" type="monotone" dataKey="over_20_visit" name="Over 20 Visit" stroke="#15803d" strokeWidth={2.5} dot={{ r: 4, fill: "#15803d" }}>
                  <LabelList dataKey="over_20_visit" content={makeNonOverlapLineLabel("over_20_visit", ["less_20_visit"], "#15803d")} />
                </Line>
              </ComposedChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>

      <div className="sa-perf-triple-grid" style={{ marginTop: 16 }}>
        {[
          { title: "Performance Check In", total: totalCheckins, accent: "#0353a4", rows: checkinBreakdown },
          { title: "Performance Miss Report", total: totalMiss, accent: "#d96b43", rows: missBreakdown },
          { title: "Performance AL", total: totalAL, accent: "#6366f1", rows: alBreakdown },
        ].map((card) => (
          <div className="panel sa-card-unified sa-perf-metric-card" key={card.title}>
            <div className="sa-perf-card-top">
              <div>
                <div className="sa-perf-card-label">{card.title}</div>
                <div className="sa-perf-metric-value" style={{ color: card.accent }}>
                  {loading ? "…" : card.total.toLocaleString()}
                </div>
              </div>
              <div className="sa-perf-card-pills">
                <span>{granularity}</span>
                <span>{region === "All Regions" ? "All Regions" : region}</span>
              </div>
            </div>
            {loading ? <div className="empty">Loading…</div> : card.rows.length ? (
              <div className="sa-perf-card-body">
                <div className="sa-mini-pie">
                  <ResponsiveContainer width="100%" height={130}>
                    <PieChart>
                      <Pie data={card.rows} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={30} outerRadius={52} paddingAngle={2}>
                        {card.rows.map((entry) => <Cell key={entry.name} fill={entry.color} />)}
                      </Pie>
                      <Tooltip />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
                <div className="sa-perf-mini-list">
                  {card.rows.map((r) => (
                    <div className="sa-perf-breakdown-row" key={r.name}>
                      <span className="sa-mix-dot" style={{ background: r.color }} />
                      <span className="sa-breakdown-name">{r.name}</span>
                      <b>{r.value.toLocaleString()}</b>
                      <small>{r.pct}</small>
                    </div>
                  ))}
                </div>
              </div>
            ) : <div className="empty">No records in range.</div>}
          </div>
        ))}
      </div>

      <div className="panel sa-card-unified" style={{ marginTop: 16 }}>
        <div className="panel-head sa-recent-head">
          <div>
            <h2>Compliance Analytics · All Regions</h2>
            <p>
              {summary.length} regions · Late after 8:30 AM: <b>{regionTotals.late830.toLocaleString()}</b> · Finish before 5:00 PM: <b>{regionTotals.before5.toLocaleString()}</b> · Less than 20 visits: <b>{regionTotals.less20.toLocaleString()}</b>
            </p>
          </div>
          <div className="sa-recent-tools">
            <button type="button" className="secondary" onClick={() => exportRows("By Region")} disabled={loading || !summary.length}>Export CSV</button>
          </div>
        </div>

        {summary.length > 0 && (
          <div style={{ width: "100%", height: 260, padding: "8px 16px 4px" }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={summary} margin={{ top: 26, right: 16, left: 0, bottom: 4 }} barGap={4} barCategoryGap="16%">
                <CartesianGrid strokeDasharray="3 3" stroke="#e5ebe7" />
                <XAxis dataKey="region" tick={{ fontSize: 12, fill: "#334155", fontWeight: 600 }} />
                <YAxis tick={{ fontSize: 11, fill: "#64748b" }} allowDecimals={false} padding={{ top: 18 }} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey="late_after_830" name="Late Report (> 8:30 AM)" fill="#f59e0b" radius={[4, 4, 0, 0]}>
                  <LabelList dataKey="late_after_830" position="top" offset={5} style={{ fontSize: 10, fontWeight: 700, fill: "#b45309", paintOrder: "stroke", stroke: "#ffffff", strokeWidth: 3 }} formatter={(v) => (v > 0 ? v : "")} />
                </Bar>
                <Bar dataKey="finish_before_5pm" name="Finish Before 4:30 PM" fill="#ef4444" radius={[4, 4, 0, 0]}>
                  <LabelList dataKey="finish_before_5pm" position="top" offset={5} style={{ fontSize: 10, fontWeight: 700, fill: "#b91c1c", paintOrder: "stroke", stroke: "#ffffff", strokeWidth: 3 }} formatter={(v) => (v > 0 ? v : "")} />
                </Bar>
                <Bar dataKey="less_than_20_visits" name="Less Than 20 Visits" fill="#8b5cf6" radius={[4, 4, 0, 0]}>
                  <LabelList dataKey="less_than_20_visits" position="top" offset={5} style={{ fontSize: 10, fontWeight: 700, fill: "#6d28d9", paintOrder: "stroke", stroke: "#ffffff", strokeWidth: 3 }} formatter={(v) => (v > 0 ? v : "")} />
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Region</th>
                <th>Roster</th>
                <th>Active SO</th>
                <th>Total Visits</th>
                <th>Late Report (&gt; 8:30 AM)</th>
                <th>Finish Before 5:00 PM</th>
                <th>Less Than 20 Visits</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td className="empty" colSpan={7}>Loading region analytics…</td></tr>
              ) : summary.length ? (
                <>
                  {summary.map((r) => (
                    <tr key={r.region}>
                      <td><span className="region-tag">{r.region}</span></td>
                      <td>{r.roster_count}</td>
                      <td>{r.active_sale}</td>
                      <td><b>{Number(r.checkins || 0).toLocaleString()}</b></td>
                      <td>
                        <span style={{ display: "inline-block", minWidth: 34, textAlign: "center", padding: "2px 8px", borderRadius: 999, fontWeight: 700, fontSize: 12, background: (r.late_after_830 || 0) > 0 ? "#fef3c7" : "#f1f5f9", color: (r.late_after_830 || 0) > 0 ? "#92400e" : "#64748b" }}>
                          {Number(r.late_after_830 || 0).toLocaleString()}
                        </span>
                      </td>
                      <td>
                        <span style={{ display: "inline-block", minWidth: 34, textAlign: "center", padding: "2px 8px", borderRadius: 999, fontWeight: 700, fontSize: 12, background: (r.finish_before_5pm || 0) > 0 ? "#fee2e2" : "#f1f5f9", color: (r.finish_before_5pm || 0) > 0 ? "#991b1b" : "#64748b" }}>
                          {Number(r.finish_before_5pm || 0).toLocaleString()}
                        </span>
                      </td>
                      <td>
                        <span style={{ display: "inline-block", minWidth: 34, textAlign: "center", padding: "2px 8px", borderRadius: 999, fontWeight: 700, fontSize: 12, background: (r.less_than_20_visits || 0) > 0 ? "#ede9fe" : "#f1f5f9", color: (r.less_than_20_visits || 0) > 0 ? "#5b21b6" : "#64748b" }}>
                          {Number(r.less_than_20_visits || 0).toLocaleString()}
                        </span>
                      </td>
                    </tr>
                  ))}
                  <tr style={{ background: "#f8fafc", fontWeight: 700 }}>
                    <td>Grand Total</td>
                    <td>{regionTotals.roster.toLocaleString()}</td>
                    <td>{regionTotals.active.toLocaleString()}</td>
                    <td>{regionTotals.visits.toLocaleString()}</td>
                    <td>{regionTotals.late830.toLocaleString()}</td>
                    <td>{regionTotals.before5.toLocaleString()}</td>
                    <td>{regionTotals.less20.toLocaleString()}</td>
                  </tr>
                </>
              ) : (
                <tr><td className="empty" colSpan={7}>No region records for this period.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="panel sa-card-unified" style={{ marginTop: 16 }}>
        <div className="panel-head sa-recent-head">
          <div>
            <h2>Compliance Analytics · All Dealers</h2>
            <p>
              {filteredDealers.length} dealers · Late after 8:30 AM: <b>{dealerTotals.late830.toLocaleString()}</b> · Finish before 5:00 PM: <b>{dealerTotals.before5.toLocaleString()}</b> · Less than 20 visits: <b>{dealerTotals.less20.toLocaleString()}</b>
            </p>
          </div>
          <div className="sa-recent-tools">
            <div className="sa-inline-search">
              <MagnifyingGlass size={15} />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search region or dealer…" />
            </div>
            <button type="button" className="secondary" onClick={() => exportRows("By Dealer")} disabled={loading || !filteredDealers.length}>Export CSV</button>
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Region</th>
                <th>Dealer</th>
                <th>Roster</th>
                <th>Active SO</th>
                <th>Total Visits</th>
                <th>Late Report (&gt; 8:30 AM)</th>
                <th>Finish Before 5:00 PM</th>
                <th>Less Than 20 Visits</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td className="empty" colSpan={8}>Loading dealer analytics…</td></tr>
              ) : filteredDealers.length ? (
                <>
                  {filteredDealers.map((r) => (
                    <tr key={`${r.region}-${r.dealer}`}>
                      <td><span className="region-tag">{r.region}</span></td>
                      <td><span className="dealer-tag">{r.dealer}</span></td>
                      <td>{r.roster_count}</td>
                      <td>{r.active_sale}</td>
                      <td><b>{Number(r.checkins || 0).toLocaleString()}</b></td>
                      <td>
                        <span style={{ display: "inline-block", minWidth: 34, textAlign: "center", padding: "2px 8px", borderRadius: 999, fontWeight: 700, fontSize: 12, background: (r.late_after_830 || 0) > 0 ? "#fef3c7" : "#f1f5f9", color: (r.late_after_830 || 0) > 0 ? "#92400e" : "#64748b" }}>
                          {Number(r.late_after_830 || 0).toLocaleString()}
                        </span>
                      </td>
                      <td>
                        <span style={{ display: "inline-block", minWidth: 34, textAlign: "center", padding: "2px 8px", borderRadius: 999, fontWeight: 700, fontSize: 12, background: (r.finish_before_5pm || 0) > 0 ? "#fee2e2" : "#f1f5f9", color: (r.finish_before_5pm || 0) > 0 ? "#991b1b" : "#64748b" }}>
                          {Number(r.finish_before_5pm || 0).toLocaleString()}
                        </span>
                      </td>
                      <td>
                        <span style={{ display: "inline-block", minWidth: 34, textAlign: "center", padding: "2px 8px", borderRadius: 999, fontWeight: 700, fontSize: 12, background: (r.less_than_20_visits || 0) > 0 ? "#ede9fe" : "#f1f5f9", color: (r.less_than_20_visits || 0) > 0 ? "#5b21b6" : "#64748b" }}>
                          {Number(r.less_than_20_visits || 0).toLocaleString()}
                        </span>
                      </td>
                    </tr>
                  ))}
                  <tr style={{ background: "#f8fafc", fontWeight: 700 }}>
                    <td colSpan={2}>Grand Total</td>
                    <td>{dealerTotals.roster.toLocaleString()}</td>
                    <td>{dealerTotals.active.toLocaleString()}</td>
                    <td>{dealerTotals.visits.toLocaleString()}</td>
                    <td>{dealerTotals.late830.toLocaleString()}</td>
                    <td>{dealerTotals.before5.toLocaleString()}</td>
                    <td>{dealerTotals.less20.toLocaleString()}</td>
                  </tr>
                </>
              ) : (
                <tr><td className="empty" colSpan={8}>No matching dealer records for this period.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function Master() {
  const [data, setData] = useState([]),
    [region, setRegion] = useState("All Regions"),
    [dealer, setDealer] = useState("All Dealers"),
    [statusMasterFilter, setStatusMasterFilter] = useState("All Status Master"),
    [edit, setEdit] = useState(null), [search, setSearch] = useState(""), [error, setError] = useState("");
  const [reportFrom, setReportFrom] = useState(""), [reportTo, setReportTo] = useState("");
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [feedback, setFeedback] = useState("");
  async function uploadMaster(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setError(""); setFeedback(""); setUploading(true);
    try {
      const payload = new FormData(); payload.append("file", file);
      const result = await adminApi("/api/v1/admin/roster/upload", {method:"POST",body:payload});
      const {items} = await adminApi("/api/v1/admin/roster");
      setData(items.map(x=>({id:x.employee_id,name:x.real_name,telegram:x.telegram_id||"",username:x.username,region:x.region,dealer:x.dealer,role:x.position,active:x.active,source:x.source,statusMaster:x.status_master||"New Join",telegramGroup:x.telegram_group||"",reportedRegion:x.reported_region||"",reportedDealer:x.reported_dealer||"",lastReportAt:x.last_report_at||""})));
      setFeedback(`Master Sale updated: ${result.rows} employees imported from ${result.filename}.`);
    } catch(e) {setError(e.message)}
    finally {setUploading(false);event.target.value=""}
  }
  async function deleteFromMaster(user) {
    if (!window.confirm(`Delete ${user.name} (${user.id}) from Master Sale?\nThis disables their account and hides them from the master. Historical check-ins will be preserved.`)) return;
    setError(""); setFeedback("");
    try {
      await adminApi(`/api/v1/admin/roster/${encodeURIComponent(user.id)}`, {method:"DELETE"});
      setData(rows=>rows.filter(x=>x.id!==user.id));
      setFeedback(`${user.name} removed from Master Sale; historical reports preserved.`);
    } catch(e) {setError(e.message)}
  }
  useEffect(() => {
    let active = true;
    adminApi("/api/v1/admin/roster")
      .then(({items})=>{if(active)setData(items.map(x=>({id:x.employee_id,name:x.real_name,telegram:x.telegram_id||"",username:x.username,region:x.region,dealer:x.dealer,role:x.position,active:x.active,source:x.source,statusMaster:x.status_master|| (x.source==="excel"?"In Master":"New Join"),telegramGroup:x.telegram_group||"",reportedRegion:x.reported_region||"",reportedDealer:x.reported_dealer||"",lastReportAt:x.last_report_at||""})))} )
      .catch(e=>{if(active)setError(e.message)})
      .finally(()=>{if(active)setLoading(false)});
    return ()=>{active=false};
  }, []);
  async function useReportedGroup(user) {
    if (!user.reportedRegion || !user.reportedDealer) return;
    setError("");
    try {
      const payload={employee_id:user.id,telegram_id:user.telegram?Number(user.telegram):null,real_name:user.name,username:user.username||"",region:user.reportedRegion,dealer:user.reportedDealer,position:user.role,active:user.active};
      const result=await adminApi(`/api/v1/admin/roster/${encodeURIComponent(user.id)}`,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
      setData(rows=>rows.map(x=>x.id===user.id?{...x,region:result.region,dealer:result.dealer}:x));
    } catch(e) { setError(e.message); }
  }
  const filtered = data
    .filter(
      (u) =>
        (region === "All Regions" || u.region === region) &&
        (dealer === "All Dealers" || u.dealer === dealer) &&
        (statusMasterFilter === "All Status Master" || u.statusMaster === statusMasterFilter) &&
        (!reportFrom || (u.lastReportAt && String(u.lastReportAt).slice(0, 10) >= reportFrom)) &&
        (!reportTo || (u.lastReportAt && String(u.lastReportAt).slice(0, 10) <= reportTo)) &&
        (!search || `${u.id} ${u.name} ${u.telegram} ${u.telegramGroup}`.toLowerCase().includes(search.toLowerCase())),
    )
    .sort(
      (a, b) =>
        a.region.localeCompare(b.region) || a.dealer.localeCompare(b.dealer),
    );
  const activeSales=data.filter(u=>u.active&&["SO","SS"].includes(String(u.role||"").toUpperCase()));
  const newJoinCount=activeSales.filter(u=>u.statusMaster==="New Join").length;
  const masterCount=activeSales.filter(u=>u.statusMaster==="In Master").length;
  return (
    <>
      <div className="section-title">
        <div>
          <h2>Sale Employee Master</h2>
          
        </div>
        <div className="master-actions">
        <label className="primary upload-button" aria-label="Upload Master Sale Excel">
          <UploadSimple /> {uploading ? "Uploading…" : "Upload Master Sale"}
          <input type="file" accept=".xlsx" disabled={uploading} onChange={uploadMaster} />
        </label>
        <button
          className="primary"
          onClick={() => {
            setError("");
            setFeedback("");
            setEdit({
              isNew: true,
              originalId: "",
              id: "",
              name: "",
              telegram: "",
              region: "R1",
              dealer: "CA1",
              role: "SO",
              active: true,
            });
          }}
        >
          <Plus /> Add Sale User
        </button>
        </div>
      </div>
      
      {feedback && <p className="api-success" role="status">{feedback}</p>}
      {error && <p className="api-error" role="alert">{error}</p>}
      <div className="metrics master-metrics">
        <Metric name="Total Sale" value={loading?"Loading…":activeSales.length.toLocaleString()} />
        <Metric name="Total Sale New Join" value={loading?"Loading…":newJoinCount.toLocaleString()} />
        <Metric name="Total Sale Master" value={loading?"Loading…":masterCount.toLocaleString()} />
      </div>
      <div className="panel controls master-controls">
        <RegionDealerFilters {...{ region, setRegion, dealer, setDealer }} />
        <label className="field grow">
          <span>Search Employee</span>
          <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Employee ID, name, Telegram ID…" />
        </label>
        <label className="field">
          <span>Status Master</span>
          <select value={statusMasterFilter} onChange={e=>setStatusMasterFilter(e.target.value)}>
            <option>All Status Master</option>
            <option>In Master</option>
            <option>New Join</option>
          </select>
        </label>
        <label className="field">
          <span>Last report from</span>
          <input type="date" value={reportFrom} max={reportTo || undefined} onChange={e=>setReportFrom(e.target.value)} />
        </label>
        <label className="field">
          <span>Last report to</span>
          <input type="date" value={reportTo} min={reportFrom || undefined} onChange={e=>setReportTo(e.target.value)} />
        </label>
      </div>
      <div className="panel table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>Employee ID</th>
              <th>Real Name</th>
              <th>Region</th>
              <th>Dealer</th>
              <th>Telegram Group</th>
              <th>Telegram ID</th>
              <th>Position</th>
              <th>Status</th>
              <th>Status Master</th>
              <th>Last Report</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {loading ? <tr><td className="empty" colSpan={11}>Loading roster…</td></tr> : filtered.map((u) => (
              <tr key={u.id}>
                <td>
                  <b>{u.id}</b>
                </td>
                <td>{u.name}</td>
                <td>
                  <span className="region-tag">{u.region}</span>
                </td>
                <td>
                  <span className="dealer-tag">{u.dealer}</span>
                </td>
                <td>
                  <span className="dealer-tag">{u.telegramGroup || "No report yet"}</span>
                  {u.reportedRegion && u.reportedDealer &&
                   (u.region !== u.reportedRegion || u.dealer !== u.reportedDealer) &&
                    <button className="secondary compact" title="Assign this user to the latest valid report group" onClick={()=>useReportedGroup(u)}>Use reported group</button>}
                </td>
                <td>{u.telegram}</td>
                <td>{u.role}</td>
                <td>
                  <span className={"status " + (!u.active ? "danger" : "")}>
                    {u.active ? "Active" : "Disabled"}
                  </span>
                </td>
                <td><span className={"master-status " + (u.statusMaster==="New Join"?"master-status-new":"master-status-in")}>{u.statusMaster}</span></td>
                <td>{u.lastReportAt ? String(u.lastReportAt).slice(0, 10) : "—"}</td>
                <td>
                  <button
                    className="icon-btn"
                    onClick={() => {
                      setError("");
                      setFeedback("");
                      setEdit({ ...u, isNew: false, originalId: u.id });
                    }}
                  >
                    <PencilSimple />
                  </button>
                  <button className="secondary compact" onClick={async()=>{
                    try { const response=await adminApi(`/api/v1/admin/roster/${encodeURIComponent(u.id)}`,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({employee_id:u.id,telegram_id:u.telegram?Number(u.telegram):null,real_name:u.name,username:u.username||"",region:u.region,dealer:u.dealer,position:u.role,active:!u.active})});
                      setData(rows=>rows.map(x=>x.id===u.id?{...x,active:response.active}:x));
                    } catch(e){setError(e.message)}
                  }}>{u.active?"Disable":"Enable"}</button>
                  <button className="secondary compact master-delete" title={`Remove ${u.name} from Master Sale`} onClick={()=>deleteFromMaster(u)}><UserMinus /> Delete</button>
                </td>
              </tr>
            ))}
            {!loading && !error && filtered.length === 0 && <tr><td className="empty" colSpan={11}>No employees match the current filters.</td></tr>}
          </tbody>
        </table>
      </div>
      <AnimatePresence>
        {edit && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            style={{
              position: "fixed",
              inset: 0,
              background: "rgba(17, 45, 35, 0.35)",
              backdropFilter: "blur(3px)",
              zIndex: 50,
              display: "grid",
              placeItems: "center",
            }}
          >
            <motion.div
              initial={{ y: 20, scale: 0.98 }}
              animate={{ y: 0, scale: 1 }}
              className="panel"
              style={{ width: 620 }}
            >
              <div className="panel-head">
                <div>
                  <h2>{edit.isNew ? "Add Sale User" : "Edit Sale User"}</h2>
                  
                </div>
                <button className="icon-btn" onClick={() => setEdit(null)}>
                  ×
                </button>
              </div>
              <div className="form-grid">
                {[
                  ["Employee ID", "id"],
                  ["Real Name", "name"],
                  ["Telegram ID", "telegram"],
                ].map(([l, k]) => (
                <label key={k} className="field">
                    <span>{l}</span>
                    <input
                      value={edit[k]}
                      onChange={(e) =>
                        setEdit({ ...edit, [k]: e.target.value })
                      }
                    />
                  </label>
                ))}
                <label className="field"><span>Status</span><select value={edit.active===false?"Disabled":"Active"} onChange={e=>setEdit({...edit,active:e.target.value==="Active"})}><option>Active</option><option>Disabled</option></select></label>
                <label className="field">
                  <span>Region</span>
                  <select
                    value={edit.region}
                    onChange={(e) =>
                      setEdit({
                        ...edit,
                        region: e.target.value,
                        dealer: dealerGroups[e.target.value][0],
                      })
                    }
                  >
                    {Object.keys(dealerGroups).map((r) => (
                      <option key={r}>{r}</option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Dealer</span>
                  <select
                    value={edit.dealer}
                    onChange={(e) =>
                      setEdit({ ...edit, dealer: e.target.value })
                    }
                  >
                    {dealerGroups[edit.region].map((d) => (
                      <option key={d}>{d}</option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Position</span>
                  <select
                    value={edit.role}
                    onChange={(e) => setEdit({ ...edit, role: e.target.value })}
                  >
                    <option>SO</option>
                    <option>SS</option>
                    <option>SA</option>
                    <option>SL</option>
                  </select>
                </label>
              </div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "flex-end",
                  gap: 10,
                  padding: "0 20px 20px",
                }}
              >
                <button className="secondary" onClick={() => setEdit(null)}>
                  Cancel
                </button>
                <button
                  className="primary"
                  onClick={async () => {
                    setError("");
                    setFeedback("");
                    const nextId = String(edit.id || "").trim();
                    const targetId = String(edit.originalId || "").trim();
                    const isEdit = !edit.isNew && Boolean(targetId);
                    if (!nextId || !String(edit.name || "").trim()) {
                      setError("Employee ID and Real Name are required.");
                      return;
                    }
                    const payload = {
                      employee_id: nextId,
                      ...(isEdit && nextId !== targetId ? { new_employee_id: nextId } : {}),
                      telegram_id: edit.telegram ? Number(edit.telegram) : null,
                      real_name: String(edit.name || "").trim(),
                      username: edit.username || "",
                      region: edit.region,
                      dealer: edit.dealer,
                      position: edit.role,
                      active: edit.active !== false,
                    };
                    try {
                      const response = await adminApi(
                        isEdit ? `/api/v1/admin/roster/${encodeURIComponent(targetId)}` : "/api/v1/admin/roster",
                        {
                          method: isEdit ? "PATCH" : "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify(payload),
                        },
                      );
                      const saved = {
                        id: response.employee_id || payload.employee_id,
                        name: response.real_name || payload.real_name,
                        telegram: response.telegram_id ?? payload.telegram_id ?? "",
                        username: response.username ?? payload.username ?? "",
                        region: response.region || payload.region,
                        dealer: response.dealer || payload.dealer,
                        role: response.position || payload.position,
                        active: response.active !== undefined ? response.active : payload.active,
                        source: response.source || edit.source || (isEdit ? "excel" : "dashboard"),
                        statusMaster:
                          response.status_master ||
                          edit.statusMaster ||
                          (response.source === "excel" ? "In Master" : "New Join"),
                        telegramGroup:
                          response.region && response.dealer
                            ? `${response.region}-${response.dealer}`
                            : edit.telegramGroup || `${payload.region}-${payload.dealer}`,
                        reportedRegion: edit.reportedRegion || "",
                        reportedDealer: edit.reportedDealer || "",
                        lastReportAt: edit.lastReportAt || "",
                      };
                      setData((rows) => {
                        const matchKey = isEdit ? targetId : saved.id;
                        return rows.some((x) => x.id === matchKey || x.id === saved.id)
                          ? rows.map((x) => (x.id === matchKey || x.id === saved.id ? saved : x))
                          : [saved, ...rows];
                      });
                      setEdit(null);
                      setFeedback(
                        response.queued_to_kv
                          ? response.detail || `${saved.name} (${saved.id}) queued for D1 sync.`
                          : `${saved.name} (${saved.id}) ${isEdit ? "updated" : "added"}.`,
                      );
                    } catch (e) {
                      setError(e.message);
                    }
                  }}
                >
                  <FloppyDisk /> {edit.isNew ? "Add User" : "Save Changes"}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

function Plan() {
  const [view, setView] = useState("workbook");
  const [plan, setPlan] = useState({ latest: {}, items: [], dates: [], columns: [] });
  const [error, setError] = useState("");
  const refresh = () => adminApi("/api/v1/admin/plans").then(setPlan).catch((e) => setError(e.message));
  useEffect(() => { refresh(); }, []);
  return (
    <div className="plan-page">
      <div className="plan-view-tabs" role="tablist" aria-label="Plan SO pages">
        <button role="tab" aria-selected={view === "workbook"} className={view === "workbook" ? "selected" : ""} onClick={() => setView("workbook")}>Plan workbook</button>
        <button role="tab" aria-selected={view === "actual"} className={view === "actual" ? "selected" : ""} onClick={() => setView("actual")}>Actual Plan · All employees</button>
        <button role="tab" aria-selected={view === "alerts"} className={view === "alerts" ? "selected" : ""} onClick={() => setView("alerts")}>Alert Settings (By Day &amp; SO)</button>
      </div>
      {view === "actual" ? (
        <ActualPlan api={adminApi} RegionDealerFilters={RegionDealerFilters} Metric={Metric} />
      ) : view === "alerts" ? (
        <PlanAlertRulesPanel plan={plan} />
      ) : (
        <PlanWorkbook plan={plan} setPlan={setPlan} parentError={error} setParentError={setError} refreshPlan={refresh} />
      )}
    </div>
  );
}
function PlanWorkbook({ plan, setPlan, parentError, setParentError, refreshPlan }) {
  const error = parentError;
  const setError = setParentError;
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [editMode, setEditMode] = useState(false);
  const [pendingEdits, setPendingEdits] = useState({});
  const [planDate, setPlanDate] = useState("All dates");
  const [planRegion, setPlanRegion] = useState("All Regions");
  const [planDealer, setPlanDealer] = useState("All Dealers");
  const [planSearch, setPlanSearch] = useState("");
  const [page, setPage] = useState(0);
  const pageSize = 100;
  const EDIT_MARKS = ["", "RWS", "ALL", "HOR", "R"];
  const cellEditKey = (row, day) => `${row.source_sheet || ""}::${row.source_row || 0}::${row.values?.["employee id"] || ""}::${row.values?.commune || ""}::${day}`;
  const toggleScheduleCell = (row, day) => {
    const k = cellEditKey(row, day);
    const curVal = pendingEdits[k] !== undefined ? pendingEdits[k].value : String(row.schedule?.[day] ?? "").trim();
    const curIdx = EDIT_MARKS.indexOf(curVal.toUpperCase());
    const nextVal = EDIT_MARKS[(curIdx + 1) % EDIT_MARKS.length];
    setPendingEdits((prev) => ({
      ...prev,
      [k]: {
        source_sheet: row.source_sheet,
        source_row: row.source_row,
        employee_id: row.values?.["employee id"] || "",
        commune: row.values?.commune || "",
        day,
        value: nextVal,
      },
    }));
  };
  const pendingList = Object.values(pendingEdits);
  async function savePlanEdits() {
    if (!pendingList.length) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const res = await adminApi("/api/v1/admin/plans/update-cells", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ changes: pendingList }),
      });
      setPendingEdits({});
      setEditMode(false);
      await refreshPlan();
      setNotice(`Saved ${res.updated_cells || pendingList.length} schedule edit(s) to database.`);
    } catch (e) {
      setError(e.message || "Failed to save edits");
    } finally {
      setBusy(false);
    }
  }
  async function upload(event) {
    const file = event.target.files?.[0]; event.target.value = "";
    if (!file) return;
    setBusy(true); setError(""); setNotice("");
    try {
      let result;
      try {
        const parsed = await parsePlanWorkbookFile(file);
        result = await adminApi("/api/v1/admin/plans/upload-json", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(parsed),
        });
      } catch (kvErr) {
        if (String(kvErr?.message || "").includes("404") || String(kvErr?.message || "").includes("405") || String(kvErr?.message || "").includes("Not Found")) {
          const form = new FormData(); form.append("file", file);
          result = await adminApi("/api/v1/admin/plans/upload", { method: "POST", body: form });
        } else {
          throw kvErr;
        }
      }
      setPlan(await adminApi("/api/v1/admin/plans"));
      setPlanDate("All dates");setPlanRegion("All Regions");setPlanDealer("All Dealers");setPlanSearch("");setPage(0);
      setNotice(`Plan uploaded (${result.storage === "d1_compact_state" ? `Compact D1 · ${result.d1_rows_written || 0} rows written` : result.storage === "kv" ? "Cloudflare KV · 0 D1 rows written" : "Database"}): ${Number(result.latest?.commune_rows||0).toLocaleString()} commune rows and ${Number(result.rows).toLocaleString()} scheduled date cells.`);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  async function removeOldPlan() {
    if (!window.confirm("Remove all old Plan Sale data from the database and dashboard?\nThis clears the current plan workbook and scheduled plan targets. You can upload a new Excel plan anytime.")) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await adminApi("/api/v1/admin/plans", { method: "DELETE" });
      setPlan({ latest: {}, items: [], dates: [], columns: [] });
      setPlanDate("All dates"); setPlanRegion("All Regions"); setPlanDealer("All Dealers"); setPlanSearch(""); setPage(0);
      setNotice(`Old Plan Sale data removed (${Number(result?.deleted_plan_rows || 0).toLocaleString()} plan rows cleared).`);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  const itemRows = plan.items || [];
  const dateOptions=plan.dates||[];
  const corePlanColumns=[
    {key:"region",label:"REGION",type:"data"},
    {key:"dealer",label:"DEALER",type:"data"},
    {key:"employee id",label:"EMPLOYEE ID",type:"data"},
    {key:"sale name",label:"SALE NAME",type:"data"},
    {key:"district",label:"DISTRICT",type:"data"},
    {key:"com.code",label:"Com.Code",type:"data"},
    {key:"commune",label:"COMMUNE NAME",type:"data"},
    {key:"dis. from dealer",label:"Dis. From Dealer",type:"data"},
    {key:"population",label:"Population",type:"data"},
    {key:"grade",label:"Grade",type:"data"},
    {key:"#market",label:"#Market",type:"data"},
    {key:"#factory",label:"#Factory",type:"data"},
    {key:"key location",label:"Key Location",type:"data"},
    {key:"market_health_1",label:"Market Health (OLD)",type:"data"},
    {key:"market_health_2",label:"Market Health (NEW)",type:"data"},
    {key:"#ws/ds",label:"#WS/DS",type:"data"},
    {key:"#horeca outlet",label:"#HORECA OUTLET",type:"data"},
  ];
  const scheduleDateList = planDate === "All dates"
    ? dateOptions.filter((d) => {
        // Show all active schedule dates (up to the last scheduled date + 2 days so trailing empty hidden cols don't clutter)
        return true;
      })
    : [planDate];
  const scheduleColumns = scheduleDateList.map((day) => {
    const dt = new Date(`${day}T00:00:00Z`);
    const dayNum = Number.isNaN(dt.getTime()) ? day.slice(-2) : String(dt.getUTCDate());
    const wk = Number.isNaN(dt.getTime()) ? "" : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][dt.getUTCDay()];
    return { key: day, label: dayNum, weekday: wk, isSunday: wk === "Sun", fullDate: day, type: "schedule" };
  });
  const columns=[...corePlanColumns, ...scheduleColumns];
  const getValue=(row,key)=>row.values?.[key]??"";
  const isScheduledMark=mark=>!(["","0","no","off","-","al"].includes(String(mark??"").trim().toLowerCase()));
  const regionOptions=[...new Set(itemRows.map(x=>getValue(x,"region")).filter(Boolean))].sort();
  const dealerOptions=[...new Set(itemRows.filter(x=>planRegion==="All Regions"||getValue(x,"region")===planRegion).map(x=>getValue(x,"dealer")).filter(Boolean))].sort();
  const normalizedSearch=planSearch.trim().toLowerCase();
  const visibleRows=itemRows.filter(x=>(planRegion==="All Regions"||getValue(x,"region")===planRegion)
    &&(planDealer==="All Dealers"||getValue(x,"dealer")===planDealer)
    &&(planDate==="All dates"||isScheduledMark(x.schedule?.[planDate]))
    &&(!normalizedSearch||corePlanColumns.map(column=>getValue(x,column.key)).join(" ").toLowerCase().includes(normalizedSearch)));
  const pageCount=Math.max(1,Math.ceil(visibleRows.length/pageSize));
  const currentPage=Math.min(page,pageCount-1);
  const pageRows=visibleRows.slice(currentPage*pageSize,(currentPage+1)*pageSize);
  const employeeCount = new Set(itemRows.map(x=>getValue(x,"employee id")).filter(Boolean)).size;
  const dealerCount = new Set(itemRows.map(x=>`${getValue(x,"region")}-${getValue(x,"dealer")}`).filter(x=>!x.endsWith("-")&&!x.startsWith("-"))).size;
  const districtCount = new Set(itemRows.map(x=>`${getValue(x,"region")}-${getValue(x,"dealer")}-${getValue(x,"district")}`).filter(x=>!x.endsWith("-")&&!x.includes("--"))).size;
  const communeCount = new Set(itemRows.map(x=>getValue(x,"com.code")||`${getValue(x,"region")}-${getValue(x,"dealer")}-${getValue(x,"commune")}`).filter(x=>x&&!String(x).endsWith("-"))).size;
  const scheduledCellCount=itemRows.reduce((sum,row)=>sum+dateOptions.reduce((count,day)=>{
    return count+(isScheduledMark(row.schedule?.[day])?1:0);
  },0),0);
  const showingRows=visibleRows.length?`${(currentPage*pageSize+1).toLocaleString()}–${Math.min((currentPage+1)*pageSize,visibleRows.length).toLocaleString()}`:"0";
  const FROZEN_PLAN_COLS = [
    { key: "region", width: 68 },
    { key: "dealer", width: 72 },
    { key: "employee id", width: 102 },
    { key: "sale name", width: 155 },
    { key: "district", width: 130 },
    { key: "com.code", width: 86 },
    { key: "commune", width: 165 },
    { key: "dis. from dealer", width: 108 },
  ];
  const frozenMeta = {};
  let frozenLeft = 0;
  FROZEN_PLAN_COLS.forEach((fc, idx) => {
    frozenMeta[fc.key] = { left: frozenLeft, width: fc.width, isLast: idx === FROZEN_PLAN_COLS.length - 1 };
    frozenLeft += fc.width;
  });
  return (
    <>
      <div className="section-title">
        <div>
          <h2>Current Sale Plan</h2>
          
        </div>
        <div className="master-actions">
          <button
            type="button"
            className={editMode ? "primary" : "secondary"}
            disabled={busy || itemRows.length === 0}
            onClick={() => {
              if (editMode) { setEditMode(false); setPendingEdits({}); }
              else { setEditMode(true); setNotice("Edit Mode ON — click any schedule date cell to cycle RWS / ALL / HOR / R / Blank, then click Save Edits."); }
            }}
          >
            <PencilSimple /> {editMode ? "Cancel Edit" : "Edit Plan"}
          </button>
          {editMode && pendingList.length > 0 && (
            <button type="button" className="primary" disabled={busy} onClick={savePlanEdits}>
              <FloppyDisk /> Save Edits ({pendingList.length})
            </button>
          )}
          <button
            type="button"
            className="secondary master-delete"
            disabled={busy || (itemRows.length === 0 && !plan.latest?.filename && !plan.latest?.batch)}
            onClick={removeOldPlan}
            title="Remove all old Plan Sale data from database and dashboard"
          >
            <Trash /> Remove Old Plan
          </button>
          <label className="primary upload-button"><UploadSimple /> {busy ? "Uploading and validating…" : "Upload Excel Plan"}<input type="file" accept=".xlsx" disabled={busy} onChange={upload} /></label>
        </div>
      </div>
      {error && <p className="api-error" role="alert">{error}</p>}{notice && <p className="api-success">{notice}</p>}

      <div className="panel plan-filter-tools">
        <label className="field"><span>Scheduled visit date</span><SearchableSelect placeholder="Search date…" value={planDate} onChange={e=>{setPlanDate(e.target.value);setPage(0)}}><option>All dates</option>{dateOptions.map(day=><option key={day} value={day}>{day}</option>)}</SearchableSelect></label>
        <label className="field"><span>Region</span><SearchableSelect placeholder="Search region…" value={planRegion} onChange={e=>{setPlanRegion(e.target.value);setPlanDealer("All Dealers");setPage(0)}}><option>All Regions</option>{regionOptions.map(value=><option key={value}>{value}</option>)}</SearchableSelect></label>
        <label className="field"><span>Dealer</span><SearchableSelect placeholder="Search dealer…" value={planDealer} onChange={e=>{setPlanDealer(e.target.value);setPage(0)}}><option>All Dealers</option>{dealerOptions.map(value=><option key={value}>{value}</option>)}</SearchableSelect></label>
        <label className="field plan-search"><span>Find a plan row</span><input value={planSearch} onChange={e=>{setPlanSearch(e.target.value);setPage(0)}} placeholder="Employee ID, name, district, commune…"/></label>
      </div>
      <div className="panel table-wrap plan-table-wrap" style={{ marginTop: 16 }}>
        <div className="panel-head plan-table-head"><div><h2>Plan communes</h2></div></div>
        <div style={{ overflowX: "auto", overflowY: "auto", maxHeight: "72vh", width: "100%", position: "relative" }}>
        <table className="data-table plan-wide-table" style={{ borderCollapse: "separate", borderSpacing: 0 }}>
          <thead>
            <tr>
              {columns.map(column=>{
                const fm = frozenMeta[column.key];
                const stickyStyle = fm
                  ? {
                      position: "sticky",
                      left: fm.left,
                      top: 0,
                      zIndex: 4,
                      minWidth: fm.width,
                      maxWidth: fm.width,
                      width: fm.width,
                      boxSizing: "border-box",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      borderRight: fm.isLast ? "2px solid #cbd5e1" : "1px solid rgba(255,255,255,0.18)",
                      boxShadow: fm.isLast ? "3px 0 8px -2px rgba(15,23,42,0.18)" : undefined,
                    }
                  : { position: "sticky", top: 0, zIndex: 2 };
                return (
                <th
                  key={column.key}
                  title={column.type === "schedule" ? `${column.fullDate} (${column.weekday})` : column.label}
                  style={
                    column.type === "schedule"
                      ? {
                          ...stickyStyle,
                          textAlign: "center",
                          minWidth: 44,
                          padding: "8px 6px",
                          background: column.isSunday ? "#fee2e2" : "#f1f5f9",
                          color: column.isSunday ? "#b91c1c" : "#1e293b",
                        }
                      : {
                          ...stickyStyle,
                          whiteSpace: "nowrap",
                          background: "#4d7c3f",
                          color: "#ffffff",
                        }
                  }
                >
                  {column.type === "schedule" ? (
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", lineHeight: 1.15 }}>
                      <span style={{ fontWeight: 700, fontSize: 12 }}>{column.label}</span>
                      <span style={{ fontSize: 10, opacity: 0.8 }}>{column.weekday}</span>
                    </div>
                  ) : column.label}
                </th>
              );})}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((r,i)=><tr key={`${r.source_sheet}-${r.source_row}-${i}`}>
              {columns.map(column=>{
                if (column.type === "schedule") {
                  const ek = cellEditKey(r, column.key);
                  const hasPending = pendingEdits[ek] !== undefined;
                  const mark = hasPending ? pendingEdits[ek].value : String(r.schedule?.[column.key] ?? "").trim();
                  const active = isScheduledMark(mark);
                  return (
                    <td
                      key={column.key}
                      onClick={editMode ? () => toggleScheduleCell(r, column.key) : undefined}
                      title={editMode ? `Click to change ${column.fullDate} (${mark || "Off"})` : undefined}
                      style={{
                        textAlign: "center",
                        padding: "6px 4px",
                        background: hasPending ? "#fef3c7" : column.isSunday ? "#fff5f5" : active ? "#ecfdf5" : undefined,
                        fontWeight: active || hasPending ? 700 : 400,
                        color: hasPending ? "#b45309" : active ? "#047857" : "#94a3b8",
                        fontSize: 11,
                        whiteSpace: "nowrap",
                        cursor: editMode ? "pointer" : "default",
                        outline: hasPending ? "1.5px solid #f59e0b" : undefined,
                      }}
                    >
                      {active ? mark : editMode ? "·" : ""}
                    </td>
                  );
                }
                const value=getValue(r,column.key);
                const distanceText=String(value??"").trim();
                const display=column.key==="dis. from dealer"&&distanceText&&!/(?:km|kilomet(?:er|re)s?)\s*$/i.test(distanceText)?`${distanceText} km`:value;
                const fm = frozenMeta[column.key];
                const tdStyle = fm
                  ? {
                      position: "sticky",
                      left: fm.left,
                      zIndex: 1,
                      minWidth: fm.width,
                      maxWidth: fm.width,
                      width: fm.width,
                      boxSizing: "border-box",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      background: i % 2 === 1 ? "#f8faf9" : "#ffffff",
                      borderRight: fm.isLast ? "2px solid #cbd5e1" : "1px solid #eef2f0",
                      boxShadow: fm.isLast ? "3px 0 8px -2px rgba(15,23,42,0.12)" : undefined,
                    }
                  : { whiteSpace: "nowrap" };
                return <td key={column.key} style={tdStyle} title={String(display ?? "")}>{display}</td>;
              })}
            </tr>)}
            {visibleRows.length===0&&<tr><td className="empty" colSpan={columns.length||1}>No plan rows match these filters.</td></tr>}
          </tbody>
        </table>
        </div>
        {visibleRows.length>0&&<div className="plan-pagination"><span>Page {currentPage+1} of {pageCount}</span><div><button className="secondary compact" disabled={currentPage===0} onClick={()=>setPage(currentPage-1)}>Previous</button><button className="secondary compact" disabled={currentPage+1>=pageCount} onClick={()=>setPage(currentPage+1)}>Next</button></div></div>}
        {itemRows.length===0&&<div className="empty">No active plan rows found. Upload a validated .xlsx plan to begin.</div>}
      </div>
    </>
  );
}
function Locations() {
  const [region, setRegion] = useState("All Regions"),
    [dealer, setDealer] = useState("All Dealers"),
    [selected, setSelected] = useState("CA2"), [locations,setLocations]=useState([]),
    [latitude,setLatitude]=useState(""),[longitude,setLongitude]=useState(""),[locationError,setLocationError]=useState("");
  useEffect(()=>{adminApi("/api/v1/admin/dealers").then(({items})=>setLocations(items.map(x=>({...dealers.find(d=>d.code===x.dealer),...x,code:x.dealer})).filter(x=>x.code))).catch(e=>setLocationError(e.message))},[]);
  const current=locations.find(d=>d.code===selected);
  useEffect(()=>{if(current){setLatitude(String(current.latitude??""));setLongitude(String(current.longitude??""))}},[selected,locations]);
  const visible = locations.filter(
    (d) =>
      (region === "All Regions" || d.region === region) &&
      (dealer === "All Dealers" || d.code === dealer),
  );
  return (
    <>
      <div className="panel controls">
        <RegionDealerFilters {...{ region, setRegion, dealer, setDealer }} />
        <span className="badge">65 Dealer Stations</span>
      </div>
      <div className="map-grid">
        <div className="panel map">
          <img src="/assets/cambodia-map.png" />
          {visible.map((d) => {
            const position = cambodiaMapPosition(d.latitude, d.longitude);
            if (!position) return null;
            return <button key={d.code} onClick={() => setSelected(d.code)}
              className={"marker " + (selected === d.code ? "selected" : "")}
              style={position} title={`${d.region}-${d.code} · ${d.origin_source || "location"}`}>
              {d.code}
            </button>;
          })}
          {visible.every((d) => !cambodiaMapPosition(d.latitude, d.longitude)) &&
            <div className="empty" style={{ position: "absolute", inset: "40% 0 auto" }}>
              {locationError || "No dealer coordinates are available for these filters."}
            </div>}
        </div>
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2>{selected} Dealer Station</h2>
              
            </div>
            <button className="icon-btn">
              <PencilSimple />
            </button>
          </div>
          <div className="form-grid" style={{ gridTemplateColumns: "1fr" }}>
            <label className="field">
              <span>Dealer Name</span>
              <input value={selected + " Dealer Station"} readOnly />
            </label>
            <label className="field">
              <span>Latitude</span>
              <input type="number" step="0.000001" min="9.8" max="14.75" value={latitude} onChange={e=>setLatitude(e.target.value)} />
            </label>
            <label className="field">
              <span>Longitude</span>
              <input type="number" step="0.000001" min="102.3" max="107.7" value={longitude} onChange={e=>setLongitude(e.target.value)} />
            </label>
            {locationError&&<p className="api-error">{locationError}</p>}
            <button className="primary" disabled={!current} onClick={async()=>{setLocationError("");try{await adminApi(`/api/v1/admin/dealers/${current.region}-${selected}/origin`,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({latitude:Number(latitude),longitude:Number(longitude)})});setLocations(rows=>rows.map(x=>x.code===selected?{...x,latitude:Number(latitude),longitude:Number(longitude),origin_source:"dashboard_override"}:x))}catch(e){setLocationError(e.message)}}}>
              <FloppyDisk /> Save Location
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
function SettingsPage() {
  const [s, setS] = useState(null);
  const [settingsLoading,setSettingsLoading]=useState(true);
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState("");
  const [tunnel,setTunnel]=useState({active:false,public_url:"",message:"Checking ngrok…"});
  const [yearTab,setYearTab]=useState("2026");
  const [holidayDate,setHolidayDate]=useState("");
  const [holidayName,setHolidayName]=useState("");
  const [editingHolidayDate,setEditingHolidayDate]=useState(null);
  const [holidayBusy,setHolidayBusy]=useState(false);
  const refreshTunnel=()=>adminApi("/api/v1/admin/tunnel").then(setTunnel).catch(e=>setTunnel({active:false,public_url:"",message:e.message}));
  const DEFAULT_DAYS = { mon: true, tue: true, wed: true, thu: true, fri: true, sat: false, sun: false };
  const DAY_LABELS = [
    ["mon", "Mon"], ["tue", "Tue"], ["wed", "Wed"], ["thu", "Thu"],
    ["fri", "Fri"], ["sat", "Sat"], ["sun", "Sun"],
  ];
  useEffect(()=>{
    let active=true;
    adminApi("/api/v1/admin/settings")
      .then(x=>{if(active)setS({
        ...x.questions,
        automation_enabled:x.automation.configured_enabled ?? x.automation.enabled,
        weekend_muted:Boolean(x.automation.weekend_muted),
        holiday_muted:Boolean(x.automation.holiday_muted),
        holiday_name:x.automation.holiday_name || "",
        khmer_holidays_pause:x.khmer_holidays_pause ?? x.automation.khmer_holidays_pause ?? true,
        working_days:x.working_days || x.automation.working_days || DEFAULT_DAYS,
        alert_interval_minutes:x.alert_interval_minutes,
        holidays:x.holidays || [],
        rules:x.rules || [],
      })})
      .catch(e=>{if(active)setError(e.message)})
      .finally(()=>{if(active)setSettingsLoading(false)});
    refreshTunnel();
    return ()=>{active=false};
  },[]);
  async function change(key,value){if(!s||saving)return;setError("");const before=s[key];setS(x=>({...x,[key]:value}));setSaving(true);try{const result=await adminApi("/api/v1/admin/settings",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({[key]:value})});setS(prev=>({...result.questions,automation_enabled:result.automation.configured_enabled ?? result.automation.enabled,weekend_muted:Boolean(result.automation.weekend_muted ?? prev?.weekend_muted),holiday_muted:Boolean(result.automation.holiday_muted ?? prev?.holiday_muted),holiday_name:result.automation.holiday_name ?? prev?.holiday_name ?? "",khmer_holidays_pause:result.khmer_holidays_pause ?? result.automation.khmer_holidays_pause ?? prev?.khmer_holidays_pause ?? true,working_days:result.working_days || result.automation.working_days || prev?.working_days || DEFAULT_DAYS,alert_interval_minutes:result.alert_interval_minutes,holidays:result.holidays || prev?.holidays || [],rules:result.rules || prev?.rules || []}))}catch(e){setS(x=>({...x,[key]:before}));setError(e.message)}finally{setSaving(false)}}
  function toggleWorkingDay(dayKey){
    if(!s||saving)return;
    const next = { ...(s.working_days || DEFAULT_DAYS), [dayKey]: !(s.working_days?.[dayKey]) };
    change("working_days", next);
  }
  async function saveHoliday(e){
    e.preventDefault();
    if(!holidayDate || !holidayName.trim() || holidayBusy) return;
    setError("");
    setHolidayBusy(true);
    try{
      const result = await adminApi("/api/v1/admin/settings/holidays", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({
          date: holidayDate,
          name: holidayName.trim(),
          old_date: editingHolidayDate || null,
        }),
      });
      setS(prev=>prev?({
        ...prev,
        holidays: result.holidays || [],
        weekend_muted: Boolean(result.automation?.weekend_muted ?? prev.weekend_muted),
        holiday_muted: Boolean(result.automation?.holiday_muted ?? prev.holiday_muted),
        holiday_name: result.automation?.holiday_name ?? prev.holiday_name,
      }):prev);
      setHolidayDate("");
      setHolidayName("");
      setEditingHolidayDate(null);
    }catch(err){setError(err.message)}finally{setHolidayBusy(false)}
  }
  function startEditHoliday(h){
    setHolidayDate(h.date);
    setHolidayName(h.name);
    setEditingHolidayDate(h.date);
  }
  function cancelEditHoliday(){
    setHolidayDate("");
    setHolidayName("");
    setEditingHolidayDate(null);
  }
  async function removeHoliday(isoDate){
    if(holidayBusy) return;
    setError("");
    setHolidayBusy(true);
    try{
      const result = await adminApi(`/api/v1/admin/settings/holidays/${encodeURIComponent(isoDate)}`, { method: "DELETE" });
      setS(prev=>prev?({
        ...prev,
        holidays: result.holidays || [],
        weekend_muted: Boolean(result.automation?.weekend_muted ?? prev.weekend_muted),
        holiday_muted: Boolean(result.automation?.holiday_muted ?? prev.holiday_muted),
        holiday_name: result.automation?.holiday_name ?? prev.holiday_name,
      }):prev);
      if(editingHolidayDate === isoDate) cancelEditHoliday();
    }catch(err){setError(err.message)}finally{setHolidayBusy(false)}
  }

  const allHolidays = s?.holidays || [];
  const shownHolidays = yearTab === "all"
    ? allHolidays
    : allHolidays.filter(h => String(h.date || "").startsWith(yearTab + "-"));
  const autoSkipOn = Boolean(s?.khmer_holidays_pause ?? true);

  return (
    <div className="sa-settings-stack">
      {error&&<p className="api-error" role="alert" style={{margin:0}}>{error}</p>}
      {!settingsLoading && s && (
        <section className="panel sa-rules-panel">
          <div className="sa-rules-head">
            <div>
              <h2>Bot tracking &amp; Miss Report rules</h2>
              <p>Live operational schedule for 24/7 check-in tracking, Mon–Fri Miss Report alerts, and Cambodia public holidays (Khmer Calendar).</p>
            </div>
            <span className="sa-rules-head-icon" aria-hidden="true">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>
            </span>
          </div>

          <div className="sa-rule-row">
            <div className="sa-rule-icon is-green" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"/></svg>
            </div>
            <div className="sa-rule-body">
              <div className="sa-rule-top">
                <div>
                  <h3>Check-in, Report &amp; Location Tracking — 24/7</h3>
                  <p>24/7 (Mon–Sun, including weekends &amp; public holidays). Every location pin, sale photo, outlet form, and Group_SO_Controll topic forward (Parasol, Banner, Morning Talk, AL) is always tracked for Live Map &amp; Report GP.</p>
                </div>
                <span className="sa-status-pill is-active">
                  <i />
                  Active 24/7
                </span>
              </div>
            </div>
          </div>

          <div className="sa-rule-row">
            <div className="sa-rule-icon is-purple" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 13.5"/></svg>
            </div>
            <div className="sa-rule-body">
              <div className="sa-rule-top">
                <div>
                  <h3>Miss Report Alert Schedule — Mon to Fri only</h3>
                  <p>Monday – Friday (excludes Cambodia public holidays) · Every {s.alert_interval_minutes || 30} minutes during each SO&apos;s working shift:</p>
                  <div className="sa-shift-chips">
                    <span className="sa-shift-chip">08:00am–11:45am</span>
                    <span className="sa-shift-chip">01:00pm–04:45pm</span>
                    <span className="sa-shift-chip">Mon–Fri ICT</span>
                    <span className="sa-shift-chip">Parasol &amp; Banner: 24/7</span>
                    <span className="sa-shift-chip">Late Bell: &gt; 09:00am</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="sa-rule-row sa-rule-row--holidays">
            <div className="sa-rule-icon is-blue" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><path d="M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01"/></svg>
            </div>
            <div className="sa-rule-body">
              <div className="sa-rule-top">
                <div>
                  <h3>Cambodia Public Holidays (Khmer Calendar Auto-Skip)</h3>
                  <p>Showing {shownHolidays.length} Cambodia public holidays ({yearTab === "all" ? "All" : yearTab}). Add, edit, or remove any holiday date below — changes apply immediately to Miss Report alerts.</p>
                </div>
                <div className="sa-holiday-header-controls">
                  <div className="sa-year-tabs" role="tablist" aria-label="Holiday year filter">
                    <button type="button" className={`sa-year-tab ${yearTab === "2026" ? "is-selected" : ""}`} onClick={() => setYearTab("2026")}>2026</button>
                    <button type="button" className={`sa-year-tab ${yearTab === "2027" ? "is-selected" : ""}`} onClick={() => setYearTab("2027")}>2027</button>
                    <button type="button" className={`sa-year-tab ${yearTab === "all" ? "is-selected" : ""}`} onClick={() => setYearTab("all")}>All ({allHolidays.length})</button>
                  </div>
                  <button
                    type="button"
                    disabled={saving}
                    className={`sa-status-pill is-clickable ${autoSkipOn ? "is-active" : "is-muted"}`}
                    onClick={() => change("khmer_holidays_pause", !autoSkipOn)}
                    title="Toggle Cambodia Public Holiday auto-skip for alerts"
                  >
                    <i />
                    {autoSkipOn ? "Auto-skip ON" : "Auto-skip OFF"}
                  </button>
                </div>
              </div>

              <form className="sa-holiday-form-bar" onSubmit={saveHoliday}>
                <label className="sa-holiday-field sa-holiday-field--date">
                  <span>Date</span>
                  <input type="date" required value={holidayDate} onChange={e => setHolidayDate(e.target.value)} disabled={holidayBusy} />
                </label>
                <label className="sa-holiday-field sa-holiday-field--name">
                  <span>Holiday name</span>
                  <input type="text" required maxLength={160} placeholder="e.g. Khmer New Year (Day 1)" value={holidayName} onChange={e => setHolidayName(e.target.value)} disabled={holidayBusy} />
                </label>
                <div className="sa-holiday-form-actions">
                  <button type="submit" className="sa-add-holiday-btn" disabled={holidayBusy || !holidayDate || !holidayName.trim()}>
                    {holidayBusy ? "Saving…" : editingHolidayDate ? "Save holiday" : "+ Add holiday"}
                  </button>
                  {editingHolidayDate && (
                    <button type="button" className="secondary compact" disabled={holidayBusy} onClick={cancelEditHoliday}>Cancel</button>
                  )}
                </div>
              </form>

              <div className="sa-holiday-grid">
                {shownHolidays.map((h) => (
                  <div key={h.date} className={`sa-holiday-card ${h.is_today ? "is-today" : ""} ${editingHolidayDate === h.date ? "is-editing" : ""}`}>
                    <div className="sa-holiday-card-top">
                      <b>{h.display_date}</b>
                      <div className="sa-holiday-actions">
                        <button type="button" className="sa-icon-btn" title="Edit holiday" aria-label={`Edit ${h.date}`} disabled={holidayBusy} onClick={() => startEditHoliday(h)}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                        </button>
                        <button type="button" className="sa-icon-btn is-delete" title="Remove holiday" aria-label={`Remove ${h.date}`} disabled={holidayBusy} onClick={() => removeHoliday(h.date)}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                        </button>
                      </div>
                    </div>
                    <span>{h.name}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>
      )}

      <HistoryRecoveryCard api={adminApi} />

      <div className="panel" style={{ padding: "4px 24px 24px" }}>
        <div className="panel-head" style={{ paddingLeft: 0, paddingRight: 0 }}>
          <div>
            <h2>Alert Rules &amp; Automation</h2>
            <p>{s?.weekend_muted ? "Non-working day active: Alert Rules & Automation are paused, while Report Forwarding (Group_SO_Controll topics) and 24h/24h Dashboard Check-In Tracking (00:00 AM – 00:00 AM) remain active." : "Active working day: Alert Rules & Automation are running. Dashboard Check-In tracking & Report Forwarding run 24h/24h (00:00 AM – 00:00 AM, Mon–Sun) across all pages."}</p>
          </div>
        </div>
        {settingsLoading ? <div className="empty" role="status">Loading persisted settings…</div> : !s ? <div className="empty">Settings could not be loaded. Correct the API/database error before changing bot automation.</div> : <>
        <div className="settings-row">
          <div>
            <b>Working Time</b>
            <small>Choose which days Alert Rules &amp; Automation run. Dashboard Check-In tracking and Report Forwarding run 24h/24h (00:00 AM – 00:00 AM, Mon–Sun) regardless of Working Time.</small>
          </div>
          <div className="sa-working-days">
            {DAY_LABELS.map(([key, label]) => {
              const on = Boolean((s.working_days || DEFAULT_DAYS)[key]);
              return (
                <button
                  key={key}
                  type="button"
                  disabled={saving}
                  aria-pressed={on}
                  className={`sa-day-pill ${on ? "on" : "off"}`}
                  onClick={() => toggleWorkingDay(key)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
        <div className="settings-row"><div><b>Alert check interval</b><small>Applies on active Working Time days (Cambodia time)</small></div><select disabled={saving} value={s.alert_interval_minutes} onChange={e=>change("alert_interval_minutes",Number(e.target.value))}>{[5,10,15,20,25,30,35,40,45,50,55,60].map(v=><option key={v} value={v}>{v} minutes</option>)}</select></div>
        {[
          [
            "wrong_plan",
            "Wrong Plan Check-in questions",
            "Ask when actual commune differs from the uploaded plan.",
          ],
          [
            "over_10km",
            "Road Distance Over 10 km questions",
            "Alert dealer-to-first and check-in-to-check-in exceptions.",
          ],
          [
            "missing_report_alerts",
            "Miss Report alerts",
            "Send scheduled Miss Report alerts to SO groups & General topic (or use /stop_miss and /start_miss in Telegram). GPS tracking & forwarding stay active when off.",
          ],
          [
            "missing_report_followup",
            "Missing Report follow-up question",
            "Ask non-reporting SOs for a reason 5 min after alert (\"បងមានបញ្ហាអ្វីបានមិនទាន់ទម្លាក់Report?…\"). Toggle ON/OFF anytime.",
          ],
          [
            "reason_acknowledgement",
            "Acknowledge user reasons",
            "Send a confirmation after a user submits a follow-up reason.",
          ],
        ].map(([k, n]) => (
          <div key={k} className="settings-row">
            <div>
              <b>{n}</b>
            </div>
            <button
              disabled={saving}
              className={"toggle " + (s[k] ? "on" : "")}
              onClick={() => change(k,!s[k])}
            >
              <span />
            </button>
          </div>
        ))}
        <div className="settings-row"><div><b>Automatic bot alerts</b><small>Report forwarding and dashboard tracking stay active when alerts are off.</small></div><button disabled={saving} className={"toggle "+(s.automation_enabled?"on":"")} onClick={()=>change("automation_enabled",!s.automation_enabled)}><span/></button></div>
        <div className="settings-row"><div><b>Public ngrok dashboard link</b></div><div style={{display:"flex",gap:10,alignItems:"center"}}>{tunnel.active&&<a className="secondary compact" href={tunnel.public_url} target="_blank" rel="noreferrer">Open public dashboard</a>}<button className="secondary compact" onClick={refreshTunnel}>Refresh link</button></div></div>
        </>}
      </div>
    </div>
  );
}

function ReasonSummary() {
 return <ReasonSummaryPage api={adminApi} RegionDealerFilters={RegionDealerFilters} Metric={Metric}/>;
}

function ALPage() {
  const initialDay = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Phnom_Penh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const [fromDate, setFromDate] = useState(initialDay);
  const [toDate, setToDate] = useState(initialDay);
  const [attendanceSearch, setAttendanceSearch] = useState("");
  const [groupFilter, setGroupFilter] = useState("All Telegram groups");
  const [controllerFilter, setControllerFilter] = useState("All controllers");
  const [status, setStatus] = useState("All SO");
  const [rows, setRows] = useState([]);
  const [controllers, setControllers] = useState([]);
  const [scheduledCount, setScheduledCount] = useState(0);
  const [cancellingId, setCancellingId] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [success, setSuccess] = useState("");

  // Set annual leave modal state
  const [modalRow, setModalRow] = useState(null);
  const [modalType, setModalType] = useState("AL Date Range");
  const [modalStart, setModalStart] = useState(initialDay);
  const [modalEnd, setModalEnd] = useState(initialDay);
  const [savingModal, setSavingModal] = useState(false);
  const [modalError, setModalError] = useState("");

  // Saved range viewer modal state
  const [rangesOpen, setRangesOpen] = useState(false);
  const [rangeFrom, setRangeFrom] = useState(initialDay);
  const [rangeTo, setRangeTo] = useState(initialDay);
  const [rangeReportRows, setRangeReportRows] = useState([]);
  const [rangeReportLoading, setRangeReportLoading] = useState(false);

  async function loadRows() {
    const q = new URLSearchParams({ day: fromDate || initialDay });
    if (fromDate) q.set("start", fromDate);
    if (toDate && toDate >= fromDate) q.set("end", toDate);
    setLoading(true);
    setError("");
    try {
      const payload = await adminApi(`/api/v1/admin/al?${q}`);
      const items = Array.isArray(payload?.items) ? payload.items : [];
      setRows(
        items.map((x) => ({
          id: x.employee_id,
          telegramId: x.telegram_id,
          name: x.real_name,
          region: x.region,
          dealer: x.dealer,
          role: x.position,
          attendance: x.attendance,
          leaveStatus: x.leave_status || "",
          leaveTypeLabel: x.leave_type_label || "—",
          leaveFrom: x.leave_from || "",
          leaveTo: x.leave_to || "",
          statusKind: x.status_kind || (x.leave_status ? "on_leave" : "no_leave"),
          statusLabel: x.status_label || (x.leave_status ? "On leave" : "No leave"),
          hasCheckin: x.has_checkin,
          fullDayConflict: x.full_day_conflict,
          telegramGroup: x.telegram_group,
          controller: x.controller || "—",
          source: x.source,
        })),
      );
      setControllers(Array.isArray(payload?.controllers) ? payload.controllers : []);
      setScheduledCount(Number(payload?.scheduled_count ?? 0));
    } catch (e) {
      setRows([]);
      setControllers([]);
      setScheduledCount(0);
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadRows();
  }, [fromDate, toDate]);

  const groupOptions = useMemo(
    () =>
      [...new Set(rows.map((r) => r.telegramGroup).filter((g) => g && g !== "—"))].sort((a, b) =>
        a.localeCompare(b),
      ),
    [rows],
  );

  const controllerOptions = useMemo(() => {
    const seen = new Set(controllers);
    for (const r of rows) {
      if (r.controller && r.controller !== "—") {
        for (const part of r.controller.split(",")) {
          const clean = part.trim();
          if (clean) seen.add(clean);
        }
      }
    }
    return [...seen].sort((a, b) => a.localeCompare(b));
  }, [controllers, rows]);

  const attendanceFiltered = useMemo(() => {
    const q = attendanceSearch.trim().toLowerCase();
    return rows
      .filter((r) => {
        if (groupFilter !== "All Telegram groups" && r.telegramGroup !== groupFilter) return false;
        if (controllerFilter !== "All controllers" && !String(r.controller || "").includes(controllerFilter)) return false;
        if (status === "On leave" && r.statusKind !== "on_leave") return false;
        if (status === "Scheduled" && r.statusKind !== "scheduled") return false;
        if (status === "No leave" && r.statusKind !== "no_leave") return false;
        if (q) {
          const hay = [r.id, r.telegramId, r.name, r.telegramGroup, r.controller, r.region, r.dealer]
            .join(" ")
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          (a.name || "").localeCompare(b.name || "") ||
          a.region.localeCompare(b.region) ||
          a.dealer.localeCompare(b.dealer),
      );
  }, [rows, groupFilter, controllerFilter, status, attendanceSearch]);

  const alCount = attendanceFiltered.filter((r) => r.statusKind === "on_leave").length;
  const scheduledFilteredCount = attendanceFiltered.filter((r) => r.statusKind === "scheduled").length;

  const fmtLeaveDates = (fromIso, toIso) => {
    if (!fromIso) return "—";
    const fmt = (iso) => {
      try {
        return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", {
          month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
        });
      } catch { return iso; }
    };
    if (!toIso || toIso === fromIso) return fmt(fromIso);
    return `${fmt(fromIso)} – ${fmt(toIso)}`;
  };

  async function handleCancelLeave(row) {
    if (!row || cancellingId) return;
    if (!window.confirm(`Cancel annual leave for ${row.name}?`)) return;
    setCancellingId(row.id);
    setError("");
    setSuccess("");
    try {
      const q = new URLSearchParams();
      if (row.leaveFrom) q.set("start", row.leaveFrom);
      if (row.leaveTo) q.set("end", row.leaveTo);
      const qs = q.toString() ? `?${q}` : "";
      await adminApi(`/api/v1/admin/al/${encodeURIComponent(row.id)}${qs}`, { method: "DELETE" });
      setSuccess(`Annual leave cancelled for ${row.name}.`);
      await loadRows();
    } catch (e) {
      setError(e.message);
    } finally {
      setCancellingId("");
    }
  }

  function openLeaveModal(row) {
    setModalRow(row);
    setModalError("");
    if (row.leaveFrom && row.leaveTo) {
      setModalType("AL Date Range");
      setModalStart(row.leaveFrom);
      setModalEnd(row.leaveTo);
    } else {
      setModalType("AL Date Range");
      setModalStart(fromDate || initialDay);
      setModalEnd(toDate && toDate >= fromDate ? toDate : (fromDate || initialDay));
    }
  }

  async function saveLeaveModal(event) {
    event?.preventDefault();
    if (!modalRow || savingModal) return;
    setModalError("");
    setSuccess("");
    const isRangeMode = modalType === "AL Date Range" || modalType === "Clear annual leave";
    const startVal = modalStart;
    const endVal = isRangeMode ? modalEnd : modalStart;
    if (!startVal || !endVal || endVal < startVal) {
      setModalError("End date must be on or after Start date.");
      return;
    }
    const days = (Date.parse(`${endVal}T00:00:00Z`) - Date.parse(`${startVal}T00:00:00Z`)) / 86400000 + 1;
    if (!Number.isFinite(days) || days < 1 || days > 90) {
      setModalError("Choose a date range of 1 to 90 days.");
      return;
    }
    setSavingModal(true);
    try {
      if (modalType === "Clear annual leave") {
        if (startVal === endVal) {
          await adminApi(`/api/v1/admin/al/${encodeURIComponent(modalRow.id)}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ day: startVal, attendance: "Clear dashboard AL" }),
          });
        } else {
          await adminApi("/api/v1/admin/al/range", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              start: startVal,
              end: endVal,
              employee_ids: [modalRow.id],
              attendance: "Clear dashboard AL",
            }),
          });
        }
        setSuccess(`Annual leave cleared for ${modalRow.name} (${startVal}${endVal !== startVal ? ` to ${endVal}` : ""}).`);
      } else if (modalType === "AL Date Range") {
        const result = await adminApi("/api/v1/admin/al/range", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            start: startVal,
            end: endVal,
            employee_ids: [modalRow.id],
            attendance: "AL Full Day",
          }),
        });
        setSuccess(`AL Date Range saved for ${modalRow.name} (${result.from_date} to ${result.to_date}, ${result.days} day(s)).`);
      } else {
        await adminApi(`/api/v1/admin/al/${encodeURIComponent(modalRow.id)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ day: startVal, attendance: modalType }),
        });
        setSuccess(`${modalType} saved for ${modalRow.name} on ${startVal}.`);
      }
      setModalRow(null);
      await loadRows();
    } catch (e) {
      setModalError(e.message);
    } finally {
      setSavingModal(false);
    }
  }

  async function loadRangeReport() {
    setError("");
    const days = (Date.parse(`${rangeTo}T00:00:00Z`) - Date.parse(`${rangeFrom}T00:00:00Z`)) / 86400000 + 1;
    if (!Number.isFinite(days) || days < 1 || days > 90) {
      setError("Choose an ordered date range of 1 to 90 days.");
      return;
    }
    const q = new URLSearchParams({ start: rangeFrom, end: rangeTo });
    setRangeReportLoading(true);
    try {
      const result = await adminApi(`/api/v1/admin/al/range?${q}`);
      setRangeReportRows(result.items || []);
    } catch (e) {
      setError(e.message);
    } finally {
      setRangeReportLoading(false);
    }
  }

  const initialsOf = (name) =>
    String(name || "?")
      .trim()
      .split(/\s+/)
      .map((x) => x[0] || "")
      .join("")
      .slice(0, 2)
      .toUpperCase() || "?";

  return (
    <div className="al-page">
      <div className="section-title al-page-title">
        <div>
          <h2>Annual Leave</h2>
        </div>
        <div className="sa-header-actions">
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setRangesOpen(true);
              loadRangeReport();
            }}
          >
            Scheduled ranges
          </button>
          <button type="button" className="secondary al-print-button" onClick={() => window.print()}>
            Export / Print
          </button>
        </div>
      </div>

      {error && (
        <p className="api-error" role="alert">
          {error}
        </p>
      )}
      {success && (
        <p className="al-success" role="status">
          {success}
        </p>
      )}

      <div className="sa-al-kpis">
        <div className="sa-al-kpi">
          <strong>{loading ? "…" : error ? "—" : alCount}</strong>
          <span>On annual leave now</span>
        </div>
        <div className="sa-al-kpi">
          <strong>{loading ? "…" : error ? "—" : (scheduledFilteredCount || scheduledCount)}</strong>
          <span>Scheduled leave</span>
        </div>
        <div className="sa-al-kpi">
          <strong>{loading ? "…" : error ? "—" : attendanceFiltered.length}</strong>
          <span>SO in roster</span>
        </div>
      </div>

      <section className="panel sa-card-unified">
        <div className="sa-al-toolbar">
          <div className="sa-al-search-wrap">
            <MagnifyingGlass size={15} className="sa-al-search-icon" />
            <input
              value={attendanceSearch}
              onChange={(e) => setAttendanceSearch(e.target.value)}
              placeholder="Search SO or Telegram ID…"
              aria-label="Search SO or Telegram ID"
            />
          </div>
          <label className="sa-al-date-field">
            <span>From Date</span>
            <input
              type="date"
              value={fromDate}
              onChange={(e) => {
                const v = e.target.value;
                setFromDate(v);
                if (toDate && v && toDate < v) setToDate(v);
              }}
            />
          </label>
          <label className="sa-al-date-field">
            <span>To Date</span>
            <input
              type="date"
              value={toDate}
              min={fromDate || undefined}
              onChange={(e) => setToDate(e.target.value)}
            />
          </label>
          <SearchableSelect
            className="sa-al-select"
            placeholder="Search Telegram group…"
            value={groupFilter}
            onChange={(e) => setGroupFilter(e.target.value)}
            ariaLabel="Filter by Telegram group"
          >
            <option value="All Telegram groups">All Telegram groups</option>
            {groupOptions.map((g) => (
              <option key={g} value={g}>{g}</option>
            ))}
          </SearchableSelect>
          <SearchableSelect
            className="sa-al-select"
            placeholder="Search controller…"
            value={controllerFilter}
            onChange={(e) => setControllerFilter(e.target.value)}
            ariaLabel="Filter by controller"
          >
            <option value="All controllers">All controllers</option>
            {controllerOptions.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </SearchableSelect>
          <SearchableSelect
            className="sa-al-select sa-al-select-status"
            placeholder="Search status…"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            ariaLabel="Filter by leave status"
          >
            <option value="All SO">All SO</option>
            <option value="On leave">On leave</option>
            <option value="Scheduled">Scheduled</option>
            <option value="No leave">No leave</option>
          </SearchableSelect>
          <span className="sa-member-count">{attendanceFiltered.length} members</span>
        </div>

        <div className="table-wrap">
          <table className="data-table sa-al-table">
            <thead>
              <tr>
                <th>SO NAME</th>
                <th>TELEGRAM ID</th>
                <th>GROUP</th>
                <th>CONTROLLER</th>
                <th>LEAVE TYPE</th>
                <th>DATES</th>
                <th>STATUS</th>
                <th>ACTION</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td className="empty" colSpan={8}>
                    Loading SO roster…
                  </td>
                </tr>
              ) : (
                attendanceFiltered.map((r) => {
                  const hasLeave = r.statusKind === "on_leave" || r.statusKind === "scheduled";
                  const pillCls =
                    r.statusKind === "on_leave"
                      ? "is-on-leave"
                      : r.statusKind === "scheduled"
                        ? "is-scheduled"
                        : "is-no-leave";
                  return (
                    <tr key={r.id}>
                      <td>
                        <div className="sa-name-cell">
                          <div className="sa-avatar">
                            <span>{initialsOf(r.name)}</span>
                            {r.telegramId && (
                              <img
                                src={`/api/v1/dashboard/telegram-avatar/${encodeURIComponent(r.telegramId)}`}
                                alt=""
                                loading="lazy"
                                onError={(e) => {
                                  e.currentTarget.style.display = "none";
                                }}
                              />
                            )}
                          </div>
                          <div className="sa-name-copy">
                            <b>{r.name}</b>
                            <small>
                              {r.role || "SO"} · {r.dealer || "—"}
                            </small>
                          </div>
                        </div>
                      </td>
                      <td className="sa-mono">{r.telegramId || r.id || "—"}</td>
                      <td>{r.telegramGroup || `${r.region}-${r.dealer}`}</td>
                      <td>{r.controller || "—"}</td>
                      <td>{r.leaveTypeLabel || "—"}</td>
                      <td>{fmtLeaveDates(r.leaveFrom, r.leaveTo)}</td>
                      <td>
                        <span className={`sa-al-status-pill ${pillCls}`}>
                          <i>•</i> {r.statusLabel}
                        </span>
                      </td>
                      <td>
                        <div className="sa-al-actions">
                          <button
                            type="button"
                            className="sa-al-action-btn"
                            onClick={() => openLeaveModal(r)}
                          >
                            <CalendarBlank size={14} weight="bold" />
                            <span>{hasLeave ? "Edit AL" : "Set AL"}</span>
                          </button>
                          {hasLeave && (
                            <button
                              type="button"
                              className="sa-al-cancel-btn"
                              disabled={cancellingId === r.id}
                              onClick={() => handleCancelLeave(r)}
                            >
                              {cancellingId === r.id ? "Cancelling…" : "Cancel AL"}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
              {!loading && !error && attendanceFiltered.length === 0 && (
                <tr>
                  <td className="empty" colSpan={8}>
                    No matching SO members.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {modalRow && (
        <div
          className="sa-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sa-al-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !savingModal) setModalRow(null);
          }}
        >
          <form className="sa-modal" onSubmit={saveLeaveModal}>
            <div className="sa-modal-head">
              <div>
                <div className="sa-modal-eyebrow">
                  ( {modalRow.name} ) ( {modalRow.telegramGroup || `${modalRow.region}-${modalRow.dealer}`} )
                </div>
                <h3 id="sa-al-modal-title">Set annual leave</h3>
              </div>
              <button
                type="button"
                className="sa-modal-close"
                aria-label="Close"
                disabled={savingModal}
                onClick={() => setModalRow(null)}
              >
                ×
              </button>
            </div>
            <div className="sa-modal-body">
              {modalError && (
                <p className="api-error" role="alert">
                  {modalError}
                </p>
              )}
              <label className="field">
                <span>Leave type</span>
                <select value={modalType} onChange={(e) => setModalType(e.target.value)}>
                  <option value="AL Date Range">AL Date Range</option>
                  <option value="AL Full Day">AL Full Day</option>
                  <option value="AL Morning">AL Morning</option>
                  <option value="AL Afternoon">AL Afternoon</option>
                  <option value="Clear annual leave">Clear annual leave</option>
                </select>
              </label>

              {modalType === "AL Date Range" || modalType === "Clear annual leave" ? (
                <>
                  <label className="field">
                    <span>Start date</span>
                    <input
                      type="date"
                      value={modalStart}
                      onChange={(e) => {
                        const v = e.target.value;
                        setModalStart(v);
                        if (modalEnd < v) setModalEnd(v);
                      }}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>
                      End date <small className="sa-muted-inline">(inclusive)</small>
                    </span>
                    <input
                      type="date"
                      value={modalEnd}
                      min={modalStart || undefined}
                      onChange={(e) => setModalEnd(e.target.value)}
                      required
                    />
                  </label>
                </>
              ) : (
                <label className="field">
                  <span>Date</span>
                  <input
                    type="date"
                    value={modalStart}
                    onChange={(e) => setModalStart(e.target.value)}
                    required
                  />
                </label>
              )}

              <p className="sa-modal-hint">
                {modalType === "Clear annual leave"
                  ? "Removes dashboard-scheduled annual leave overrides across the selected dates."
                  : "The bot will skip scheduled missing-report alerts from the start date through the end date."}
              </p>
            </div>
            <div className="sa-modal-footer">
              <button
                type="button"
                className="sa-btn-ghost"
                disabled={savingModal}
                onClick={() => setModalRow(null)}
              >
                Cancel
              </button>
              <button type="submit" className="sa-btn-emerald" disabled={savingModal}>
                {savingModal ? "Saving…" : "✓ Save changes"}
              </button>
            </div>
          </form>
        </div>
      )}

      {rangesOpen && (
        <div
          className="sa-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sa-ranges-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setRangesOpen(false);
          }}
        >
          <div className="sa-modal sa-modal--wide">
            <div className="sa-modal-head">
              <div>
                <div className="sa-modal-eyebrow">
                  {rangeFrom} to {rangeTo} · {rangeReportRows.length} entries
                </div>
                <h3 id="sa-ranges-title">Scheduled leave ranges</h3>
              </div>
              <button
                type="button"
                className="sa-modal-close"
                aria-label="Close"
                onClick={() => setRangesOpen(false)}
              >
                ×
              </button>
            </div>
            <div className="sa-modal-toolbar">
              <label className="field">
                <span>From date</span>
                <input
                  type="date"
                  value={rangeFrom}
                  max={rangeTo || undefined}
                  onChange={(e) => setRangeFrom(e.target.value)}
                />
              </label>
              <label className="field">
                <span>To date</span>
                <input
                  type="date"
                  value={rangeTo}
                  min={rangeFrom || undefined}
                  onChange={(e) => setRangeTo(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="secondary"
                disabled={rangeReportLoading}
                onClick={loadRangeReport}
              >
                {rangeReportLoading ? "Loading…" : "Load ranges"}
              </button>
            </div>
            <div className="sa-modal-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>EMPLOYEE ID</th>
                    <th>SO NAME</th>
                    <th>GROUP</th>
                    <th>REGION</th>
                    <th>DEALER</th>
                    <th>AL TYPE</th>
                    <th>FROM DATE</th>
                    <th>TO DATE</th>
                    <th>DAYS</th>
                    <th>SOURCE</th>
                  </tr>
                </thead>
                <tbody>
                  {rangeReportLoading ? (
                    <tr>
                      <td className="empty" colSpan={10}>
                        Loading saved leave…
                      </td>
                    </tr>
                  ) : rangeReportRows.length ? (
                    rangeReportRows.map((r, index) => (
                      <tr key={`${r.employee_id}-${r.from_date}-${r.to_date}-${r.source}-${index}`}>
                        <td>{r.employee_id}</td>
                        <td>{r.real_name}</td>
                        <td>{r.telegram_group}</td>
                        <td>{r.region}</td>
                        <td>{r.dealer}</td>
                        <td>
                          <span className="status danger">{r.leave_type}</span>
                        </td>
                        <td>{r.from_date}</td>
                        <td>{r.to_date}</td>
                        <td>{r.days}</td>
                        <td>{r.source}</td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td className="empty" colSpan={10}>
                        No saved AL records found for this date range.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [page, setPage] = useState("Live Map Check In");
  const [mapTarget, setMapTarget] = useState(null);
  const [apiHealth, setApiHealth] = useState("checking");

  useEffect(() => {
    let active = true;
    restoreSession()
      .then((s) => {
        if (!active) return;
        if (s?.authenticated) {
          setSession(s);
          if (s.role !== "admin") setPage("CCTV Overview");
        } else {
          setSession(null);
        }
      })
      .finally(() => {
        if (active) setAuthLoading(false);
      });
    return () => { active = false; };
  }, []);

  const allowedPages = useMemo(
    () => (Array.isArray(session?.allowed_pages) ? session.allowed_pages : []),
    [session?.allowed_pages]
  );
  const hasSoAccess = allowedPages.includes("Live Map Check In");

  // Auto-poll session every 2s while waiting for Admin Telegram approval (0 D1 reads — KV only)
  useEffect(() => {
    if (!session?.authenticated) return undefined;
    const intervalMs = session.status === "approved" ? 60000 : 2000;
    const timer = setInterval(() => {
      if (document.hidden) return;
      restoreSession().then((fresh) => {
        if (fresh?.authenticated) {
          setSession(fresh);
          if (fresh.status === "approved" && Array.isArray(fresh.allowed_pages) && fresh.allowed_pages.length) {
            setPage((cur) => {
              const allowed =
                fresh.allowed_pages.includes(cur) ||
                ((cur === "Performance Commune" || cur === "Performance Monthly" || cur === "Performance Comparison" || cur === "Performance Plan Coverage") && fresh.allowed_pages.includes("Performance"));
              return allowed ? cur : fresh.allowed_pages[0];
            });
          }
        }
      });
    }, intervalMs);
    return () => clearInterval(timer);
  }, [session?.authenticated, session?.status]);

  const isPageAllowed = (p) =>
    allowedPages.includes(p) ||
    ((p === "Performance Commune" || p === "Performance Monthly" || p === "Performance Comparison" || p === "Performance Plan Coverage") && allowedPages.includes("Performance"));

  // Enforce per-user allowed_pages
  useEffect(() => {
    if (session?.authenticated && session?.status === "approved" && allowedPages.length > 0 && !isPageAllowed(page)) {
      setPage(allowedPages[0]);
    }
  }, [session?.authenticated, session?.status, allowedPages, page]);

  useEffect(() => {
    if (!session?.authenticated || session?.status !== "approved") return undefined;
    let active = true;
    const checkHealth = async () => {
      try {
        const response = await fetch("/health", { cache: "no-store" });
        const result = response.ok ? await response.json() : null;
        if (active) setApiHealth(result?.status === "ready" && result?.database ? "ready" : "unavailable");
      } catch {
        if (active) setApiHealth("unavailable");
      }
    };
    checkHealth();
    const timer = setInterval(checkHealth, 60000);
    return () => { active = false; clearInterval(timer); };
  }, [session?.authenticated, session?.status]);

  async function handleLogout() {
    await logoutSession();
    setSession(null);
  }

  if (authLoading) {
    return (
      <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", fontFamily: "'DM Sans', sans-serif", color: "#475569", fontSize: 14 }}>
        Checking session...
      </div>
    );
  }

  if (!session?.authenticated) {
    return (
      <LoginPage
        onSuccess={(s) => {
          setSession(s);
          const firstAllowed = Array.isArray(s?.allowed_pages) && s.allowed_pages.length ? s.allowed_pages[0] : "CCTV Overview";
          setPage(firstAllowed);
        }}
      />
    );
  }

  if (session.status !== "approved" || allowedPages.length === 0) {
    const isDenied = session.status === "denied";
    return (
      <div
        style={{
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          padding: 20,
          background: "linear-gradient(145deg, #f3f7f6 0%, #e7f1ee 50%, #f8fafc 100%)",
          fontFamily: "'DM Sans', 'Kantumruy Pro', sans-serif",
        }}
      >
        <div
          style={{
            width: "100%",
            maxWidth: 440,
            background: "#fff",
            borderRadius: 18,
            border: "1px solid #dce7e3",
            boxShadow: "0 20px 50px rgba(15, 43, 70, 0.10)",
            padding: "28px 26px",
            textAlign: "center",
          }}
        >
          <img
            src="/assets/cmfb-logo.png"
            alt="Chip Mong FoodBev"
            style={{ width: 50, height: 50, objectFit: "contain", marginBottom: 12 }}
          />
          <h2 style={{ margin: "0 0 8px", fontSize: 19, fontWeight: 800, color: isDenied ? "#b91c1c" : "#0f2b46" }}>
            {isDenied ? "Access Denied by Admin" : "Waiting for Admin Approval"}
          </h2>
          <p style={{ margin: "0 0 14px", fontSize: 13.5, color: "#475569", lineHeight: 1.55 }}>
            Signed in as <b>{session.email}</b>.
            <br />
            {isDenied
              ? "Your dashboard access was declined or revoked by the administrator on Telegram."
              : "A Telegram approval alert has been sent to the Admin. This page will unlock automatically once the Admin selects which pages you can view."}
          </p>
          {!isDenied && (
            <div
              style={{
                padding: "9px 12px",
                borderRadius: 10,
                background: "#ecfdf5",
                border: "1px solid #a7f3d0",
                color: "#065f46",
                fontSize: 12,
                fontWeight: 600,
                marginBottom: 16,
              }}
            >
              Checking approval status automatically every 2 seconds (auto-redirects once approved)...
            </div>
          )}
          <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
            <button
              type="button"
              onClick={() => restoreSession().then((fresh) => { if (fresh?.authenticated) setSession(fresh); })}
              style={{
                height: 38,
                padding: "0 16px",
                borderRadius: 9,
                border: "none",
                background: "#156454",
                color: "#fff",
                fontSize: 13,
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              Refresh Status
            </button>
            <button
              type="button"
              onClick={handleLogout}
              style={{
                height: 38,
                padding: "0 16px",
                borderRadius: 9,
                border: "1px solid #cbd5e1",
                background: "#fff",
                color: "#334155",
                fontSize: 13,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const effectivePage = isPageAllowed(page) ? page : allowedPages[0];
  const content =
    effectivePage === "Live Map Check In" ? (
      <LiveMap target={mapTarget} />
    ) : effectivePage === "CCTV Overview" ? (
      <CctvOverviewPage onOpenMap={() => setPage("CCTV Map")} />
    ) : effectivePage === "CCTV Map" ? (
      <CctvMapPage />
    ) : effectivePage === "Performance" ? (
      <Performance onSwitchSubPage={setPage} />
    ) : effectivePage === "Performance Commune" ? (
      <PerformanceLocationPage onSwitchSubPage={setPage} />
    ) : effectivePage === "Performance Monthly" ? (
      <PerformanceMonthlyPage onSwitchSubPage={setPage} />
    ) : effectivePage === "Performance Comparison" ? (
      <PerformanceComparisonPage onSwitchSubPage={setPage} />
    ) : effectivePage === "Performance Plan Coverage" ? (
      <PerformancePlanCoveragePage onSwitchSubPage={setPage} />
    ) : effectivePage === "Master Sale" ? (
      <Master />
    ) : effectivePage === "Plan Sale" ? (
      <Plan />
    ) : effectivePage === "AL" ? (
      <ALPage />
    ) : effectivePage === "Report GP" ? (
      <GPReport api={adminApi} />
    ) : effectivePage === "Reason Summary" ? (
      <ReasonSummary />
    ) : (
      <SettingsPage />
    );
  return (
    <div className="app">
      <Sidebar page={effectivePage} setPage={setPage} apiHealth={apiHealth} session={session} onLogout={handleLogout} />
      <main className="main">
        <Header
          page={effectivePage}
          apiHealth={apiHealth}
          isAdmin={hasSoAccess}
          onOpenAlert={item => { setMapTarget({ ...item, nonce: Date.now() }); setPage("Live Map Check In"); }}
        />
        <div className="content">
          
          <AnimatePresence mode="wait">
            <motion.div
              className={`workspace-page page-${effectivePage.toLowerCase().replaceAll(' ', '-')}`}
              key={`${effectivePage}:${effectivePage === "Live Map Check In" ? mapTarget?.nonce || 0 : 0}`}
              initial={{ opacity: 0, y: 7 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -5 }}
              transition={{ duration: 0.2 }}
            >
              <DashboardErrorBoundary resetKey={effectivePage}>{content}</DashboardErrorBoundary>
            </motion.div>
          </AnimatePresence>
        </div>
      </main>
    </div>
  );
}


