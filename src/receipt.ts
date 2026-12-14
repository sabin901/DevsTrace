import crypto from 'node:crypto';
import type { BoundaryFinding, MutationResult, TraceOutcome, VerificationReceipt } from './types.js';

/**
 * Compute behavioral trace delta using per-test normalization when shared test names exist,
 * preventing false N+1 alerts when a PR simply adds new unit tests.
 */
export function compareTraces(
  baseOutcome: TraceOutcome,
  headOutcome: TraceOutcome
): {
  findings: BoundaryFinding[];
  delta: VerificationReceipt['traceDelta'];
} {
  const findings: BoundaryFinding[] = [];

  if (baseOutcome.status !== 'ok' || headOutcome.status !== 'ok') {
    const reasons: string[] = [];
    if (baseOutcome.status !== 'ok') reasons.push(`base trace ${baseOutcome.status}: ${baseOutcome.reason}`);
    if (headOutcome.status !== 'ok') reasons.push(`head trace ${headOutcome.status}: ${headOutcome.reason}`);
    findings.push({
      severity: 'info',
      code: 'TRACE_UNAVAILABLE',
      file: '<runtime-trace>',
      message: 'Runtime trace comparison skipped because base or head trace was unavailable',
      evidence: reasons.join(' | '),
    });
    return {
      findings,
      delta: {
        baseSqlQueries: baseOutcome.status === 'ok' ? baseOutcome.snapshot.totalSqlQueries : null,
        headSqlQueries: headOutcome.status === 'ok' ? headOutcome.snapshot.totalSqlQueries : null,
        comparedTests: 0,
        newExternalOrigins: [],
        newFsWrites: 0,
        newProcessSpawns: 0,
      },
    };
  }

  const base = baseOutcome.snapshot;
  const head = headOutcome.snapshot;
  const baseOrigins = new Set(base.httpCalls.map((c) => c.origin));
  const newExternalOrigins = Array.from(
    new Set(head.httpCalls.map((c) => c.origin).filter((o) => !baseOrigins.has(o)))
  );

  for (const origin of newExternalOrigins) {
    findings.push({
      severity: 'warning',
      code: 'NEW_EXTERNAL_ORIGIN',
      file: '<runtime-trace>',
      message: `New outbound HTTP origin introduced: ${origin}`,
      evidence: `Base origins: [${Array.from(baseOrigins).join(', ') || 'none'}] -> Head added ${origin}`,
    });
  }

  // Per-test normalized N+1 comparison when matching test names exist in both base and head
  const basePerTest = base.perTest ?? {};
  const headPerTest = head.perTest ?? {};
  const sharedTests = Object.keys(basePerTest).filter((t) => Object.prototype.hasOwnProperty.call(headPerTest, t));

  if (sharedTests.length > 0) {
    for (const testName of sharedTests) {
      const bSql = basePerTest[testName].sqlQueries;
      const hSql = headPerTest[testName].sqlQueries;
      if (hSql >= Math.max(5, bSql * 3) && hSql > bSql) {
        findings.push({
          severity: 'critical',
          code: 'SQL_N_PLUS_ONE',
          file: '<runtime-trace>',
          message: `Test "${testName}" SQL queries spiked from ${bSql} to ${hSql} (N+1 regression)`,
          evidence: head.sqlQueries.map((q) => `${q.operation} ${q.table} x${q.count}`).join(', '),
        });
      }
    }
  } else if (head.totalSqlQueries >= Math.max(5, base.totalSqlQueries * 3) && head.totalSqlQueries > base.totalSqlQueries) {
    findings.push({
      severity: 'critical',
      code: 'SQL_N_PLUS_ONE',
      file: '<runtime-trace>',
      message: `SQL query count spiked from ${base.totalSqlQueries} to ${head.totalSqlQueries} (likely N+1 regression)`,
      evidence: head.sqlQueries.map((q) => `${q.operation} ${q.table} x${q.count}`).join(', '),
    });
  }

  const newFsWrites = Math.max(0, head.fsWrites - base.fsWrites);
  const newProcessSpawns = Math.max(0, head.processSpawns - base.processSpawns);
  if (newProcessSpawns > 0) {
    findings.push({
      severity: 'warning',
      code: 'NEW_PROCESS_SPAWN',
      file: '<runtime-trace>',
      message: `Head tests executed ${newProcessSpawns} new child process spawn(s)`,
      evidence: `Base spawns: ${base.processSpawns} -> Head spawns: ${head.processSpawns}`,
    });
  }

  return {
    findings,
    delta: {
      baseSqlQueries: base.totalSqlQueries,
      headSqlQueries: head.totalSqlQueries,
      comparedTests: sharedTests.length,
      newExternalOrigins,
      newFsWrites,
      newProcessSpawns,
    },
  };
}

/**
 * Compute canonical SHA-256 provenance digest for a VerificationReceipt.
 */
export function computeReceiptSha256(receipt: VerificationReceipt): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ ...receipt, receiptSha256: undefined, timingsMs: undefined, generatedAt: undefined }))
    .digest('hex');
}

