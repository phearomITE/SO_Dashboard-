// Pure-JS native OOXML (.xlsx) workbook generator with full colors, fonts, borders,
// alignments, merged cells, freeze panes, and column widths — opens in Microsoft Excel
// with ZERO format-mismatch warnings and zero external npm dependencies.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;

  for (const { name, content } of entries) {
    const nameBytes = enc.encode(name);
    const dataBytes = typeof content === "string" ? enc.encode(content) : content;
    const crc = crc32(dataBytes);
    const size = dataBytes.length;

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // STORE (no compression)
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    parts.push(lfh, dataBytes);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);
    central.push(cdh);

    offset += lfh.length + dataBytes.length;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const c of central) {
    parts.push(c);
    cdSize += c.length;
  }

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);
  ev.setUint16(20, 0, true);
  parts.push(eocd);

  const totalLen = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

function xmlEsc(v) {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function colLetter(n) {
  let s = "";
  let x = n;
  while (x > 0) {
    const m = (x - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    x = Math.floor((x - 1) / 26);
  }
  return s;
}

function normHex(hex) {
  const h = String(hex || "").replace(/^#/, "").trim().toUpperCase();
  if (h.length === 6) return "FF" + h;
  if (h.length === 8) return h;
  return "";
}

/**
 * Build a native OOXML .xlsx Uint8Array from sheet specs.
 * Each sheet: {
 *   name: string,
 *   rows: Array<Array<string|number|{ v, bg?, color?, bold?, align?, size?, numFmt? }>>,
 *   merges?: Array<[r1, c1, r2, c2]>, // 1-indexed inclusive
 *   colWidths?: number[],
 *   freeze?: { rows?: number, cols?: number }
 * }
 */
export function buildXlsxBytes(sheets) {
  // Style registry (deduplicated fonts, fills, cellXfs)
  const fonts = [{ bold: false, underline: false, color: "FF0F172A", size: 10 }];
  const fontMap = new Map([["0|0|FF0F172A|10", 0]]);
  const getFont = (bold, color, size, underline = false) => {
    const c = normHex(color) || "FF0F172A";
    const sz = size || 10;
    const k = `${bold ? 1 : 0}|${underline ? 1 : 0}|${c}|${sz}`;
    if (fontMap.has(k)) return fontMap.get(k);
    const id = fonts.length;
    fonts.push({ bold: Boolean(bold), underline: Boolean(underline), color: c, size: sz });
    fontMap.set(k, id);
    return id;
  };

  // Excel requires index 0 = none, index 1 = gray125
  const fills = ["none", "gray125"];
  const fillMap = new Map([["", 0]]);
  const getFill = (bg) => {
    const c = normHex(bg);
    if (!c) return 0;
    if (fillMap.has(c)) return fillMap.get(c);
    const id = fills.length;
    fills.push(c);
    fillMap.set(c, id);
    return id;
  };

  const xfs = [{ fontId: 0, fillId: 0, borderId: 1, align: "left", numFmtId: 0 }];
  const xfMap = new Map([["0|0|1|left|0", 0]]);
  const getXf = (st) => {
    const fontId = getFont(st?.bold, st?.color, st?.size || st?.fontSize, Boolean(st?.underline || st?.href));
    const fillId = getFill(st?.bg);
    const borderId = st?.border === false ? 0 : 1;
    const align = st?.align || "left";
    const numFmtId = st?.numFmt === "int" ? 3 : 0; // 3 = #,##0
    const k = `${fontId}|${fillId}|${borderId}|${align}|${numFmtId}`;
    if (xfMap.has(k)) return xfMap.get(k);
    const id = xfs.length;
    xfs.push({ fontId, fillId, borderId, align, numFmtId });
    xfMap.set(k, id);
    return id;
  };

  const sheetEntries = [];
  const wbSheetsXml = [];
  const wbRelsXml = [];
  const ctOverridesXml = [];

  sheets.forEach((sh, idx) => {
    const sheetIdx = idx + 1;
    const safeName = String(sh.name || `Sheet${sheetIdx}`).replace(/[\\/*?:[\]]/g, " ").trim().slice(0, 31) || `Sheet${sheetIdx}`;
    wbSheetsXml.push(`<sheet name="${xmlEsc(safeName)}" sheetId="${sheetIdx}" r:id="rId${sheetIdx + 1}"/>`);
    wbRelsXml.push(`<Relationship Id="rId${sheetIdx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetIdx}.xml"/>`);
    ctOverridesXml.push(`<Override PartName="/xl/worksheets/sheet${sheetIdx}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);

    // Build sheet views (freeze panes)
    let viewsXml = `<sheetViews><sheetView workbookViewId="0"/>`;
    const fr = sh.freeze?.rows || 0;
    const fc = sh.freeze?.cols || 0;
    if (fr > 0 || fc > 0) {
      const topLeft = `${colLetter(fc + 1)}${fr + 1}`;
      const activePane = fr > 0 && fc > 0 ? "bottomRight" : fr > 0 ? "bottomLeft" : "topRight";
      viewsXml = `<sheetViews><sheetView workbookViewId="0"><pane ${fc ? `xSplit="${fc}" ` : ""}${fr ? `ySplit="${fr}" ` : ""}topLeftCell="${topLeft}" activePane="${activePane}" state="frozen"/></sheetView></sheetViews>`;
    } else {
      viewsXml = `<sheetViews><sheetView workbookViewId="0"/></sheetViews>`;
    }

    // Build columns
    const colsXml = Array.isArray(sh.colWidths) && sh.colWidths.length
      ? `<cols>${sh.colWidths.map((w, ci) => `<col min="${ci + 1}" max="${ci + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>`
      : "";

    // Build rows
    const rowXmls = [];
    (sh.rows || []).forEach((row, rIdx) => {
      const rNum = rIdx + 1;
      const cellXmls = [];
      (row || []).forEach((rawCell, cIdx) => {
        const isObj = rawCell !== null && typeof rawCell === "object";
        const val = isObj ? rawCell.v : rawCell;
        const styleId = isObj ? getXf(rawCell) : 0;
        const ref = `${colLetter(cIdx + 1)}${rNum}`;
        if (isObj && rawCell.href) {
          const hrefEsc = xmlEsc(String(rawCell.href).replaceAll('"', '""'));
          const label = val !== undefined && val !== null && val !== "" ? String(val) : String(rawCell.href);
          const labelEsc = xmlEsc(label.replaceAll('"', '""'));
          cellXmls.push(`<c r="${ref}" t="str" s="${styleId}"><f>HYPERLINK("${hrefEsc}","${labelEsc}")</f><v>${xmlEsc(label)}</v></c>`);
        } else if (val === "" || val === null || val === undefined) {
          if (styleId !== 0) cellXmls.push(`<c r="${ref}" s="${styleId}"/>`);
        } else if (typeof val === "number" && Number.isFinite(val)) {
          cellXmls.push(`<c r="${ref}" s="${styleId}"><v>${val}</v></c>`);
        } else {
          cellXmls.push(`<c r="${ref}" t="inlineStr" s="${styleId}"><is><t xml:space="preserve">${xmlEsc(val)}</t></is></c>`);
        }
      });
      rowXmls.push(`<row r="${rNum}">${cellXmls.join("")}</row>`);
    });

    const mergesXml = Array.isArray(sh.merges) && sh.merges.length
      ? `<mergeCells count="${sh.merges.length}">${sh.merges.map(([r1, c1, r2, c2]) => `<mergeCell ref="${colLetter(c1)}${r1}:${colLetter(c2)}${r2}"/>`).join("")}</mergeCells>`
      : "";

    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
${viewsXml}
<sheetFormatPr defaultRowHeight="20"/>
${colsXml}
<sheetData>${rowXmls.join("")}</sheetData>
${mergesXml}
</worksheet>`;

    sheetEntries.push({ name: `xl/worksheets/sheet${sheetIdx}.xml`, content: sheetXml });
  });

  const fontsXml = fonts.map((f) => `<font>${f.bold ? "<b/>" : ""}${f.underline ? "<u/>" : ""}<sz val="${f.size}"/><color rgb="${f.color}"/><name val="Calibri"/></font>`).join("");
  const fillsXml = fills.map((f) => {
    if (f === "none") return `<fill><patternFill patternType="none"/></fill>`;
    if (f === "gray125") return `<fill><patternFill patternType="gray125"/></fill>`;
    return `<fill><patternFill patternType="solid"><fgColor rgb="${f}"/><bgColor indexed="64"/></patternFill></fill>`;
  }).join("");
  const xfsXml = xfs.map((x) =>
    `<xf numFmtId="${x.numFmtId}" fontId="${x.fontId}" fillId="${x.fillId}" borderId="${x.borderId}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"${x.numFmtId ? ' applyNumberFormat="1"' : ""}><alignment horizontal="${x.align}" vertical="center"/></xf>`
  ).join("");

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="${fonts.length}">${fontsXml}</fonts>
<fills count="${fills.length}">${fillsXml}</fills>
<borders count="2">
  <border><left/><right/><top/><bottom/><diagonal/></border>
  <border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="${xfs.length}">${xfsXml}</cellXfs>
</styleSheet>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${ctOverridesXml.join("\n")}
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${wbSheetsXml.join("")}</sheets>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
${wbRelsXml.join("\n")}
</Relationships>`;

  return makeZip([
    { name: "[Content_Types].xml", content: contentTypesXml },
    { name: "_rels/.rels", content: rootRelsXml },
    { name: "xl/workbook.xml", content: workbookXml },
    { name: "xl/_rels/workbook.xml.rels", content: workbookRelsXml },
    { name: "xl/styles.xml", content: stylesXml },
    ...sheetEntries,
  ]);
}

export function downloadXlsx(filename, sheets) {
  const bytes = buildXlsxBytes(sheets);
  const blob = new Blob([bytes], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename.endsWith(".xlsx") ? filename : `${filename}.xlsx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}
