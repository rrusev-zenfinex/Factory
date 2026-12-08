import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plan } from './domain.js';
import { slices, type Workspace } from './agents.js';

/**
 * Black-box HTTP helpers seeded into workspace B. Tests use node:test + fetch against BASE_URL, so the
 * tester needs no dependencies and no knowledge of the service's language. Failures throw a JSON message
 * {request, expected, actual} that the integration runner turns into a structured failure report.
 */
export const TESTER_HELPERS = `// Seeded by the factory. Black-box helpers: no implementation knowledge needed.
export const BASE_URL = process.env.BASE_URL;
if (!BASE_URL) throw new Error('BASE_URL is not set');

export async function call(method, path, body) {
  const init = { method, headers: {} };
  if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(BASE_URL + path, init);
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : undefined; } catch { /* not json */ }
  return { request: method + ' ' + path + (body !== undefined ? ' ' + JSON.stringify(body) : ''), status: res.status, text, json };
}

function fail(res, expected) {
  throw new Error(JSON.stringify({ request: res.request, expected, actual: res.status + ' ' + res.text.slice(0, 300) }));
}
export function expectStatus(res, status) { if (res.status !== status) fail(res, 'status ' + status); }
export function expectThat(res, description, ok) { if (!ok) fail(res, description); }
`;

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/**
 * Per-run workspaces.
 *  - A: a real git worktree on a fresh branch (the implementer's checkout).
 *  - B: an EMPTY directory seeded only with the tester's contract slice. It is deliberately
 *    not a git worktree of the target: that would contain all service source, so the tester
 *    would not be blind by construction.
 */
export class WorkspaceManager {
  constructor(private readonly root: string) {}

  create(runId: string, target: string): Workspace {
    const base = join(this.root, runId);
    const a = join(base, 'a');
    const b = join(base, 'b');
    const branch = `factory/${runId}`;
    mkdirSync(base, { recursive: true });
    if (!existsSync(a)) git(target, 'worktree', 'add', '-b', branch, a);
    mkdirSync(b, { recursive: true });
    const baseBranch = git(target, 'rev-parse', '--abbrev-ref', 'HEAD');
    // Fork point: stable even if the base branch moves later.
    const forkPoint = git(a, 'merge-base', 'HEAD', baseBranch);
    return { runId, target, branch, a, b, baseBranch, base: forkPoint };
  }

  /** Seed B with the contract slice only. Safe to call again after a replan. */
  seedTester(ws: Workspace, plan: Plan): void {
    writeFileSync(join(ws.b, 'contract.json'), JSON.stringify(slices.tester(plan), null, 2));
    writeFileSync(join(ws.b, 'helpers.mjs'), TESTER_HELPERS);
    writeFileSync(
      join(ws.b, 'README.md'),
      '# Integration tests\n\nThis directory holds only the public contract (contract.json). ' +
        'There is no implementation here. Write black-box tests against the contract.\n',
    );
  }

  /** Test-visible assertion: B must never contain anything other than what we seeded or the tester authored. */
  listB(ws: Workspace): string[] {
    return readdirSync(ws.b);
  }
}
