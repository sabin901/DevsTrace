import { parseSync } from 'oxc-parser';
import { DEFAULT_POLICY, type DevsTracePolicy } from './policy.js';
import type { BoundaryFinding, MutationTarget, RouteInfo, SurfaceSummary } from './types.js';

interface AstNode {
  type?: string;
  start?: number;
  end?: number;
  [key: string]: unknown;
}

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all']);
const NEXT_HTTP_HANDLERS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const PUBLIC_ROUTE_RE = /^\/(health|healthz|ready|readyz|live|metrics|ping|webhooks?(\/|$))/i;
const AUTH_IDENT_PATTERN =
  /(auth|admin|role|perm|org|tenant|session|token|verify|guard|allow|forbidden|unauthorized|scope|protect|currentUser)/i;
const TENANT_KEY_RE = /^(orgId|tenantId|organizationId|workspaceId|org_id|tenant_id)$/i;
const ORM_QUERY_METHODS = new Set(['findMany', 'findFirst', 'findUnique', 'updateMany', 'deleteMany', 'count']);
const MONEY_FILE_RE = /(billing|invoice|payment|checkout|ledger|money|pricing)/i;
const FLOAT_MONEY_CALL_RE = /^(parseFloat|Number\.parseFloat)$/;
const DANGEROUS_SINKS = new Set([
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'spawn',
  'spawnSync',
  'eval',
  'rmSync',
  'unlinkSync',
]);
const LOG_OBJECT_PATTERN = /^(console|logger|log|pino|winston)$/i;

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return lo;
}

function rangeOverlapsAddedLines(
  starts: number[],
  startOffset: number,
  endOffset: number,
  addedLines: Set<number>
): boolean {
  const startLine = offsetToLine(starts, startOffset);
  const endLine = offsetToLine(starts, Math.max(startOffset, endOffset - 1));
  for (let l = startLine; l <= endLine; l++) {
    if (addedLines.has(l)) return true;
  }
  return false;
}

function walkAst(
  node: unknown,
  visitor: (n: AstNode, ancestors: AstNode[]) => boolean | void,
  ancestors: AstNode[] = []
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visitor, ancestors);
    return;
  }
  const ast = node as AstNode;
  if (typeof ast.type === 'string') {
    const shouldSkipChildren = visitor(ast, ancestors) === false;
    if (shouldSkipChildren) return;
    ancestors.push(ast);
    for (const [key, val] of Object.entries(ast)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      walkAst(val, visitor, ancestors);
    }
    ancestors.pop();
  }
}

function unwrapNode(node: unknown): AstNode | null {
  let cur = node as AstNode | undefined;
  while (
    cur &&
    typeof cur === 'object' &&
    (cur.type === 'ParenthesizedExpression' ||
      cur.type === 'TSAsExpression' ||
      cur.type === 'TSNonNullExpression' ||
      cur.type === 'ChainExpression')
  ) {
    cur = cur.expression as AstNode | undefined;
  }
  return cur && typeof cur === 'object' ? cur : null;
}

function getCalleeName(callee: unknown): string | null {
  const node = unwrapNode(callee);
  if (!node) return null;
  if (node.type === 'Identifier' && typeof node.name === 'string') return node.name;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'MemberExpression') {
    const obj = getCalleeName(node.object);
    const prop = getCalleeName(node.property);
    return obj && prop ? `${obj}.${prop}` : prop ?? obj;
  }
  return null;
}

function isInsideLogCall(ancestors: AstNode[]): boolean {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const anc = ancestors[i];
    if (anc.type === 'CallExpression') {
      const name = getCalleeName(anc.callee) ?? '';
      const root = name.split('.')[0];
      if (LOG_OBJECT_PATTERN.test(root)) return true;
    }
  }
  return false;
}

function isAuthNameOrResolved(name: string, resolvedAuthHelpers?: Set<string>): boolean {
  return AUTH_IDENT_PATTERN.test(name) || Boolean(resolvedAuthHelpers?.has(name));
}

