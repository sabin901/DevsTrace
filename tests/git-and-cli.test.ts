import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/cli.js';
import { parseUnifiedDiffHunks, validateGitRef } from '../src/git.js';

describe('git & cli hardening', () => {
  it('parses deleted files and ignores literal "++ b/" lines inside hunks', () => {
    const diff = [
      'diff --git a/src/old.ts b/src/old.ts',
      'deleted file mode 100644',
      '--- a/src/old.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-export const a = 1;',
      '-export const b = 2;',
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,0 +1,2 @@',
      '+++ b/fake-file-hijack',
      '+export const x = 1;',
    ].join('\n');

    const hunks = parseUnifiedDiffHunks(diff);
    const oldEntry = hunks.find((h) => h.file === 'src/old.ts');
    const appEntry = hunks.find((h) => h.file === 'src/app.ts');

    expect(oldEntry?.status).toBe('deleted');
    expect(oldEntry?.removedLines.has(1)).toBe(true);
    expect(appEntry?.status).toBe('modified');
    expect(appEntry?.addedLines.has(1)).toBe(true);
    expect(hunks.some((h) => h.file === 'fake-file-hijack')).toBe(false);
  });

  it('rejects git flag injection in validateGitRef', () => {
    expect(() => validateGitRef('--output=/tmp/evil')).toThrow();
    expect(() => validateGitRef('main..HEAD')).toThrow();
    expect(validateGitRef('main')).toBe('main');
  });

  it('parses --help, --version, and rejects missing flag values', () => {
    expect(parseArgs(['node', 'cli.js', '--help']).command).toBe('help');
    expect(parseArgs(['node', 'cli.js', '-v']).command).toBe('version');
    expect(() => parseArgs(['node', 'cli.js', 'check', '--base'])).toThrow();
    expect(() => parseArgs(['node', 'cli.js', 'bogus'])).toThrow();
  });
});
