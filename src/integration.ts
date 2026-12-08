import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import type { IntegrationOutcome, Workspace } from './agents.js';
import type { Failure, Plan, ServiceDescriptor } from './domain.js';
import { EnvironmentBlockedError, isEnvironmentalSpawnError, looksEnvironmental } from './environment.js';
import { loadServices } from './services.js';

// ---------- TAP parsing (node --test --test-reporter=tap) ----------
export interface TapResult {
  passed: string[];
  failed: { name: string; error: string }[];
}

export function parseTap(out: string): TapResult {
  const res: TapResult = { passed: [], failed: [] };
  const lines = out.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^(not ok|ok) \d+ - (.*)$/.exec(lines[i]!);
    if (!m) continue;
    const name = m[2]!.replace(/\s+#.*$/, '').trim();
    if (m[1] === 'ok') {
      res.passed.push(name);
      continue;
    }
    // YAML-ish diagnostic block that follows a failure.
    let error = '';
    let j = i + 1;
    while (j < lines.length && !/^(not ok|ok) \d+ - /.test(lines[j]!) && !/^\d+\.\./.test(lines[j]!)) j++;
    const block = lines.slice(i + 1, j);
    const k = block.findIndex((l) => /^\s+error:/.test(l));
    if (k >= 0) {
      const first = block[k]!.replace(/^\s+error:\s*\|?-?\s*/, '');
      const rest: string[] = first ? [first] : [];
      for (let n = k + 1; n < block.length; n++) {
        if (/^\s{2}[a-zA-Z_]+:/.test(block[n]!)) break; // next key at the block's indentation
        rest.push(block[n]!.trim());
      }
      error = rest.join('\n').trim();
    }
    res.failed.push({ name, error });
  }
  return res;
}

/** Turn a failed TAP test into the structured failure report the implementer sees (never test source). */
export function toFailure(f: { name: string; error: string }, ctx: { service: string }): Failure {
  let request = `(see test "${f.name}")`;
  let expected = 'test passes';
  let actual = f.error.slice(0, 500) || 'test failed';
  const j = /\{[\s\S]*"request"[\s\S]*\}/.exec(f.error);
  if (j) {
    try {
      const o = JSON.parse(j[0]) as { request?: string; expected?: string; actual?: string };
      request = o.request ?? request;
      expected = o.expected ?? expected;
      actual = o.actual ?? actual;
    } catch {
      /* keep raw error */
    }
  }
  const ref = /\bR\d+\b/.exec(f.name)?.[0] ?? '-';
  return { id: `${ctx.service}: ${f.name}`.slice(0, 160), request, expected, actual, planRef: ref };
}

// ---------- process management ----------
function killTree(p: ChildProcess): void {
  if (!p.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
  else p.kill('SIGKILL');
}

/** True if something accepts connections on the port on either IPv4 or IPv6 loopback (Vite binds `localhost`, often ::1 only). */
function waitForPort(port: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  const probe = (host: string) =>
    new Promise<boolean>((resolve) => {
      const s = createConnection({ port, host });
      s.once('connect', () => {
        s.destroy();
        resolve(true);
      });
      s.once('error', () => {
        s.destroy();
        resolve(false);
      });
    });
  return new Promise((resolve) => {
    const tryOnce = async () => {
      if ((await probe('127.0.0.1')) || (await probe('::1'))) return resolve(true);
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tryOnce, 500);
    };
    void tryOnce();
  });
}

export interface RunningService {
  svc: ServiceDescriptor;
  proc: ChildProcess;
  log: string[];
  port: number;
}

/** Start a service from the implementer's worktree using its descriptor `run` command. */
export async function startService(svc: ServiceDescriptor, cwd: string, startupMs = 90_000): Promise<RunningService> {
  const cmd = svc.commands.run;
  const port = svc.ports[0];
  if (!cmd || !port) throw new Error(`${svc.name}: descriptor needs commands.run and ports[0] to be started`);
  // If something already answers on the port, our freshly built service could not bind it and the tests would
  // silently hit that stale process (this once produced false 405s from a leftover service of an older run).
  if (await waitForPort(port, 0)) {
    throw new EnvironmentBlockedError(`port ${port} is already in use by another process, so ${svc.name} cannot be started for testing. Stop the process holding the port (a leftover service from an earlier run?), then click Retry.`);
  }
  const log: string[] = [];
  const proc = spawn(cmd, { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ASPNETCORE_ENVIRONMENT: 'Test' } });
  proc.stdout?.on('data', (d) => log.push(String(d)));
  proc.stderr?.on('data', (d) => log.push(String(d)));
  let exited = false;
  let spawnError: Error | undefined;
  proc.once('exit', () => (exited = true));
  proc.once('error', (e) => { spawnError = e; exited = true });
  const up = await waitForPort(port, startupMs);
  if (!up || exited) {
    killTree(proc);
    const output = log.join('').slice(-1500);
    // A service that cannot start for machine reasons (port taken, SDK or tool missing) is not a code failure.
    if (spawnError || looksEnvironmental(output)) throw new EnvironmentBlockedError(`${svc.name} could not start on port ${port} because of the environment:\n${spawnError?.message ?? ''}${output}`);
    throw new Error(`${svc.name} did not start on port ${port}:\n${output}`);
  }
  return { svc, proc, log, port };
}

