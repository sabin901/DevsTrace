# DevsTrace

Deterministic behavioral diff, auth-boundary, runtime side-effect trace, and guard-mutation proof gate for AI-generated PRs (TypeScript + Vitest/Jest/`node --test`).

> **Git shows what lines changed. DevsTrace shows what *behavior* changed—and proves your AI agent's tests aren't lying—in one deterministic PR receipt.**

## Example Receipt Output

```markdown
## DevsTrace Behavioral Receipt — BLOCKED

- **Diff:** `main` → `feat/ai-pr` (1 source file(s), 8641ms)
- **Critical Findings:** 4 | **Warnings:** 2
- **Guard Mutations:** 0/3 killed (3 survived, 0 errored)
- **Runtime SQL Delta:** 1 → 11 queries (compared 1 shared test(s))
- **New External Origins:** none
- **Receipt SHA-256:** `612b22113a772530`

### Findings
- **[CRITICAL] `AUTH_GUARD_DROPPED`** (src/billing.ts:5): Route GET /api/invoices dropped auth/tenancy guard(s): requireOrg
- **[CRITICAL] `SQL_N_PLUS_ONE`** (<runtime-trace>): Test "lists invoices" SQL queries spiked from 1 to 11 (N+1 regression)
- **[CRITICAL] `TESTING_THEATER`** (src/billing.ts:18): Mutated auth-guard (bypass auth/tenancy guard condition) survived all related tests
```

## What It Catches

1. **Cross-File Auth & Tenancy Guard Regressions (`oxc-parser`):** Resolves local helper imports and detects dropped route middleware/guards, Next.js App Router per-handler auth drops, ORM missing tenant predicates (`orgId`/`tenantId`), unguarded non-public sibling routes, `no-float-money` invariants, and syntax/parse errors.
2. **Per-Test Normalized Runtime Trace Diff (`node:diagnostics_channel`):** Runs `base` vs `head` in isolated `git worktree`s (never mutating your working tree) to catch N+1 SQL query spikes per matching test case (`tracing:pg:query:start`, `mysql2:query`, `prisma:client:query`, `devstrace:sql`, or `instrumentSqlClient()`) and new outbound HTTP origins (`undici:request:create`, `http.client.request.created`).
3. **Bounded Parallel Guard & Boundary Mutations:** Validates an unmutated baseline first, then runs targeted mutations in parallel isolated workers (capped by `maxMutants`) to expose "testing theater."
4. **Tamper-Evident Receipts & MCP Self-Verification (`devstrace-mcp`):** Verify receipt digests with `devstrace verify-receipt <file.json>`, or wire `devstrace-mcp` into Claude Code / Cursor / Codex so agents fix regressions *before* opening a PR.

## Quickstart

```bash
npm install
npm run build
npm test
```

Run against any Git repository (Node `>=20`, `fetch-depth: 0` in CI):

```bash
npx devstrace check --base main
npx devstrace check --base main --head feat/my-pr --json > receipt.json
npx devstrace verify-receipt receipt.json
npx devstrace doctor
```

## Policy Configuration (`.devstracerc.json`)

```json
{
  "publicRoutes": ["/status", "/webhooks/"],
  "ignorePaths": ["src/generated/"],
  "maxMutants": 25,
  "bannedCalls": ["eval", "legacyHash"],
  "noFloatMoney": true
}
```

## MCP Configuration (`stdio`)

Set `DEVSTRACE_ALLOWED_ROOTS` (path-delimited directories, or `*` for unrestricted local use):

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

## When NOT to Use DevsTrace

* Use formal theorem provers (e.g., Lean) if you need mathematical proofs for cryptographic protocols or kernels.
* Use an LLM PR reviewer if you want conversational code-style summaries.
* Use **DevsTrace** when you want fast, deterministic CI/MCP receipts proving changed routes, auth/tenancy guards, SQL/HTTP side effects, and security test integrity.
