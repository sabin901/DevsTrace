import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChangedFileHunk } from './types.js';

const execFileAsync = promisify(execFile);

const JS_TS_EXT_RE = /\.(ts|tsx|js|jsx|mts|mjs|cts|cjs)$/;
const DTS_EXT_RE = /\.d\.(ts|mts|cts)$/;

export function isAnalyzableSourceFile(file: string): boolean {
  return JS_TS_EXT_RE.test(file) && !DTS_EXT_RE.test(file);
}

/**
 * Validate a git ref to prevent flag injection or malformed revisions.
 */
export function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid git ref: "${ref}"`);
  }
  return trimmed;
}

async function execGit(args: string[], cwd?: string, trimTrailing = true): Promise<string> {
  const envBin = process.env.DEVSTRACE_GIT_BIN;
  const bins: string[] = [];
  if (envBin && path.isAbsolute(envBin)) {
    bins.push(envBin);
  }
  bins.push('git');
  if (process.platform !== 'win32') {
    bins.push('/usr/bin/git');
  }

  let lastErr: unknown;
  for (const bin of bins) {
    try {
      const { stdout } = await execFileAsync(bin, args, {
        cwd,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      });
      return trimTrailing ? stdout.trimEnd() : stdout;
    } catch (err: unknown) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'ENOENT') continue;
      throw err;
    }
  }
  throw lastErr;
}

export async function runGit(cwd: string, args: string[]): Promise<string> {
  return execGit(args, cwd, true);
}

export async function getRepoRoot(cwd: string): Promise<string> {
  try {
    const root = await runGit(cwd, ['rev-parse', '--show-toplevel']);
    return fs.realpathSync(root.trim());
  } catch {
    throw new Error(`Directory is not inside a git repository: ${cwd}`);
  }
}

export async function resolveDefaultBaseRef(cwd: string): Promise<string> {
  const status = await runGit(cwd, ['status', '--porcelain']);
  if (status.trim().length > 0) return 'HEAD';

  for (const candidate of ['main', 'master']) {
    try {
      await runGit(cwd, ['rev-parse', '--verify', '--end-of-options', `${candidate}^{commit}`]);
      return candidate;
    } catch {
      // try next
    }
  }
  return 'HEAD';
}

/**
 * Verify that `ref` resolves to a commit in git and is not missing due to shallow clone.
 */
export async function assertGitRefExists(cwd: string, ref: string): Promise<string> {
  const safeRef = validateGitRef(ref);
  try {
    return await runGit(cwd, ['rev-parse', '--verify', '--end-of-options', `${safeRef}^{commit}`]);
  } catch {
    let isShallow = 'false';
    try {
      isShallow = (await runGit(cwd, ['rev-parse', '--is-shallow-repository'])).trim();
    } catch {
      throw new Error(`Directory is not a valid git repository: ${cwd}`);
    }
    if (isShallow === 'true') {
      throw new Error(
        `Git ref "${safeRef}" not found because repository is a shallow clone. Re-checkout with fetch-depth: 0.`
      );
    }
    throw new Error(`Git ref "${safeRef}" could not be resolved in ${cwd}.`);
  }
}

/**
 * Resolve effective base commit SHA (merge-base when comparing two refs, or resolved baseRef).
 */
export async function resolveEffectiveBase(cwd: string, baseRef: string, headRef?: string): Promise<string> {
  const baseSha = await assertGitRefExists(cwd, baseRef);
  if (!headRef) return baseSha;
  const headSha = await assertGitRefExists(cwd, headRef);
  try {
    const mergeBase = await runGit(cwd, ['merge-base', '--', baseSha, headSha]);
    return mergeBase.trim() || baseSha;
  } catch {
    return baseSha;
  }
}

/**
 * Read a file at a specific git revision without stripping trailing newlines.
 */
export async function readFileAtRef(cwd: string, ref: string, relPath: string): Promise<string | null> {
  const safeRef = validateGitRef(ref);
  try {
    const posixPath = relPath.split(path.sep).join('/');
    return await execGit(['show', `${safeRef}:${posixPath}`], cwd, false);
  } catch {
    return null;
  }
}

/**
 * Parse `git diff -U0` output safely, tracking hunk line counts so source lines
 * beginning with `++ b/` cannot hijack file state, and handling deletions/renames.
 */
export function parseUnifiedDiffHunks(diffText: string): ChangedFileHunk[] {
  const results = new Map<string, ChangedFileHunk>();
  let currentFile: string | null = null;
  let pendingOldFile: string | undefined;
  let remainingOld = 0;
  let remainingNew = 0;

  const ensureEntry = (file: string, status: ChangedFileHunk['status'], oldFile?: string): ChangedFileHunk => {
    const existing = results.get(file);
    if (existing) return existing;
    const entry: ChangedFileHunk = {
      file,
      oldFile,
      status,
      addedLines: new Set<number>(),
      removedLines: new Set<number>(),
    };
    results.set(file, entry);
    return entry;
  };

  for (const line of diffText.split('\n')) {
    if (remainingOld > 0 || remainingNew > 0) {
      if (line.startsWith('-')) {
        remainingOld = Math.max(0, remainingOld - 1);
        continue;
      }
      if (line.startsWith('+')) {
        remainingNew = Math.max(0, remainingNew - 1);
        continue;
      }
      if (line.startsWith('\\')) {
        continue;
      }
      // Unexpected end of hunk
      remainingOld = 0;
      remainingNew = 0;
    }

    if (line.startsWith('diff --git ')) {
      currentFile = null;
      pendingOldFile = undefined;
      continue;
    }

    if (line.startsWith('rename from ')) {
      pendingOldFile = line.slice('rename from '.length).trim();
      continue;
    }

    if (line.startsWith('rename to ')) {
      const newName = line.slice('rename to '.length).trim();
      currentFile = newName;
      ensureEntry(newName, 'renamed', pendingOldFile);
      continue;
    }

    if (line.startsWith('--- ')) {
      const oldPath = line.slice(4).trim();
      if (oldPath.startsWith('a/')) pendingOldFile = oldPath.slice(2);
      else if (oldPath === '/dev/null') pendingOldFile = undefined;
      continue;
    }

    if (line.startsWith('+++ ')) {
      const newPath = line.slice(4).trim();
      if (newPath === '/dev/null') {
        if (pendingOldFile) {
          currentFile = pendingOldFile;
          ensureEntry(pendingOldFile, 'deleted');
        } else {
          currentFile = null;
        }
      } else if (newPath.startsWith('b/')) {
        currentFile = newPath.slice(2);
        const status: ChangedFileHunk['status'] = pendingOldFile
          ? pendingOldFile !== currentFile
            ? 'renamed'
            : 'modified'
          : 'added';
        ensureEntry(currentFile, status, status === 'renamed' ? pendingOldFile : undefined);
      }
      continue;
    }

    if (line.startsWith('@@ ') && currentFile) {
      const match = /@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) continue;

      const oldStart = Number(match[1]);
      const oldCount = match[2] !== undefined ? Number(match[2]) : 1;
      const newStart = Number(match[3]);
      const newCount = match[4] !== undefined ? Number(match[4]) : 1;

      const entry = results.get(currentFile)!;
      for (let i = 0; i < oldCount; i++) {
        entry.removedLines.add(oldStart + i);
      }
      for (let i = 0; i < newCount; i++) {
        entry.addedLines.add(newStart + i);
      }
      remainingOld = oldCount;
      remainingNew = newCount;
    }
  }

  return Array.from(results.values());
}

/**
 * Compute changed source files and hunks relative to `repoRoot`.
 */
export async function getChangedHunks(
  repoRoot: string,
  effectiveBaseSha: string,
  headSha?: string
): Promise<ChangedFileHunk[]> {
  const gitCfg = [
    '-c', 'diff.noprefix=false',
    '-c', 'diff.mnemonicPrefix=false',
    '-c', 'core.quotePath=false',
  ];
  const diffArgs = headSha
    ? [...gitCfg, 'diff', '--no-color', '-U0', '--end-of-options', effectiveBaseSha, headSha]
    : [...gitCfg, 'diff', '--no-color', '-U0', '--end-of-options', effectiveBaseSha];

  const diffText = await runGit(repoRoot, diffArgs);
  const hunks = parseUnifiedDiffHunks(diffText);

  if (!headSha) {
    const untracked = await runGit(repoRoot, ['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard']);
    for (const file of untracked.split('\n').filter(Boolean)) {
      if (isAnalyzableSourceFile(file) && !hunks.some((h) => h.file === file)) {
        const abs = path.join(repoRoot, file);
        if (!fs.existsSync(abs) || fs.lstatSync(abs).isSymbolicLink()) continue;
        const lineCount = fs.readFileSync(abs, 'utf8').split('\n').length;
        const addedLines = new Set<number>();
        for (let i = 1; i <= lineCount; i++) addedLines.add(i);
        hunks.push({ file, status: 'added', addedLines, removedLines: new Set<number>() });
      }
    }
  }

  return hunks.filter((h) => isAnalyzableSourceFile(h.file));
}

/**
 * Clean environment variables that break Vitest/Git inside linked worktrees.
 */
export function cleanGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy = { ...env };
  delete copy.GIT_DIR;
  delete copy.GIT_WORK_TREE;
  delete copy.GIT_INDEX_FILE;
  return copy;
}
