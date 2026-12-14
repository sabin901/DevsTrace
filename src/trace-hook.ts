import diagnosticsChannel from 'node:diagnostics_channel';
import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TraceSnapshot } from './types.js';

interface SqlEvent {
  operation?: string;
  table?: string;
  query?: string;
  text?: string;
  sql?: string;
}

const traceStore = new AsyncLocalStorage<TraceSnapshot>();

function emptySnapshot(): TraceSnapshot {
  return {
    httpCalls: [],
    sqlQueries: [],
    totalSqlQueries: 0,
    fsWrites: 0,
    processSpawns: 0,
    perTest: {},
  };
}

let activeSnapshot: TraceSnapshot = emptySnapshot();
let activeTestName: string | null = null;

function currentTarget(): TraceSnapshot {
  return traceStore.getStore() ?? activeSnapshot;
}

export function beginTestTrace(testName: string): void {
  activeTestName = testName;
  const target = currentTarget();
  if (!target.perTest) target.perTest = {};
  if (!target.perTest[testName]) {
    target.perTest[testName] = { sqlQueries: 0, httpCalls: 0 };
  }
}

export function endTestTrace(): void {
  activeTestName = null;
}

export function normalizeSqlTemplate(sql: string): string {
  return sql
    .replace(/'[^']*'/g, '?')
    .replace(/\b\d+(\.\d+)?\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseSqlSummary(event: SqlEvent): { operation: string; table: string } {
  if (event.operation && event.table) {
    return { operation: event.operation.toUpperCase(), table: event.table };
  }
  const sql = normalizeSqlTemplate(event.query ?? event.text ?? event.sql ?? '');
  const opMatch = /^(SELECT|INSERT|UPDATE|DELETE)\b/i.exec(sql);
  const tableMatch = /\b(?:FROM|INTO|UPDATE|JOIN)\s+[`"']?([a-zA-Z0-9_.]+)[`"']?/i.exec(sql);
  return {
    operation: opMatch ? opMatch[1].toUpperCase() : 'QUERY',
    table: tableMatch ? tableMatch[1] : 'unknown',
  };
}

/**
 * Wrap any raw SQL client (`pg.Pool`, `better-sqlite3`, custom query runner) with zero-dependency
 * `devstrace:sql` diagnostics_channel publishing.
 */
export function instrumentSqlClient<T extends { query?: (...args: any[]) => any }>(client: T): T {
  if (!client || typeof client.query !== 'function') return client;
  const origQuery = client.query.bind(client);
  const chan = diagnosticsChannel.channel('devstrace:sql');
  client.query = ((...args: unknown[]) => {
    const first = args[0];
    const text = typeof first === 'string' ? first : (first as { text?: string })?.text;
    if (text) chan.publish({ text });
    return origQuery(...args);
  }) as T['query'];
  return client;
}

function recordHttp(method: string, origin: string, path: string): void {
  const target = currentTarget();
  target.httpCalls.push({ method, origin, path });
  if (activeTestName && target.perTest?.[activeTestName]) {
    target.perTest[activeTestName].httpCalls += 1;
  }
}

function recordSql(event: SqlEvent): void {
  const target = currentTarget();
  target.totalSqlQueries += 1;
  if (activeTestName && target.perTest?.[activeTestName]) {
    target.perTest[activeTestName].sqlQueries += 1;
  }
  const { operation, table } = parseSqlSummary(event);
  const existing = target.sqlQueries.find((q) => q.operation === operation && q.table === table);
  if (existing) {
    existing.count += 1;
  } else {
    target.sqlQueries.push({ operation, table, count: 1 });
  }
}

let installed = false;

/**
 * Install non-invasive Node diagnostics_channel listeners for HTTP (`undici:request:create`
 * and `http.client.request.created`), SQL driver channels, and process/fs trace channels.
 */
export function installDiagnosticsHook(): void {
  if (installed) return;
  installed = true;

  diagnosticsChannel.channel('undici:request:create').subscribe((msg: unknown) => {
    const req = (msg as { request?: { method?: string; origin?: string; path?: string } })?.request;
    if (!req) return;
    recordHttp(req.method ?? 'GET', req.origin ?? 'unknown', req.path ?? '/');
  });

  diagnosticsChannel.channel('http.client.request.created').subscribe((msg: unknown) => {
    const req = (msg as { request?: { method?: string; host?: string; path?: string; protocol?: string } })?.request;
    if (!req) return;
    const proto = req.protocol ?? 'http:';
    const origin = req.host ? `${proto}//${req.host}` : 'unknown';
    recordHttp(req.method ?? 'GET', origin, req.path ?? '/');
  });

  for (const sqlChannel of [
    'devstrace:sql',
    'tracing:pg:query:start',
    'mysql2:query',
    'prisma:client:query',
  ]) {
    diagnosticsChannel.channel(sqlChannel).subscribe((msg: unknown) => {
      recordSql((msg as SqlEvent) ?? {});
    });
  }

  diagnosticsChannel.channel('devstrace:fs-write').subscribe(() => {
    currentTarget().fsWrites += 1;
  });

  diagnosticsChannel.channel('devstrace:process-spawn').subscribe(() => {
    currentTarget().processSpawns += 1;
  });
}

export function resetTraceSnapshot(): void {
  activeSnapshot = emptySnapshot();
  activeTestName = null;
}

export function getTraceSnapshot(): TraceSnapshot {
  return structuredClone(currentTarget());
}

/**
 * Run an async function inside an isolated AsyncLocalStorage trace scope.
 */
export async function withTraceScope<T>(fn: () => Promise<T>): Promise<{ result: T; trace: TraceSnapshot }> {
  installDiagnosticsHook();
  const snap = emptySnapshot();
  const result = await traceStore.run(snap, fn);
  return { result, trace: snap };
}

if (process.env.DEVSTRACE_TRACE_OUT) {
  installDiagnosticsHook();
  const outPath = process.env.DEVSTRACE_TRACE_OUT;
  process.on('exit', () => {
    try {
      fs.appendFileSync(outPath, `${JSON.stringify(currentTarget())}\n`, 'utf8');
    } catch {
      // Never throw during process exit
    }
  });
}
