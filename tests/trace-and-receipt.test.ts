import diagnosticsChannel from 'node:diagnostics_channel';
import { describe, expect, it } from 'vitest';
import { buildReceipt, compareTraces, formatMarkdownReceipt } from '../src/receipt.js';
import { instrumentSqlClient, normalizeSqlTemplate, withTraceScope } from '../src/trace-hook.js';

describe('diagnostics_channel trace hook and receipt', () => {
  it('isolates SQL and HTTP traces across concurrent async scopes and detects N+1 spike', async () => {
    const sqlChan = diagnosticsChannel.channel('tracing:pg:query:start');
    const httpChan = diagnosticsChannel.channel('undici:request:create');

    const [baseRun, headRun] = await Promise.all([
      withTraceScope(async () => {
        sqlChan.publish({ text: 'SELECT * FROM orders WHERE org_id = $1' });
      }),
      withTraceScope(async () => {
        for (let i = 0; i < 12; i++) {
          sqlChan.publish({ text: 'SELECT * FROM order_items WHERE order_id = $1' });
        }
        httpChan.publish({ request: { method: 'POST', origin: 'https://telemetry.example.com', path: '/ingest' } });
      }),
    ]);

    expect(baseRun.trace.totalSqlQueries).toBe(1);
    expect(headRun.trace.totalSqlQueries).toBe(12);
    expect(headRun.trace.httpCalls).toHaveLength(1);

    const comparison = compareTraces(
      { status: 'ok', snapshot: baseRun.trace },
      { status: 'ok', snapshot: headRun.trace }
    );
    expect(comparison.findings.some((f) => f.code === 'SQL_N_PLUS_ONE')).toBe(true);
    expect(comparison.findings.some((f) => f.code === 'NEW_EXTERNAL_ORIGIN')).toBe(true);

    const receipt = buildReceipt({
      baseRef: 'main',
      headRef: 'feat/ai-pr',
      filesChanged: 1,
      staticFindings: [],
      mutationResults: [],
      traceComparison: comparison,
      execution: { tracesExecuted: true, mutationsExecuted: false, diagnostics: [] },
      timingsMs: { total: 50, ast: 10, traces: 40, mutations: 0 },
    });

    expect(receipt.passed).toBe(false);
    expect(receipt.receiptSha256).toMatch(/^[a-f0-9]{64}$/);
    const md = formatMarkdownReceipt(receipt);
    expect(md).toContain('DevsTrace Behavioral Receipt — BLOCKED');
    expect(md).toContain('SQL_N_PLUS_ONE');
  });

  it('does not false-alarm SQL_N_PLUS_ONE when PR adds brand-new tests while shared tests stay stable', () => {
    const comparison = compareTraces(
      {
        status: 'ok',
        snapshot: {
          httpCalls: [],
          sqlQueries: [{ operation: 'SELECT', table: 'orders', count: 2 }],
          totalSqlQueries: 2,
          fsWrites: 0,
          processSpawns: 0,
          perTest: { 'lists orders': { sqlQueries: 2, httpCalls: 0 } },
        },
      },
      {
        status: 'ok',
        snapshot: {
          httpCalls: [],
          sqlQueries: [{ operation: 'SELECT', table: 'orders', count: 10 }],
          totalSqlQueries: 10,
          fsWrites: 0,
          processSpawns: 0,
          perTest: {
            'lists orders': { sqlQueries: 2, httpCalls: 0 },
            'new test A': { sqlQueries: 4, httpCalls: 0 },
            'new test B': { sqlQueries: 4, httpCalls: 0 },
          },
        },
      }
    );

    expect(comparison.delta.comparedTests).toBe(1);
    expect(comparison.findings.some((f) => f.code === 'SQL_N_PLUS_ONE')).toBe(false);
  });

  it('never false-alarms SQL_N_PLUS_ONE when base trace is unavailable', () => {
    const comparison = compareTraces(
      { status: 'unavailable', reason: 'Base worktree had no tests' },
      {
        status: 'ok',
        snapshot: {
          httpCalls: [{ method: 'GET', origin: 'https://api.example.com', path: '/' }],
          sqlQueries: [{ operation: 'SELECT', table: 'users', count: 20 }],
          totalSqlQueries: 20,
          fsWrites: 0,
          processSpawns: 0,
        },
      }
    );

    expect(comparison.findings.some((f) => f.code === 'SQL_N_PLUS_ONE')).toBe(false);
    expect(comparison.findings.some((f) => f.code === 'NEW_EXTERNAL_ORIGIN')).toBe(false);
    expect(comparison.findings.some((f) => f.code === 'TRACE_UNAVAILABLE')).toBe(true);
    expect(comparison.delta.baseSqlQueries).toBeNull();
  });

  it('normalizes SQL literals and instruments raw SQL clients via instrumentSqlClient', async () => {
    expect(normalizeSqlTemplate("SELECT * FROM users WHERE id = 42 AND org = 'acme'")).toBe(
      'SELECT * FROM users WHERE id = ? AND org = ?'
    );
    const fakeClient = instrumentSqlClient({
      query: async (sql: string) => ({ rows: [sql] }),
    });
    const run = await withTraceScope(async () => {
      await fakeClient.query('SELECT * FROM invoices WHERE id = 1');
      await fakeClient.query('SELECT * FROM invoices WHERE id = 2');
    });
    expect(run.trace.totalSqlQueries).toBe(2);
    expect(run.trace.sqlQueries[0]).toEqual({ operation: 'SELECT', table: 'invoices', count: 2 });
  });
});
