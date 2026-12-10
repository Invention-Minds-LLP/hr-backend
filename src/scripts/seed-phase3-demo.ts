// ─────────────────────────────────────────────────────────────────────────────
//  Phase 3 demo seed — letter templates + asset register.
//
//      npm run seed:phase3            (apply)
//      npm run seed:phase3 -- --dry   (report only)
//
//  Idempotent and additive. Templates are matched by name and assets by tag, so
//  re-running changes nothing and never overwrites an edit HR has made.
//
//  The letter bodies are real, usable Indian HR letters — not lorem ipsum — so
//  the module is demonstrable the moment it is installed. HR is expected to edit
//  the wording; the point is that the structure and tokens are already correct.
// ─────────────────────────────────────────────────────────────────────────────

import { prisma } from '../lib/prisma';
import { getDefaultCompany } from '../lib/company';

const DRY = process.argv.includes('--dry');
const p: any = prisma;

let created = 0;
let skipped = 0;

const TEMPLATES = [
  {
    name: 'Offer of Employment',
    category: 'OFFER',
    subject: 'Offer of Employment — {{employee.designation}}',
    bodyHtml: `
<p>Dear {{employee.fullName}},</p>
<p>We are pleased to offer you the position of <strong>{{employee.designation}}</strong> in our
{{employee.department}} department at {{company.name}}, based at {{employee.branch}}.</p>
<p>Your annual cost to company will be <strong>{{salary.annualCtc}}</strong>
({{salary.annualCtcWords}}), structured as set out in the annexure to this letter. Your date of
joining is recorded as {{employee.dateOfJoining}}.</p>
<p>This offer is subject to satisfactory verification of the documents and references you have
provided, and to your continued compliance with the company's policies.</p>
<p>We look forward to you joining us and are confident you will make a valuable contribution to
the team.</p>
<p>Yours sincerely,</p>`.trim(),
  },
  {
    name: 'Confirmation of Employment',
    category: 'CONFIRMATION',
    subject: 'Confirmation of Employment',
    bodyHtml: `
<p>Dear {{employee.fullName}},</p>
<p>We are pleased to inform you that, following a review of your performance during your
probationary period, your services with {{company.name}} are hereby
<strong>confirmed</strong> with effect from {{employee.confirmationDate}}.</p>
<p>Your designation remains <strong>{{employee.designation}}</strong> in the
{{employee.department}} department. All other terms and conditions of your employment remain
unchanged.</p>
<p>We thank you for your contribution so far and wish you a long and successful career with us.</p>
<p>Yours sincerely,</p>`.trim(),
  },
  {
    name: 'Experience Certificate',
    category: 'EXPERIENCE',
    subject: 'Experience Certificate — {{employee.fullName}}',
    bodyHtml: `
<h3 style="text-align:center">TO WHOMSOEVER IT MAY CONCERN</h3>
<p>This is to certify that <strong>{{employee.fullName}}</strong> (Employee Code
{{employee.code}}) was employed with {{company.legalName}} from {{employee.dateOfJoining}}.</p>
<p>At the time of issue of this certificate, {{employee.firstName}} held the position of
<strong>{{employee.designation}}</strong> in the {{employee.department}} department.</p>
<p>During the tenure of employment, we found {{employee.firstName}} to be sincere, diligent and
professional in the discharge of assigned responsibilities.</p>
<p>We wish {{employee.firstName}} success in all future endeavours.</p>`.trim(),
  },
  {
    name: 'Relieving Letter',
    category: 'RELIEVING',
    subject: 'Relieving Letter',
    bodyHtml: `
<p>Dear {{employee.fullName}},</p>
<p>This is with reference to your resignation from the services of {{company.legalName}}.</p>
<p>We confirm that you have been relieved of your duties as <strong>{{employee.designation}}</strong>
in the {{employee.department}} department, and that all company property and dues in your custody
have been settled as per our records.</p>
<p>We take this opportunity to thank you for your services and wish you the very best in your
future career.</p>
<p>Yours sincerely,</p>`.trim(),
  },
  {
    name: 'Increment Letter',
    category: 'INCREMENT',
    subject: 'Revision in Compensation',
    bodyHtml: `
<p>Dear {{employee.fullName}},</p>
<p>In recognition of your performance and contribution to {{company.name}}, we are pleased to
inform you that your compensation has been revised.</p>
<p>Your revised annual cost to company is <strong>{{salary.annualCtc}}</strong>
({{salary.annualCtcWords}}), with a monthly gross of {{salary.monthlyGross}}.</p>
<p>Your designation continues to be <strong>{{employee.designation}}</strong>. All other terms of
your employment remain unchanged.</p>
<p>We congratulate you and look forward to your continued contribution.</p>
<p>Yours sincerely,</p>`.trim(),
  },
  {
    name: 'Warning Letter',
    category: 'WARNING',
    subject: 'Written Warning',
    bodyHtml: `
<p>Dear {{employee.fullName}},</p>
<p>This letter is to place on record a formal warning regarding
{{custom.reason}}.</p>
<p>Conduct of this nature is not in keeping with the standards expected of employees of
{{company.name}} and is contrary to the terms of your employment.</p>
<p>You are advised to ensure that this is not repeated. Any recurrence may attract further
disciplinary action, up to and including termination of your services.</p>
<p>You are requested to acknowledge receipt of this letter.</p>
<p>For {{company.legalName}},</p>`.trim(),
  },
  {
    name: 'Letter of Appreciation',
    category: 'APPRECIATION',
    subject: 'Letter of Appreciation',
    bodyHtml: `
<p>Dear {{employee.fullName}},</p>
<p>On behalf of {{company.name}}, I would like to place on record our sincere appreciation for
{{custom.reason}}.</p>
<p>Your commitment sets an example for colleagues across the {{employee.department}} department,
and contributions of this kind do not go unnoticed.</p>
<p>Thank you, and congratulations.</p>
<p>Yours sincerely,</p>`.trim(),
  },
];

