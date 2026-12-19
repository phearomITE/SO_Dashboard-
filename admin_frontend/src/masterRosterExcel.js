export async function readMasterRosterWorkbook(file) {
  if (!file.name.toLowerCase().endsWith(".xlsx")) throw new Error("Choose an .xlsx Master Sale workbook.");
  if (!file.size || file.size > 20 * 1024 * 1024) throw new Error("Master Sale workbooks must be between 1 byte and 20 MB.");

  const { read, utils } = await import("xlsx");
  const workbook = read(await file.arrayBuffer());
  const sheets = [...workbook.SheetNames].sort((a, b) =>
    Number(b.toLowerCase() === "list_so") - Number(a.toLowerCase() === "list_so")
  );
  for (const name of sheets) {
    const rows = utils.sheet_to_json(workbook.Sheets[name], { header: 1, raw: false, defval: "" });
    const headers = (rows.shift() || []).map(value => String(value).trim().toLowerCase().replace(/\s+/g, " "));
    const columns = {
      employee: headers.findIndex(label => ["employee id", "employee code", "emp id"].includes(label)),
      name: headers.findIndex(label => ["real name", "sale name", "sales name"].includes(label)),
      region: headers.indexOf("region"),
      dealer: headers.indexOf("dealer"),
      uid: headers.findIndex(label => ["telegram id", "id telegram"].includes(label)),
      username: headers.findIndex(label => ["user name", "username"].includes(label)),
      position: headers.indexOf("position"),
    };
    if ([columns.employee, columns.name, columns.region, columns.dealer, columns.position].includes(-1)) continue;
    const statusCol = headers.indexOf("status");
    const items = rows.flatMap(row => {
      const item = Object.fromEntries(Object.entries(columns).map(([key, index]) => [key, String(row[index] ?? "").trim()]));
      if (!item.employee && !item.name) return [];
      return [{ ...item, active: !/^(disabled|inactive)$/i.test(String(row[statusCol] ?? "").trim()) }];
    });
    if (items.length) return items;
  }
  throw new Error("No roster rows found. Include Employee ID, Real Name, Region, Dealer, and Position columns.");
}
