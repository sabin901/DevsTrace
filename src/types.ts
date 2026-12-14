/**
 * Shared types for DevsTrace deterministic behavioral verification.
 */

export interface ChangedFileHunk {
  file: string;
  oldFile?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  addedLines: Set<number>;
  removedLines: Set<number>;
}

export interface RouteInfo {
  receiver?: string;
  method: string;
  path: string;
  guards: string[];
  line: number;
}

export interface SurfaceSummary {
  exports: string[];
  routes: RouteInfo[];
  authChecks: string[];
  /** Per-handler auth checks for Next.js App Router / exported handlers / NestJS methods */
  handlerAuthMap: Record<string, string[]>;
  /** ORM/SQL query calls and whether a tenant/org predicate was present */
  ormQueries: Array<{ call: string; hasTenantFilter: boolean; line: number }>;
  /** Deterministic AST invariant violations (e.g. float math on money) */
  invariantViolations: Array<{ rule: string; line: number; evidence: string }>;
  dangerousSinks: Array<{ sink: string; line: number }>;
  parseErrors: string[];
}

export interface MutationTarget {
  id: string;
  file: string;
  line: number;
  start: number;
  end: number;
  kind: 'auth-guard' | 'boundary' | 'throw-guard' | 'conditional' | 'logical';
  originalText: string;
  mutatedText: string;
  displayMutatedText: string;
  description: string;
}

export interface MutationResult {
  target: MutationTarget;
  status: 'killed' | 'survived' | 'error' | 'timeout' | 'skipped';
  durationMs: number;
  reason?: string;
}

export interface TraceSnapshot {
  httpCalls: Array<{ method: string; origin: string; path: string }>;
  sqlQueries: Array<{ operation: string; table: string; count: number }>;
  totalSqlQueries: number;
  fsWrites: number;
  processSpawns: number;
  /** Optional per-test breakdown keyed by test name for normalized N+1 comparison */
  perTest?: Record<string, { sqlQueries: number; httpCalls: number }>;
}

export type TraceOutcome =
  | { status: 'ok'; snapshot: TraceSnapshot }
  | { status: 'unavailable' | 'failed'; reason: string };

export interface BoundaryFinding {
  severity: 'critical' | 'warning' | 'info';
  code:
    | 'AUTH_GUARD_DROPPED'
    | 'ORM_TENANCY_MISSING'
    | 'AST_RULE_VIOLATION'
    | 'DANGEROUS_SINK_ADDED'
    | 'ROUTE_CONTRACT_CHANGED'
    | 'EXPORT_CHANGED'
    | 'SQL_N_PLUS_ONE'
    | 'NEW_EXTERNAL_ORIGIN'
    | 'NEW_PROCESS_SPAWN'
    | 'TESTING_THEATER'
    | 'PARSE_ERROR'
    | 'TRACE_UNAVAILABLE'
    | 'RUNNER_ERROR';
  file: string;
  line?: number;
  message: string;
  evidence: string;
}

export interface VerificationReceipt {
  schemaVersion: '1.2.0';
  predicateType: 'https://devstrace.dev/verification-receipt/v1';
  ruleVersion: 'devstrace-core-v1';
  baseRef: string;
  headRef: string;
  passed: boolean;
  summary: {
    filesChanged: number;
    criticalFindings: number;
    warnings: number;
    mutantsTested: number;
    mutantsKilled: number;
    mutantsSurvived: number;
    mutantsErrored: number;
  };
  execution: {
    tracesExecuted: boolean;
    mutationsExecuted: boolean;
    diagnostics: string[];
  };
  timingsMs: {
    total: number;
    ast: number;
    traces: number;
    mutations: number;
  };
  findings: BoundaryFinding[];
  traceDelta: {
    baseSqlQueries: number | null;
    headSqlQueries: number | null;
    comparedTests: number;
    newExternalOrigins: string[];
    newFsWrites: number;
    newProcessSpawns: number;
  };
  receiptSha256?: string;
  generatedAt: string;
}
