import React, { useEffect, useMemo, useRef, useState } from "react";
import SearchableSelect from "./SearchableSelect.jsx";
import {
  MapPin,
  UploadSimple,
  DownloadSimple,
  MagnifyingGlass,
  CheckCircle,
  WarningCircle,
  Buildings,
  VideoCamera,
  ArrowCounterClockwise,
  Crosshair,
} from "@phosphor-icons/react";
import { sessionFetch } from "./dashboardSession.js";

function parseLatLon(raw) {
  const s = String(raw || "").trim();
  if (!s) return { lat: null, lon: null };
  const nums = s.match(/-?\d+(?:\.\d+)?/g);
  if (!nums || nums.length < 2) return { lat: null, lon: null };
  let lat = Number(nums[0]);
  let lon = Number(nums[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { lat: null, lon: null };
  if (lat > 90 || (lat > 50 && lon < 50)) {
    const t = lat;
    lat = lon;
    lon = t;
  }
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return { lat: null, lon: null };
  return { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) };
}

function normalizeDateDisplay(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  // Convert DD.MM.YYYY or DD/MM/YYYY to YYYY-MM-DD for clean sorting
  const m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) {
    return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  }
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  }
  return s;
}

function formatShortDate(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso || "—");
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseCsvText(text) {
  const rows = [];
  let row = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cur);
      cur = "";
    } else if (ch === "\n") {
      row.push(cur.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.length || row.length) {
    row.push(cur.replace(/\r$/, ""));
    rows.push(row);
  }
  return rows;
}

function rowsToCctvItems(rows) {
  if (!rows || rows.length < 2) return [];
  let headerIdx = 0;
  for (let i = 0; i < Math.min(10, rows.length); i++) {
    const joined = (rows[i] || []).map((c) => String(c || "").toLowerCase()).join(" ");
    if (joined.includes("asset code") || joined.includes("sub-location") || joined.includes("inspected by")) {
      headerIdx = i;
      break;
    }
  }
  const headers = (rows[headerIdx] || []).map((h) => String(h || "").trim().toLowerCase());
  const findCol = (cands) => {
    for (const c of cands) {
      const exact = headers.findIndex((h) => h === c);
      if (exact >= 0) return exact;
    }
    for (const c of cands) {
      const partial = headers.findIndex((h) => h.includes(c));
      if (partial >= 0) return partial;
    }
    return -1;
  };
  const cSno = findCol(["s no.", "s no", "no."]);
  const cRep = findCol(["reporting date"]);
  const cBu = findCol(["bu"]);
  const cLocClass = findCol(["location classification"]);
  const cLoc = findCol(["location"]);
  const cSub = findCol(["sub-location", "sub location"]);
  const cPhys = findCol(["physical location"]);
  const cAsset = findCol(["asset code"]);
  const cCamType = findCol(["camera type"]);
  const cBrand = findCol(["cctv brand", "brand"]);
  const cQty = findCol(["qty", "quantity"]);
  const cDev = findCol(["device type"]);
  const cInspDate = findCol(["inspection date"]);
  const cInspBy = findCol(["inspected by"]);
  const cStatus = findCol(["status"]);
  const cMap = findCol(["map", "gps", "coordinates"]);
  const cRem = findCol(["remarks", "remark"]);

  const get = (r, idx) => (idx >= 0 && idx < r.length && r[idx] != null ? String(r[idx]).trim() : "");
  const out = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r || !r.length) continue;
    const asset = get(r, cAsset);
    const bu = get(r, cBu);
    const sub = get(r, cSub);
    if (!asset && !bu && !sub) continue;
    const mapRaw = get(r, cMap);
    const { lat, lon } = parseLatLon(mapRaw);
    const qtyNum = Number(get(r, cQty));
    out.push({
      sno: get(r, cSno),
      reporting_date: get(r, cRep),
      bu,
      location_class: get(r, cLocClass),
      location: get(r, cLoc),
      sub_location: sub,
      physical_location: get(r, cPhys),
      asset_code: asset,
      camera_type: get(r, cCamType),
      brand: get(r, cBrand),
      qty: Number.isFinite(qtyNum) && qtyNum > 0 ? qtyNum : 1,
      device_type: get(r, cDev),
      inspection_date: get(r, cInspDate),
      inspected_by: get(r, cInspBy),
      status: get(r, cStatus) || "Unknown",
      map_raw: mapRaw,
      lat,
      lon,
      remarks: get(r, cRem),
    });
  }
  return out;
}

async function ensureXlsxLib() {
  if (window.XLSX) return window.XLSX;
  await new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js";
    s.onload = resolve;
    s.onerror = () => reject(new Error("Failed to load Excel parser library"));
    document.head.appendChild(s);
  });
  return window.XLSX;
}