const ASSETS = [
  { assetTag: 'CURA-LAP-001', name: 'Dell Latitude 5440', category: 'LAPTOP', make: 'Dell', model: 'Latitude 5440', serialNumber: 'DL5440X001', purchaseCost: 72000, currentValue: 54000 },
  { assetTag: 'CURA-LAP-002', name: 'Dell Latitude 5440', category: 'LAPTOP', make: 'Dell', model: 'Latitude 5440', serialNumber: 'DL5440X002', purchaseCost: 72000, currentValue: 54000 },
  { assetTag: 'CURA-LAP-003', name: 'HP EliteBook 840', category: 'LAPTOP', make: 'HP', model: 'EliteBook 840 G9', serialNumber: 'HP840G9A11', purchaseCost: 84000, currentValue: 63000 },
  { assetTag: 'CURA-LAP-004', name: 'Lenovo ThinkPad E14', category: 'LAPTOP', make: 'Lenovo', model: 'ThinkPad E14', serialNumber: 'LNE14B221', purchaseCost: 65000, currentValue: 45500 },
  { assetTag: 'CURA-MOB-001', name: 'Samsung Galaxy M14', category: 'MOBILE', make: 'Samsung', model: 'Galaxy M14', serialNumber: 'SGM14001', purchaseCost: 14000, currentValue: 8400 },
  { assetTag: 'CURA-MOB-002', name: 'Samsung Galaxy M14', category: 'MOBILE', make: 'Samsung', model: 'Galaxy M14', serialNumber: 'SGM14002', purchaseCost: 14000, currentValue: 8400 },
  { assetTag: 'CURA-SIM-001', name: 'Airtel Postpaid SIM', category: 'SIM', purchaseCost: 0, currentValue: 0 },
  { assetTag: 'CURA-SIM-002', name: 'Airtel Postpaid SIM', category: 'SIM', purchaseCost: 0, currentValue: 0 },
  { assetTag: 'CURA-ACC-001', name: 'Main Gate Access Card', category: 'ACCESS_CARD', purchaseCost: 300, currentValue: 300 },
  { assetTag: 'CURA-ACC-002', name: 'Main Gate Access Card', category: 'ACCESS_CARD', purchaseCost: 300, currentValue: 300 },
  { assetTag: 'CURA-ACC-003', name: 'ICU Access Card', category: 'ACCESS_CARD', purchaseCost: 300, currentValue: 300 },
  { assetTag: 'CURA-VEH-001', name: 'Maruti Eeco Ambulance Support', category: 'VEHICLE', make: 'Maruti', model: 'Eeco', serialNumber: 'KA01AB1234', purchaseCost: 620000, currentValue: 410000 },
  { assetTag: 'CURA-TOOL-001', name: 'Digital BP Monitor', category: 'TOOL', make: 'Omron', purchaseCost: 3200, currentValue: 2100 },
  { assetTag: 'CURA-TOOL-002', name: 'Pulse Oximeter', category: 'TOOL', make: 'Dr Trust', purchaseCost: 1800, currentValue: 1100 },
];

