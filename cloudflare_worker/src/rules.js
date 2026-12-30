// Core SO business rules, canonical 65 dealers, visit linking, form & GP metric parsing.

import { parseIctTimestamp, formatIctTimestamp, pad2 } from "./db.js";

export const CANONICAL_REGIONS = {
  R1: ["CA1", "CA2", "CA3", "CA4", "CA5", "CA6", "CA7", "CA8", "CA9", "PTM6"],
  R2: ["BTI6", "CPH2", "KDL1", "KHT3", "KRV5", "KSV5", "KTB1", "PKB4", "PMR5", "SVA7", "SVR4", "TAK2"],
  R3: ["CUK7", "KKG3", "KPS7", "KPT2", "KSM1", "KSP3", "KTR4", "PNP6", "SRA5", "TPG2"],
  R4: ["BTB1", "BVL6", "KCG4", "KTL6", "MRS5", "PLN4", "PPT3", "PUS5", "VVG1"],
  R5: ["BMC2", "CHK6", "KRG7", "KTH2", "KTM8", "PPR8", "PUK7", "SRP1"],
  R6: ["BTY8", "KCM1", "MMT3", "STT4", "TKM2"],
  R7: ["BKE7", "KRT1", "KSA5", "MDK2", "RTK4", "SNL6", "STR3"],
  R8: ["AVG4", "CKS1", "PVH3", "SMR5"],
};

export const DEALER_REGIONS = {};
export const FIRST_DEALER_BY_REGION = {};
for (const [reg, list] of Object.entries(CANONICAL_REGIONS)) {
  FIRST_DEALER_BY_REGION[reg] = list[0];
  for (const dlr of list) DEALER_REGIONS[dlr] = reg;
}

export const OUTLET_TYPES = ["WS", "Retail", "DS", "ON"];
export const REPORT_METRICS = [
  { key: "emergency_outlet", label: "Emergency Outlet", col: 13 },
  { key: "attacking_stock", label: "Attacking Stock Outlet", col: 17 },
  { key: "tour_program_outlet", label: "Tour Program Outlet", col: 21 },
  { key: "key_wholesale", label: "Key Wholesale", col: 25 },
  { key: "water", label: "Water", col: 29 },
  { key: "c_cola", label: "C-Cola", col: 33 },
  { key: "ize_pet_300ml", label: "Ize PET 300mL", col: 37 },
  { key: "ize_pet_1500ml", label: "Ize PET 1500mL", col: 41 },
];

export const REMOVED_TELEGRAM_IDS = new Set([477167813, 424220108, 831220255, 7166364893]);

export function normalizeDealer(raw) {
  const cleaned = String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (DEALER_REGIONS[cleaned]) return cleaned;
  for (const code of Object.keys(DEALER_REGIONS)) {
    if (cleaned.includes(code)) return code;
  }
  return cleaned;
}

export function normalizePosition(pos) {
  const v = String(pos || "")
    .trim()
    .replace(/\./g, "")
    .replace(/\s+/g, " ");
  const low = v.toLowerCase();
  if (v.toUpperCase() === "SO" || low.includes("sales officer")) return "SO";
  if (v.toUpperCase() === "SS" || low.includes("sales supervisor")) return "SS";
  return v || "SO";
}

export function isReporter(pos) {
  const p = normalizePosition(pos);
  return p === "SO" || p === "SS";
}

export function isCambodiaCoord(lat, lon) {
  const a = Number(lat);
  const o = Number(lon);
  return Number.isFinite(a) && Number.isFinite(o) && a >= 9.8 && a <= 14.75 && o >= 102.3 && o <= 107.7;
}

