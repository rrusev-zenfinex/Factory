import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import type { Workspace } from './agents.js';
import type { Failure, Plan, ServiceDescriptor } from './domain.js';
import { EnvironmentBlockedError, isEnvironmentalSpawnError } from './environment.js';
import { loadServices } from './services.js';
import { git } from './workspace.js';

export function run(cwd: string, cmd: string, timeoutMs = 10 * 60_000): { code: number; out: string } {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', timeout: timeoutMs });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  // The command could not even start (missing tool, no permission): that is the machine's problem, not the code's.
  if (isEnvironmentalSpawnError(r.error)) throw new EnvironmentBlockedError(`could not run "${cmd}": ${r.error!.message}`);
  if ((r.status ?? -1) !== 0 && /is not recognized as (an internal or external command|the name of a cmdlet)|command not found/i.test(out)) {
    throw new EnvironmentBlockedError(`"${cmd}" cannot run on this machine:\n${out.slice(-600)}`);
  }
  return { code: r.status ?? -1, out };
}

/** Run each service's `install` command once per worktree (fresh worktrees have no node_modules). */
export function ensureInstalled(dir: string, services: ServiceDescriptor[], marker: string): void {
  mkdirSync(marker, { recursive: true });
  for (const s of services) {
    const cmd = s.commands.install;
    if (!cmd) continue;
    const mark = join(marker, `.installed-${s.name}`);
    if (existsSync(mark)) continue;
    const r = run(dir, cmd);
    if (r.code !== 0) throw new Error(`install failed for ${s.name} (${cmd}):\n${r.out.slice(-1500)}`);
    writeFileSync(mark, new Date().toISOString());
  }
}


const tail = (s: string, n = 1800) => (s.length > n ? '...' + s.slice(-n) : s);

// ---------- OpenAPI breaking-change detection (conservative, structural) ----------
type Doc = { paths?: Record<string, Record<string, { responses?: Record<string, unknown>; requestBody?: { content?: Record<string, { schema?: { required?: string[] } }> } }>> };

export function diffOpenApi(before: unknown, after: unknown): string[] {
  const b = (before ?? {}) as Doc;
  const a = (after ?? {}) as Doc;
  const out: string[] = [];
  for (const [path, ops] of Object.entries(b.paths ?? {})) {
    const nowOps = a.paths?.[path];
    if (!nowOps) {
      out.push(`removed path ${path}`);
      continue;
    }
    for (const [method, op] of Object.entries(ops)) {
      if (!['get', 'put', 'post', 'delete', 'patch', 'head', 'options'].includes(method)) continue;
      const now = nowOps[method];
      if (!now) {
        out.push(`removed operation ${method.toUpperCase()} ${path}`);
        continue;
      }
      for (const code of Object.keys(op.responses ?? {})) if (!(code in (now.responses ?? {}))) out.push(`removed response ${code} of ${method.toUpperCase()} ${path}`);
      const req = (o: typeof op) => new Set(Object.values(o.requestBody?.content ?? {}).flatMap((c) => c.schema?.required ?? []));
      const before = req(op);
      for (const r of req(now)) if (!before.has(r)) out.push(`newly required request field "${r}" on ${method.toUpperCase()} ${path}`);
    }
  }
  return out;
}

// ---------- scope / hard-block rules on the changed files ----------
const INTEGRATION_TEST_PATHS = /(^|\/)(integration|e2e)(\/|$)|\.integration\./i;
const HARD_BLOCK_PATHS = /(^|\/)(migrations?)(\/|$)|(^|\/)\.env(\.|$)|secrets?[./]|\.(pem|key|pfx)$|(^|\/)(terraform|k8s|helm|infra|iam)(\/|$)|\.tf$|^\.github\//i;
const DEP_MANIFESTS = /(^|\/)(package(-lock)?\.json|[^/]+\.csproj|Cargo\.(toml|lock)|packages\.lock\.json)$/;

export function scopeFailures(changed: string[], plan: Pick<Plan, 'risk'>): Failure[] {
  const f = (id: string, actual: string): Failure => ({ id, request: 'git diff', expected: 'change stays within the plan', actual, planRef: '-', cause: 'implementation' });
  const out: Failure[] = [];
  const integ = changed.filter((p) => INTEGRATION_TEST_PATHS.test(p));
  if (integ.length) out.push(f('scope: integration tests', `implementer may only write unit tests; revert: ${integ.join(', ')}`));
  const hard = changed.filter((p) => HARD_BLOCK_PATHS.test(p));
  if (hard.length) out.push(f('scope: hard block', `migrations, secrets, infrastructure and CI files require a human; revert: ${hard.join(', ')}`));
  const deps = changed.filter((p) => DEP_MANIFESTS.test(p));
  if (deps.length && !plan.risk.triggers.includes('dependencies')) out.push(f('scope: dependencies', `dependency manifests changed but the plan does not declare the "dependencies" risk; revert or ask for a replan: ${deps.join(', ')}`));
  return out;
}

export function changedFiles(ws: Workspace): string[] {
  return git(ws.a, 'diff', '--name-only', `${ws.base}...HEAD`).split(/\r?\n/).filter(Boolean);
}

function commitIfDirty(ws: Workspace, msg: string): void {
  if (git(ws.a, 'status', '--porcelain')) {
    git(ws.a, 'add', '-A');
    git(ws.a, 'commit', '-m', msg);
  }
}

/** Deterministic gates (spec §5.7). Runs everything and reports all failures at once. */
export async function runChecks(ws: Workspace, plan: Plan): Promise<{ ok: boolean; failures: Failure[] }> {
  const byName = new Map(loadServices(ws.target).map((s) => [s.name, s]));
  const services = [...new Set(plan.tasks.map((t) => t.service))].map((n) => byName.get(n)).filter((s): s is ServiceDescriptor => !!s);
  ensureInstalled(ws.a, services, dirname(ws.a));
  const failures: Failure[] = [];
  const fail = (svc: string, step: string, cmd: string, out: string): void => {
    failures.push({ id: `${svc}: ${step}`, request: cmd, expected: 'exit code 0', actual: tail(out), planRef: '-', cause: 'implementation' });
  };

  // 1. auto-format first, so style never costs a fix round; commit the result.
  for (const s of services) {
    const cmd = s.commands.format;
    if (cmd) run(ws.a, cmd);
  }
  commitIfDirty(ws, 'factory: apply formatter');

  // 2. lint / build / unit / audit per service.
  for (const s of services) {
    for (const step of ['lint', 'build', 'unit', 'audit'] as const) {
      const cmd = s.commands[step];
      if (!cmd) continue;
      const r = run(ws.a, cmd);
      if (r.code !== 0) fail(s.name, step, cmd, r.out);
    }
  }

  // 3. undeclared breaking contract changes.
  for (const c of plan.contracts) {
    if (c.kind !== 'openapi' || c.change === 'breaking') continue;
    const file = join(ws.a, c.path);
    if (!existsSync(file)) continue;
    let before: unknown;
    try {
      before = parse(git(ws.a, 'show', `${ws.base}:${c.path}`));
    } catch {
      continue; // new contract file
    }
    const breaking = diffOpenApi(before, parse(readFileSync(file, 'utf8')));
    if (breaking.length) failures.push({ id: `${c.service}: contract`, request: c.path, expected: 'no breaking change unless the plan declares change="breaking"', actual: breaking.join('; '), planRef: '-', cause: 'implementation' });
  }

  // 4. scope + hard blocks.
  failures.push(...scopeFailures(changedFiles(ws), plan));

  return { ok: failures.length === 0, failures };
}
