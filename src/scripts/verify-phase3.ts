// ─────────────────────────────────────────────────────────────────────────────
//  Phase 3 verification — token substitution, the HTML→PDF renderer, and the
//  asset exit report against real data.
//
//      npm run verify:phase3
//
//  The renderer replaces puppeteer, so it needs real coverage: the parser is the
//  part most likely to break silently on editor markup.
// ─────────────────────────────────────────────────────────────────────────────

import { prisma } from '../lib/prisma';
import {
  buildTokenMap, renderTokens, findUnknownTokens, escapeHtml, LETTER_TOKENS,
} from '../lib/letterTokens';
import { parseHtmlBlocks, renderHtmlToPdf, htmlToPlainText } from '../lib/htmlPdf';
import { amountInWords } from '../api/payroll/payslipPdf';

let pass = 0, fail = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}` +
    (ok ? '' : `\n          expected ${JSON.stringify(expected)}\n          actual   ${JSON.stringify(actual)}`));
};
const section = (t: string) => console.log(`\n${t}\n${'─'.repeat(t.length)}`);

async function main() {
  section('Token substitution');

  const tokens = buildTokenMap({
    employee: {
      firstName: 'Priya', lastName: 'Sharma', employeeCode: 'EMP001',
      designation: { name: 'Staff Nurse' }, Department: { name: 'Nursing' },
      dateOfJoining: new Date('2024-04-01'), panNumber: 'ABCDE1234F',
    },
    company: { name: 'Cura Hospitals', legalName: 'Cura Hospitals Pvt Ltd', city: 'Bangalore' },
    salary: { basic: 22500, hra: 9000, medicalAllowance: 1250, travelAllowance: 1600, specialAllowance: 10650, otherAllowances: 0, pfApplicable: true },
    amountInWords,
  });

  check('full name joins first + last', tokens['employee.fullName'], 'Priya Sharma');
  check('designation from relation', tokens['employee.designation'], 'Staff Nurse');
  check('monthly gross sums components', tokens['salary.monthlyGross'], '₹45,000');
  check('annual gross is 12x', tokens['salary.annualGross'], '₹5,40,000');
  check('legal name preferred when present', tokens['company.legalName'], 'Cura Hospitals Pvt Ltd');
  check('date formatted, not raw ISO', tokens['employee.dateOfJoining'], '01 Apr 2024');

  check('substitution replaces a known token',
    renderTokens('Dear {{employee.fullName}},', tokens), 'Dear Priya Sharma,');
  check('whitespace inside braces tolerated',
    renderTokens('Dear {{  employee.firstName  }},', tokens), 'Dear Priya,');
  check('UNKNOWN token left verbatim, not blanked',
    renderTokens('Hi {{employee.nickname}}', tokens), 'Hi {{employee.nickname}}');
  check('unknown tokens are reported',
    findUnknownTokens('{{employee.fullName}} {{bogus.field}}', tokens), ['bogus.field']);

  // A value containing markup must not break out into the document.
  const injected = buildTokenMap({
    employee: { firstName: '<script>alert(1)</script>', lastName: 'A & B' },
    amountInWords,
  });
  check('value is HTML-escaped (no tag injection)',
    renderTokens('{{employee.firstName}}', injected).includes('<script>'), false);
  check('ampersand in a value is escaped',
    renderTokens('{{employee.lastName}}', injected), 'A &amp; B');
  check('escapeHtml handles quotes', escapeHtml(`"x"`), '&quot;x&quot;');
  check('catalog is non-empty', LETTER_TOKENS.length > 20, true);

  section('HTML parser');

  check('paragraphs become separate blocks',
    parseHtmlBlocks('<p>One</p><p>Two</p>').length, 2);
  check('bold is carried on the run',
    parseHtmlBlocks('<p><strong>Hi</strong></p>')[0].runs[0].style.bold, true);
  check('italic is carried on the run',
    parseHtmlBlocks('<p><em>Hi</em></p>')[0].runs[0].style.italic, true);
  check('heading gets a larger size',
    parseHtmlBlocks('<h1>Title</h1>')[0].runs[0].style.size > 14, true);
  check('quill centre class is honoured',
    parseHtmlBlocks('<p class="ql-align-center">Mid</p>')[0].align, 'center');
  check('inline style text-align is honoured',
    parseHtmlBlocks('<p style="text-align:right">R</p>')[0].align, 'right');
  check('unordered list items get a bullet',
    parseHtmlBlocks('<ul><li>A</li><li>B</li></ul>').map(b => b.bullet), ['•', '•']);
  check('ordered list numbers sequentially',
    parseHtmlBlocks('<ol><li>A</li><li>B</li><li>C</li></ol>').map(b => b.bullet), ['1.', '2.', '3.']);
  check('list items are indented',
    parseHtmlBlocks('<ul><li>A</li></ul>')[0].indent > 0, true);
  check('hr becomes a rule block',
    parseHtmlBlocks('<p>a</p><hr><p>b</p>').filter(b => b.type === 'rule').length, 1);
  check('entities are decoded',
    parseHtmlBlocks('<p>A&nbsp;&amp;&nbsp;B</p>')[0].runs.map(r => r.text).join(''), 'A & B');
  check('empty paragraphs are dropped',
    parseHtmlBlocks('<p>a</p><p></p><p>b</p>').length, 2);
  check('nested bold inside italic keeps both',
    parseHtmlBlocks('<p><em><strong>x</strong></em></p>')[0].runs[0].style,
    { bold: true, italic: true, underline: false, strike: false, size: 10.5, align: 'left' });

  check('plain text strips tags',
    htmlToPlainText('<p>Hello <strong>world</strong></p>'), 'Hello world');

  section('PDF output');

  const body = `