function extractMiddlewareGuards(args: AstNode[], resolvedAuthHelpers?: Set<string>): string[] {
  const guards = new Set<string>();
  for (const arg of args) {
    const unwrapped = unwrapNode(arg);
    if (!unwrapped) continue;
    const isInlineHandler =
      unwrapped.type === 'ArrowFunctionExpression' || unwrapped.type === 'FunctionExpression';
    if (isInlineHandler) {
      walkAst(unwrapped, (n) => {
        if (n.type === 'CallExpression') {
          const name = getCalleeName(n.callee);
          if (name && isAuthNameOrResolved(name, resolvedAuthHelpers)) guards.add(name);
        }
      });
    } else {
      walkAst(unwrapped, (n) => {
        if (n.type === 'Identifier' && typeof n.name === 'string' && isAuthNameOrResolved(n.name, resolvedAuthHelpers)) {
          guards.add(n.name);
        }
      });
    }
  }
  return Array.from(guards);
}

function hasTenantKeyInObject(node: unknown): boolean {
  let found = false;
  walkAst(node, (n) => {
    if (n.type === 'Property') {
      const key = n.key as AstNode | undefined;
      if (key?.type === 'Identifier' && typeof key.name === 'string' && TENANT_KEY_RE.test(key.name)) {
        found = true;
        return false;
      }
    }
  });
  return found;
}

/**
 * Analyze a JS/TS source string using Oxc to extract runtime exports, routes, auth checks,
 * ORM tenancy queries, dangerous sinks, and parse errors.
 */
/**
 * Resolve local relative imports (e.g. `./helpers.js`) and detect exported functions
 * that enforce auth/tenancy checks or throw 401/403 guards, enabling cross-file guard tracking.
 */
export function resolveCrossFileAuthHelpers(
  filename: string,
  source: string,
  readRelativeFile: (specifier: string) => { path: string; content: string } | null
): Set<string> {
  const resolved = new Set<string>();
  const parsed = parseSync(filename, source);
  if (parsed.errors && parsed.errors.length > 0) return resolved;

  const importsBySpec = new Map<string, Array<{ imported: string; local: string }>>();
  walkAst(parsed.program, (node) => {
    if (node.type !== 'ImportDeclaration') return;
    const src = node.source as AstNode | undefined;
    if (typeof src?.value !== 'string' || !src.value.startsWith('.')) return;
    const list: Array<{ imported: string; local: string }> = [];
    if (Array.isArray(node.specifiers)) {
      for (const s of node.specifiers as AstNode[]) {
        const localName = (s.local as AstNode | undefined)?.name;
        const importedName = (s.imported as AstNode | undefined)?.name ?? localName;
        if (typeof localName === 'string' && typeof importedName === 'string') {
          list.push({ imported: importedName, local: localName });
        }
      }
    }
    if (list.length > 0) importsBySpec.set(src.value, list);
  });

  for (const [specifier, pairs] of importsBySpec.entries()) {
    const target = readRelativeFile(specifier);
    if (!target) continue;
    const helperAst = parseSync(target.path, target.content);
    if (helperAst.errors && helperAst.errors.length > 0) continue;

    for (const { imported, local } of pairs) {
      let enforcesAuth = false;
      walkAst(helperAst.program, (node) => {
        if (node.type === 'ExportNamedDeclaration') {
          const decl = node.declaration as AstNode | undefined;
          const declName = (decl?.id as AstNode | undefined)?.name;
          if (declName === imported) {
            walkAst(decl, (inner) => {
              if (inner.type === 'Identifier' && typeof inner.name === 'string' && AUTH_IDENT_PATTERN.test(inner.name)) {
                enforcesAuth = true;
              }
              if (inner.type === 'ThrowStatement') {
                enforcesAuth = true;
              }
            });
          }
        }
      });
      if (enforcesAuth) resolved.add(local);
    }
  }

  return resolved;
}

