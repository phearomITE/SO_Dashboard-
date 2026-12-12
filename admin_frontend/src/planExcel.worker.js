import { parsePlanWorkbookBuffer } from "./planExcelParser.js";

self.onmessage = async ({ data: { file, options } }) => {
  try {
    const plan = parsePlanWorkbookBuffer(await file.arrayBuffer(), file.name, options);
    self.postMessage({ plan });
  } catch (error) {
    self.postMessage({ error: error?.message || "This Excel workbook could not be opened." });
  }
};
