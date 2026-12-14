#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { getRepoRoot, resolveDefaultBaseRef, runGit } from './git.js';
import { resolveVitestEntry } from './mutator.js';
import { formatMarkdownReceipt } from './receipt.js';
import { verifyDiff } from './verify.js';

const VERSION = '0.1.0';

function printHelp(): void {
  console.log(`devstrace v${VERSION}

Usage:
  devstrace check [options]   Verify behavioral diff, auth boundaries, traces, and guard tests
  devstrace doctor [options]  Check git, Node, shallow-clone, and Vitest readiness

Options:
  --base <ref>       Base git ref or SHA (auto-detected if omitted)
  --head <ref>       Head git ref or SHA (defaults to working tree)
  --cwd <path>       Target repository directory (defaults to current directory)
  --json             Output structured VerificationReceipt JSON
  --skip-traces      Skip runtime diagnostics_channel trace comparison
  --skip-mutations   Skip diff-scoped guard/boundary mutation checks
  -h, --help         Show this help message
  -v, --version      Show version`);
}

export interface ParsedCliArgs {
  command: 'check' | 'doctor' | 'help' | 'version';
  baseRef?: string;
  headRef?: string;
  cwd: string;
  json: boolean;
  skipTraces: boolean;
  skipMutations: boolean;
}

export function parseArgs(argv: string[]): ParsedCliArgs {
  const args = argv.slice(2);
  let command: ParsedCliArgs['command'] = 'check';
  let idx = 0;

  if (args[0] && !args[0].startsWith('-')) {
    const cmd = args[0];
    if (cmd === 'check' || cmd === 'doctor' || cmd === 'help') {
      command = cmd;
      idx = 1;
    } else {
      throw new Error(`Unknown command: "${cmd}". Run "devstrace --help" for usage.`);
    }
  }

  let baseRef: string | undefined;
  let headRef: string | undefined;
  let cwd = process.cwd();
  let json = false;
  let skipTraces = false;
  let skipMutations = false;

  for (let i = idx; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') return { command: 'help', cwd, json, skipTraces, skipMutations };
    if (arg === '-v' || arg === '--version') return { command: 'version', cwd, json, skipTraces, skipMutations };
    if (arg === '--json') json = true;
    else if (arg === '--skip-traces') skipTraces = true;
    else if (arg === '--skip-mutations') skipMutations = true;
    else if (arg === '--base' || arg === '--head' || arg === '--cwd') {
      const val = args[++i];
      if (!val || val.startsWith('-')) throw new Error(`Missing value for flag "${arg}".`);
      if (arg === '--base') baseRef = val;
      else if (arg === '--head') headRef = val;
      else cwd = path.resolve(val);
    } else {
      throw new Error(`Unknown flag: "${arg}". Run "devstrace --help" for usage.`);
    }
  }

  return { command, baseRef, headRef, cwd, json, skipTraces, skipMutations };
}

async function runDoctor(cwd: string): Promise<number> {
  const nodeVersion = process.version;
  let gitVersion = 'missing';
  let isShallow = false;
  let inGitRepo = false;

  try {
    gitVersion = (await runGit(cwd, ['--version'])).trim();
    const root = await getRepoRoot(cwd);
    inGitRepo = Boolean(root);
    isShallow = (await runGit(cwd, ['rev-parse', '--is-shallow-repository'])).trim() === 'true';
  } catch {
    // missing git or not in repo
  }

  const vitestDetected = resolveVitestEntry(cwd) !== null;
  const ok = gitVersion !== 'missing' && inGitRepo && !isShallow && vitestDetected;

  console.log(
    JSON.stringify(
      {
        ok,
        cwd,
        nodeVersion,
        gitVersion,
        inGitRepo,
        isShallowClone: isShallow,
        vitestDetected,
      },
      null,
      2
    )
  );
  return ok ? 0 : 1;
}

async function main(): Promise<void> {
  let opts: ParsedCliArgs;
  try {
    opts = parseArgs(process.argv);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${msg}`);
    process.exit(2);
  }

  if (opts.command === 'help') {
    printHelp();
    process.exit(0);
  }
  if (opts.command === 'version') {
    console.log(VERSION);
    process.exit(0);
  }
  if (opts.command === 'doctor') {
    process.exit(await runDoctor(opts.cwd));
  }

  try {
    const baseRef = opts.baseRef ?? (await resolveDefaultBaseRef(opts.cwd));
    const receipt = await verifyDiff({
      cwd: opts.cwd,
      baseRef,
      headRef: opts.headRef,
      skipTraces: opts.skipTraces,
      skipMutations: opts.skipMutations,
    });

    if (opts.json) {
      console.log(JSON.stringify(receipt, null, 2));
    } else {
      console.log(formatMarkdownReceipt(receipt));
    }

    process.exit(receipt.passed ? 0 : 1);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (opts.json) {
      console.log(JSON.stringify({ error: msg, passed: false }, null, 2));
    } else {
      console.error(`DevsTrace error: ${msg}`);
    }
    process.exit(2);
  }
}

const isEntrypoint =
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]).endsWith('cli.js');

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`Fatal error: ${String(err)}`);
    process.exit(2);
  });
}