/**
 * Verify that a VerificationReceipt's SHA-256 digest matches its payload.
 */
export function verifyReceiptDigest(receipt: VerificationReceipt): boolean {
  if (!receipt.receiptSha256) return false;
  return computeReceiptSha256(receipt) === receipt.receiptSha256;
}
export function buildReceipt(params: {
  baseRef: string;
  headRef: string;
  filesChanged: number;
  staticFindings: BoundaryFinding[];
  mutationResults: MutationResult[];
  traceComparison: ReturnType<typeof compareTraces>;
  execution: VerificationReceipt['execution'];
  timingsMs: VerificationReceipt['timingsMs'];
}): VerificationReceipt {
  const mutationFindings: BoundaryFinding[] = params.mutationResults
    .filter((m) => m.status === 'survived')
    .map((m) => ({
      severity: m.target.kind === 'auth-guard' ? 'critical' : 'warning',
      code: 'TESTING_THEATER',
      file: m.target.file,
      line: m.target.line,
      message: `Mutated ${m.target.kind} (${m.target.description}) survived all related tests`,
      evidence: `Changed "${m.target.originalText}" -> "${m.target.displayMutatedText}" and tests still passed.`,
    }));

  const errorFindings: BoundaryFinding[] = params.mutationResults
    .filter((m) => m.status === 'error' || m.status === 'timeout')
    .map((m) => ({
      severity: 'warning',
      code: 'RUNNER_ERROR',
      file: m.target.file,
      line: m.target.line,
      message: `Mutation check ${m.status} for ${m.target.kind}`,
      evidence: m.reason ?? 'Test runner failed or timed out during mutation check.',
    }));

  const findings = [
    ...params.staticFindings,
    ...params.traceComparison.findings,
    ...mutationFindings,
    ...errorFindings,
  ];

  const criticalFindings = findings.filter((f) => f.severity === 'critical').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  const mutantsKilled = params.mutationResults.filter((m) => m.status === 'killed').length;
  const mutantsSurvived = params.mutationResults.filter((m) => m.status === 'survived').length;
  const mutantsErrored = params.mutationResults.filter(
    (m) => m.status === 'error' || m.status === 'timeout'
  ).length;

  const receiptBody: VerificationReceipt = {
    schemaVersion: '1.2.0',
    predicateType: 'https://devstrace.dev/verification-receipt/v1',
    ruleVersion: 'devstrace-core-v1',
    baseRef: params.baseRef,
    headRef: params.headRef,
    passed: criticalFindings === 0,
    summary: {
      filesChanged: params.filesChanged,
      criticalFindings,
      warnings,
      mutantsTested: params.mutationResults.length,
      mutantsKilled,
      mutantsSurvived,
      mutantsErrored,
    },
    execution: params.execution,
    timingsMs: params.timingsMs,
    findings,
    traceDelta: params.traceComparison.delta,
    generatedAt: new Date().toISOString(),
  };

  receiptBody.receiptSha256 = computeReceiptSha256(receiptBody);

  return receiptBody;
}

/**
 * Format a crisp 1-screen Markdown PR Proof Receipt.
 */
export function formatMarkdownReceipt(receipt: VerificationReceipt): string {
  const statusBadge = receipt.passed ? 'PASSED' : 'BLOCKED';
  const baseSql = receipt.traceDelta.baseSqlQueries === null ? 'n/a' : String(receipt.traceDelta.baseSqlQueries);
  const headSql = receipt.traceDelta.headSqlQueries === null ? 'n/a' : String(receipt.traceDelta.headSqlQueries);

  const lines: string[] = [
    `## DevsTrace Behavioral Receipt — ${statusBadge}`,
    '',
    `- **Diff:** \`${receipt.baseRef}\` → \`${receipt.headRef}\` (${receipt.summary.filesChanged} source file(s), ${receipt.timingsMs.total}ms)`,
    `- **Critical Findings:** ${receipt.summary.criticalFindings} | **Warnings:** ${receipt.summary.warnings}`,
    `- **Guard Mutations:** ${receipt.summary.mutantsKilled}/${receipt.summary.mutantsTested} killed (${receipt.summary.mutantsSurvived} survived, ${receipt.summary.mutantsErrored} errored)`,
    `- **Runtime SQL Delta:** ${baseSql} → ${headSql} queries (compared ${receipt.traceDelta.comparedTests} shared test(s))`,
    `- **New External Origins:** ${receipt.traceDelta.newExternalOrigins.join(', ') || 'none'}`,
    `- **Receipt SHA-256:** \`${receipt.receiptSha256?.slice(0, 16) ?? 'n/a'}\``,
    '',
  ];

  if (receipt.findings.length === 0) {
    lines.push('No contract regressions, auth drops, side-effect spikes, or weak guard tests detected.');
  } else {
    lines.push('### Findings');
    for (const f of receipt.findings) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      lines.push(`- **[${f.severity.toUpperCase()}] \`${f.code}\`** (${loc}): ${f.message}`);
      lines.push(`  - *Evidence:* ${f.evidence}`);
    }
  }

  return lines.join('\n');
}