export function coordinatesFromText(text) {
  const s = String(text || "");
  const m = s.match(/(-?\d{1,2}\.\d{4,})\s*[,\s]\s*(-?\d{2,3}\.\d{4,})/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  return isCambodiaCoord(lat, lon) ? [lat, lon] : null;
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const a1 = Number(lat1),
    o1 = Number(lon1),
    a2 = Number(lat2),
    o2 = Number(lon2);
  if (![a1, o1, a2, o2].every(Number.isFinite)) return null;
  const R = 6371.0088;
  const toRad = (x) => (x * Math.PI) / 180;
  const p1 = toRad(a1),
    p2 = toRad(a2);
  const dp = toRad(a2 - a1),
    dl = toRad(o2 - o1);
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function windowsForDay(isoDate, intervalMinutes = 30) {
  const step = Math.max(5, Math.min(60, Number(intervalMinutes) || 30));
  const result = [];
  const ranges = [
    [8 * 60, 11 * 60 + 45],
    [13 * 60, 16 * 60 + 45],
  ];
  for (const [startM, stopM] of ranges) {
    let cur = startM;
    while (cur < stopM) {
      const nxt = Math.min(cur + step, stopM);
      const sH = pad2(Math.floor(cur / 60)),
        sMin = pad2(cur % 60);
      const eH = pad2(Math.floor(nxt / 60)),
        eMin = pad2(nxt % 60);
      result.push({
        start: `${isoDate} ${sH}:${sMin}:00`,
        end: `${isoDate} ${eH}:${eMin}:00`,
        startIso: `${isoDate}T${sH}:${sMin}:00`,
        endIso: `${isoDate}T${eH}:${eMin}:00`,
      });
      cur = nxt;
    }
  }
  return result;
}

export function isMorningTalk(text) {
  const cleaned = String(text || "").replace(/[\u200b\ufeff]/g, "");
  if (!cleaned.trim()) return false;
  // Never misclassify an outlet check-in form as Morning Talk
  if (/Outlet\s*Nam(?:e)?\s*\\?\s*[:៖：=\-]/i.test(cleaned)) return false;
  // Match "Morning Talk" anywhere (e.g. "CA2 Morning talk", "Agenda morning Talk", "Morning Talk")
  if (/\bmorning\s+talk\b/i.test(cleaned)) return true;
  // Also match Morning Talk attendance sheets ("Attendance (with photo)" / "ATTENDENT" + Date or employee IDs)
  if (/\battend(?:ance|ent|ant)\b/i.test(cleaned) && (/\bdate\s*[:៖\-]?\s*\d{1,2}[./-]\d{1,2}[./-]20\d{2}\b/i.test(cleaned) || /\bID\s*[:៖\-]\s*\d{6,}/i.test(cleaned))) {
    return true;
  }
  return false;
}

export function isEngagementReport(text) {
  const cleaned = String(text || "").replace(/[\u200b\ufeff]/g, "");
  if (!cleaned.trim()) return false;
  // Never misclassify an outlet check-in form as Engagement
  if (/Outlet\s*Nam(?:e)?\s*\\?\s*[:៖：=\-]/i.test(cleaned)) return false;
  // Note: A message CAN be both Morning Talk AND Engagement/BBE (e.g. CA4 puts "* Engagement Today" & "II. BBE change Yesterday" inside Morning Talk)
  // Match "* Engagement", "I. Engagement", "1. Engagement", "Engagement Today", "Engagement:"
  if (/(?:^|\n)\s*(?:[-–—•·*]+\s*|[IVX]+\.\s*|\d+[.)]\s*)?Engagement\b/i.test(cleaned)) return true;
  if (/\*\s*Engagement\b/i.test(cleaned)) return true;
  // Match "II. BBE", "II. BBE change Yesterday", "II. BBE change (Yesterday)", "BBE change"
  if (/\bII\.\s*BBE\b/i.test(cleaned)) return true;
  if (/\bBBE\s+change\b/i.test(cleaned)) return true;
  if (/(?:^|\n)\s*(?:[-–—•·*]+\s*|[IVX]+\.\s*|\d+[.)]\s*)?BBE\b/i.test(cleaned)) return true;
  // Match combined Dealer + Engagement / BBE report
  if (/\bengagement\b/i.test(cleaned) && (/\bBBE\b/i.test(cleaned) || /\byesterday\b/i.test(cleaned) || /\bdealer\b/i.test(cleaned))) {
    return true;
  }
  return false;
}

export function engagementTags(text) {
  const cleaned = String(text || "").replace(/[\u200b\ufeff]/g, "");
  const tags = [];
  if (/\bengagement\b/i.test(cleaned)) tags.push("Engagement");
  if (/\bBBE\b/i.test(cleaned)) tags.push("II. BBE");
  return tags.length ? tags : ["Engagement"];
}

