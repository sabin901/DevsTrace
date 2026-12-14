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

  it('enforces workspace allowlist in MCP validateWorkspacePath and initializes McpServer', () => {
    const cwd = process.cwd();
    expect(validateWorkspacePath(cwd, cwd)).toBe(fs.realpathSync(cwd));
    expect(() => validateWorkspacePath(os.tmpdir(), cwd)).toThrow(/outside allowed roots/);
    expect(createDevsTraceMcpServer()).toBeDefined();
  });
});
