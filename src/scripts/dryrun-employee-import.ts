// Read-only dry run of the employee bulk import against the DB in .env.
// Runs the same checks as POST /employees/bulk-import but saves nothing.
//
//   npx ts-node --transpile-only src/scripts/dryrun-employee-import.ts <file.xlsx>
import 'dotenv/config';
import { readSheetRows } from '../lib/excel';
import { PrismaClient } from '@prisma/client';
import { EMPLOYEE_IMPORT_COLUMNS, normalizeCode, validateEmployeeImportRow } from '../lib/employeeImport';

const prisma = new PrismaClient();

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: dryrun-employee-import.ts <file.xlsx>');

  const dbName = (process.env.DATABASE_URL || '').split('/').pop()?.split('?')[0];
  console.log(`Database: ${dbName}\n`);

  const { header, rows } = await readSheetRows(file, { defval: '' });
  const optional = ['referenceCode', 'reportingManagerCode', 'employeeType', 'bloodGroup'];
  const missing = EMPLOYEE_IMPORT_COLUMNS.filter(c => !optional.includes(c) && !header.includes(c));
  const ignored = header.filter(h => h && !(EMPLOYEE_IMPORT_COLUMNS as readonly string[]).includes(h));
  console.log(`Missing required columns: ${missing.join(', ') || 'none'}`);
  console.log(`Ignored columns: ${ignored.join(', ') || 'none'}\n`);

  const codes = rows.map(r => normalizeCode(r.employeeCode)).filter(Boolean);

  const [departments, branches, roles, designations, existing] = await Promise.all([
    prisma.department.findMany({ select: { id: true, name: true } }),
    prisma.branch.findMany({ select: { id: true, name: true } }),
    prisma.role.findMany({ select: { id: true, name: true } }),
    prisma.designation.findMany({ select: { id: true, name: true } }),
    prisma.employee.findMany({ where: { employeeCode: { in: codes } }, select: { employeeCode: true } }),
  ]);
  const byName = (r: { id: number; name: string }[]) => new Map(r.map(x => [x.name.trim().toLowerCase(), x.id] as [string, number]));
  const lookups = {
    departments: byName(departments), branches: byName(branches), roles: byName(roles),
    designations: byName(designations), existingCodes: new Set(existing.map(e => e.employeeCode.toUpperCase())),
  };

  const valid: { rowNumber: number; code: string; managerCode: string | null }[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  rows.forEach((raw, i) => {
    const rowNumber = i + 2;
    const code = normalizeCode(raw.employeeCode);
    try {
      if (code && seen.has(code)) throw new Error(`employeeCode ${code} appears more than once in the file`);
      if (code) seen.add(code);
      const v = validateEmployeeImportRow(raw, lookups);
      valid.push({ rowNumber, code, managerCode: v.managerCode });
    } catch (e: any) {
      problems.push(`Row ${rowNumber} (${code || 'no code'}): ${e.message}`);
    }
  });

  const fileCodes = new Set(valid.map(v => v.code));
  const ext = [...new Set(valid.map(v => v.managerCode).filter((c): c is string => !!c && !fileCodes.has(c)))];
  const managers = ext.length
    ? await prisma.employee.findMany({ where: { employeeCode: { in: ext } }, select: { employeeCode: true, firstName: true, lastName: true, employmentStatus: true } })
    : [];
  const mgr = new Map(managers.map(m => [m.employeeCode.toUpperCase(), m]));
  let willSave = 0;
  for (const v of valid) {
    if (v.managerCode && !fileCodes.has(v.managerCode) && !mgr.has(v.managerCode)) {
      problems.push(`Row ${v.rowNumber} (${v.code}): reportingManagerCode ${v.managerCode} not found`);
    } else willSave++;
  }

  // Not import errors, but worth a look
  const notes: string[] = [];
  for (const m of managers) {
    if (m.employmentStatus !== 'ACTIVE') notes.push(`Manager ${m.employeeCode} (${m.firstName} ${m.lastName}) is ${m.employmentStatus}`);
  }
  const refCount = new Map<string, string[]>();
  const phoneCount = new Map<string, string[]>();
  const emailCount = new Map<string, string[]>();
  const add = (m: Map<string, string[]>, k: string, code: string) => { if (k) m.set(k, [...(m.get(k) || []), code]); };
  for (const r of rows) {
    const code = normalizeCode(r.employeeCode);
    add(refCount, String(r.referenceCode ?? '').trim(), code);
    add(phoneCount, String(r.phone ?? '').replace(/\D/g, ''), code);
    add(emailCount, String(r.email ?? '').trim().toLowerCase(), code);
  }
  for (const [label, m] of [['referenceCode', refCount], ['phone', phoneCount], ['email', emailCount]] as const) {
    for (const [k, list] of m) if (list.length > 1) notes.push(`Same ${label} ${k} on ${list.join(', ')}`);
  }
  for (const r of rows) {
    const digits = String(r.phone ?? '').replace(/\D/g, '');
    if (digits && digits.length !== 10) notes.push(`${normalizeCode(r.employeeCode)}: phone "${r.phone}" is ${digits.length} digits`);
    if (/\s/.test(String(r.phone ?? '').trim())) notes.push(`${normalizeCode(r.employeeCode)}: phone "${r.phone}" contains a space (saved as typed)`);
  }

  console.log(`${rows.length} rows → ${willSave} would save, ${problems.length} would fail\n`);
  console.log('FAILURES'); problems.forEach(p => console.log('  ' + p));
  console.log('\nNOTES (would still save)'); notes.forEach(n => console.log('  ' + n));
  console.log('\nRows per value:');
  for (const key of ['departmentName', 'designationName', 'roleName', 'branchName', 'employmentType', 'employeeType']) {
    const c = new Map<string, number>();
    rows.forEach(r => { const k = String(r[key] ?? '').trim(); c.set(k, (c.get(k) || 0) + 1); });
    console.log(`  ${key}: ${[...c].map(([k, n]) => `${k} (${n})`).join(', ')}`);
  }
}

main().catch(e => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