export function analyzeSurface(
  filename: string,
  source: string,
  policy: DevsTracePolicy = DEFAULT_POLICY,
  resolvedAuthHelpers?: Set<string>
): SurfaceSummary {
  const parsed = parseSync(filename, source);
  const parseErrors = (parsed.errors ?? []).map((e) => e.message);
  const lineStarts = buildLineStarts(source);
  const exportsSet = new Set<string>();
  const routes: RouteInfo[] = [];
  const authChecksSet = new Set<string>();
  const handlerAuthMap: Record<string, string[]> = {};
  const ormQueries: Array<{ call: string; hasTenantFilter: boolean; line: number }> = [];
  const invariantViolations: Array<{ rule: string; line: number; evidence: string }> = [];
  const dangerousSinks: Array<{ sink: string; line: number }> = [];
  const fileUseGuards = new Set<string>();
  const isMoneyFile = MONEY_FILE_RE.test(filename);

  walkAst(parsed.program, (node) => {
    const line = typeof node.start === 'number' ? offsetToLine(lineStarts, node.start) : 1;

    if (node.type === 'ExportNamedDeclaration') {
      if (node.exportKind === 'type') return;
      const decl = node.declaration as AstNode | undefined;
      if (decl?.type === 'TSTypeAliasDeclaration' || decl?.type === 'TSInterfaceDeclaration') return;

      if (decl?.type === 'FunctionDeclaration' || decl?.type === 'ClassDeclaration') {
        const id = decl.id as AstNode | undefined;
        if (typeof id?.name === 'string') {
          exportsSet.add(id.name);
          if (decl.type === 'FunctionDeclaration' && NEXT_HTTP_HANDLERS.has(id.name)) {
            const guards = new Set<string>();
            walkAst(decl, (fnNode) => {
              if (fnNode.type === 'CallExpression') {
                const cname = getCalleeName(fnNode.callee);
                if (cname && isAuthNameOrResolved(cname, resolvedAuthHelpers)) guards.add(cname);
              }
            });
            handlerAuthMap[id.name] = Array.from(guards);
          }
        }
      } else if (decl?.type === 'VariableDeclaration' && Array.isArray(decl.declarations)) {
        for (const d of decl.declarations as AstNode[]) {
          const id = d.id as AstNode | undefined;
          if (typeof id?.name === 'string') exportsSet.add(id.name);
        }
      }
      if (Array.isArray(node.specifiers)) {
        for (const s of node.specifiers as AstNode[]) {
          if (s.exportKind === 'type') continue;
          const exp = s.exported as AstNode | undefined;
          if (typeof exp?.name === 'string') exportsSet.add(exp.name);
        }
      }
    }

    if (node.type === 'ExportDefaultDeclaration') {
      exportsSet.add('default');
    }

    if (node.type === 'MethodDefinition' && Array.isArray(node.decorators) && node.decorators.length > 0) {
      const key = node.key as AstNode | undefined;
      const methodName = typeof key?.name === 'string' ? key.name : `method@${line}`;
      const guards = extractMiddlewareGuards(node.decorators as AstNode[], resolvedAuthHelpers);
      if (guards.length > 0 || (node.decorators as AstNode[]).some((d) => /^(Get|Post|Put|Patch|Delete)$/i.test(getCalleeName((d as AstNode).expression) ?? ''))) {
        handlerAuthMap[methodName] = guards;
      }
    }

    if (node.type === 'CallExpression') {
      const calleeName = getCalleeName(node.callee);
      const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];

      if (calleeName) {
        const parts = calleeName.split('.');
        const method = parts[parts.length - 1];
        const lowerMethod = method.toLowerCase();
        const receiver = parts.length > 1 ? parts.slice(0, -1).join('.') : undefined;

        // `router.use(requireAuth)` or `app.use('/api', requireAuth)`
        if (lowerMethod === 'use' && args.length >= 1) {
          for (const g of extractMiddlewareGuards(args, resolvedAuthHelpers)) {
            fileUseGuards.add(g);
            authChecksSet.add(g);
          }
        }

        // Route registrations: `app.get('/path', ...guards, handler)`
        if (
          HTTP_METHODS.has(lowerMethod) &&
          args.length >= 2 &&
          args[0].type === 'Literal' &&
          typeof args[0].value === 'string' &&
          args[0].value.startsWith('/')
        ) {
          const routePath = args[0].value;
          const guards = extractMiddlewareGuards(args.slice(1), resolvedAuthHelpers);
          for (const fg of fileUseGuards) {
            if (!guards.includes(fg)) guards.push(fg);
          }
          routes.push({ receiver, method: lowerMethod.toUpperCase(), path: routePath, guards, line });
        }

        // ORM query tenancy check: `prisma.invoice.findMany({ where: { orgId } })`
        if (ORM_QUERY_METHODS.has(method) && args.length >= 1 && args[0].type === 'ObjectExpression') {
          ormQueries.push({
            call: calleeName,
            hasTenantFilter: hasTenantKeyInObject(args[0]),
            line,
          });
        }

        if (isAuthNameOrResolved(calleeName, resolvedAuthHelpers)) {
          authChecksSet.add(calleeName);
        }

        if (DANGEROUS_SINKS.has(method)) {
          dangerousSinks.push({ sink: calleeName, line });
        }

        if (policy.noFloatMoney && isMoneyFile && FLOAT_MONEY_CALL_RE.test(calleeName)) {
          invariantViolations.push({
            rule: 'no-float-money',
            line,
            evidence: `Avoid ${calleeName}() for monetary math in ${filename}; use Decimal or integer minor units.`,
          });
        }

        if (policy.bannedCalls.includes(calleeName) || policy.bannedCalls.includes(method)) {
          invariantViolations.push({
            rule: `banned-call:${calleeName}`,
            line,
            evidence: `Call to "${calleeName}" is prohibited by .devstracerc.json policy.`,
          });
        }
      }
    }
  });

  return {
    exports: Array.from(exportsSet).sort(),
    routes,
    authChecks: Array.from(authChecksSet).sort(),
    handlerAuthMap,
    ormQueries,
    invariantViolations,
    dangerousSinks,
    parseErrors,
  };
}

