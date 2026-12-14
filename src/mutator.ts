import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { cleanGitEnv } from './git.js';
import type { MutationResult, MutationTarget } from './types.js';

const execFileAsync = promisify(execFile);

export interface TestRunOutcome {
  status: 'passed' | 'failed' | 'timeout' | 'error';
  durationMs: number;
  reason?: string;
}

export type AsyncTestRunnerFn = (cwd: string, changedFiles: string[]) => Promise<TestRunOutcome>;
export type DetectedRunner = { kind: 'vitest' | 'jest'; entry: string } | { kind: 'node-test' } | null;

function resolvePkgSubpathUpward(startDir: string, subpath: string): string | null {
  let dir = path.resolve(startDir);
  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        return createRequire(pkgPath).resolve(subpath);
      } catch {
        // continue upward
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Walk upward from `startDir` to find `vitest/vitest.mjs`.
 */
export function resolveVitestEntry(startDir: string): string | null {
  const resolved = resolvePkgSubpathUpward(startDir, 'vitest/vitest.mjs');
  if (resolved) return resolved;
  let dir = path.resolve(startDir);
  while (true) {
    const direct = path.join(dir, 'node_modules', 'vitest', 'vitest.mjs');
    if (fs.existsSync(direct)) return direct;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Auto-detect supported test runner (`vitest`, `jest`, or `node --test`).
 */
export function detectTestRunner(startDir: string): DetectedRunner {
  const vitestEntry = resolveVitestEntry(startDir);
  if (vitestEntry) return { kind: 'vitest', entry: vitestEntry };

  const jestEntry = resolvePkgSubpathUpward(startDir, 'jest/bin/jest.js');
  if (jestEntry) return { kind: 'jest', entry: jestEntry };

  const pkgPath = path.join(startDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: { test?: string } };
      if (pkg.scripts?.test && /node\s+--test/.test(pkg.scripts.test)) {
        return { kind: 'node-test' };
      }
    } catch {
      // ignore invalid package.json
    }
  }
  return null;
}

/**
 * Walk upward from `startDir` to find the nearest `node_modules` directory.
 */
export function findNearestNodeModules(startDir: string): string | null {
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, 'node_modules');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Run related tests for the detected runner (`vitest`, `jest`, or `node --test`) via Node directly.
 */
export async function runVitestRelated(
  cwd: string,
  changedFiles: string[],
  timeoutMs = 30_000
): Promise<TestRunOutcome> {
  const start = Date.now();
  const runner = detectTestRunner(cwd);
  if (!runner) {
    return {
      status: 'error',
      durationMs: Date.now() - start,
      reason: 'No supported test runner (vitest, jest, or node --test) detected.',
    };
  }

  let args: string[];
  if (runner.kind === 'vitest') {
    args = [runner.entry, 'related', '--run', '--passWithNoTests', ...changedFiles];
  } else if (runner.kind === 'jest') {
    args = [runner.entry, '--findRelatedTests', '--passWithNoTests', ...changedFiles];
  } else {
    args = ['--test'];
  }

  try {
    await execFileAsync(process.execPath, args, {
      cwd,
      env: cleanGitEnv(process.env),
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { status: 'passed', durationMs: Date.now() - start };
  } catch (err: unknown) {
    const e = err as { code?: string | number; killed?: boolean; signal?: string; stderr?: string; message?: string };
    const durationMs = Date.now() - start;
    if (e.killed || e.signal === 'SIGTERM') {
      return { status: 'timeout', durationMs, reason: `Test runner timed out after ${timeoutMs}ms` };
    }
    if (typeof e.code === 'number' && e.code !== 0) {
      return { status: 'failed', durationMs };
    }
    return {
      status: 'error',
      durationMs,
      reason: e.stderr?.trim() || e.message || 'Unknown test runner execution error',
    };
  }
}

export function applySpanPatch(source: string, target: MutationTarget): string {
  return `${source.slice(0, target.start)}${target.mutatedText}${source.slice(target.end)}`;
}

function createWorkerCopy(sourceDir: string): string {
  const workerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devstrace-mutw-'));
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const src = path.join(sourceDir, entry.name);
    const dst = path.join(workerDir, entry.name);
    if (entry.name === 'node_modules') {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(fs.realpathSync(src), dst, linkType);
    } else if (entry.isDirectory()) {
      fs.cpSync(src, dst, { recursive: true });
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
  return workerDir;
}

/**
 * Run targeted guard/boundary mutations safely inside an isolated workspace directory (`isolatedCwd`),
 * verifying an unmutated baseline first, running bounded parallel workers when >1 mutant exists,
 * and capping execution at `maxMutants`.
 */
export async function runTargetedMutations(
  isolatedCwd: string,
  targets: MutationTarget[],
  runTests: AsyncTestRunnerFn = runVitestRelated,
  maxMutants = 25,
  concurrency = Math.min(4, Math.max(1, os.cpus().length))
): Promise<{ results: MutationResult[]; baselineError?: string; skippedCount: number }> {
  if (targets.length === 0) return { results: [], skippedCount: 0 };

  const activeTargets = targets.slice(0, maxMutants);
  const overflowTargets = targets.slice(maxMutants);
  const uniqueFiles = Array.from(new Set(activeTargets.map((t) => t.file)));
  const baseline = await runTests(isolatedCwd, uniqueFiles);

  if (baseline.status !== 'passed') {
    const reason =
      baseline.status === 'failed'
        ? 'Baseline test suite failed before mutations; cannot distinguish killed mutants.'
        : baseline.reason ?? `Baseline test run ${baseline.status}`;
    return {
      baselineError: reason,
      skippedCount: overflowTargets.length,
      results: activeTargets.map((target) => ({
        target,
        status: 'error',
        durationMs: 0,
        reason,
      })),
    };
  }

  const results: MutationResult[] = new Array(activeTargets.length);
  const originals = new Map<string, string>();
  for (const relFile of uniqueFiles) {
    const abs = path.join(isolatedCwd, relFile);
    if (fs.existsSync(abs)) originals.set(relFile, fs.readFileSync(abs, 'utf8'));
  }

  const workerCount = activeTargets.length <= 1 ? 1 : Math.min(concurrency, activeTargets.length);
  let nextIdx = 0;

  const runWorker = async (workerDir: string): Promise<void> => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= activeTargets.length) return;
      const target = activeTargets[idx];
      const original = originals.get(target.file);
      if (original === undefined) {
        results[idx] = { target, status: 'error', durationMs: 0, reason: `File not found: ${target.file}` };
        continue;
      }

      const absFile = path.join(workerDir, target.file);
      const started = Date.now();
      const patched = applySpanPatch(original, target);
      try {
        fs.writeFileSync(absFile, patched, 'utf8');
        const outcome = await runTests(workerDir, [target.file]);
        const status: MutationResult['status'] =
          outcome.status === 'passed'
            ? 'survived'
            : outcome.status === 'failed'
              ? 'killed'
              : outcome.status;
        results[idx] = {
          target,
          status,
          durationMs: Date.now() - started,
          reason: outcome.reason,
        };
      } catch (err: unknown) {
        results[idx] = {
          target,
          status: 'error',
          durationMs: Date.now() - started,
          reason: err instanceof Error ? err.message : String(err),
        };
      } finally {
        fs.writeFileSync(absFile, original, 'utf8');
      }
    }
  };

  if (workerCount === 1) {
    await runWorker(isolatedCwd);
  } else {
    const workerDirs = Array.from({ length: workerCount }, () => createWorkerCopy(isolatedCwd));
    try {
      await Promise.all(workerDirs.map((dir) => runWorker(dir)));
    } finally {
      for (const dir of workerDirs) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        } catch {
          // ignore cleanup error
        }
      }
    }
  }

  for (const skipped of overflowTargets) {
    results.push({
      target: skipped,
      status: 'skipped',
      durationMs: 0,
      reason: `Exceeded maxMutants budget (${maxMutants})`,
    });
  }

  return { results: results.filter(Boolean), skippedCount: overflowTargets.length };
}
