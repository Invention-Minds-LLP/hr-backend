import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma';
import { authenticateToken, requirePermission, AuthenticatedRequest } from '../../middleware/authMiddleware';
import {
  PAYROLL_AUDIT_MODULES,
  PAYROLL_AUDIT_PREFIXES,
  PAYROLL_SCREENS,
  VISIT_PATH_PREFIX,
  describePayrollRequest,
  pathMatchesPrefixes,
} from '../../lib/payrollAudit';

/**
 * Payroll access audit: who opened which payroll screen and called which
 * payroll API, when, by EMP ID. Reads ApiAccessLog (see lib/payrollAudit.ts).
 *
 *   POST /visit/:screen  any signed-in user — the request itself is the record
 *   GET  /logs           timeline of visits + calls     (admin.payrollAudit.view)
 *   GET  /summary        one line per employee          (admin.payrollAudit.view)
 */
const router = Router();
const canAudit = requirePermission('admin.payrollAudit.view');

// The access logger stores this request (user, time, IP, browser) on finish,
// so there is nothing to write here. Unknown screens 400, so the log only ever
// holds keys the report can name.
router.post('/visit/:screen', authenticateToken, (req: AuthenticatedRequest, res: Response) => {
  if (!PAYROLL_SCREENS[String(req.params.screen)]) {
    return res.status(400).json({ error: 'Unknown screen' });
  }
  return res.status(204).end();
});

const MAX_RANGE_DAYS = 366;

function parseDay(raw: unknown, endOfDay: boolean): Date | null {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const d = new Date(`${raw}T${endOfDay ? '23:59:59.999' : '00:00:00'}`);
  return isNaN(d.getTime()) ? null : d;
}

type Filters = { where: any; error?: string };

/** Shared filter parsing for /logs and /summary. */
async function buildWhere(q: any): Promise<Filters> {
  const to = parseDay(q.to, true) ?? new Date();
  const from = parseDay(q.from, false) ?? new Date(to.getTime() - 7 * 24 * 60 * 60 * 1000);
  if (from > to) return { where: null, error: "'from' must be on or before 'to'" };
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 24 * 60 * 60 * 1000) {
    return { where: null, error: `Pick a range of at most ${MAX_RANGE_DAYS} days` };
  }

  const module = String(q.module || '');
  const prefixes = module
    ? PAYROLL_AUDIT_MODULES.filter((m) => m.module === module).map((m) => m.prefix)
    : PAYROLL_AUDIT_PREFIXES;
  if (!prefixes.length) return { where: null, error: 'Unknown module' };

  const and: any[] = [
    { createdAt: { gte: from, lte: to } },
    { OR: pathMatchesPrefixes(prefixes) },
  ];

  const type = String(q.type || '');
  if (type === 'visit') and.push({ path: { startsWith: VISIT_PATH_PREFIX } });
  else if (type === 'call') and.push({ NOT: { path: { startsWith: VISIT_PATH_PREFIX } } });

  if (q.denied === 'true') and.push({ statusCode: { in: [401, 403] } });

  const search = String(q.search || '').trim();
  if (search) {
    const matches = await prisma.employee.findMany({
      where: {
        OR: [
          { employeeCode: { contains: search } },
          { firstName: { contains: search } },
          { lastName: { contains: search } },
        ],
      },
      select: { id: true },
      take: 500,
    });
    and.push({ userId: { in: matches.map((e) => e.id) } });
  }

  return { where: { AND: and } };
}

/** EMP ID, name, department and role for a set of Employee ids. */
async function loadPeople(ids: number[]) {
  const people = ids.length
    ? await prisma.employee.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          employeeCode: true,
          firstName: true,
          lastName: true,
          Department: { select: { name: true } },
          role: { select: { name: true } },
        },
      })
    : [];
  return new Map(
    people.map((p) => [
      p.id,
      {
        employeeCode: p.employeeCode,
        name: `${p.firstName} ${p.lastName}`.trim(),
        department: p.Department?.name ?? null,
        role: p.role?.name ?? null,
      },
    ]),
  );
}