<h2>OFFER OF EMPLOYMENT</h2>
<p>Dear <strong>Priya Sharma</strong>,</p>
<p>We are pleased to offer you the position of <em>Staff Nurse</em>.</p>
<ul><li>Annual CTC: ₹6,24,000</li><li>Reporting: Nursing</li></ul>
<hr>
<p class="ql-align-center">Welcome aboard.</p>`;

  const pdf = await renderHtmlToPdf(body, {
    signature: { name: 'Sindhuja Reddy', designation: 'Head - HR', company: 'Cura Hospitals Pvt Ltd', place: 'Bangalore' },
    pageFooterNote: 'This is a computer-generated letter.',
  });
  check('PDF magic bytes', pdf.subarray(0, 4).toString(), '%PDF');
  check('PDF has real content', pdf.length > 1200, true);
  console.log(`         (${pdf.length} bytes)`);

  const enc = await renderHtmlToPdf(body, { password: 'SECRET123' });
  check('encrypted PDF is still a PDF', enc.subarray(0, 4).toString(), '%PDF');
  check('encryption changes the output', enc.length !== pdf.length, true);

  // Malformed markup must not throw — HR will paste things from Word.
  const messy = '<p>Unclosed <strong>bold <em>and italic</p><div>next</div>';
  const messyPdf = await renderHtmlToPdf(messy);
  check('malformed HTML still renders', messyPdf.subarray(0, 4).toString(), '%PDF');
  check('empty body still renders', (await renderHtmlToPdf('')).subarray(0, 4).toString(), '%PDF');

  section('Live data');

  const p: any = prisma;
  const templateCount = await p.letterTemplate.count();
  const assetCount = await p.asset.count();
  const allocOpen = await p.assetAllocation.count({ where: { returnedOn: null } });
  console.log(`  templates: ${templateCount}   assets: ${assetCount}   open allocations: ${allocOpen}`);

  if (templateCount) {
    const tpl = await p.letterTemplate.findFirst({ orderBy: { id: 'asc' } });
    const emp = await prisma.employee.findFirst({
      where: { employmentStatus: 'ACTIVE' },
      include: { Department: true, designation: true, Branch: true },
    });
    if (emp) {
      const sal = await p.salaryStructure.findUnique({ where: { employeeId: emp.id } });
      const company = await p.company.findFirst({ where: { isDefault: true } });
      const map = buildTokenMap({ employee: emp, company, salary: sal, amountInWords });
      const rendered = renderTokens(tpl.bodyHtml, map);
      const unknown = findUnknownTokens(tpl.bodyHtml, map);
      check('seeded template renders with no leftover known tokens',
        rendered.includes('{{employee.'), false);
      console.log(`         "${tpl.name}" → ${htmlToPlainText(rendered).slice(0, 70)}...`);
      if (unknown.length) console.log(`         intentional custom tokens: ${unknown.join(', ')}`);
      const livePdf = await renderHtmlToPdf(rendered, {
        signature: { name: company?.signatoryName, designation: company?.signatoryDesignation },
      });
      check('live template produces a PDF', livePdf.subarray(0, 4).toString(), '%PDF');
      console.log(`         (${livePdf.length} bytes for ${emp.employeeCode})`);
    }
  }

  console.log(`\n${'═'.repeat(46)}\n  ${pass} passed, ${fail} failed\n${'═'.repeat(46)}`);
  if (fail) process.exitCode = 1;
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
