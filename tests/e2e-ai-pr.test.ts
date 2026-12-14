import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runGit } from '../src/git.js';
import { formatMarkdownReceipt } from '../src/receipt.js';
import { verifyDiff } from '../src/verify.js';

describe('end-to-end AI PR verification demo', () => {
  it('catches dropped auth guard, N+1 SQL spike, and testing theater in a real git + Vitest repo (including vitest.config.ts callback & --head mode)', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diffproof-e2e-'));
    try {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(path.resolve(process.cwd(), 'node_modules'), path.join(repoDir, 'node_modules'), linkType);

      fs.writeFileSync(
        path.join(repoDir, 'package.json'),
        JSON.stringify({ name: 'sample-app', type: 'module' }, null, 2)
      );
      // Include a real function-style vitest.config.ts to verify mergeConfig handling!
      fs.writeFileSync(
        path.join(repoDir, 'vitest.config.ts'),
        `import { defineConfig } from 'vitest/config';\nexport default defineConfig(() => ({ test: { globals: false } }));\n`
      );

      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });

      const baseBilling = `import diagnosticsChannel from 'node:diagnostics_channel';
const sql = diagnosticsChannel.channel('tracing:pg:query:start');

export function registerBillingRoutes(app: any, requireAuth: any, requireOrg: any) {
  app.get('/api/invoices', requireAuth, requireOrg, () => listInvoices('org_1'));
}

export function listInvoices(orgId: string) {
  sql.publish({ text: 'SELECT * FROM invoices WHERE org_id = $1' });
  return [{ id: 'inv_1', orgId }];
}
`;
      fs.writeFileSync(path.join(repoDir, 'src', 'billing.ts'), baseBilling);
      fs.writeFileSync(
        path.join(repoDir, 'tests', 'billing.test.ts'),
        `import { describe, expect, it } from 'vitest';
import { listInvoices } from '../src/billing.js';

describe('billing', () => {
  it('lists invoices', () => {
    expect(listInvoices('org_1')).toHaveLength(1);
  });
});
`
      );

      await runGit(repoDir, ['init', '-b', 'main']);
      await runGit(repoDir, ['config', 'user.email', 'dev@example.com']);
      await runGit(repoDir, ['config', 'user.name', 'Dev']);
      await runGit(repoDir, ['add', '.']);
      await runGit(repoDir, ['commit', '-m', 'base clean release']);

      // Create a feature branch commit to test `--head` mode end-to-end
      await runGit(repoDir, ['checkout', '-b', 'feat/ai-pr']);
      const headBilling = `import diagnosticsChannel from 'node:diagnostics_channel';
const sql = diagnosticsChannel.channel('tracing:pg:query:start');

export function registerBillingRoutes(app: any, requireAuth: any, requireOrg: any) {
  app.get('/api/invoices', requireAuth, () => listInvoices('org_1'));
  app.post('/api/invoices/export', () => ({ exported: true }));
}

export function listInvoices(orgId: string) {
  sql.publish({ text: 'SELECT * FROM invoices WHERE org_id = $1' });
  for (let i = 0; i < 10; i++) {
    sql.publish({ text: 'SELECT * FROM line_items WHERE invoice_id = $1' });
  }
  return [{ id: 'inv_1', orgId }];
}

export function canRefund(user: { isAdmin: boolean }, amount: number): boolean {
  if (!user.isAdmin) {
    return false;
  }
  return amount > 0;
}
`;
      fs.writeFileSync(path.join(repoDir, 'src', 'billing.ts'), headBilling);
      fs.writeFileSync(
        path.join(repoDir, 'tests', 'billing.test.ts'),
        `import { describe, expect, it } from 'vitest';
import { canRefund, listInvoices } from '../src/billing.js';

describe('billing', () => {
  it('lists invoices', () => {
    expect(listInvoices('org_1')).toHaveLength(1);
  });

  // AI "Testing Theater": passes 100% on happy path, never tests !user.isAdmin or amount <= 0!
  it('allows admin refund', () => {
    expect(canRefund({ isAdmin: true }, 50)).toBe(true);
  });
});
`
      );
      await runGit(repoDir, ['add', '.']);
      await runGit(repoDir, ['commit', '-m', 'ai generated pr']);

      const receipt = await verifyDiff({
        cwd: repoDir,
        baseRef: 'main',
        headRef: 'feat/ai-pr',
      });

      console.error('\n' + formatMarkdownReceipt(receipt) + '\n');

      expect(receipt.passed).toBe(false);
      expect(receipt.execution.tracesExecuted).toBe(true);
      expect(receipt.execution.mutationsExecuted).toBe(true);
      expect(receipt.traceDelta.comparedTests).toBeGreaterThanOrEqual(1);
      expect(receipt.receiptSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(receipt.findings.some((f) => f.code === 'AUTH_GUARD_DROPPED')).toBe(true);
      expect(receipt.findings.some((f) => f.code === 'SQL_N_PLUS_ONE')).toBe(true);
      expect(receipt.findings.some((f) => f.code === 'TESTING_THEATER')).toBe(true);
      expect(receipt.summary.mutantsSurvived).toBeGreaterThanOrEqual(1);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }, 90_000);
});