/**
 * Compare base vs head surfaces for a file and return deterministic boundary findings.
 */
export function diffSurfaces(
  file: string,
  baseSurface: SurfaceSummary | null,
  headSurface: SurfaceSummary | null,
  policy: DevsTracePolicy = DEFAULT_POLICY
): BoundaryFinding[] {
  const findings: BoundaryFinding[] = [];

  if (headSurface && headSurface.parseErrors.length > 0) {
    findings.push({
      severity: 'critical',
      code: 'PARSE_ERROR',
      file,
      message: `Syntax/parse error in head version of ${file}`,
      evidence: headSurface.parseErrors[0],
    });
    return findings;
  }

  if (baseSurface && baseSurface.parseErrors.length > 0) {
    findings.push({
      severity: 'warning',
      code: 'PARSE_ERROR',
      file,
      message: `Syntax/parse error in base version of ${file}; surface comparison skipped`,
      evidence: baseSurface.parseErrors[0],
    });
    return findings;
  }

  // Handle deleted file cleanly
  if (baseSurface && !headSurface) {
    if (baseSurface.routes.length > 0 || baseSurface.exports.length > 0) {
      findings.push({
        severity: 'warning',
        code: 'ROUTE_CONTRACT_CHANGED',
        file,
        message: `Source file deleted (${baseSurface.routes.length} route(s), ${baseSurface.exports.length} export(s) removed)`,
        evidence: `Removed exports: [${baseSurface.exports.join(', ') || 'none'}]`,
      });
    }
    return findings;
  }

  if (!headSurface) return findings;

  if (baseSurface) {
    for (const baseRoute of baseSurface.routes) {
      const headRoute = headSurface.routes.find(
        (r) =>
          r.method === baseRoute.method &&
          r.path === baseRoute.path &&
          (r.receiver ?? '') === (baseRoute.receiver ?? '')
      );
      if (!headRoute) {
        findings.push({
          severity: 'warning',
          code: 'ROUTE_CONTRACT_CHANGED',
          file,
          line: baseRoute.line,
          message: `Route removed: ${baseRoute.method} ${baseRoute.path}`,
          evidence: `Previously defined at line ${baseRoute.line}`,
        });
        continue;
      }

      const droppedGuards = baseRoute.guards.filter((g) => !headRoute.guards.includes(g));
      if (droppedGuards.length > 0) {
        findings.push({
          severity: 'critical',
          code: 'AUTH_GUARD_DROPPED',
          file,
          line: headRoute.line,
          message: `Route ${headRoute.method} ${headRoute.path} dropped auth/tenancy guard(s): ${droppedGuards.join(', ')}`,
          evidence: `Base guards: [${baseRoute.guards.join(', ')}] -> Head guards: [${headRoute.guards.join(', ') || 'none'}]`,
        });
      }
    }

    // Per-handler auth drops (Next.js App Router GET/POST or NestJS decorated methods)
    for (const [handler, baseGuards] of Object.entries(baseSurface.handlerAuthMap)) {
      const headGuards = headSurface.handlerAuthMap[handler];
      if (headGuards) {
        const dropped = baseGuards.filter((g) => !headGuards.includes(g));
        if (dropped.length > 0) {
          findings.push({
            severity: 'critical',
            code: 'AUTH_GUARD_DROPPED',
            file,
            message: `Handler ${handler} dropped auth guard(s): ${dropped.join(', ')}`,
            evidence: `Base: [${baseGuards.join(', ')}] -> Head: [${headGuards.join(', ') || 'none'}]`,
          });
        }
      }
    }

    // File-level auth drops when no explicit routes or handlerAuthMap existed
    if (baseSurface.routes.length === 0 && Object.keys(baseSurface.handlerAuthMap).length === 0) {
      const droppedAuthCalls = baseSurface.authChecks.filter((a) => !headSurface.authChecks.includes(a));
      if (droppedAuthCalls.length > 0) {
        findings.push({
          severity: 'critical',
          code: 'AUTH_GUARD_DROPPED',
          file,
          message: `Auth/tenancy guard call(s) removed from module: ${droppedAuthCalls.join(', ')}`,
          evidence: `Base auth calls: [${baseSurface.authChecks.join(', ')}] -> Head: [${headSurface.authChecks.join(', ') || 'none'}]`,
        });
      }
    }

    // Sibling route consistency check (skipping known public endpoints like /health)
    const siblingGuards = new Set<string>();
    for (const r of headSurface.routes) {
      for (const g of r.guards) siblingGuards.add(g);
    }
    for (const headRoute of headSurface.routes) {
      const isPolicyPublic = policy.publicRoutes.some(
        (p) => headRoute.path === p || headRoute.path.startsWith(p)
      );
      if (PUBLIC_ROUTE_RE.test(headRoute.path) || isPolicyPublic) continue;
      const existed = baseSurface.routes.some(
        (r) =>
          r.method === headRoute.method &&
          r.path === headRoute.path &&
          (r.receiver ?? '') === (headRoute.receiver ?? '')
      );
      if (!existed && headRoute.guards.length === 0 && siblingGuards.size > 0) {
        findings.push({
          severity: 'critical',
          code: 'AUTH_GUARD_DROPPED',
          file,
          line: headRoute.line,
          message: `New route ${headRoute.method} ${headRoute.path} has no auth/tenancy guard while sibling routes use [${Array.from(siblingGuards).join(', ')}]`,
          evidence: `Sibling routes in ${file} enforce guards; new route has none.`,
        });
      }
    }

    // ORM tenancy filter drop check
    for (const baseOrm of baseSurface.ormQueries) {
      if (!baseOrm.hasTenantFilter) continue;
      const matchingHead = headSurface.ormQueries.find((q) => q.call === baseOrm.call);
      if (matchingHead && !matchingHead.hasTenantFilter) {
        findings.push({
          severity: 'critical',
          code: 'ORM_TENANCY_MISSING',
          file,
          line: matchingHead.line,
          message: `ORM query ${matchingHead.call} dropped tenant/org filter predicate`,
          evidence: `Base query at line ${baseOrm.line} included tenant/org filter; head query at line ${matchingHead.line} does not.`,
        });
      }
    }

    // Export surface changes
    const removedExports = baseSurface.exports.filter((e) => !headSurface.exports.includes(e));
    if (removedExports.length > 0) {
      findings.push({
        severity: 'warning',
        code: 'EXPORT_CHANGED',
        file,
        message: `Removed public export(s): ${removedExports.join(', ')}`,
        evidence: `Base exports: [${baseSurface.exports.join(', ')}]`,
      });
    }

    // Newly introduced dangerous sinks
    const baseSinkNames = new Set(baseSurface.dangerousSinks.map((s) => s.sink));
    for (const sink of headSurface.dangerousSinks) {
      if (!baseSinkNames.has(sink.sink)) {
        findings.push({
          severity: 'warning',
          code: 'DANGEROUS_SINK_ADDED',
          file,
          line: sink.line,
          message: `New dangerous execution/filesystem sink introduced: ${sink.sink}`,
          evidence: `Not present in base version of ${file}`,
        });
      }
    }

    // Newly introduced AST invariant violations (e.g. float math in billing/money modules)
    const baseRuleCount = baseSurface.invariantViolations.length;
    if (headSurface.invariantViolations.length > baseRuleCount) {
      for (const v of headSurface.invariantViolations.slice(baseRuleCount)) {
        findings.push({
          severity: 'warning',
          code: 'AST_RULE_VIOLATION',
          file,
          line: v.line,
          message: `Invariant "${v.rule}" violated`,
          evidence: v.evidence,
        });
      }
    }
  }

  return findings;
}