export default function CctvMapPage() {
  const [items, setItems] = useState([]);
  const [meta, setMeta] = useState({ source: "Master Data of CCTV(12.2026).xlsx", updated_at: null });
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState(null);

  // 10 Filters (Date, Status, Device Type, BU, Sub-Location, Asset Code, Inspected by + Province, District, Commune)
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

  // Map & Table UI state
  const [basemap, setBasemap] = useState("satellite");
  const [pageIdx, setPageIdx] = useState(1);
  const [selectedSiteKey, setSelectedSiteKey] = useState(null);
  const pageSize = 50;

  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const tileLayersRef = useRef({});
  const markerLayerRef = useRef(null);
  const markerByKeyRef = useRef(new Map());
  const fileInputRef = useRef(null);

  // Load dataset (0 D1 reads — KV or static JSON)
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
        setMeta({ source: data?.source || "Master Data of CCTV(12.2026).xlsx", updated_at: data?.updated_at || null });
      })
      .catch((err) => {
        if (active) setNotice({ type: "error", text: `Failed to load CCTV data: ${err.message}` });
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // Derived filter options (including cascading Province -> District -> Commune)
  const filterOptions = useMemo(() => {
    const dates = new Set();
    const statuses = new Set();
    const deviceTypes = new Map();
    const bus = new Set();
    const subLocs = new Map();
    const inspectors = new Set();
    const provinces = new Set();
    const districts = new Set();
    const communes = new Set();

    for (const it of items) {
      if (it._date_norm) dates.add(it._date_norm);
      if (it._status_norm) statuses.add(it._status_norm);
      if (it.device_type) deviceTypes.set(it.device_type, (deviceTypes.get(it.device_type) || 0) + 1);
      if (it.bu) bus.add(it.bu);
      if (it.inspected_by) inspectors.add(it.inspected_by);
      if (it.sub_location && (buFilter === "ALL" || it.bu === buFilter)) {
        subLocs.set(it.sub_location, (subLocs.get(it.sub_location) || 0) + 1);
      }
      if (it.province) provinces.add(it.province);
      if (it.district && (provinceFilter === "ALL" || it.province === provinceFilter)) {
        districts.add(it.district);
      }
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
  }, [items, buFilter, provinceFilter, districtFilter]);

  // Reset cascading dropdowns if parent selection changes
  useEffect(() => {
    if (subLocationFilter !== "ALL") {
      const exists = filterOptions.subLocations.some(([s]) => s === subLocationFilter);
      if (!exists) setSubLocationFilter("ALL");
    }
  }, [buFilter, filterOptions.subLocations, subLocationFilter]);

  useEffect(() => {
    if (districtFilter !== "ALL" && !filterOptions.districts.includes(districtFilter)) {
      setDistrictFilter("ALL");
    }
  }, [provinceFilter, filterOptions.districts, districtFilter]);

  useEffect(() => {
    if (communeFilter !== "ALL" && !filterOptions.communes.includes(communeFilter)) {
      setCommuneFilter("ALL");
    }
  }, [provinceFilter, districtFilter, filterOptions.communes, communeFilter]);

  // Filtered CCTV items
  const filtered = useMemo(() => {
    const q = assetCodeFilter.trim().toLowerCase();
    return items.filter((it) => {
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
        const hay = `${it.asset_code} ${it.physical_location} ${it.sub_location} ${it.location} ${it.brand} ${it.remarks} ${it.province || ""} ${it.district || ""} ${it.commune || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, dateFilter, statusFilter, deviceTypeFilter, buFilter, subLocationFilter, inspectedByFilter, provinceFilter, districtFilter, communeFilter, assetCodeFilter]);

  // Reset pagination when filters change
  useEffect(() => {
    setPageIdx(1);
    setSelectedSiteKey(null);
  }, [dateFilter, statusFilter, deviceTypeFilter, buFilter, subLocationFilter, inspectedByFilter, provinceFilter, districtFilter, communeFilter, assetCodeFilter]);

  // KPI summary
  const kpis = useMemo(() => {
    let working = 0;
    let notWorking = 0;
    const sites = new Set();
    const bus = new Set();
    for (const it of filtered) {
      if (it._status_norm.toLowerCase() === "working") working++;
      else notWorking++;
      if (it.sub_location) sites.add(`${it.bu}|${it.sub_location}`);
      if (it.bu) bus.add(it.bu);
    }
    const total = filtered.length;
    const pct = total ? ((working / total) * 100).toFixed(1) : "0.0";
    return { total, working, notWorking, pct, sites: sites.size, bus: bus.size };
  }, [filtered]);

  // Group filtered items into map sites by (lat, lon, sub_location)
  const siteClusters = useMemo(() => {
    const map = new Map();
    for (const it of filtered) {
      if (it.lat == null || it.lon == null) continue;
      const key = `${it.lat.toFixed(5)},${it.lon.toFixed(5)}|${it.bu}|${it.sub_location}`;
      let entry = map.get(key);
      if (!entry) {
        entry = {
          key,
          lat: it.lat,
          lon: it.lon,
          bu: it.bu,
          location: it.location,
          sub_location: it.sub_location,
          location_class: it.location_class,
          province: it.province || "",
          district: it.district || "",
          commune: it.commune || "",
          total: 0,
          working: 0,
          notWorking: 0,
          inspectors: new Set(),
          dates: new Set(),
          cameras: [],
        };
        map.set(key, entry);
      }
      entry.total += 1;
      if (it._status_norm.toLowerCase() === "working") entry.working += 1;
      else entry.notWorking += 1;
      if (it.inspected_by) entry.inspectors.add(it.inspected_by);
      if (it._date_norm) entry.dates.add(it._date_norm);
      entry.cameras.push(it);
    }
    return [...map.values()];
  }, [filtered]);

  // Initialize Leaflet Map once
  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current || !window.L) return;
    const L = window.L;
    const m = L.map(mapContainerRef.current, {
      center: [11.5564, 104.9282],
      zoom: 11,
      zoomControl: false,
    });
    L.control.zoom({ position: "topright" }).addTo(m);
    const sat = L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      { maxZoom: 19, attribution: "Esri World Imagery" }
    );
    const street = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: "&copy; OpenStreetMap",
    });
    sat.addTo(m);
    tileLayersRef.current = { satellite: sat, street };
    markerLayerRef.current = L.layerGroup().addTo(m);
    mapRef.current = m;

    return () => {
      m.remove();
      mapRef.current = null;
    };
  }, []);

  // Switch basemap
  useEffect(() => {
    const m = mapRef.current;
    const layers = tileLayersRef.current;
    if (!m || !layers.satellite || !layers.street) return;
    if (basemap === "satellite") {
      if (m.hasLayer(layers.street)) m.removeLayer(layers.street);
      if (!m.hasLayer(layers.satellite)) layers.satellite.addTo(m);
    } else {
      if (m.hasLayer(layers.satellite)) m.removeLayer(layers.satellite);
      if (!m.hasLayer(layers.street)) layers.street.addTo(m);
    }
  }, [basemap]);

  // Render site markers whenever siteClusters change
  useEffect(() => {
    const m = mapRef.current;
    const layer = markerLayerRef.current;
    if (!m || !layer || !window.L) return;
    const L = window.L;
    layer.clearLayers();
    markerByKeyRef.current.clear();

    const bounds = [];
    for (const site of siteClusters) {
      const color =
        site.notWorking === 0
          ? "#15803d"
          : site.working === 0
          ? "#dc2626"
          : "#d97706";
      const size = site.total >= 50 ? 38 : site.total >= 15 ? 34 : 30;
      const icon = L.divIcon({
        className: "cctv-site-pin",
        html: `<div style="width:${size}px;height:${size}px;border-radius:50%;background:${color};color:#fff;border:2.5px solid #fff;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:${site.total >= 100 ? 11 : 12}px;box-shadow:0 3px 10px rgba(0,0,0,.35);cursor:pointer;">${site.total}</div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      });

      const latestDate = [...site.dates].sort().pop() || "—";
      const inspectorStr = [...site.inspectors].join(", ") || "—";
      const gmapsUrl = `https://www.google.com/maps?q=${site.lat},${site.lon}`;
      const popupHtml = `
        <div style="font-family:'DM Sans',sans-serif;min-width:240px;line-height:1.45;">
          <div style="font-weight:800;font-size:14px;color:#0f2b46;border-bottom:1px solid #e2e8f0;padding-bottom:6px;margin-bottom:6px;">
            ${escapeHtml(site.sub_location || site.location || "CCTV Site")}
          </div>
          <div style="display:grid;grid-template-columns:92px 1fr;gap:4px;font-size:12px;">
            <span style="color:#64748b;">BU:</span><b>${escapeHtml(site.bu)}</b>
            <span style="color:#64748b;">Location:</span><span>${escapeHtml(site.location || "—")}</span>
            <span style="color:#64748b;">Province:</span><b>${escapeHtml(site.province || "—")}</b>
            <span style="color:#64748b;">District:</span><span>${escapeHtml(site.district || "—")}</span>
            <span style="color:#64748b;">Commune:</span><span>${escapeHtml(site.commune || "—")}</span>
            <span style="color:#64748b;">Cameras:</span><span><b style="color:#15803d;">${site.working} Working</b> · <b style="color:#dc2626;">${site.notWorking} Not Working</b> (${site.total})</span>
            <span style="color:#64748b;">Inspected by:</span><span>${escapeHtml(inspectorStr)}</span>
            <span style="color:#64748b;">Latest Date:</span><span>${escapeHtml(formatShortDate(latestDate))}</span>
            <span style="color:#64748b;">GPS:</span><a href="${gmapsUrl}" target="_blank" rel="noreferrer" style="color:#0867e8;font-weight:700;">${site.lat}, ${site.lon}</a>
          </div>
        </div>
      `;
      const marker = L.marker([site.lat, site.lon], { icon })
        .bindPopup(popupHtml)
        .on("click", () => setSelectedSiteKey(site.key))
        .addTo(layer);
      markerByKeyRef.current.set(site.key, marker);
      bounds.push([site.lat, site.lon]);
    }

    if (bounds.length === 1) {
      m.setView(bounds[0], 16);
    } else if (bounds.length > 1) {
      m.fitBounds(bounds, { padding: [36, 36], maxZoom: 15 });
    }
  }, [siteClusters]);

  // Displayed table rows (optionally scoped to clicked map site)
  const tableItems = useMemo(() => {
    if (!selectedSiteKey) return filtered;
    const site = siteClusters.find((s) => s.key === selectedSiteKey);
    return site ? site.cameras : filtered;
  }, [filtered, selectedSiteKey, siteClusters]);

  const totalPages = Math.max(1, Math.ceil(tableItems.length / pageSize));
  const pagedItems = useMemo(() => {
    const start = (pageIdx - 1) * pageSize;
    return tableItems.slice(start, start + pageSize);
  }, [tableItems, pageIdx]);

  function locateCamera(cam) {
    const m = mapRef.current;
    if (!m || cam.lat == null || cam.lon == null) return;
    m.setView([cam.lat, cam.lon], 17, { animate: true });
    const key = `${cam.lat.toFixed(5)},${cam.lon.toFixed(5)}|${cam.bu}|${cam.sub_location}`;
    const mk = markerByKeyRef.current.get(key);
    if (mk) mk.openPopup();
    mapContainerRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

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
    setSelectedSiteKey(null);
  }

  async function handleFileUpload(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploading(true);
    setNotice(null);
    try {
      let rows = [];
      if (file.name.toLowerCase().endsWith(".csv")) {
        const text = await file.text();
        rows = parseCsvText(text);
      } else {
        const XLSX = await ensureXlsxLib();
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: "array", cellDates: false });
        const sheetName = wb.SheetNames.includes("Master") ? "Master" : wb.SheetNames[0];
        rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, raw: false });
      }
      const parsed = rowsToCctvItems(rows);
      if (!parsed.length) {
        throw new Error("No valid CCTV rows found in file. Ensure headers include BU, Sub-Location, Asset Code, Status, Map.");
      }
      // Save globally to Cloudflare KV (0 D1 reads/writes)
      const res = await sessionFetch("/api/v1/admin/cctv/upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: file.name, items: parsed }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.detail || `Upload failed (${res.status})`);
      }
      setItems(
        parsed.map((it) => ({
          ...it,
          _date_norm: normalizeDateDisplay(it.inspection_date || it.reporting_date),
          _status_norm: String(it.status || "Unknown").trim(),
        }))
      );
      setMeta({ source: file.name, updated_at: new Date().toISOString() });
      clearFilters();
      setNotice({ type: "ok", text: `Uploaded ${parsed.length.toLocaleString()} CCTV records from ${file.name} (saved live with 0 D1 usage).` });
    } catch (err) {
      setNotice({ type: "error", text: err.message });
    } finally {
      setUploading(false);
    }
  }

  async function downloadUploadTemplate() {
    const headers = [
      "S No.",
      "Reporting Date",
      "BU",
      "Location Classification",
      "Location",
      "Sub-Location",
      "Physical Location",
      "Asset Code",
      "Camera Type",
      "CCTV Brand",
      "Qty",
      "Device Type",
      "Inspection Date",
      "Inspected by",
      "Status",
      "Map",
      "Remarks",
    ];
    const sampleRows = [
      [1, "02.12.2026", "CMI", "Office", "Ground Floor", "CMI-HQ", "GF-Main Entrance", "CMI-HQ1-01", "IP", "Samsung", 1, "Fixed", "02.12.2026", "Vutha, Pisey", "Working", "11.547107, 104.933349", ""],
      [2, "02.12.2026", "CMCB", "Branch", "Ground Floor", "CMCB BTB", "GF-Cashier Area", "CMCB-BTB-01", "IP", "Hikvision", 1, "Dome", "02.12.2026", "Vutha, Pisey", "Not Working", "13.094791, 103.196094", "Need check power"],
    ];
    try {
      const XLSX = await ensureXlsxLib();
      const ws = XLSX.utils.aoa_to_sheet([headers, ...sampleRows]);
      ws["!cols"] = [8, 15, 10, 22, 16, 18, 22, 16, 14, 14, 8, 14, 15, 18, 14, 24, 24].map((wch) => ({ wch }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Master");
      XLSX.writeFile(wb, "CCTV_Upload_Template.xlsx");
    } catch {
      const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const csv = "\uFEFF" + [headers, ...sampleRows].map((r) => r.map(esc).join(",")).join("\n");
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "CCTV_Upload_Template.csv";
      a.click();
      URL.revokeObjectURL(a.href);
    }
  }

  function exportFilteredCsv() {
    const headers = [
      "S No.",
      "Reporting Date",
      "BU",
      "Location Classification",
      "Location",
      "Sub-Location",
      "Physical Location",
      "Asset Code",
      "Camera Type",
      "CCTV Brand",
      "Qty",
      "Device Type",
      "Inspection Date",
      "Inspected by",
      "Status",
      "Province",
      "District",
      "Commune",
      "Map",
      "Remarks",
    ];
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [headers.join(",")];
    for (const it of tableItems) {
      lines.push(
        [
          it.sno,
          it.reporting_date,
          it.bu,
          it.location_class,
          it.location,
          it.sub_location,
          it.physical_location,
          it.asset_code,
          it.camera_type,
          it.brand,
          it.qty,
          it.device_type,
          it.inspection_date,
          it.inspected_by,
          it.status,
          it.province || "",
          it.district || "",
          it.commune || "",
          it.map_raw || (it.lat != null ? `${it.lat}, ${it.lon}` : ""),
          it.remarks,
        ]
          .map(esc)
          .join(",")
      );
    }
    const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `CCTV_Map_Export_${new Date().toISOString().slice(0, 10)}.csv`;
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
    letterSpacing: "0.01em",
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {/* Compact Single-Row Filter Bar (Date, Status, Device Type, BU, Sub-Location, Asset Code, Inspected by, Province, District, Commune) */}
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
            <option value="ALL">All Dates ({filterOptions.dates.length})</option>
            {filterOptions.dates.map((d) => (
              <option key={d} value={d}>
                {formatShortDate(d)}
              </option>
            ))}
          </SearchableSelect>
        </div>

        <div>
          <label style={labelStyle}>Status</label>
          <SearchableSelect placeholder="Search status…" style={{ width: "100%", minWidth: 0 }} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="ALL">All Status</option>
            {filterOptions.statuses.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </SearchableSelect>
        </div>

        <div>
          <label style={labelStyle}>Device Type</label>
          <SearchableSelect placeholder="Device type…" style={{ width: "100%", minWidth: 0 }} value={deviceTypeFilter} onChange={(e) => setDeviceTypeFilter(e.target.value)}>
            <option value="ALL">All Devices ({filterOptions.deviceTypes.length})</option>
            {filterOptions.deviceTypes.map(([dt, cnt]) => (
              <option key={dt} value={dt}>
                {dt} ({cnt.toLocaleString()})
              </option>
            ))}
          </SearchableSelect>
        </div>

        <div>
          <label style={labelStyle}>BU</label>
          <SearchableSelect placeholder="Search BU…" style={{ width: "100%", minWidth: 0 }} value={buFilter} onChange={(e) => setBuFilter(e.target.value)}>
            <option value="ALL">All BU ({filterOptions.bus.length})</option>
            {filterOptions.bus.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </SearchableSelect>
        </div>

        <div>
          <label style={labelStyle}>Sub-Location</label>
          <SearchableSelect
            placeholder="Search sub-location…"
            style={{ width: "100%", minWidth: 0 }}
            value={subLocationFilter}
            onChange={(e) => setSubLocationFilter(e.target.value)}
          >
            <option value="ALL">All Sub-Loc ({filterOptions.subLocations.length})</option>
            {filterOptions.subLocations.map(([loc, cnt]) => (
              <option key={loc} value={loc}>
                {loc} ({cnt})
              </option>
            ))}
          </SearchableSelect>
        </div>

        <div>
          <label style={labelStyle}>Asset Code</label>
          <div style={{ position: "relative" }}>
            <MagnifyingGlass
              size={12}
              color="#64748b"
              style={{ position: "absolute", left: 7, top: "50%", transform: "translateY(-50%)" }}
            />
            <input
              type="text"
              placeholder="Asset Code..."
              value={assetCodeFilter}
              onChange={(e) => setAssetCodeFilter(e.target.value)}
              style={{ ...inputStyle, paddingLeft: 23 }}
            />
          </div>
        </div>

        <div>
          <label style={labelStyle}>Inspected by</label>
          <SearchableSelect
            placeholder="Search inspector…"
            style={{ width: "100%", minWidth: 0 }}
            value={inspectedByFilter}
            onChange={(e) => setInspectedByFilter(e.target.value)}
          >
            <option value="ALL">All Insp ({filterOptions.inspectors.length})</option>
            {filterOptions.inspectors.map((ins) => (
              <option key={ins} value={ins}>
                {ins}
              </option>
            ))}
          </SearchableSelect>
        </div>

        <div>
          <label style={labelStyle}>Province</label>
          <SearchableSelect
            placeholder="Search province…"
            style={{ width: "100%", minWidth: 0 }}
            value={provinceFilter}
            onChange={(e) => setProvinceFilter(e.target.value)}
          >
            <option value="ALL">All Prov ({filterOptions.provinces.length})</option>
            {filterOptions.provinces.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </SearchableSelect>
        </div>

        <div>
          <label style={labelStyle}>District</label>
          <SearchableSelect
            placeholder="Search district…"
            style={{ width: "100%", minWidth: 0 }}
            value={districtFilter}
            onChange={(e) => setDistrictFilter(e.target.value)}
          >
            <option value="ALL">All Dist ({filterOptions.districts.length})</option>
            {filterOptions.districts.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </SearchableSelect>
        </div>

        <div>
          <label style={labelStyle}>Commune</label>
          <SearchableSelect
            placeholder="Search commune…"
            style={{ width: "100%", minWidth: 0 }}
            value={communeFilter}
            onChange={(e) => setCommuneFilter(e.target.value)}
          >
            <option value="ALL">All Comm ({filterOptions.communes.length})</option>
            {filterOptions.communes.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </SearchableSelect>
        </div>

        <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.xls,.csv"
            style={{ display: "none" }}
            onChange={handleFileUpload}
          />
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            title="Upload CCTV Excel or CSV"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              height: 30,
              padding: "0 9px",
              borderRadius: 7,
              border: "none",
              background: "#156454",
              color: "#fff",
              fontWeight: 700,
              fontSize: 11.5,
              whiteSpace: "nowrap",
              cursor: uploading ? "wait" : "pointer",
            }}
          >
            <UploadSimple size={13} weight="bold" />
            {uploading ? "..." : "Upload"}
          </button>
          <button
            type="button"
            onClick={downloadUploadTemplate}
            title="Download CCTV Upload Excel Template"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              height: 30,
              padding: "0 8px",
              borderRadius: 7,
              border: "1px solid #156454",
              background: "#f0faf7",
              color: "#156454",
              fontWeight: 700,
              fontSize: 11.5,
              whiteSpace: "nowrap",
              cursor: "pointer",
            }}
          >
            <DownloadSimple size={13} />
            Template
          </button>
          <button
            type="button"
            onClick={exportFilteredCsv}
            title="Export filtered cameras to CSV"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              height: 30,
              padding: "0 8px",
              borderRadius: 7,
              border: "1px solid #d5e0ec",
              background: "#fff",
              color: "#0f2b46",
              fontWeight: 600,
              fontSize: 11.5,
              whiteSpace: "nowrap",
              cursor: "pointer",
            }}
          >
            <DownloadSimple size={13} />
            CSV
          </button>
          <button
            type="button"
            onClick={clearFilters}
            title="Clear all filters"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              height: 30,
              padding: "0 8px",
              borderRadius: 7,
              border: "1px solid #d5e0ec",
              background: "#f8fafc",
              color: "#475569",
              fontWeight: 600,
              fontSize: 11.5,
              whiteSpace: "nowrap",
              cursor: "pointer",
            }}
          >
            <ArrowCounterClockwise size={12} />
            Clear
          </button>
        </div>
      </div>

      {notice && (
        <div
          style={{
            padding: "6px 12px",
            borderRadius: 8,
            fontSize: 12,
            fontWeight: 600,
            background: notice.type === "error" ? "#fef2f2" : "#ecfdf5",
            color: notice.type === "error" ? "#b91c1c" : "#065f46",
            border: `1px solid ${notice.type === "error" ? "#fecaca" : "#a7f3d0"}`,
          }}
        >
          {notice.text}
        </div>
      )}

      {/* Compact Clickable KPI Strip (matching Live Map Check In) */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(6, minmax(0, 1fr))",
          gap: 8,
        }}
      >
        {[
          { label: "Total CCTV", value: kpis.total.toLocaleString(), color: "#0f2b46", bg: "#eef5ff", icon: VideoCamera, clickStatus: "ALL" },
          { label: `Working (${kpis.pct}%)`, value: kpis.working.toLocaleString(), color: "#15803d", bg: "#ecfdf5", icon: CheckCircle, clickStatus: "Working" },
          { label: "Not Working", value: kpis.notWorking.toLocaleString(), color: "#dc2626", bg: "#fef2f2", icon: WarningCircle, clickStatus: "Not Working" },
          { label: "GPS Sites", value: siteClusters.length.toLocaleString(), color: "#0369a1", bg: "#f0f9ff", icon: MapPin },
          { label: "Sub-Locations", value: kpis.sites.toLocaleString(), color: "#156454", bg: "#e7f5f0", icon: Buildings },
          { label: "Business Units", value: kpis.bus.toLocaleString(), color: "#4338ca", bg: "#eef2ff", icon: Buildings },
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
                padding: "7px 10px",
                display: "flex",
                alignItems: "center",
                gap: 8,
                minHeight: 46,
                cursor: clickable ? "pointer" : "default",
                border: isActive ? `1.5px solid ${k.color}` : cardStyle.border,
                boxShadow: isActive ? `0 0 0 3px ${k.bg}` : cardStyle.boxShadow,
                transition: "border-color .15s, box-shadow .15s",
              }}
            >
              <div
                style={{
                  width: 26,
                  height: 26,
                  borderRadius: 7,
                  background: k.bg,
                  color: k.color,
                  display: "grid",
                  placeItems: "center",
                  flexShrink: 0,
                }}
              >
                <Icon size={14} weight="duotone" />
              </div>
              <div style={{ minWidth: 0 }}>
                <div
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: "#64748b",
                    lineHeight: 1.15,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {k.label}
                </div>
                <div style={{ fontSize: 15, fontWeight: 800, color: k.color, lineHeight: 1.2 }}>
                  {k.value}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Side-by-Side Workspace: Wide Map (Left) + Slim Inventory Panel (Right) */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr) 315px",
          gap: 10,
          height: "calc(100vh - 196px)",
          minHeight: 480,
        }}
      >
        {/* Left: Compact CCTV Map Card */}
        <div
          style={{
            ...cardStyle,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            position: "relative",
          }}
        >
          <div
            style={{
              height: 36,
              padding: "0 12px",
              borderBottom: "1px solid #e4ebf4",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexShrink: 0,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 800, color: "#0f2b46" }}>
              <MapPin size={15} weight="duotone" color="#156454" />
              <span>CCTV map</span>
              <span style={{ fontSize: 11, fontWeight: 600, color: "#64748b" }}>
                · {meta.source}
              </span>
            </div>
            <span
              style={{
                fontSize: 11,
                fontWeight: 700,
                padding: "2px 8px",
                borderRadius: 999,
                background: "#e7f5f0",
                color: "#156454",
              }}
            >
              ● {siteClusters.length} Sites
            </span>
          </div>

          <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
            {/* Street | Satellite Switcher (top-left, like Live Map Check In) */}
            <div
              style={{
                position: "absolute",
                top: 10,
                left: 10,
                zIndex: 500,
                display: "flex",
                gap: 4,
                background: "rgba(255,255,255,0.96)",
                padding: 3,
                borderRadius: 8,
                boxShadow: "0 2px 8px rgba(0,0,0,.16)",
              }}
            >
              {["street", "satellite"].map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setBasemap(mode)}
                  style={{
                    border: "none",
                    borderRadius: 6,
                    padding: "4px 10px",
                    fontSize: 11.5,
                    fontWeight: 700,
                    cursor: "pointer",
                    background: basemap === mode ? "#e7f5f0" : "transparent",
                    color: basemap === mode ? "#156454" : "#475569",
                  }}
                >
                  {mode === "satellite" ? "Satellite" : "Street"}
                </button>
              ))}
            </div>

            {/* Compact Map Legend */}
            <div
              style={{
                position: "absolute",
                bottom: 10,
                left: 10,
                zIndex: 500,
                background: "rgba(255,255,255,0.94)",
                padding: "5px 10px",
                borderRadius: 8,
                fontSize: 11,
                fontWeight: 600,
                color: "#1e293b",
                display: "flex",
                gap: 10,
                boxShadow: "0 2px 8px rgba(0,0,0,.14)",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <i style={{ width: 9, height: 9, borderRadius: "50%", background: "#15803d", display: "inline-block" }} />
                Working
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <i style={{ width: 9, height: 9, borderRadius: "50%", background: "#d97706", display: "inline-block" }} />
                Mixed
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <i style={{ width: 9, height: 9, borderRadius: "50%", background: "#dc2626", display: "inline-block" }} />
                Not Working
              </span>
            </div>

            <div ref={mapContainerRef} style={{ width: "100%", height: "100%", background: "#d8e6ee" }} />
          </div>
        </div>

        {/* Right: Compact Scrollable CCTV Inventory Panel */}
        <div style={{ ...cardStyle, display: "flex", flexDirection: "column", overflow: "hidden", minHeight: 0 }}>
          <div
            style={{
              height: 36,
              padding: "0 10px",
              borderBottom: "1px solid #e4ebf4",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              flexShrink: 0,
            }}
          >
            <div style={{ fontSize: 12.5, fontWeight: 800, color: "#0f2b46", display: "flex", alignItems: "center", gap: 6 }}>
              <span>CCTV Inventory ({tableItems.length.toLocaleString()})</span>
              {selectedSiteKey && (
                <button
                  type="button"
                  onClick={() => setSelectedSiteKey(null)}
                  style={{
                    border: "1px solid #cbd5e1",
                    borderRadius: 999,
                    background: "#f1f5f9",
                    color: "#0f2b46",
                    fontSize: 10.5,
                    fontWeight: 700,
                    padding: "1px 7px",
                    cursor: "pointer",
                  }}
                >
                  All ×
                </button>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11 }}>
              <button
                type="button"
                disabled={pageIdx <= 1}
                onClick={() => setPageIdx((p) => Math.max(1, p - 1))}
                style={{
                  padding: "2px 7px",
                  borderRadius: 5,
                  border: "1px solid #d5e0ec",
                  background: "#fff",
                  fontSize: 11,
                  cursor: pageIdx <= 1 ? "not-allowed" : "pointer",
                }}
              >
                Prev
              </button>
              <span style={{ color: "#475569", fontWeight: 600 }}>
                {pageIdx}/{totalPages}
              </span>
              <button
                type="button"
                disabled={pageIdx >= totalPages}
                onClick={() => setPageIdx((p) => Math.min(totalPages, p + 1))}
                style={{
                  padding: "2px 7px",
                  borderRadius: 5,
                  border: "1px solid #d5e0ec",
                  background: "#fff",
                  fontSize: 11,
                  cursor: pageIdx >= totalPages ? "not-allowed" : "pointer",
                }}
              >
                Next
              </button>
            </div>
          </div>

          <div style={{ flex: 1, overflow: "auto", minHeight: 0 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
              <thead style={{ position: "sticky", top: 0, zIndex: 2 }}>
                <tr style={{ background: "#f8fafc", textAlign: "left", color: "#475569" }}>
                  <th style={{ padding: "5px 7px", borderBottom: "1px solid #e4ebf4" }}>Asset / Location</th>
                  <th style={{ padding: "5px 5px", borderBottom: "1px solid #e4ebf4" }}>Status</th>
                  <th style={{ padding: "5px 5px", borderBottom: "1px solid #e4ebf4", textAlign: "right" }}>Map</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={3} style={{ padding: 20, textAlign: "center", color: "#64748b" }}>
                      Loading CCTV Master Data...
                    </td>
                  </tr>
                ) : pagedItems.length === 0 ? (
                  <tr>
                    <td colSpan={3} style={{ padding: 20, textAlign: "center", color: "#64748b" }}>
                      No CCTV cameras match filters.
                    </td>
                  </tr>
                ) : (
                  pagedItems.map((cam, idx) => {
                    const isWorking = cam._status_norm.toLowerCase() === "working";
                    return (
                      <tr key={`${cam.sno}-${cam.asset_code}-${idx}`} style={{ borderBottom: "1px solid #eef2f7" }}>
                        <td style={{ padding: "5px 7px", verticalAlign: "top", maxWidth: 175 }}>
                          <div style={{ fontWeight: 700, color: "#0f2b46", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                            {cam.asset_code || "—"} <span style={{ color: "#156454", fontWeight: 700 }}>· {cam.bu}</span>
                          </div>
                          <div style={{ fontSize: 10, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }} title={`${cam.sub_location} · ${cam.physical_location}`}>
                            {cam.sub_location || "—"} · {cam.physical_location || ""}
                          </div>
                          <div style={{ fontSize: 9.5, color: "#64748b", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                            {[cam.province, cam.district, cam.commune].filter(Boolean).join(" / ") || cam.inspected_by || "—"}
                          </div>
                        </td>
                        <td style={{ padding: "5px 5px", verticalAlign: "top", whiteSpace: "nowrap" }}>
                          <span
                            style={{
                              display: "inline-block",
                              padding: "1px 6px",
                              borderRadius: 999,
                              fontSize: 10,
                              fontWeight: 700,
                              background: isWorking ? "#ecfdf5" : "#fef2f2",
                              color: isWorking ? "#15803d" : "#dc2626",
                            }}
                          >
                            {cam._status_norm}
                          </span>
                          <div style={{ fontSize: 9.5, color: "#64748b", marginTop: 2 }}>{formatShortDate(cam._date_norm)}</div>
                        </td>
                        <td style={{ padding: "5px 6px", verticalAlign: "top", whiteSpace: "nowrap", textAlign: "right" }}>
                          {cam.lat != null && cam.lon != null ? (
                            <button
                              type="button"
                              onClick={() => locateCamera(cam)}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 2,
                                padding: "2px 6px",
                                borderRadius: 6,
                                border: "1px solid #cbd5e1",
                                background: "#fff",
                                color: "#156454",
                                fontWeight: 700,
                                fontSize: 10,
                                cursor: "pointer",
                              }}
                            >
                              <Crosshair size={10} />
                              Pin
                            </button>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
