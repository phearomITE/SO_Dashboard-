const workspacePages = {
  "Map GT": "/map/gt",
  "Map HORECA": "/map/horeca",
  "CCTV Overview": "/cctv/overview",
  "CCTV Map": "/cctv/map",
  Performance: "/performance",
  "Performance Commune": "/performance/communes",
  "Performance Monthly": "/performance/monthly",
  "Performance Comparison": "/performance/comparison",
  "Performance Plan Coverage": "/performance/plan-coverage",
  "Performance Progress Commune": "/performance/progress-commune",
  "Performance Commune Checkin": "/performance/commune-checkin",
  "Performance 1652 Communes": "/performance/communes-1652",
  "Master Sale GT": "/master-sale/gt",
  "Master Sale HORECA": "/master-sale/horeca",
  "Plan Sale GT": "/plan-sale/gt",
  "Plan HORECA": "/plan-sale/horeca",
  AL: "/annual-leave",
  "Reason Summary": "/reason-summary",
  "Report GP": "/report-gp",
  Setting: "/settings",
};

export function workspacePath(page, tv = false) {
  const path = workspacePages[page];
  return path && (tv && path.startsWith("/map/") ? `${path}/tv` : path);
}

export function workspaceRoute(pathname) {
  const pathnameClean = pathname.replace(/\/+$/, "");
  const tv = pathnameClean.startsWith("/map/") && pathnameClean.endsWith("/tv");
  const path = tv ? pathnameClean.slice(0, -3) : pathnameClean;
  const page = Object.keys(workspacePages).find(name => workspacePages[name] === path);
  return page ? { page, tv } : null;
}
