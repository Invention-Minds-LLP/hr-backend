// ─────────────────────────────────────────────────────────────────────────────
//  Excel helpers on exceljs — replacement for the "xlsx" (SheetJS 0.18) package,
//  which has unfixed prototype-pollution and ReDoS advisories and was used here
//  to parse files uploaded by users.
//
//  readSheetRows() reproduces what the importers relied on from
//  XLSX.utils.sheet_to_json(sheet) with default options:
//    - first sheet only; the first non-empty row is the header row
//    - one object per data row, keyed by header text; blank rows skipped
//    - empty cells omitted (or set to `defval` when given)
//    - raw values: numbers stay numbers, and DATE CELLS COME BACK AS EXCEL
//      SERIAL NUMBERS (e.g. 45658), exactly as SheetJS returned them, so the
//      importers' existing date parsing keeps working unchanged
//    - formula cells give their cached result
// ─────────────────────────────────────────────────────────────────────────────

import path from "path";
import ExcelJS from "exceljs";

export type SheetRow = Record<string, unknown>;

const MS_PER_DAY = 86_400_000;
const EXCEL_EPOCH_OFFSET = 25_569; // days from 1899-12-30 to 1970-01-01

/** Excel serial number for a date exceljs parsed (exceljs reads dates as UTC). */
function toExcelSerial(d: Date): number {
  return d.getTime() / MS_PER_DAY + EXCEL_EPOCH_OFFSET;
}

/** A cell's plain value, as SheetJS raw mode would give it. Undefined = empty. */
export function plainCellValue(value: ExcelJS.CellValue): unknown {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) return toExcelSerial(value);
  if (typeof value !== "object") return value === "" ? undefined : value;

  const v: any = value;
  if ("result" in v || "formula" in v || "sharedFormula" in v) {
    return v.result === undefined ? undefined : plainCellValue(v.result);
  }
  if (Array.isArray(v.richText)) return v.richText.map((r: any) => r.text ?? "").join("");
  if ("hyperlink" in v) return v.text !== undefined ? plainCellValue(v.text) : v.hyperlink;
  if ("error" in v) return v.error;
  return String(value);
}

async function loadWorkbook(filePath: string): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".csv") {
    await wb.csv.readFile(filePath);
  } else if (ext === ".xls") {
    throw new Error("Old .xls files are not supported. Save the file as .xlsx and upload again.");
  } else {
    await wb.xlsx.readFile(filePath);
  }
  return wb;
}

/** Reads the first sheet as a grid of plain values (rows × columns, 0-based). */
export async function readSheetGrid(filePath: string): Promise<unknown[][]> {
  const wb = await loadWorkbook(filePath);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const grid: unknown[][] = [];
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const cells: unknown[] = [];
    row.eachCell({ includeEmpty: false }, (cell, col) => {
      cells[col - 1] = plainCellValue(cell.value);
    });
    grid[rowNumber - 1] = cells;
  });
  // Drop leading empty rows so the header is the first used row.
  const first = grid.findIndex((r) => r && r.some((c) => c !== undefined));
  return first < 0 ? [] : grid.slice(first).map((r) => r ?? []);
}

/**
 * First sheet as objects keyed by the header row (see the file comment).
 * `header` is the trimmed header text, in column order.
 */
export async function readSheetRows(
  filePath: string,
  opts: { defval?: unknown } = {}
): Promise<{ header: string[]; rows: SheetRow[] }> {
  const grid = await readSheetGrid(filePath);
  if (!grid.length) return { header: [], rows: [] };

  const headerCells = grid[0];
  const width = headerCells.length;
  const keys: (string | null)[] = [];
  for (let c = 0; c < width; c++) {
    const h = headerCells[c];
    keys[c] = h === undefined ? null : String(h);
  }

  const rows: SheetRow[] = [];
  for (let r = 1; r < grid.length; r++) {
    const cells = grid[r];
    if (!cells || !cells.some((v) => v !== undefined)) continue; // blank row
    const obj: SheetRow = {};
    for (let c = 0; c < width; c++) {
      const key = keys[c];
      if (key === null) continue;
      const v = cells[c];
      if (v !== undefined) obj[key] = v;
      else if ("defval" in opts) obj[key] = opts.defval;
    }
    rows.push(obj);
  }
  return { header: keys.map((k) => (k ?? "").trim()), rows };
}

export type SheetSpec = {
  name: string;
  rows: unknown[][];
  /** Column widths in characters, like SheetJS "!cols" wch. */
  widths?: number[];
};

/** Builds an .xlsx file from arrays of rows (the first row is usually the header). */
export async function buildXlsx(sheets: SheetSpec[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  for (const s of sheets) {
    const ws = wb.addWorksheet(s.name.slice(0, 31) || "Sheet1");
    for (const row of s.rows) {
      ws.addRow(row.map((v) => (v === undefined ? null : v)) as any[]);
    }
    s.widths?.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  }
  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out as ArrayBuffer);
}