router.get('/logs', authenticateToken, canAudit, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { where, error } = await buildWhere(req.query);
    if (error) return res.status(400).json({ error });

    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(200, Math.max(10, Number(req.query.pageSize) || 50));

    const [total, rows] = await Promise.all([
      prisma.apiAccessLog.count({ where }),
      prisma.apiAccessLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true, createdAt: true, method: true, path: true, statusCode: true,
          durationMs: true, ip: true, userAgent: true, userId: true,
        },
      }),
    ]);

    const people = await loadPeople([...new Set(rows.map((r) => r.userId).filter((v): v is number => v != null))]);

    res.json({
      total,
      page,
      pageSize,
      data: rows.map((r) => {
        const d = describePayrollRequest(r.method, r.path);
        const who = r.userId != null ? people.get(r.userId) : undefined;
        return {
          id: String(r.id),
          at: r.createdAt,
          kind: d.kind,
          module: d.module,
          action: d.action,
          method: r.method,
          path: r.path,
          statusCode: r.statusCode,
          denied: r.statusCode === 401 || r.statusCode === 403,
          durationMs: r.durationMs,
          ip: r.ip,
          userAgent: r.userAgent,
          userId: r.userId,
          employeeCode: who?.employeeCode ?? null,
          name: who?.name ?? (r.userId == null ? 'Anonymous' : `Employee #${r.userId}`),
          department: who?.department ?? null,
          role: who?.role ?? null,
        };
      }),
    });
  } catch (err: any) {
    console.error('[payroll-audit] logs failed:', err);
    res.status(500).json({ error: err?.message || 'Internal Server Error' });
  }
});

router.get('/summary', authenticateToken, canAudit, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { where, error } = await buildWhere(req.query);
    if (error) return res.status(400).json({ error });

    // One row per (user, path): enough to split visits from calls, count
    // denials and list modules, without pulling every log row.
    const groups = await prisma.apiAccessLog.groupBy({
      by: ['userId', 'path', 'statusCode'],
      where,
      _count: { _all: true },
      _min: { createdAt: true },
      _max: { createdAt: true },
    });

    type Agg = { visits: number; calls: number; denied: number; first: Date; last: Date; modules: Set<string>; screens: Set<string> };
    const byUser = new Map<number | null, Agg>();
    for (const g of groups) {
      const d = describePayrollRequest('GET', g.path);
      const a = byUser.get(g.userId) ?? {
        visits: 0, calls: 0, denied: 0,
        first: g._min.createdAt!, last: g._max.createdAt!,
        modules: new Set<string>(), screens: new Set<string>(),
      };
      const n = g._count._all;
      if (d.kind === 'visit') {
        a.visits += n;
        a.screens.add(PAYROLL_SCREENS[d.screen ?? '']?.label ?? d.screen ?? '');
      } else {
        a.calls += n;
      }
      if (g.statusCode === 401 || g.statusCode === 403) a.denied += n;
      a.modules.add(d.module);
      if (g._min.createdAt! < a.first) a.first = g._min.createdAt!;
      if (g._max.createdAt! > a.last) a.last = g._max.createdAt!;
      byUser.set(g.userId, a);
    }

    const people = await loadPeople([...byUser.keys()].filter((v): v is number => v != null));
    const data = [...byUser.entries()]
      .map(([userId, a]) => {
        const who = userId != null ? people.get(userId) : undefined;
        return {
          userId,
          employeeCode: who?.employeeCode ?? null,
          name: who?.name ?? (userId == null ? 'Anonymous' : `Employee #${userId}`),
          department: who?.department ?? null,
          role: who?.role ?? null,
          visits: a.visits,
          calls: a.calls,
          denied: a.denied,
          firstAt: a.first,
          lastAt: a.last,
          modules: [...a.modules].sort(),
          screens: [...a.screens].sort(),
        };
      })
      .sort((x, y) => +new Date(y.lastAt) - +new Date(x.lastAt));

    res.json({ data, modules: PAYROLL_AUDIT_MODULES.map((m) => m.module) });
  } catch (err: any) {
    console.error('[payroll-audit] summary failed:', err);
    res.status(500).json({ error: err?.message || 'Internal Server Error' });
  }
});

export default router;
