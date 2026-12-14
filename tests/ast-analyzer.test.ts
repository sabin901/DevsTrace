import { describe, expect, it } from 'vitest';
import {
  analyzeSurface,
  diffSurfaces,
  extractDiffMutationTargets,
  resolveCrossFileAuthHelpers,
} from '../src/ast-analyzer.js';

describe('ast-analyzer (Oxc)', () => {
  it('detects dropped auth guard and ignores public /health sibling routes', () => {
    const baseCode = `
      export function registerRoutes(app: any, requireAuth: any, requireOrg: any) {
        app.get('/api/invoices', requireAuth, requireOrg, (req: any, res: any) => res.json([]));
      }
    `;
    const headCode = `
      export function registerRoutes(app: any, requireAuth: any, requireOrg: any) {
        app.get('/api/invoices', requireAuth, (req: any, res: any) => res.json([]));
        app.post('/api/invoices/export', (req: any, res: any) => res.json({ ok: true }));
        app.get('/health', (req: any, res: any) => res.json({ ok: true }));
      }
    `;

    const findings = diffSurfaces(
      'routes.ts',
      analyzeSurface('routes.ts', baseCode),
      analyzeSurface('routes.ts', headCode)
    );

    expect(findings.some((f) => f.code === 'AUTH_GUARD_DROPPED' && f.message.includes('requireOrg'))).toBe(true);
    expect(
      findings.some((f) => f.code === 'AUTH_GUARD_DROPPED' && f.message.includes('/api/invoices/export'))
    ).toBe(true);
    expect(findings.some((f) => f.message.includes('/health'))).toBe(false);
  });

  it('detects Next.js per-handler auth drop, ORM tenancy drop, and ignores export type', () => {
    const baseCode = `
      export type InvoiceDTO = { id: string };
      export async function GET(req: any) { requireAuth(req); return prisma.invoice.findMany({ where: { orgId: req.orgId } }); }
      export async function POST(req: any) { requireAuth(req); return true; }
    `;
    const headCode = `
      export async function GET(req: any) { requireAuth(req); return prisma.invoice.findMany({ where: { status: 'open' } }); }
      export async function POST(req: any) { return true; }
    `;

    const findings = diffSurfaces(
      'route.ts',
      analyzeSurface('route.ts', baseCode),
      analyzeSurface('route.ts', headCode)
    );

    expect(findings.some((f) => f.code === 'EXPORT_CHANGED')).toBe(false);
    expect(findings.some((f) => f.code === 'AUTH_GUARD_DROPPED' && f.message.includes('POST'))).toBe(true);
    expect(findings.some((f) => f.code === 'ORM_TENANCY_MISSING')).toBe(true);
  });

  it('surfaces parse errors instead of silent removals', () => {
    const findings = diffSurfaces(
      'broken.ts',
      analyzeSurface('broken.ts', 'export const ok = 1;'),
      analyzeSurface('broken.ts', 'export const = ;')
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].code).toBe('PARSE_ERROR');
    expect(findings[0].severity).toBe('critical');
  });

  it('skips comments inside BinaryExpression spans and handles multi-line IfStatement', () => {
    const code = [
      'export function checkAccess(user: any, amount: number) {', // 1
      '  console.log(amount > 0);', // 2 - ignored (log)
      '  if (', // 3
      '    !user.isAdmin', // 4 - changed line inside multi-line if
      '  ) {', // 5
      '    return false;', // 6
      '  }', // 7
      '  const ok = amount /* a > b */ > 100;', // 8 - comment contains '>'
      '  return ok;', // 9
      '}', // 10
    ].join('\n');

    const targets = extractDiffMutationTargets('access.ts', code, new Set([2, 4, 8]));
    expect(targets.some((t) => t.kind === 'auth-guard' && t.line === 3)).toBe(true);
    const boundary = targets.find((t) => t.kind === 'boundary' && t.line === 8);
    expect(boundary).toBeDefined();
    expect(code.slice(boundary!.start, boundary!.end)).toBe('>');
    expect(boundary!.start).toBeGreaterThan(code.indexOf('*/'));
    expect(targets.some((t) => t.line === 2)).toBe(false);
  });

  it('flags newly introduced parseFloat in billing/money files as AST_RULE_VIOLATION', () => {
    const baseCode = `export function totalCents(a: number, b: number) { return a + b; }`;
    const headCode = `export function totalCents(a: string, b: string) { return parseFloat(a) + parseFloat(b); }`;
    const findings = diffSurfaces(
      'src/billing.ts',
      analyzeSurface('src/billing.ts', baseCode),
      analyzeSurface('src/billing.ts', headCode)
    );
    expect(findings.some((f) => f.code === 'AST_RULE_VIOLATION' && f.message.includes('no-float-money'))).toBe(true);
  });

  it('resolves cross-file auth helper imports and flags when a custom-named helper is dropped', () => {
    const helperCode = `export function gatekeeper(req: any) { if (!req.orgId) throw new Error('Forbidden'); }`;
    const baseCode = `import { gatekeeper } from './gate.js';\nexport function reg(app: any) { app.get('/api/data', gatekeeper, () => 1); }`;
    const headCode = `import { gatekeeper } from './gate.js';\nexport function reg(app: any) { app.get('/api/data', () => 1); }`;

    const helpers = resolveCrossFileAuthHelpers('routes.ts', baseCode, (spec) =>
      spec === './gate.js' ? { path: 'gate.ts', content: helperCode } : null
    );
    expect(helpers.has('gatekeeper')).toBe(true);

    const findings = diffSurfaces(
      'routes.ts',
      analyzeSurface('routes.ts', baseCode, undefined, helpers),
      analyzeSurface('routes.ts', headCode, undefined, helpers)
    );
    expect(findings.some((f) => f.code === 'AUTH_GUARD_DROPPED' && f.message.includes('gatekeeper'))).toBe(true);
  });
});