/**
 * Find the exact operator offset between `left` and `right`, skipping JS/TS comments.
 */
function findOperatorOffset(between: string, operator: string): number {
  let i = 0;
  while (i < between.length) {
    if (between[i] === '/' && between[i + 1] === '/') {
      const nl = between.indexOf('\n', i + 2);
      i = nl === -1 ? between.length : nl + 1;
      continue;
    }
    if (between[i] === '/' && between[i + 1] === '*') {
      const end = between.indexOf('*/', i + 2);
      i = end === -1 ? between.length : end + 2;
      continue;
    }
    if (between.startsWith(operator, i)) {
      return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Extract high-signal behavioral mutation targets ONLY on lines touched in the diff.
 */
export function extractDiffMutationTargets(
  file: string,
  source: string,
  addedLines: Set<number>
): MutationTarget[] {
  if (addedLines.size === 0) return [];
  const parsed = parseSync(file, source);
  if (parsed.errors && parsed.errors.length > 0) return [];

  const lineStarts = buildLineStarts(source);
  const targets: MutationTarget[] = [];
  const mutatedTestSpans = new Set<string>();
  let seq = 0;

  walkAst(parsed.program, (node, ancestors) => {
    if (typeof node.start !== 'number' || typeof node.end !== 'number') return;
    if (!rangeOverlapsAddedLines(lineStarts, node.start, node.end, addedLines)) return;
    if (isInsideLogCall(ancestors)) return;

    const line = offsetToLine(lineStarts, node.start);

    // 1. Auth/early-return guard mutation on `if (cond) { ... }`
    if (node.type === 'IfStatement' && node.test && typeof (node.test as AstNode).start === 'number') {
      const testNode = node.test as AstNode;
      const start = testNode.start!;
      const end = testNode.end!;
      if (!rangeOverlapsAddedLines(lineStarts, start, end, addedLines)) return;

      const originalText = source.slice(start, end);
      const consequentText =
        node.consequent && typeof (node.consequent as AstNode).start === 'number'
          ? source.slice((node.consequent as AstNode).start!, (node.consequent as AstNode).end!)
          : '';
      const isAuthGuard = AUTH_IDENT_PATTERN.test(originalText) || AUTH_IDENT_PATTERN.test(consequentText);
      const hasEarlyExit = /\b(return|throw)\b/.test(consequentText);

      if (isAuthGuard || hasEarlyExit) {
        // Infer polarity: if consequent returns true / allow, disable by forcing `true`? No—forcing `true` makes it always allow, forcing `false` disables deny block.
        const isPositiveAllow = /\breturn\s+true\b|\ballow\s*\(/i.test(consequentText);
        const replacement = isPositiveAllow ? 'true' : 'false';
        mutatedTestSpans.add(`${start}:${end}`);
        targets.push({
          id: `${file}:${line}:${++seq}`,
          file,
          line,
          start,
          end,
          kind: isAuthGuard ? 'auth-guard' : 'conditional',
          originalText,
          mutatedText: replacement,
          displayMutatedText: replacement,
          description: isAuthGuard ? 'bypass auth/tenancy guard condition' : 'bypass early-exit guard',
        });
      }
      return;
    }

    // Skip inner expressions inside an already-mutated IfStatement test span
    for (const anc of ancestors) {
      if (anc.type === 'IfStatement' && anc.test) {
        const t = anc.test as AstNode;
        if (mutatedTestSpans.has(`${t.start}:${t.end}`)) return;
      }
    }

    // 2. Boundary / strict equality mutations
    if (node.type === 'BinaryExpression' && typeof node.operator === 'string') {
      const opFlip: Record<string, string> = {
        '>': '>=',
        '>=': '>',
        '<': '<=',
        '<=': '<',
        '===': '!==',
        '!==': '===',
      };
      const replacement = opFlip[node.operator];
      if (replacement) {
        const exprText = source.slice(node.start, node.end);
        const leftEnd = (node.left as AstNode | undefined)?.end;
        const rightStart = (node.right as AstNode | undefined)?.start;
        if (typeof leftEnd === 'number' && typeof rightStart === 'number') {
          const between = source.slice(leftEnd, rightStart);
          const opIdx = findOperatorOffset(between, node.operator);
          if (opIdx !== -1) {
            const opStart = leftEnd + opIdx;
            const opEnd = opStart + node.operator.length;
            const fullExpr = `${source.slice(node.start, opStart)}${replacement}${source.slice(opEnd, node.end)}`;
            targets.push({
              id: `${file}:${line}:${++seq}`,
              file,
              line,
              start: opStart,
              end: opEnd,
              kind: 'boundary',
              originalText: exprText,
              mutatedText: replacement,
              displayMutatedText: fullExpr.slice(0, 80),
              description: `flip "${node.operator}" to "${replacement}"`,
            });
          }
        }
      }
      return;
    }

    // 3. Logical operator mutations (&& <-> ||)
    if (node.type === 'LogicalExpression' && (node.operator === '&&' || node.operator === '||')) {
      const replacement = node.operator === '&&' ? '||' : '&&';
      const leftEnd = (node.left as AstNode | undefined)?.end;
      const rightStart = (node.right as AstNode | undefined)?.start;
      if (typeof leftEnd === 'number' && typeof rightStart === 'number') {
        const between = source.slice(leftEnd, rightStart);
        const opIdx = findOperatorOffset(between, node.operator);
        if (opIdx !== -1) {
          const opStart = leftEnd + opIdx;
          const opEnd = opStart + node.operator.length;
          targets.push({
            id: `${file}:${line}:${++seq}`,
            file,
            line,
            start: opStart,
            end: opEnd,
            kind: 'logical',
            originalText: source.slice(node.start, node.end),
            mutatedText: replacement,
            displayMutatedText: `${source.slice(node.start, opStart)}${replacement}${source.slice(opEnd, node.end)}`.slice(0, 80),
            description: `flip "${node.operator}" to "${replacement}"`,
          });
        }
      }
      return;
    }

    // 4. Throw guard removal
    if (node.type === 'ThrowStatement') {
      const originalText = source.slice(node.start, node.end);
      targets.push({
        id: `${file}:${line}:${++seq}`,
        file,
        line,
        start: node.start,
        end: node.end,
        kind: 'throw-guard',
        originalText,
        mutatedText: 'void 0;',
        displayMutatedText: 'void 0;',
        description: 'remove throw guard',
      });
    }
  });

  return targets;
}