export function isForm(text) {
  const cleaned = String(text || "").replace(/[\u200b\ufeff]/g, "");
  if (/Outlet\s*Nam(?:e)?\s*\\?\s*[:៖：=\-]/i.test(cleaned) && /Dealer\s*\\?\s*[:៖：=\-]/i.test(cleaned)) {
    return true;
  }
  if (isMorningTalk(cleaned) || isEngagementReport(cleaned)) return false;
  const pats = [
    /Emergency\s*Outle(?:t)?/i,
    /Attacking\s*Stock/i,
    /Tour\s*Program/i,
    /Key\s*Wholesale/i,
    /\bWater\b/i,
    /C[\s._-]*Cola/i,
    /Ize\s*PET\s*300/i,
    /Ize\s*PET\s*(?:1500|1\.5)/i,
  ];
  let hits = 0;
  for (const p of pats) {
    if (new RegExp(`^\\s*\\*?\\s*${p.source}\\s*\\\\?\\s*[:៖：=\\-]`, "im").test(cleaned)) hits++;
  }
  return hits >= 3;
}

export function qualifiesForBanner(text) {
  if (!isForm(text)) return false;
  const cleaned = String(text || "").replace(/[\u200b\ufeff]/g, "");
  const m = cleaned.match(/^\s*(?:[-–—•·*]+\s*)?\*?\s*Banner\s*Type\s*\\?\s*[:៖：=\-](.*)$/im);
  if (!m) return false;
  const val = m[1].trim().replace(/^\*+|\*+$/g, "").trim().toLowerCase();
  if (!val) return false;
  if (["-", "—", "–", "no", "none", "n/a", "na", "0", "nil", "អត់", "គ្មាន"].includes(val)) return false;
  return true;
}

export function qualifiesForParasol(text) {
  const cleaned = String(text || "").replace(/[\u200b\ufeff]/g, "");
  if (!isForm(cleaned)) return false;
  const fields = {};
  for (const line of cleaned.split(/\r?\n/)) {
    const m = line.match(/^\s*\*?\s*([^:៖：]+)[:៖：](.*)$/);
    if (m) {
      const k = m[1].trim().toLowerCase().replace(/\s+/g, " ");
      if (!(k in fields)) fields[k] = m[2].trim().replace(/^\*+|\*+$/g, "").trim();
    }
  }
  if (fields["posm"]) return true;
  const water = fields["water"];
  const ccola = fields["c-cola"] || fields["c cola"] || fields["ccola"];
  const cbed = fields["cb ed"] || fields["ed"] || fields["cb-ed"];
  const exprez = fields["exprez"] || fields["express"];
  return Boolean(water && ccola && cbed && exprez);
}

