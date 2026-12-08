// Styled Excel (.xls) exporter preserving exact dashboard colors, merged headers,
// borders, bold typography, and Khmer/UTF-8 text without external dependencies.

export function escHtml(v) {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function downloadStyledExcel({ filename, sheetName = "Report", title = "", subtitle = "", tableHtml }) {
  const safeSheet = String(sheetName || "Report").replace(/[\\/*?:[\]]/g, " ").slice(0, 31);
  const html = `<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office"
      xmlns:x="urn:schemas-microsoft-com:office:excel"
      xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
<!--[if gte mso 9]><xml>
<x:ExcelWorkbook>
  <x:ExcelWorksheets>
    <x:ExcelWorksheet>
      <x:Name>${escHtml(safeSheet)}</x:Name>
      <x:WorksheetOptions>
        <x:DisplayGridlines/>
      </x:WorksheetOptions>
    </x:ExcelWorksheet>
  </x:ExcelWorksheets>
</x:ExcelWorkbook>
</xml><![endif]-->
<style>
  body { font-family: Calibri, Arial, "Khmer OS Siemreap", sans-serif; font-size: 10pt; color: #0f172a; }
  table { border-collapse: collapse; }
  th, td { border: 1px solid #cbd5e1; padding: 5px 7px; vertical-align: middle; }
  .txt { mso-number-format: "\\@"; }
  .num { mso-number-format: "#,##0"; }
  .title-banner { font-size: 14pt; font-weight: bold; color: #ffffff; background: #1e3a4c; padding: 8px 10px; }
  .sub-banner { font-size: 10pt; color: #475569; background: #f8fafc; padding: 5px 10px; }
</style>
</head>
<body>
${title ? `<div class="title-banner">${escHtml(title)}</div>` : ""}
${subtitle ? `<div class="sub-banner">${escHtml(subtitle)}</div>` : ""}
${tableHtml}
</body>
</html>`;

  const blob = new Blob(["\ufeff" + html], { type: "application/vnd.ms-excel;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename.endsWith(".xls") ? filename : `${filename}.xls`;
  a.click();
  URL.revokeObjectURL(a.href);
}