export function stopService(r: RunningService): void {
  killTree(r.proc);
}

// ---------- the integration runner ----------
export interface RunnerOptions {
  startupMs?: number;
  /** Test hook: replace service startup. */
  start?: typeof startService;
}

/**
 * Starts the services under test from worktree A, runs the tester's black-box tests (workspace B)
 * against them, and reports structured failures. Services declared `mode: stub` are not yet supported
 * and cause a plan_flaw-style failure so the gap is visible rather than silently ignored.
 */
export async function runIntegration(ws: Workspace, plan: Plan, opts: RunnerOptions = {}): Promise<IntegrationOutcome> {
  const services = loadServices(ws.target);
  const byName = new Map(services.map((s) => [s.name, s]));
  const under = [...new Set(plan.tasks.map((t) => t.service))].map((n) => byName.get(n)).filter((s): s is ServiceDescriptor => !!s && !!s.commands.run && s.ports.length > 0 && !s.ui);
  const real = plan.dependencies.filter((d) => d.mode === 'real').map((d) => byName.get(d.service)).filter((s): s is ServiceDescriptor => !!s && !!s.commands.run);
  const stubbed = plan.dependencies.filter((d) => d.mode === 'stub');
  // Nothing runnable under test (e.g. a UI-only plan): API integration has nothing to do and the UI stage covers it.
  // Stub dependencies only matter when a service is actually under test.
  if (!under.length) return { outcome: 'pass', failures: [] };
  if (stubbed.length) {
    return { outcome: 'fail', failures: [{ id: 'stubs', request: '-', expected: 'dependency stubs available', actual: `contract-based stubs not implemented yet for: ${stubbed.map((s) => s.service).join(', ')}`, planRef: '-', cause: 'plan' }], reason: 'stub dependencies unsupported' };
  }
  const started: RunningService[] = [];
  const failures: Failure[] = [];
  try {
    for (const s of new Map([...under, ...real].map((s) => [s.name, s])).values()) {
      try {
        started.push(await (opts.start ?? startService)(s, ws.a, opts.startupMs));
      } catch (e) {
        if (e instanceof EnvironmentBlockedError) throw e; // not a failed attempt: the runner pauses the run for a human
        failures.push({ id: `${s.name}: startup`, request: s.commands.run!, expected: `service listens on port ${s.ports[0]}`, actual: (e as Error).message.slice(0, 800), planRef: '-', cause: 'implementation' });
      }
    }
    if (failures.length) return { outcome: 'fail', failures };

    for (const s of under) {
      const dir = join(ws.b, 'tests', s.name);
      if (!existsSync(dir)) {
        failures.push({ id: `${s.name}: no tests`, request: '-', expected: `tests in tests/${s.name}`, actual: 'the tester wrote no tests for this service', planRef: '-', cause: 'test' });
        continue;
      }
      // Node >= 22 treats arguments as files/globs, so a bare directory would be loaded as a module.
      const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `tests/${s.name}/**/*.test.mjs`], {
        cwd: ws.b,
        encoding: 'utf8',
        env: { ...process.env, BASE_URL: `http://localhost:${started.find((x) => x.svc.name === s.name)!.port}` },
        timeout: 5 * 60_000,
      });
      if (isEnvironmentalSpawnError(run.error)) throw new EnvironmentBlockedError(`could not launch the integration test runner: ${run.error!.message}`);
      const tap = parseTap(run.stdout);
      if (!tap.passed.length && !tap.failed.length) {
        failures.push({ id: `${s.name}: runner`, request: 'node --test', expected: 'tests executed', actual: (run.stderr || run.stdout || 'no output').slice(0, 800), planRef: '-', cause: 'test' });
      }
      for (const f of tap.failed) failures.push(toFailure(f, { service: s.name }));
    }
    return failures.length ? { outcome: 'fail', failures } : { outcome: 'pass', failures: [] };
  } finally {
    for (const r of started) stopService(r);
  }
}
