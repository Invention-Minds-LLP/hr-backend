/**
 * Payroll access audit — what counts as "payroll", and how a logged request
 * reads to a human.
 *
 * Nothing is stored here. Both kinds of entry ride on ApiAccessLog, which the
 * accessLogger middleware already writes for every /api request:
 *   • API calls     — any request under PAYROLL_AUDIT_PREFIXES
 *   • screen visits — POST /api/payroll-audit/visit/<screen>, sent by the
 *                     frontend router when a payroll screen opens. The screen
 *                     key sits in the PATH because the logger drops the query.
 */

/** Route prefixes (as mounted in src/index.ts) that make up the payroll module. */
export const PAYROLL_AUDIT_MODULES: { prefix: string; module: string }[] = [
  { prefix: '/api/payroll-audit', module: 'Payroll Audit' },
  { prefix: '/api/payroll', module: 'Payroll' },
  { prefix: '/api/loans', module: 'Loans' },
  { prefix: '/api/incentives', module: 'Incentives' },
  { prefix: '/api/tax', module: 'Tax' },
  { prefix: '/api/companies', module: 'Companies & Statutory' },
];

export const PAYROLL_AUDIT_PREFIXES = PAYROLL_AUDIT_MODULES.map((m) => m.prefix);

export const VISIT_PATH_PREFIX = '/api/payroll-audit/visit/';

/** Screens the frontend reports. Key = what goes in the visit URL. */
export const PAYROLL_SCREENS: Record<string, { label: string; module: string }> = {
  'admin-payroll': { label: 'Payroll', module: 'Payroll' },
  'tax-admin': { label: 'Tax Declarations (admin)', module: 'Tax' },
  'my-tax': { label: 'My Tax', module: 'Tax' },
  companies: { label: 'Companies & Statutory', module: 'Companies & Statutory' },
  loans: { label: 'Loans', module: 'Loans' },
  incentives: { label: 'Incentives', module: 'Incentives' },
  'incentive-requests': { label: 'Incentive Requests', module: 'Incentives' },
  'payroll-audit': { label: 'Payroll Access Log', module: 'Payroll Audit' },
};

/** True if this request path belongs to the payroll module (prefix match on a segment boundary). */
export function isPayrollAuditPath(path: string): boolean {
  return PAYROLL_AUDIT_PREFIXES.some((p) => path === p || path.startsWith(p + '/'));
}

/** Prisma `where` fragment matching the given prefixes on a segment boundary. */
export function pathMatchesPrefixes(prefixes: string[]) {
  return prefixes.flatMap((p) => [{ path: p }, { path: { startsWith: p + '/' } }]);
}

/** Numeric path segments → ":id", so rules match whatever record was touched. */
export function normalizePath(path: string): string {
  return path.replace(/\/\d+(?=\/|$)/g, '/:id');
}

/* Action rules: [method, pattern on the normalised path, label]. First match
 * wins, so put specific paths before general ones. */