export function morningTalkDate(text, fallbackIso) {
  const cleaned = String(text || "").normalize("NFKC").replace(/[\u200b\ufeff]/g, "");
  const m = cleaned.match(/^\s*(?:[*_`~]+\s*)*date\s*[:៖\-]?\s*(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(20\d{2})\b/im);
  if (m) {
    const d = `${m[3]}-${pad2(m[2])}-${pad2(m[1])}`;
    if (parseIctTimestamp(d)) return d;
  }
  return fallbackIso;
}

export function normalizedPersonName(val) {
  return String(val || "")
    .normalize("NFKC")
    .replace(/[*_`~]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase();
}

export function normalizedEmployeeId(val) {
  return String(val || "")
    .normalize("NFKC")
    .replace(/[^0-9A-Za-z]+/g, "")
    .toLowerCase();
}

export function morningTalkFullDayLeaveEntries(text) {
  const cleaned = String(text || "").normalize("NFKC").replace(/[\u200b\ufeff]/g, "");
  if (!isMorningTalk(cleaned)) return [];
  const entries = [];
  for (const raw of cleaned.split(/\r?\n/)) {
    const line = raw.replace(/[*_`~]/g, "").trim();
    if (!line) continue;
    if (/competitor|compititor|focus\s+(?:new\s+)?product|\bposm\b|\bbanner\b|\bposter\b/i.test(line)) break;
    if (/^\s*(?:morning\s+talk|date\s*[:៖\-]|attain|attend|thanks?\.?$)/i.test(line)) continue;
    const stripped = line.match(/^\s*(?:\d+\s*[.):\-]\s*|\d+\s+(?=(?:employee\s*)?id\b|\d{5,}|[A-Za-z\u1780-\u17ff])|[-–—•·]\s*)(.+?)\s*$/i);
    const value = (stripped ? stripped[1] : line).trim();
    if (!value) continue;
    if (/\bhalf[ -]?(?:morning|afternoon|day)\b|\b(?:morning|afternoon)\s+(?:AL|A\/L)\b/i.test(value)) continue;
    const m = value.match(
      /^(.*?)\s*(?:[:៖=\-]\s*)?(?:No\s*(?:[:៖=\-]\s*)?\(?\s*(?:A\s*\/?\s*L|Day[\s\/_.\-]*off|Off[\s\/_.\-]*day|D\s*\/\s*O)\s*\)?|\(?\s*(?:A\s*\/?\s*L|Annual\s*Leave|Sick\s*Leave|S\s*\/?\s*L|Unpaid\s*Leave|U\s*\/?\s*L|Maternity\s*Leave|Special\s*Leave|Compensator(?:y|ies)?(?:\s+[^,.;]+)?|Compensat(?:e|ion)(?:\s+[^,.;]+)?|Comp\s*(?:leave|day|off)|Holl?y\s*day|Holiday|Day[\s\/_.\-]*off|Off[\s\/_.\-]*day|D\s*\/\s*O|Public\s*Holiday|សម្រាក)\s*\)?)\s*[.!。]*\s*$/i
    );
    if (!m) continue;
    // Strip role suffix like "(SA)", ":(SA)", "(SO)", "(SS)", "(ASM)" and outer separators
    const identity = m[1]
      .replace(/\s*[:៖=\-]?\s*\([^)]*\)\s*$/, "")
      .replace(/^[\s:៖=\-]+|[\s:៖=\-]+$/g, "");
    let employee_id = "";
    let name = identity;
    // Case A: Explicit "ID:90027592-Phenyl Vasana" / "ID: 90027592 Phenyl Vasana" / "ID:90027592"
    const idm = identity.match(/^(?:employee\s*)?id\s*[:：#\-]?\s*([0-9A-Za-z]+)(?:(?:\s*[-–—:/|]\s*|\s+)(.*?))?\s*$/i);
    if (idm) {
      employee_id = idm[1].trim();
      name = (idm[2] || "").replace(/^[\s:៖=\-]+|[\s:៖=\-]+$/g, "");
    } else {
      // Case B: Bare leading numeric Employee ID "90027592-Phenyl Vasana" / "90027592 Phenyl Vasana" / "90027592"
      const bareId = identity.match(/^(\d{5,12})(?:(?:\s*[-–—:/|]\s*|\s+)(.*?))?\s*$/);
      if (bareId) {
        employee_id = bareId[1].trim();
        name = (bareId[2] || "").replace(/^[\s:៖=\-]+|[\s:៖=\-]+$/g, "");
      }
    }
    if (normalizedEmployeeId(employee_id) || normalizedPersonName(name)) {
      entries.push({ employee_id, name });
    }
  }
  return entries;
}

export function normOutletType(val) {
  const raw = String(val || "").trim().toUpperCase();
  if (raw === "WS" || raw.includes("WHOLESALE") || raw === "W/S") return "WS";
  if (raw === "DS" || raw.includes("DISTRIBUT") || raw === "D/S" || raw.includes("DRINK SHOP")) return "DS";
  if (raw === "ON" || raw.includes("ON-PREMISE") || raw.includes("ON PREMISE") || raw.includes("HORECA") || raw === "O/N") return "ON";
  return "Retail";
}

const LEAKED_PREFIXES = [
  "attacking stock",
  "tour program",
  "key wholesale",
  "emergency outlet",
  "water",
  "c-cola",
  "c cola",
  "ize pet",
  "product display",
  "remark",
  "program",
  "posm",
  "banner",
  "outlet type",
  "outlet name",
  "dealer",
  "phone",
];

const METRIC_REGEX = {
  emergency_outlet: /^\s*(?:[-–—•·▪▫*]+\s*)?\*?\s*Emergency\s*Outle(?:t)?\s*\\?\s*(?:[:៖：=\-]\s*\\?)?(.*?)\s*$/im,
  attacking_stock: /^\s*(?:[-–—•·▪▫*]+\s*)?\*?\s*Attacking\s*Stock(?:\s*Outlet)?\s*\\?\s*(?:[:៖：=\-]\s*\\?)?(.*?)\s*$/im,
  tour_program_outlet: /^\s*(?:[-–—•·▪▫*]+\s*)?\*?\s*Tour\s*Program(?:\s*Outlet)?\s*\\?\s*(?:[:៖：=\-]\s*\\?)?(.*?)\s*$/im,
  key_wholesale: /^\s*(?:[-–—•·▪▫*]+\s*)?\*?\s*Key\s*Wholesale\s*\\?\s*(?:[:៖：=\-]\s*\\?)?(.*?)\s*$/im,
  water: /^\s*(?:[-–—•·▪▫*]+\s*)?\*?\s*Water\s*\\?\s*(?:[:៖：=\-]\s*\\?)?(.*?)\s*$/im,
  c_cola: /^\s*(?:[-–—•·▪▫*]+\s*)?\*?\s*C[\s._-]*Cola\s*\\?\s*(?:[:៖：=\-]\s*\\?)?(.*?)\s*$/im,
  ize_pet_300ml: /^\s*(?:[-–—•·▪▫*]+\s*)?\*?\s*Ize(?:\s*PET)?\s*300\s*m?l?\s*\\?\s*(?:[:៖：=\-]\s*\\?)?(.*?)\s*$/im,
  ize_pet_1500ml: /^\s*(?:[-–—•·▪▫*]+\s*)?\*?\s*Ize(?:\s*PET)?\s*(?:1500\s*m?l?|1\.5\s*l)\s*\\?\s*(?:[:៖：=\-]\s*\\?)?(.*?)\s*$/im,
};

export function metricQty(val) {
  let s = String(val || "").trim().replace(/^\*+|\*+$/g, "").trim();
  if (!s) return 0;
  const low = s.toLowerCase();
  if (["-", "—", "–", "no", "n", "o", "none", "nil", "null", "n/a", "na", "false", "អត់", "គ្មាន", "0"].includes(low)) {
    return 0;
  }
  if (LEAKED_PREFIXES.some((p) => low.startsWith(p))) return 0;
  if (/[:៖：]/.test(s)) {
    const om = s.match(/^\s*outlet\s*\\?\s*[:៖：=\-]\s*(.*)$/i);
    if (!om) return 0;
    s = om[1].trim();
    if (!s || ["no", "none", "0", "-", "n/a", "na"].includes(s.toLowerCase())) return 0;
  }
  if (/^\s*(?:yes|y|ok|មាន|បាន)\b/i.test(s)) return 1;
  const num = s.match(/\d+(?:\.\d+)?/);
  if (num) return Number(num[0]) > 0 ? 1 : 0;
  return 0;
}

export function parseFormFields(text) {
  const cleaned = String(text || "").replace(/[\u200b\ufeff]/g, "");
  const fields = {};
  for (const line of cleaned.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:[-–—•·▪▫*]+\s*)?\*?\s*([^:៖：=\-]+)[:៖：=\-](.*)$/);
    if (m) {
      const k = m[1].trim().toLowerCase().replace(/\s+/g, " ");
      if (!(k in fields)) fields[k] = m[2].trim().replace(/^\*+|\*+$/g, "").trim();
    }
  }
  const ot = cleaned.match(/^\s*(?:[-–—•·*]+\s*)?\*?\s*Outlet\s*Type\s*\\?\s*[:៖：=\-](.*)$/im);
  if (ot && ot[1].trim()) fields["outlet type"] = ot[1].trim().replace(/^\*+|\*+$/g, "").trim();
  const dlr = cleaned.match(/^\s*(?:[-–—•·*]+\s*)?\*?\s*Dealer\s*\\?\s*[:៖：=\-](.*)$/im);
  if (dlr && dlr[1].trim()) fields["dealer"] = dlr[1].trim().replace(/^\*+|\*+$/g, "").trim();
  const outlet = cleaned.match(/^\s*(?:[-–—•·*]+\s*)?\*?\s*Outlet\s*Nam(?:e)?\s*\\?\s*[:៖：=\-](.*)$/im);
  if (outlet && outlet[1].trim()) fields["outlet name"] = outlet[1].trim().replace(/^\*+|\*+$/g, "").trim();
  for (const [mkey, rx] of Object.entries(METRIC_REGEX)) {
    const m = cleaned.match(rx);
    if (m && m[1].trim()) fields[mkey] = m[1].trim().replace(/^\*+|\*+$/g, "").trim();
  }
  return fields;
}

export function hasFormContent(text) {
  const s = String(text || "").trim();
  if (!s || isMorningTalk(s)) return false;
  if (isForm(s)) return true;
  const f = parseFormFields(s);
  return Boolean(f["outlet type"] || f["dealer"] || Object.keys(METRIC_REGEX).some((k) => f[k]));
}

// Exact port of app/rules.py link_visits(events) — O(N) indexed by (chat, uid)
export function linkVisits(events) {
  const sorted = [...events].sort((a, b) => {
    const c = String(a.at).localeCompare(String(b.at));
    return c !== 0 ? c : Number(a.mid) - Number(b.mid);
  });
  const reports = [];
  const pinsByScope = new Map();
  const albums = new Map();

  for (const e of sorted) {
    const tsMs = parseIctTimestamp(e.at)?.getTime() || 0;
    const item = { ...e, _ms: tsMs, _day: String(e.at).slice(0, 10) };
    if (item.kind === "pin") {
      const sk = `${item.chat}:${item.uid}:${item._day}`;
      if (!pinsByScope.has(sk)) pinsByScope.set(sk, []);
      pinsByScope.get(sk).push(item);
      continue;
    }
    if (item.kind !== "photo" && item.kind !== "form") continue;
    const data = item.data || {};
    const album = data.album;
    const key = album ? `${item.chat}:${item.uid}:${album}` : `${item.chat}:${item.uid}:${item.mid}`;
    if (albums.has(key)) {
      const r = albums.get(key);
      r.events.push(item);
      const txt = String(data.text || "");
      if (isForm(txt) || (txt.trim() && !isForm(r.text))) r.text = txt;
    } else {
      const r = { event: item, events: [item], text: String(data.text || ""), pin: null, match: "" };
      albums.set(key, r);
      reports.push(r);
    }
  }

  // Index form reports by (chat, uid) for O(1) folding
  const formsByScope = new Map();
  for (const r of reports) {
    if (isForm(r.text)) {
      const sk = `${r.event.chat}:${r.event.uid}`;
      if (!formsByScope.has(sk)) formsByScope.set(sk, []);
      formsByScope.get(sk).push(r);
    }
  }

  // Fold uncaptioned photos into nearby form within 120s
  const folded = new Set();
  for (const r of reports) {
    const e = r.event;
    if (e.kind === "photo" && !isForm(r.text)) {
      const cands = formsByScope.get(`${e.chat}:${e.uid}`) || [];
      let bestF = null;
      let bestDiff = Infinity;
      for (const f of cands) {
        if (f === r) continue;
        const diff = Math.abs(f.event._ms - e._ms) / 1000;
        if (diff <= 120 && diff < bestDiff) {
          bestDiff = diff;
          bestF = f;
        }
      }
      if (bestF) {
        bestF.events.push(...r.events);
        folded.add(r);
      }
    }
  }
  const activeReports = reports.filter((r) => !folded.has(r));
  const usedPins = new Set();

  // Direct replies first
  for (const r of activeReports) {
    const e = r.event;
    const pins = pinsByScope.get(`${e.chat}:${e.uid}:${e._day}`) || [];
    if (!pins.length) continue;
    const mids = new Set(r.events.map((x) => x.mid));
    const replies = new Set(r.events.map((x) => x.data?.reply).filter(Boolean));
    let bestP = null;
    let bestDiff = Infinity;
    for (const p of pins) {
      if (usedPins.has(p.id)) continue;
      if (replies.has(p.mid) || mids.has(p.data?.reply)) {
        const diff = Math.abs(p._ms - e._ms);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestP = p;
        }
      }
    }
    if (bestP) {
      r.pin = bestP;
      r.match = "Reply";
      usedPins.add(bestP.id);
    }
  }

  // Nearest same-sender pin within 5 minutes
  const prioritized = [...activeReports].sort((a, b) => {
    const rank = (x) => (isForm(x.text) ? 0 : String(x.text || "").trim() ? 1 : 2);
    return rank(a) - rank(b);
  });
  for (const r of prioritized) {
    if (r.pin) continue;
    const e = r.event;
    const pins = pinsByScope.get(`${e.chat}:${e.uid}:${e._day}`) || [];
    if (!pins.length) continue;
    let bestP = null;
    let bestDiff = Infinity;
    for (const p of pins) {
      if (usedPins.has(p.id)) continue;
      let minEvDiff = Infinity;
      for (const x of r.events) {
        const d = Math.abs(p._ms - x._ms) / 1000;
        if (d < minEvDiff) minEvDiff = d;
      }
      if (minEvDiff <= 300) {
        const diff = Math.abs(p._ms - e._ms);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestP = p;
        }
      }
    }
    if (bestP) {
      r.pin = bestP;
      r.match = "Same sender within 5 minutes";
      usedPins.add(bestP.id);
    }
  }

  return activeReports;
}

export function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function mentionHtml(uid, name, username = "") {
  const cleanUser = String(username || "").replace(/^@/, "").trim();
  const label = cleanUser ? `@${cleanUser}` : String(name || uid);
  return `<a href="tg://user?id=${uid}">${escapeHtml(label)}</a>`;
}
