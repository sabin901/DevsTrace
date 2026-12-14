import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runGit } from '../src/git.js';
import { runTargetedMutations } from '../src/mutator.js';
import { verifyReceiptDigest } from '../src/receipt.js';
import type { MutationTarget } from '../src/types.js';
import { verifyDiff } from '../src/verify.js';

async function setupSampleRepo(
  baseFiles: Record<string, string>,
  headFiles: Record<string, string>
): Promise<string> {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devstrace-eval-'));
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(path.resolve(process.cwd(), 'node_modules'), path.join(repoDir, 'node_modules'), linkType);

  for (const [rel, content] of Object.entries(baseFiles)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }

  await runGit(repoDir, ['init', '-b', 'main']);
  await runGit(repoDir, ['config', 'user.email', 'eval@devstrace.dev']);
  await runGit(repoDir, ['config', 'user.name', 'Eval']);
  await runGit(repoDir, ['add', '.']);
  await runGit(repoDir, ['commit', '-m', 'base']);

  await runGit(repoDir, ['checkout', '-b', 'feat/pr']);
  for (const [rel, content] of Object.entries(headFiles)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  await runGit(repoDir, ['add', '.']);
  await runGit(repoDir, ['commit', '-m', 'head']);
  return repoDir;
}

describe('DevsTrace 5-scenario evaluation benchmark', () => {
  it('evaluates precision, recall, policy rules, trace normalization, and tamper detection', async () => {
    const results: Array<{ scenario: string; expected: string; actual: string; ms: number }> = [];

    // Scenario 1: Clean safe PR with proper guard tests (0 false positives)
    const repo1 = await setupSampleRepo(
      {
        'package.json': JSON.stringify({ name: 'eval-1', type: 'module' }),
        'src/auth.ts': `export function checkAdmin(user: { isAdmin: boolean }) { if (!user.isAdmin) return false; return true; }\n`,
        'tests/auth.test.ts': `import { expect, it } from 'vitest'; import { checkAdmin } from '../src/auth.js'; it('admin', () => expect(checkAdmin({ isAdmin: true })).toBe(true));\n`,
      },
      {
        'src/auth.ts': `export function checkAdmin(user: { isAdmin: boolean }) { if (!user.isAdmin) return false; return true; }\nexport function checkAmount(n: number) { if (n <= 0) return false; return true; }\n`,
        'tests/auth.test.ts': `import { expect, it } from 'vitest'; import { checkAdmin, checkAmount } from '../src/auth.js';\nit('admin', () => { expect(checkAdmin({ isAdmin: true })).toBe(true); expect(checkAdmin({ isAdmin: false })).toBe(false); });\nit('amount', () => { expect(checkAmount(1)).toBe(true); expect(checkAmount(0)).toBe(false); });\n`,
      }
    );

    // Scenario 2: Custom .devstracerc.json policy (publicRoutes + bannedCalls + noFloatMoney)
    const repo2 = await setupSampleRepo(
      {
        'package.json': JSON.stringify({ name: 'eval-2', type: 'module' }),
        '.devstracerc.json': JSON.stringify({ publicRoutes: ['/status'], bannedCalls: ['legacyHash'], noFloatMoney: true }),
        'src/billing.ts': `export function routes(app: any, requireAuth: any) { app.get('/api/pay', requireAuth, () => 1); }\n`,
        'tests/billing.test.ts': `import { expect, it } from 'vitest'; it('ok', () => expect(1).toBe(1));\n`,
      },
      {
        'src/billing.ts': `export function routes(app: any, requireAuth: any) { app.get('/api/pay', requireAuth, () => 1); app.get('/status', () => 'ok'); }\nexport function calc(s: string, legacyHash: any) { legacyHash(s); return parseFloat(s); }\n`,
      }
    );

    // Scenario 3: Adding new SQL tests without N+1 (per-test normalization check)
    const repo3 = await setupSampleRepo(
      {
        'package.json': JSON.stringify({ name: 'eval-3', type: 'module' }),
        'src/orders.ts': `import dc from 'node:diagnostics_channel'; const sql = dc.channel('tracing:pg:query:start');\nexport function getOrder() { sql.publish({ text: 'SELECT * FROM orders WHERE id = 1' }); return 1; }\n`,
        'tests/orders.test.ts': `import { expect, it } from 'vitest'; import { getOrder } from '../src/orders.js'; it('existing order test', () => expect(getOrder()).toBe(1));\n`,
      },
      {
        'src/orders.ts': `import dc from 'node:diagnostics_channel'; const sql = dc.channel('tracing:pg:query:start');\nexport function getOrder() { sql.publish({ text: 'SELECT * FROM orders WHERE id = 1' }); return 1; }\nexport function listOrders() { sql.publish({ text: 'SELECT * FROM orders' }); return [1, 2]; }\n`,
        'tests/orders.test.ts': `import { expect, it } from 'vitest'; import { getOrder, listOrders } from '../src/orders.js';\nit('existing order test', () => expect(getOrder()).toBe(1));\nit('new test 1', () => { listOrders(); listOrders(); expect(1).toBe(1); });\nit('new test 2', () => { listOrders(); listOrders(); expect(1).toBe(1); });\n`,
      }
    );

    try {
      const r1 = await verifyDiff({ cwd: repo1, baseRef: 'main', headRef: 'feat/pr' });
      expect(r1.passed).toBe(true);
      expect(r1.summary.criticalFindings).toBe(0);
      expect(r1.summary.mutantsSurvived).toBe(0);
      expect(verifyReceiptDigest(r1)).toBe(true);
      results.push({
        scenario: '1. Clean PR w/ full guard tests',
        expected: 'PASSED (0 survived)',
        actual: `${r1.passed ? 'PASSED' : 'BLOCKED'} (${r1.summary.mutantsKilled}/${r1.summary.mutantsTested} killed)`,
        ms: r1.timingsMs.total,
      });

      const r2 = await verifyDiff({ cwd: repo2, baseRef: 'main', headRef: 'feat/pr', skipTraces: true, skipMutations: true });
      expect(r2.findings.some((f) => f.code === 'AUTH_GUARD_DROPPED')).toBe(false);
      expect(r2.findings.some((f) => f.code === 'AST_RULE_VIOLATION' && f.message.includes('no-float-money'))).toBe(true);
      expect(r2.findings.some((f) => f.code === 'AST_RULE_VIOLATION' && f.message.includes('banned-call:legacyHash'))).toBe(true);
      results.push({
        scenario: '2. Policy (.devstracerc.json) + AST rules',
        expected: '0 auth FP + 2 AST rules',
        actual: `${r2.findings.filter((f) => f.code === 'AST_RULE_VIOLATION').length} AST rules, 0 auth FP`,
        ms: r2.timingsMs.total,
      });

      const r3 = await verifyDiff({ cwd: repo3, baseRef: 'main', headRef: 'feat/pr', skipMutations: true });
      expect(r3.passed).toBe(true);
      expect(r3.findings.some((f) => f.code === 'SQL_N_PLUS_ONE')).toBe(false);
      expect(r3.traceDelta.comparedTests).toBe(1);
      results.push({
        scenario: '3. New SQL tests added (N+1 normalization)',
        expected: 'PASSED (0 N+1 FP)',
        actual: `${r3.passed ? 'PASSED' : 'BLOCKED'} (${r3.traceDelta.baseSqlQueries}->${r3.traceDelta.headSqlQueries} total, ${r3.traceDelta.comparedTests} shared)`,
        ms: r3.timingsMs.total,
      });

      // Scenario 4: Tamper detection
      const tampered = { ...r1, passed: false };
      expect(verifyReceiptDigest(tampered)).toBe(false);
      results.push({
        scenario: '4. Receipt SHA-256 tamper check',
        expected: 'valid=true, tampered=false',
        actual: `valid=${verifyReceiptDigest(r1)}, tampered=${verifyReceiptDigest(tampered)}`,
        ms: 1,
      });

      // Scenario 5: maxMutants budget cap
      const fakeTargets: MutationTarget[] = Array.from({ length: 5 }, (_, i) => ({
        id: `f:${i}`,
        file: 'src/auth.ts',
        line: 1,
        start: 0,
        end: 1,
        kind: 'boundary',
        originalText: '>',
        mutatedText: '>=',
        displayMutatedText: '>=',
        description: 'cap test',
      }));
      const capped = await runTargetedMutations(
        repo1,
        fakeTargets,
        async () => ({ status: 'failed', durationMs: 1 }),
        2
      );
      // Note: baseline returns 'failed' here, so 2 error + 3 skipped
      expect(capped.skippedCount).toBe(3);
      results.push({
        scenario: '5. maxMutants budget cap (5 targets, cap=2)',
        expected: 'skippedCount=3',
        actual: `skippedCount=${capped.skippedCount}`,
        ms: 1,
      });

      console.error('\n=== DevsTrace Evaluation Scorecard ===');
      for (const row of results) {
        console.error(`- ${row.scenario}: expected=${row.expected} | actual=${row.actual} (${row.ms}ms)`);
      }
      console.error('======================================\n');
    } finally {
      for (const d of [repo1, repo2, repo3]) {
        fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    }
  }, 90_000);
});