type Rule = [string, RegExp, string];
const RULES: Rule[] = [
  // Payroll › salary templates
  ['GET', /^\/api\/payroll\/templates\/meta$/, 'Opened salary template setup'],
  ['GET', /^\/api\/payroll\/templates\/eligible$/, 'Listed employees eligible for a template'],
  ['POST', /^\/api\/payroll\/templates\/validate$/, 'Validated a salary template'],
  ['POST', /^\/api\/payroll\/templates\/preview$/, 'Previewed a salary template'],
  ['POST', /^\/api\/payroll\/templates\/assign$/, 'Assigned a salary template'],
  ['GET', /^\/api\/payroll\/templates\/assignments\/:id$/, "Viewed an employee's template history"],
  ['GET', /^\/api\/payroll\/templates$/, 'Listed salary templates'],
  ['POST', /^\/api\/payroll\/templates$/, 'Created a salary template'],
  ['GET', /^\/api\/payroll\/templates\/:id$/, 'Viewed a salary template'],
  ['PATCH', /^\/api\/payroll\/templates\/:id$/, 'Edited a salary template'],
  ['DELETE', /^\/api\/payroll\/templates\/:id$/, 'Deleted a salary template'],
  // Payroll › salary structures
  ['GET', /^\/api\/payroll\/salary-structures$/, 'Listed salary structures'],
  ['GET', /^\/api\/payroll\/salary-structures\/:id$/, "Viewed an employee's salary structure"],
  ['POST', /^\/api\/payroll\/salary-structures$/, 'Saved a salary structure'],
  // Payroll › runs
  ['GET', /^\/api\/payroll\/runs\/:id\/calendar\/:id$/, "Viewed an employee's payslip calendar"],
  ['GET', /^\/api\/payroll\/runs\/:id\/exceptions$/, 'Viewed payroll run exceptions'],
  ['GET', /^\/api\/payroll\/runs\/:id\/adjustments$/, 'Viewed payroll run adjustments'],
  ['GET', /^\/api\/payroll\/calendar\/:id$/, "Viewed an employee's attendance calendar"],
  ['GET', /^\/api\/payroll\/runs$/, 'Listed payroll runs'],
  ['POST', /^\/api\/payroll\/runs$/, 'Created a payroll run'],
  ['GET', /^\/api\/payroll\/runs\/:id$/, 'Opened a payroll run'],
  ['PATCH', /^\/api\/payroll\/runs\/:id\/publish$/, 'Published a payroll run'],
  ['DELETE', /^\/api\/payroll\/runs\/:id$/, 'Deleted a payroll run'],
  ['GET', /^\/api\/payroll\/sheet-templates$/, 'Listed payroll sheet templates'],
  ['GET', /^\/api\/payroll\/runs\/:id\/working-sheet\.xlsx$/, 'Downloaded the payroll working sheet'],
  ['PATCH', /^\/api\/payroll\/runs\/:id\/lock$/, 'Locked a payroll run'],
  ['PATCH', /^\/api\/payroll\/runs\/:id\/unlock$/, 'Unlocked a payroll run'],
  ['POST', /^\/api\/payroll\/runs\/:id\/import\/preview$/, 'Previewed a payroll sheet import'],
  ['POST', /^\/api\/payroll\/runs\/:id\/import$/, 'Imported a payroll sheet'],
  ['POST', /^\/api\/payroll\/runs\/:id\/email-payslips$/, 'Emailed payslips for a run'],
  ['GET', /^\/api\/payroll\/runs\/:id\/dispatch-preview$/, 'Previewed payroll sheet dispatch'],
  ['POST', /^\/api\/payroll\/runs\/:id\/dispatch$/, 'Dispatched the payroll sheet'],
  ['GET', /^\/api\/payroll\/runs\/:id\/dispatches$/, 'Viewed payroll dispatch history'],
  // Payroll › arrears
  ['GET', /^\/api\/payroll\/arrears$/, 'Listed arrears'],
  ['GET', /^\/api\/payroll\/arrears\/preview$/, 'Previewed arrears'],
  ['POST', /^\/api\/payroll\/arrears\/generate$/, 'Generated arrears'],
  ['POST', /^\/api\/payroll\/arrears\/apply$/, 'Applied arrears to a run'],
  ['PATCH', /^\/api\/payroll\/arrears\/:id\/cancel$/, 'Cancelled an arrear'],
  // Payroll › summary, statutory, payslips
  ['GET', /^\/api\/payroll\/summary$/, 'Viewed the payroll summary'],
  ['GET', /^\/api\/payroll\/statutory\/summary$/, 'Viewed the statutory summary'],
  ['GET', /^\/api\/payroll\/statutory\/filings$/, 'Listed statutory filings'],
  ['PATCH', /^\/api\/payroll\/statutory\/filings\/:id\/filed$/, 'Marked a statutory filing as filed'],
  ['GET', /^\/api\/payroll\/statutory\/[^/]+$/, 'Downloaded a statutory file'],
  ['GET', /^\/api\/payroll\/payslips\/my$/, 'Viewed own payslips'],
  ['GET', /^\/api\/payroll\/payslips$/, 'Listed payslips'],
  ['GET', /^\/api\/payroll\/payslips\/:id$/, 'Viewed a payslip'],
  ['GET', /^\/api\/payroll\/payslips\/:id\/pdf$/, 'Downloaded a payslip PDF'],
  ['PATCH', /^\/api\/payroll\/payslips\/:id\/remarks$/, 'Edited payslip remarks'],
  // Tax
  ['GET', /^\/api\/tax\/sections$/, 'Viewed tax declaration sections'],
  ['GET', /^\/api\/tax\/profile$/, 'Viewed own tax profile'],
  ['PATCH', /^\/api\/tax\/profile$/, 'Changed own tax regime / profile'],
  ['GET', /^\/api\/tax\/declaration$/, 'Viewed own tax declaration'],
  ['POST', /^\/api\/tax\/declaration$/, 'Saved own tax declaration'],
  ['POST', /^\/api\/tax\/declaration\/submit$/, 'Submitted own tax declaration'],
  ['GET', /^\/api\/tax\/projection$/, 'Viewed own tax projection'],
  ['GET', /^\/api\/tax\/comparison$/, 'Compared tax regimes (own)'],
  ['GET', /^\/api\/tax\/declarations$/, 'Listed tax declarations'],
  ['PATCH', /^\/api\/tax\/declarations\/:id\/review$/, 'Reviewed a tax declaration'],
  ['GET', /^\/api\/tax\/profile\/:id$/, "Viewed an employee's tax profile"],
  ['PATCH', /^\/api\/tax\/profile\/:id$/, "Changed an employee's tax profile"],
  ['GET', /^\/api\/tax\/projection\/:id$/, "Viewed an employee's tax projection"],
  ['GET', /^\/api\/tax\/comparison\/:id$/, "Compared tax regimes for an employee"],
  ['GET', /^\/api\/tax\/form16$/, 'Listed Form 16'],
  ['POST', /^\/api\/tax\/form16\/email$/, 'Emailed Form 16'],
  ['GET', /^\/api\/tax\/form16\/download$/, 'Downloaded own Form 16'],
  ['GET', /^\/api\/tax\/form16\/download\/:id$/, "Downloaded an employee's Form 16"],
  // Companies & statutory
  ['GET', /^\/api\/companies$/, 'Listed companies'],
  ['GET', /^\/api\/companies\/default$/, 'Viewed the default company'],
  ['POST', /^\/api\/companies\/backfill$/, 'Ran the company backfill'],
  ['POST', /^\/api\/companies$/, 'Created a company'],
  ['GET', /^\/api\/companies\/:id$/, 'Viewed a company'],
  ['PATCH', /^\/api\/companies\/:id$/, 'Edited a company'],
  ['PATCH', /^\/api\/companies\/:id\/default$/, 'Set the default company'],
  ['POST', /^\/api\/companies\/:id\/employees$/, 'Assigned employees to a company'],
  ['GET', /^\/api\/companies\/:id\/statutory$/, 'Viewed statutory settings'],
  ['POST', /^\/api\/companies\/:id\/statutory$/, 'Saved a statutory setting'],
  ['DELETE', /^\/api\/companies\/:id\/statutory\/:id$/, 'Deleted a statutory setting'],
  // Loans
  ['GET', /^\/api\/loans$/, 'Listed loans'],
  ['POST', /^\/api\/loans$/, 'Created a loan'],
  ['PUT', /^\/api\/loans\/:id$/, 'Edited a loan'],
  ['POST', /^\/api\/loans\/:id\/repayment$/, 'Recorded a loan repayment'],
  ['DELETE', /^\/api\/loans\/:id$/, 'Deleted a loan'],
  // Incentives
  ['GET', /^\/api\/incentives$/, 'Listed incentives'],
  ['GET', /^\/api\/incentives\/team$/, "Viewed the team's incentives"],
  ['POST', /^\/api\/incentives$/, 'Created an incentive'],
  ['POST', /^\/api\/incentives\/request$/, 'Requested an incentive'],
  ['PUT', /^\/api\/incentives\/:id$/, 'Edited an incentive'],
  ['DELETE', /^\/api\/incentives\/:id$/, 'Deleted an incentive'],
  // The audit itself — who looked at the access log is part of the trail.
  ['GET', /^\/api\/payroll-audit\/logs$/, 'Viewed the payroll access log'],
  ['GET', /^\/api\/payroll-audit\/summary$/, 'Viewed the payroll access summary'],
];

export type PayrollAuditEntryKind = 'visit' | 'call';

export interface DescribedEntry {
  kind: PayrollAuditEntryKind;
  module: string;
  action: string;
  /** Screen key for visits, else null. */
  screen: string | null;
}

/** Turn one ApiAccessLog row's method + path into module / action text. */
export function describePayrollRequest(method: string, path: string): DescribedEntry {
  if (path.startsWith(VISIT_PATH_PREFIX)) {
    const screen = path.slice(VISIT_PATH_PREFIX.length);
    const def = PAYROLL_SCREENS[screen];
    return {
      kind: 'visit',
      module: def?.module ?? 'Payroll',
      action: `Opened screen: ${def?.label ?? screen}`,
      screen,
    };
  }

  const module = PAYROLL_AUDIT_MODULES.find((m) => path === m.prefix || path.startsWith(m.prefix + '/'))?.module ?? 'Payroll';
  const norm = normalizePath(path);
  const m = method.toUpperCase();
  const rule = RULES.find(([rm, re]) => rm === m && re.test(norm));
  return { kind: 'call', module, action: rule ? rule[2] : `${m} ${norm}`, screen: null };
}
