import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  analyzeSurface,
  diffSurfaces,
  extractDiffMutationTargets,
  resolveCrossFileAuthHelpers,
} from './ast-analyzer.js';
import {
  cleanGitEnv,
  getChangedHunks,
  getRepoRoot,
  readFileAtRef,
  resolveEffectiveBase,
  runGit,
  assertGitRefExists,
} from './git.js';
import { findNearestNodeModules, resolveVitestEntry, runTargetedMutations } from './mutator.js';
import { loadPolicy } from './policy.js';
import { buildReceipt, compareTraces } from './receipt.js';
import type {
  BoundaryFinding,
  MutationResult,
  MutationTarget,
  TraceOutcome,
  TraceSnapshot,
  VerificationReceipt,
} from './types.js';

const execFileAsync = promisify(execFile);

export interface VerifyOptions {
  cwd: string;
  baseRef: string;
  headRef?: string;
  skipTraces?: boolean;
  skipMutations?: boolean;
}

function isTestFile(file: string): boolean {
  const posix = file.replace(/\\/g, '/');
  return (
    /\.(test|spec)\.(ts|tsx|js|jsx|mts|mjs|cts|cjs)$/.test(posix) ||
    /(^|\/)(__tests__|tests|test)\//.test(posix)
  );
}

function mergeTraceFile(tracePath: string): TraceSnapshot | null {
  if (!fs.existsSync(tracePath)) return null;
  const merged: TraceSnapshot = {
    httpCalls: [],
    sqlQueries: [],
    totalSqlQueries: 0,
    fsWrites: 0,
    processSpawns: 0,
    perTest: {},
  };
  const lines = fs.readFileSync(tracePath, 'utf8').split('\n').filter(Boolean);
  for (const line of lines) {
    try {
      const snap = JSON.parse(line) as TraceSnapshot;
      merged.httpCalls.push(...(snap.httpCalls ?? []));
      merged.totalSqlQueries += snap.totalSqlQueries ?? 0;
      merged.fsWrites += snap.fsWrites ?? 0;
      merged.processSpawns += snap.processSpawns ?? 0;
      for (const q of snap.sqlQueries ?? []) {
        const existing = merged.sqlQueries.find((m) => m.operation === q.operation && m.table === q.table);
        if (existing) existing.count += q.count;
        else merged.sqlQueries.push({ ...q });
      }
      if (snap.perTest) {
        for (const [name, counts] of Object.entries(snap.perTest)) {
          const prev = merged.perTest![name] ?? { sqlQueries: 0, httpCalls: 0 };
          merged.perTest![name] = {
            sqlQueries: prev.sqlQueries + (counts.sqlQueries ?? 0),
            httpCalls: prev.httpCalls + (counts.httpCalls ?? 0),
          };
        }
      }
    } catch {
      // Ignore malformed/partial NDJSON lines
    }
  }
  return merged;
}