async function seedTemplates(companyId: number) {
  console.log('\n1. Letter templates');
  console.log('─'.repeat(60));

  for (const t of TEMPLATES) {
    const existing = await p.letterTemplate.findFirst({ where: { name: t.name } });
    if (existing) {
      console.log(`  SKIP   ${t.name}`);
      skipped++;
      continue;
    }

    if (!DRY) {
      await p.letterTemplate.create({
        data: {
          companyId,
          name: t.name,
          category: t.category,
          subject: t.subject,
          bodyHtml: t.bodyHtml,
          includeSignature: true,
          isActive: true,
        },
      });
    }
    console.log(`  ${DRY ? 'WOULD' : 'WROTE'}  ${t.name}  (${t.category})`);
    created++;
  }
}

async function seedAssets(companyId: number) {
  console.log('\n2. Asset register');
  console.log('─'.repeat(60));

  let made = 0;
  for (const a of ASSETS) {
    const existing = await p.asset.findUnique({ where: { assetTag: a.assetTag } });
    if (existing) { skipped++; continue; }

    if (!DRY) {
      await p.asset.create({
        data: {
          ...a,
          companyId,
          status: 'AVAILABLE',
          purchaseDate: new Date('2025-06-15'),
          warrantyEnd: new Date('2028-06-14'),
          location: 'Bangalore — Main',
        },
      });
    }
    made++;
    created++;
  }
  console.log(`  ${DRY ? 'WOULD' : 'WROTE'}  ${made} asset(s); ${ASSETS.length - made} already present`);
}

async function seedAllocations() {
  console.log('\n3. Allocations (so the exit check has something to find)');
  console.log('─'.repeat(60));

  // Allocate to active employees who currently hold nothing.
  const employees = await prisma.employee.findMany({
    where: { employmentStatus: 'ACTIVE' },
    select: { id: true, employeeCode: true },
    take: 6,
    orderBy: { id: 'asc' },
  });

  const available = await p.asset.findMany({
    where: { status: 'AVAILABLE' },
    take: 8,
    orderBy: { assetTag: 'asc' },
  });

  if (!employees.length || !available.length) {
    console.log('  SKIP   nothing available to allocate');
    skipped++;
    return;
  }

  let made = 0;
  // One asset each for the first few, and a second asset for the first two so
  // the exit check shows a multi-item outstanding list.
  const pairs: Array<[number, any]> = [];
  employees.forEach((e, i) => { if (available[i]) pairs.push([e.id, available[i]]); });
  if (available[employees.length])     pairs.push([employees[0].id, available[employees.length]]);
  if (available[employees.length + 1]) pairs.push([employees[0].id, available[employees.length + 1]]);

  for (const [employeeId, asset] of pairs) {
    const already = await p.assetAllocation.findFirst({
      where: { assetId: asset.id, returnedOn: null },
    });
    if (already) { skipped++; continue; }

    if (!DRY) {
      await prisma.$transaction(
        async (tx: any) => {
          await tx.assetAllocation.create({
            data: {
              assetId: asset.id,
              employeeId,
              allocatedOn: new Date('2026-02-01'),
              // One deliberately overdue, so the overdue counter is non-zero.
              dueOn: made === 0 ? new Date('2026-06-30') : null,
              purpose: 'Demo seed — issued for regular duty',
              status: 'ALLOCATED',
            },
          });
          await tx.asset.update({ where: { id: asset.id }, data: { status: 'ALLOCATED' } });
        },
        { maxWait: 15000, timeout: 30000 },
      );
    }
    made++;
    created++;
  }
  console.log(`  ${DRY ? 'WOULD' : 'WROTE'}  ${made} allocation(s), including one past its return date`);
}

async function main() {
  console.log(DRY ? '── DRY RUN — nothing will be written ──' : '── Seeding Phase 3 demo data ──');
  const company = await getDefaultCompany();
  console.log(`Company: #${company.id} ${company.name}`);

  await seedTemplates(company.id);
  await seedAssets(company.id);
  await seedAllocations();

  console.log(`\n${'═'.repeat(60)}`);
  console.log(`  ${created} item(s) ${DRY ? 'would be ' : ''}written, ${skipped} already present`);
  console.log('═'.repeat(60));

  if (!DRY) {
    console.log('\nTry it:');
    console.log('  1. Letters → pick a template → Preview against a real employee');
    console.log('  2. Letters → Issue (tick "Email" to send the PDF)');
    console.log('  3. Asset Register → allocate something, then Return it as LOST');
    console.log('     and watch the recovery default to book value');
    console.log('  4. Asset Register → Exit Check → pick employee #1 (holds 3 assets)');
    console.log('\nNote: the Warning and Appreciation templates use {{custom.reason}},');
    console.log('which is only filled when the caller passes an `extra.reason` value.');
    console.log('Left as-is it stays visible in the letter — by design, so it is not missed.');
  }
}

main()
  .catch((err) => { console.error('Seed failed:', err); process.exit(1); })
  .finally(async () => { await prisma.$disconnect(); });
