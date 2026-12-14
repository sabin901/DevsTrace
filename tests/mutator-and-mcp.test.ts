import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDevsTraceMcpServer, validateWorkspacePath } from '../src/mcp.js';
import { runTargetedMutations } from '../src/mutator.js';
import type { MutationTarget } from '../src/types.js';

describe('mutator & mcp safety', () => {
  it('never marks baseline failure or timeout as killed mutants and always restores file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diffproof-mut-'));
    const file = path.join(dir, 'guard.ts');
    const original = 'export function f(a: boolean) { if (!a) return false; return true; }\n';
    fs.writeFileSync(file, original, 'utf8');

    const target: MutationTarget = {
      id: 'guard.ts:1:1',
      file: 'guard.ts',
      line: 1,
      start: original.indexOf('!a'),
      end: original.indexOf('!a') + 2,
      kind: 'auth-guard',
      originalText: '!a',
      mutatedText: 'false',
      displayMutatedText: 'false',
      description: 'bypass auth guard',
    };

    try {
      const baselineFailed = await runTargetedMutations(dir, [target], async () => ({
        status: 'failed',
        durationMs: 5,
      }));
      expect(baselineFailed.baselineError).toBeDefined();
      expect(baselineFailed.results[0].status).toBe('error');

      let calls = 0;
      const timedOut = await runTargetedMutations(dir, [target], async () => {
        calls += 1;
        return calls === 1
          ? { status: 'passed', durationMs: 5 }
          : { status: 'timeout', durationMs: 30000, reason: 'Timed out' };
      });
      expect(timedOut.results[0].status).toBe('timeout');
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs multiple mutants across bounded parallel workers and restores files cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devstrace-par-'));
    const file = path.join(dir, 'calc.ts');
    const original = 'export function f(a: number, b: number) { return a > 0 && b < 10; }\n';
    fs.writeFileSync(file, original, 'utf8');

    const targets: MutationTarget[] = [
      {
        id: '1',
        file: 'calc.ts',
        line: 1,
        start: original.indexOf('>'),
        end: original.indexOf('>') + 1,
        kind: 'boundary',
        originalText: 'a > 0',
        mutatedText: '>=',
        displayMutatedText: 'a >= 0',
        description: 'flip >',
      },
      {
        id: '2',
        file: 'calc.ts',
        line: 1,
        start: original.indexOf('<'),
        end: original.indexOf('<') + 1,
        kind: 'boundary',
        originalText: 'b < 10',
        mutatedText: '<=',
        displayMutatedText: 'b <= 10',
        description: 'flip <',
      },
    ];

    try {
      let runIdx = 0;
      const out = await runTargetedMutations(
        dir,
        targets,
        async () => {
          runIdx += 1;
          return runIdx === 1 ? { status: 'passed', durationMs: 2 } : { status: 'failed', durationMs: 2 };
        },
        10,
        2
      );
      expect(out.results).toHaveLength(2);
      expect(out.results.every((r) => r.status === 'killed')).toBe(true);
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces workspace allowlist in MCP validateWorkspacePath and initializes McpServer', () => {
    const cwd = process.cwd();
    expect(validateWorkspacePath(cwd, cwd)).toBe(fs.realpathSync(cwd));
    expect(() => validateWorkspacePath(os.tmpdir(), cwd)).toThrow(/outside allowed roots/);
    expect(createDevsTraceMcpServer()).toBeDefined();
  });
});