function findExistingVitestConfig(cwd: string): string | null {
  for (const name of [
    'vitest.config.ts',
    'vitest.config.mts',
    'vitest.config.js',
    'vitest.config.mjs',
    'vite.config.ts',
    'vite.config.mts',
    'vite.config.js',
    'vite.config.mjs',
  ]) {
    const candidate = path.join(cwd, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolvePkgFromCwd(cwd: string, pkgSubpath: string): string | null {
  let dir = path.resolve(cwd);
  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        return createRequire(pkgPath).resolve(pkgSubpath);
      } catch {
        // continue
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function runTracedTests(cwd: string, changedFiles: string[]): Promise<TraceOutcome> {
  if (changedFiles.length === 0) {
    return { status: 'unavailable', reason: 'No analyzable source files changed.' };
  }
  const vitestEntry = resolveVitestEntry(cwd);
  if (!vitestEntry) {
    return { status: 'unavailable', reason: 'Vitest not found in node_modules.' };
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const localHook = path.resolve(here, 'trace-hook.js');
  const distHook = path.resolve(here, '../dist/trace-hook.js');
  const traceHookPath = fs.existsSync(localHook) ? localHook : distHook;
  if (!fs.existsSync(traceHookPath)) {
    return { status: 'unavailable', reason: 'DiffProof trace-hook.js not built.' };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devstrace-run-'));
  const tmpTrace = path.join(tmpDir, 'trace.ndjson');
  const setupPath = path.join(tmpDir, 'setup.mjs');
  const configPath = path.join(tmpDir, 'vitest.config.mjs');

  try {
    const setupCode = [
      `import fs from 'node:fs';`,
      `import { afterAll, afterEach, beforeEach } from 'vitest';`,
      `import { installDiagnosticsHook, beginTestTrace, endTestTrace, getTraceSnapshot, resetTraceSnapshot } from ${JSON.stringify(pathToFileURL(traceHookPath).href)};`,
      `installDiagnosticsHook();`,
      `beforeEach((ctx) => { beginTestTrace(ctx.task?.name ?? 'unknown'); });`,
      `afterEach(() => { endTestTrace(); });`,
      `afterAll(() => {`,
      `  fs.appendFileSync(${JSON.stringify(tmpTrace)}, JSON.stringify(getTraceSnapshot()) + '\\n', 'utf8');`,
      `  resetTraceSnapshot();`,
      `});`,
    ].join('\n');
    fs.writeFileSync(setupPath, setupCode, 'utf8');

    const existingCfg = findExistingVitestConfig(cwd);
    const vitestCfgPkg = resolvePkgFromCwd(cwd, 'vitest/config');
    const vitePkg = resolvePkgFromCwd(cwd, 'vite');
    let configCode = `export default { test: { setupFiles: [${JSON.stringify(setupPath)}] } };`;
    if (existingCfg && vitestCfgPkg && vitePkg) {
      configCode = [
        `import { mergeConfig } from ${JSON.stringify(pathToFileURL(vitestCfgPkg).href)};`,
        `import { loadConfigFromFile } from ${JSON.stringify(pathToFileURL(vitePkg).href)};`,
        `export default async (env) => {`,
        `  const loaded = await loadConfigFromFile({ command: 'serve', mode: env?.mode ?? 'test' }, ${JSON.stringify(existingCfg)}, ${JSON.stringify(cwd)});`,
        `  return mergeConfig(loaded?.config ?? {}, { test: { setupFiles: [${JSON.stringify(setupPath)}] } });`,
        `};`,
      ].join('\n');
    }
    fs.writeFileSync(configPath, configCode, 'utf8');

    await execFileAsync(
      process.execPath,
      [vitestEntry, 'related', '--run', '--passWithNoTests', '--config', configPath, ...changedFiles],
      {
        cwd,
        env: cleanGitEnv(process.env),
        timeout: 45_000,
        maxBuffer: 16 * 1024 * 1024,
      }
    );

    const snap = mergeTraceFile(tmpTrace);
    if (!snap) {
      return { status: 'unavailable', reason: 'No related tests executed to produce a trace.' };
    }
    return { status: 'ok', snapshot: snap };
  } catch (err: unknown) {
    const snap = mergeTraceFile(tmpTrace);
    if (snap) return { status: 'ok', snapshot: snap };
    const msg = err instanceof Error ? err.message : String(err);
    return { status: 'failed', reason: msg };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // ignore cleanup error
    }
  }
}

function linkNodeModulesIntoWorktree(sourceCwd: string, worktreeDir: string): void {
  const nearestNm = findNearestNodeModules(sourceCwd);
  const targetNm = path.join(worktreeDir, 'node_modules');
  if (nearestNm && !fs.existsSync(targetNm)) {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(nearestNm, targetNm, linkType);
  }
}

async function withDetachedWorktree<T>(
  repoRoot: string,
  ref: string,
  fn: (worktreeDir: string) => Promise<T>
): Promise<T> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devstrace-wt-'));
  try {
    await runGit(repoRoot, ['worktree', 'add', '--detach', '--', tmpDir, ref]);
    linkNodeModulesIntoWorktree(repoRoot, tmpDir);
    return await fn(tmpDir);
  } finally {
    try {
      await runGit(repoRoot, ['worktree', 'remove', '--force', tmpDir]);
    } catch {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Copy uncommitted working-tree changes into a detached worktree at `HEAD`
 * so mutations NEVER touch the user's live workspace files on disk.
 */
async function overlayWorkingTreeIntoWorktree(
  repoRoot: string,
  worktreeDir: string,
  files: string[]
): Promise<void> {
  for (const rel of files) {
    const src = path.join(repoRoot, rel);
    const dst = path.join(worktreeDir, rel);
    if (fs.existsSync(src) && !fs.lstatSync(src).isSymbolicLink()) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    } else if (!fs.existsSync(src) && fs.existsSync(dst)) {
      fs.unlinkSync(dst);
    }
  }
}

function resolveImportCandidates(fromFile: string, specifier: string): string[] {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile.replace(/\\/g, '/')), specifier));
  const stripped = base.replace(/\.(js|jsx|mjs|cjs)$/, '');
  return [
    base,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.js`,
    `${stripped}/index.ts`,
    `${stripped}/index.js`,
  ];
}

async function resolveHelpersForRef(
  repoRoot: string,
  fromFile: string,
  source: string,
  ref?: string
): Promise<Set<string>> {
  const cache = new Map<string, string | null>();
  // Preload relative imports synchronously via a small two-step lookup
  const candidatesBySpec = new Map<string, { path: string; content: string } | null>();
  const importRegex = /from\s+['"](\.[^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = importRegex.exec(source)) !== null) {
    const spec = m[1];
    if (candidatesBySpec.has(spec)) continue;
    let loaded: { path: string; content: string } | null = null;
    for (const cand of resolveImportCandidates(fromFile, spec)) {
      let content = cache.get(cand);
      if (content === undefined) {
        if (ref) {
          content = await readFileAtRef(repoRoot, ref, cand);
        } else {
          const abs = path.join(repoRoot, cand);
          content = fs.existsSync(abs) && !fs.lstatSync(abs).isSymbolicLink() ? fs.readFileSync(abs, 'utf8') : null;
        }
        cache.set(cand, content);
      }
      if (content !== null) {
        loaded = { path: cand, content };
        break;
      }
    }
    candidatesBySpec.set(spec, loaded);
  }
  return resolveCrossFileAuthHelpers(fromFile, source, (spec) => candidatesBySpec.get(spec) ?? null);
}

/**
 * Run full deterministic behavioral verification on a git diff (async, isolated, never mutating live cwd).
 */
export async function verifyDiff(options: VerifyOptions): Promise<VerificationReceipt> {
  const totalStart = Date.now();
  const repoRoot = await getRepoRoot(options.cwd);
  const policy = loadPolicy(repoRoot);
  const effectiveBaseSha = await resolveEffectiveBase(repoRoot, options.baseRef, options.headRef);
  const headSha = options.headRef ? await assertGitRefExists(repoRoot, options.headRef) : undefined;

  const hunks = await getChangedHunks(repoRoot, effectiveBaseSha, headSha);
  const filteredHunks = hunks.filter(
    (h) => !policy.ignorePaths.some((prefix) => h.file.startsWith(prefix))
  );
  const sourceHunks = filteredHunks.filter((h) => !isTestFile(h.file));
  const testHunks = filteredHunks.filter((h) => isTestFile(h.file));

  const astStart = Date.now();
  const staticFindings: BoundaryFinding[] = [];
  const mutationTargets: MutationTarget[] = [];
  const baseExistingFiles: string[] = [];
  const headExistingFiles: string[] = [];

  for (const hunk of sourceHunks) {
    const baseLookupPath = hunk.oldFile ?? hunk.file;
    const baseCode = await readFileAtRef(repoRoot, effectiveBaseSha, baseLookupPath);
    if (baseCode !== null) baseExistingFiles.push(baseLookupPath);

    let headCode: string | null = null;
    if (hunk.status !== 'deleted') {
      if (headSha) {
        headCode = await readFileAtRef(repoRoot, headSha, hunk.file);
      } else {
        const abs = path.join(repoRoot, hunk.file);
        if (fs.existsSync(abs) && !fs.lstatSync(abs).isSymbolicLink()) {
          headCode = fs.readFileSync(abs, 'utf8');
        }
      }
      if (headCode !== null) headExistingFiles.push(hunk.file);
    }

    const baseHelpers =
      baseCode !== null ? await resolveHelpersForRef(repoRoot, baseLookupPath, baseCode, effectiveBaseSha) : undefined;
    const headHelpers =
      headCode !== null ? await resolveHelpersForRef(repoRoot, hunk.file, headCode, headSha) : undefined;

    const baseSurface = baseCode !== null ? analyzeSurface(baseLookupPath, baseCode, policy, baseHelpers) : null;
    const headSurface = headCode !== null ? analyzeSurface(hunk.file, headCode, policy, headHelpers) : null;
    staticFindings.push(...diffSurfaces(hunk.file, baseSurface, headSurface, policy));

    if (!options.skipMutations && headCode !== null) {
      mutationTargets.push(...extractDiffMutationTargets(hunk.file, headCode, hunk.addedLines));
    }
  }
  const astMs = Date.now() - astStart;

  const diagnostics: string[] = [];
  const traceStart = Date.now();
  let baseOutcome: TraceOutcome = { status: 'unavailable', reason: 'Skipped via --skip-traces' };
  let headOutcome: TraceOutcome = { status: 'unavailable', reason: 'Skipped via --skip-traces' };

  if (!options.skipTraces) {
    const headPromise = headSha
      ? withDetachedWorktree(repoRoot, headSha, (wt) => runTracedTests(wt, headExistingFiles))
      : runTracedTests(repoRoot, headExistingFiles);
    const basePromise = withDetachedWorktree(repoRoot, effectiveBaseSha, (wt) =>
      runTracedTests(wt, baseExistingFiles)
    );
    [headOutcome, baseOutcome] = await Promise.all([headPromise, basePromise]);
  }
  const tracesMs = Date.now() - traceStart;
  const traceComparison = compareTraces(baseOutcome, headOutcome);

  const mutStart = Date.now();
  let mutationResults: MutationResult[] = [];
  if (!options.skipMutations && mutationTargets.length > 0) {
    const targetRef = headSha ?? 'HEAD';
    const mutOutcome = await withDetachedWorktree(repoRoot, targetRef, async (wt) => {
      if (!headSha) {
        const allChanged = [...sourceHunks, ...testHunks].map((h) => h.file);
        await overlayWorkingTreeIntoWorktree(repoRoot, wt, allChanged);
      }
      return runTargetedMutations(wt, mutationTargets, undefined, policy.maxMutants);
    });
    mutationResults = mutOutcome.results;
    if (mutOutcome.baselineError) diagnostics.push(mutOutcome.baselineError);
    if (mutOutcome.skippedCount > 0) {
      diagnostics.push(`Skipped ${mutOutcome.skippedCount} mutant(s) due to maxMutants=${policy.maxMutants}`);
    }
  }
  const mutationsMs = Date.now() - mutStart;

  return buildReceipt({
    baseRef: options.baseRef,
    headRef: options.headRef ?? 'WORKTREE',
    filesChanged: sourceHunks.length,
    staticFindings,
    mutationResults,
    traceComparison,
    execution: {
      tracesExecuted: baseOutcome.status === 'ok' && headOutcome.status === 'ok',
      mutationsExecuted: !options.skipMutations && mutationTargets.length > 0,
      diagnostics,
    },
    timingsMs: {
      total: Date.now() - totalStart,
      ast: astMs,
      traces: tracesMs,
      mutations: mutationsMs,
    },
  });
}
