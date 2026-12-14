#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { getRepoRoot, resolveDefaultBaseRef, runGit } from './git.js';
import { detectTestRunner } from './mutator.js';
import { formatMarkdownReceipt, verifyReceiptDigest } from './receipt.js';
import type { VerificationReceipt } from './types.js';
import { verifyDiff } from './verify.js';

const VERSION = '0.1.0';

function printHelp(): void {
  console.log(`devstrace v${VERSION}

Usage:
  devstrace check [options]               Verify behavioral diff, auth boundaries, traces, and guard tests
  devstrace verify-receipt <file.json>    Verify SHA-256 integrity of a generated VerificationReceipt JSON
  devstrace doctor [options]              Check git, Node, shallow-clone, and test runner readiness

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
  command: 'check' | 'doctor' | 'verify-receipt' | 'help' | 'version';
  targetFile?: string;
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
  let targetFile: string | undefined;
  let idx = 0;

  if (args[0] && !args[0].startsWith('-')) {
    const cmd = args[0];
    if (cmd === 'check' || cmd === 'doctor' || cmd === 'help' || cmd === 'verify-receipt') {
      command = cmd;
      idx = 1;
      if (cmd === 'verify-receipt') {
        targetFile = args[1];
        if (!targetFile || targetFile.startsWith('-')) {
          throw new Error('Missing <file.json> argument for "verify-receipt".');
        }
        idx = 2;
      }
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

  return { command, targetFile, baseRef, headRef, cwd, json, skipTraces, skipMutations };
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

  const runner = detectTestRunner(cwd);
  const ok = gitVersion !== 'missing' && inGitRepo && !isShallow && runner !== null;

  console.log(
    JSON.stringify(
      {
        ok,
        cwd,
        nodeVersion,
        gitVersion,
        inGitRepo,
        isShallowClone: isShallow,
        testRunner: runner ? runner.kind : 'none',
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
  if (opts.command === 'verify-receipt') {
    const raw = fs.readFileSync(path.resolve(opts.targetFile!), 'utf8');
    const parsed = JSON.parse(raw) as VerificationReceipt;
    const valid = verifyReceiptDigest(parsed);
    console.log(JSON.stringify({ valid, receiptSha256: parsed.receiptSha256 ?? null }, null, 2));
    process.exit(valid ? 0 : 1);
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
