import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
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

/**
 * Walk upward from `startDir` to find `vitest/vitest.mjs` (supports hoisted monorepos & Windows).
 */
export function resolveVitestEntry(startDir: string): string | null {
  let dir = path.resolve(startDir);
  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const req = createRequire(pkgPath);
        return req.resolve('vitest/vitest.mjs');
      } catch {
        // continue upward
      }
    }
    const direct = path.join(dir, 'node_modules', 'vitest', 'vitest.mjs');
    if (fs.existsSync(direct)) return direct;

    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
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
 * Run Vitest related tests using Node directly (safe on Windows, macOS, Linux without shell shims).
 */
export async function runVitestRelated(
  cwd: string,
  changedFiles: string[],
  timeoutMs = 30_000
): Promise<TestRunOutcome> {
  const start = Date.now();
  const vitestEntry = resolveVitestEntry(cwd);
  if (!vitestEntry) {
    return {
      status: 'error',
      durationMs: Date.now() - start,
      reason: 'Vitest not found in node_modules (monorepo or local).',
    };
  }

  try {
    await execFileAsync(
      process.execPath,
      [vitestEntry, 'related', '--run', '--passWithNoTests', ...changedFiles],
      {
        cwd,
        env: cleanGitEnv(process.env),
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      }
    );
    return { status: 'passed', durationMs: Date.now() - start };
  } catch (err: unknown) {
    const e = err as { code?: string | number; killed?: boolean; signal?: string; stderr?: string; message?: string };
    const durationMs = Date.now() - start;
    if (e.killed || e.signal === 'SIGTERM') {
      return { status: 'timeout', durationMs, reason: `Vitest timed out after ${timeoutMs}ms` };
    }
    if (typeof e.code === 'number' && e.code !== 0) {
      return { status: 'failed', durationMs };
    }
    return {
      status: 'error',
      durationMs,
      reason: e.stderr?.trim() || e.message || 'Unknown Vitest execution error',
    };
  }
}

export function applySpanPatch(source: string, target: MutationTarget): string {
  return `${source.slice(0, target.start)}${target.mutatedText}${source.slice(target.end)}`;
}

/**
 * Run targeted guard/boundary mutations safely inside an isolated workspace directory (`isolatedCwd`),
 * verifying an unmutated baseline first so broken test suites never count as killed mutants.
 */
export async function runTargetedMutations(
  isolatedCwd: string,
  targets: MutationTarget[],
  runTests: AsyncTestRunnerFn = runVitestRelated
): Promise<{ results: MutationResult[]; baselineError?: string }> {
  if (targets.length === 0) return { results: [] };

  const uniqueFiles = Array.from(new Set(targets.map((t) => t.file)));
  const baseline = await runTests(isolatedCwd, uniqueFiles);
  if (baseline.status !== 'passed') {
    const reason =
      baseline.status === 'failed'
        ? 'Baseline test suite failed before mutations; cannot distinguish killed mutants.'
        : baseline.reason ?? `Baseline test run ${baseline.status}`;
    return {
      baselineError: reason,
      results: targets.map((target) => ({
        target,
        status: 'error',
        durationMs: 0,
        reason,
      })),
    };
  }

  const results: MutationResult[] = [];
  const targetsByFile = new Map<string, MutationTarget[]>();
  for (const t of targets) {
    const list = targetsByFile.get(t.file) ?? [];
    list.push(t);
    targetsByFile.set(t.file, list);
  }

  for (const [relFile, fileTargets] of targetsByFile.entries()) {
    const absFile = path.join(isolatedCwd, relFile);
    if (!fs.existsSync(absFile)) continue;
    const original = fs.readFileSync(absFile, 'utf8');

    for (const target of fileTargets) {
      const started = Date.now();
      const patched = applySpanPatch(original, target);
      try {
        fs.writeFileSync(absFile, patched, 'utf8');
        const outcome = await runTests(isolatedCwd, [relFile]);
        const status: MutationResult['status'] =
          outcome.status === 'passed'
            ? 'survived'
            : outcome.status === 'failed'
              ? 'killed'
              : outcome.status;
        results.push({
          target,
          status,
          durationMs: Date.now() - started,
          reason: outcome.reason,
        });
      } catch (err: unknown) {
        results.push({
          target,
          status: 'error',
          durationMs: Date.now() - started,
          reason: err instanceof Error ? err.message : String(err),
        });
      } finally {
        fs.writeFileSync(absFile, original, 'utf8');
      }
    }
  }

  return { results };
}
