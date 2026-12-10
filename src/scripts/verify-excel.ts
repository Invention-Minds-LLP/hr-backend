// Checks lib/excel.ts (the exceljs replacement for the "xlsx" package):
// readSheetRows must give what the importers got from SheetJS sheet_to_json.
//
//   npx ts-node src/scripts/verify-excel.ts
import fs from 'fs';
import os from 'os';
import path from 'path';
import ExcelJS from 'exceljs';
import { buildXlsx, readSheetRows } from '../lib/excel';

let passed = 0;
let failed = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++; else failed++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}` +
    (ok ? '' : `\n        expected ${JSON.stringify(expected)}\n        actual   ${JSON.stringify(actual)}`));
}

/** A workbook with the awkward cases real HR uploads contain. */
export async function writeSample(file: string) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Employees');
  ws.addRow([]);                                             // leading blank row
  ws.addRow(['employeeCode', 'dob', 'phone', 'total', 'name', 'note']);
  const r1 = ws.addRow(['E001', new Date(Date.UTC(1990, 4, 17)), '9876543210', { formula: '1+2', result: 3 }, 'Asha', null]);
  r1.getCell(2).numFmt = 'yyyy-mm-dd';
  ws.addRow([]);                                             // blank row in the middle
  ws.addRow(['E002', null, 9876500000, 7, { richText: [{ text: 'Ra' }, { text: 'vi' }] }, 'x']);
  await wb.xlsx.writeFile(file);
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-excel-'));
  const file = path.join(dir, 'sample.xlsx');
  await writeSample(file);

  console.log('\nreadSheetRows');
  const { header, rows } = await readSheetRows(file);
  check('header is first used row', header, ['employeeCode', 'dob', 'phone', 'total', 'name', 'note']);
  check('blank rows skipped', rows.length, 2);
  check('date cell -> Excel serial (as SheetJS gave it)', rows[0].dob, 33010); // 1990-05-17
  check('text stays text', rows[0].phone, '9876543210');
  check('number stays number', rows[1].phone, 9876500000);
  check('formula -> cached result', rows[0].total, 3);
  check('rich text joined', rows[1].name, 'Ravi');
  check('empty cell omitted', 'note' in rows[0], false);
  check('empty date omitted', 'dob' in rows[1], false);

  const withDef = await readSheetRows(file, { defval: '' });
  check('defval fills empty cells', withDef.rows[0].note, '');

  console.log('\nbuildXlsx round trip');
  const buf = await buildXlsx([
    { name: 'Data', rows: [['a', 'b'], [1, 'x'], [null, true]], widths: [10, 20] },
    { name: 'Second', rows: [['only']] },
  ]);
  const out = path.join(dir, 'out.xlsx');
  fs.writeFileSync(out, buf);
  const back = await readSheetRows(out);
  check('rows read back', back.rows, [{ a: 1, b: 'x' }, { b: true }]);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(out);
  check('sheet names', wb.worksheets.map((w) => w.name), ['Data', 'Second']);

  console.log('\nRejected inputs');
  const xls = path.join(dir, 'old.xls');
  fs.writeFileSync(xls, 'not really');
  check('.xls refused', await readSheetRows(xls).then(() => 'read', () => 'refused'), 'refused');
  const junk = path.join(dir, 'junk.xlsx');
  fs.writeFileSync(junk, 'not a zip');
  check('corrupt .xlsx refused', await readSheetRows(junk).then(() => 'read', () => 'refused'), 'refused');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
