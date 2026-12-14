#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { formatMarkdownReceipt } from './receipt.js';
import { verifyDiff } from './verify.js';

// Strictly protect stdout for JSON-RPC framing in MCP stdio transport.
const redirectToStderr = (...args: unknown[]) => {
  process.stderr.write(`${args.map(String).join(' ')}\n`);
};
console.log = redirectToStderr;
console.info = redirectToStderr;
console.debug = redirectToStderr;
console.dir = redirectToStderr;
console.table = redirectToStderr;

/**
 * Validate `cwd` against allowed workspace roots (defaults to process.cwd() unless DEVSTRACE_ALLOWED_ROOTS is set).
 */
export function validateWorkspacePath(requestedCwd: string, allowedRootsEnv = process.env.DEVSTRACE_ALLOWED_ROOTS): string {
  const realTarget = fs.realpathSync(path.resolve(requestedCwd));
  if (allowedRootsEnv === '*') return realTarget;

  const rawRoots = allowedRootsEnv
    ? allowedRootsEnv.split(path.delimiter).filter(Boolean)
    : [process.cwd()];

  for (const root of rawRoots) {
    try {
      const realRoot = fs.realpathSync(path.resolve(root));
      if (realTarget === realRoot || realTarget.startsWith(`${realRoot}${path.sep}`)) {
        return realTarget;
      }
    } catch {
      // ignore non-existent root
    }
  }
  throw new Error(`Workspace path "${requestedCwd}" is outside allowed roots.`);
}

export function createDevsTraceMcpServer(): McpServer {
  const server = new McpServer({
    name: 'devstrace',
    version: '0.1.0',
  });

  server.registerTool(
    'verify_diff',
    {
      title: 'Verify Behavioral Diff',
      description:
        'Run deterministic AST auth-boundary diff, runtime SQL/HTTP trace diff, and diff-scoped guard mutation checks on a git diff before opening a PR.',
      inputSchema: {
        cwd: z.string().describe('Absolute path to the git repository inside allowed workspace roots'),
        baseRef: z.string().default('HEAD').describe('Base git ref or commit SHA (e.g. main, HEAD~1)'),
        headRef: z.string().optional().describe('Optional head git ref or commit SHA'),
        skipTraces: z.boolean().default(false).describe('Skip runtime trace execution'),
        skipMutations: z.boolean().default(false).describe('Skip diff-scoped guard mutations'),
      },
    },
    async ({ cwd, baseRef, headRef, skipTraces, skipMutations }) => {
      try {
        const safeCwd = validateWorkspacePath(cwd);
        const receipt = await verifyDiff({
          cwd: safeCwd,
          baseRef,
          headRef,
          skipTraces,
          skipMutations,
        });
        return {
          content: [
            {
              type: 'text',
              text: `${formatMarkdownReceipt(receipt)}\n\n\`\`\`json\n${JSON.stringify(receipt, null, 2)}\n\`\`\``,
            },
          ],
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: 'text', text: `DevsTrace error: ${msg}` }],
        };
      }
    }
  );

  return server;
}

const isEntrypoint =
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]).endsWith('mcp.js');

if (isEntrypoint) {
  const server = createDevsTraceMcpServer();
  const transport = new StdioServerTransport();
  server
    .connect(transport)
    .then(() => {
      process.stderr.write('[devstrace-mcp] listening on stdio\n');
    })
    .catch((err) => {
      process.stderr.write(`[devstrace-mcp] fatal error: ${String(err)}\n`);
      process.exit(1);
    });
}
