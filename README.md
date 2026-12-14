# DevsTrace

Deterministic behavioral diff, auth-boundary, runtime side-effect trace, and guard-mutation proof gate for AI-generated PRs (TypeScript + Vitest).

> **Git shows what lines changed. DevsTrace shows what *behavior* changed—and proves your AI agent's tests aren't lying—in one deterministic PR receipt.**

## What It Catches

1. **Auth & Tenancy Guard Regressions (`oxc-parser`):** Detects dropped route middleware/guards (`requireOrg`, `requireAuth`), Next.js App Router per-handler auth drops, ORM missing tenant predicates (`orgId`/`tenantId`), unguarded non-public sibling routes, `no-float-money` invariants, and syntax/parse errors.
2. **Per-Test Normalized Runtime Trace Diff (`node:diagnostics_channel`):** Runs `base` vs `head` in isolated `git worktree`s (never mutating your working tree) to catch N+1 SQL query spikes per matching test case (`tracing:pg:query:start`, `mysql2:query`, `prisma:client:query`, `devstrace:sql`) and new outbound HTTP origins (`undici:request:create`, `http.client.request.created`).
3. **Diff-Scoped Guard & Boundary Mutations:** Validates an unmutated baseline first, then mutates only auth guards, boundaries, logical operators, and throws on changed lines inside an isolated worktree to expose "testing theater."
4. **MCP Self-Verification (`devstrace-mcp`):** Lets Claude Code, Cursor, or Codex verify and fix regressions *before* opening a PR, with workspace root allowlisting (`DEVSTRACE_ALLOWED_ROOTS`).

## Quickstart

```bash
npm install
npm run build
npm test
```

Run against any Git + Vitest repository (Node `>=20`, `fetch-depth: 0` in CI):

```bash
npx devstrace check --base main
npx devstrace check --base main --head feat/my-pr --json
npx devstrace doctor
npx devstrace --help
```

## MCP Configuration (`stdio`)

Set `DEVSTRACE_ALLOWED_ROOTS` (path-delimited directories, or `*` for unrestricted local use) when exposing `devstrace-mcp` across multiple repos:

```json
{
  "mcpServers": {
    "devstrace": {
      "command": "npx",
      "args": ["devstrace-mcp"],
      "env": {
        "DEVSTRACE_ALLOWED_ROOTS": "/path/to/your/repos"
      }
    }
  }
}
```
