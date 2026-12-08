import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plan } from './domain.js';
import { slices, type Workspace } from './agents.js';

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
    return { runId, branch, a, b };
  }

  /** Seed B with the contract slice only. Safe to call again after a replan. */
  seedTester(ws: Workspace, plan: Plan): void {
    writeFileSync(join(ws.b, 'contract.json'), JSON.stringify(slices.tester(plan), null, 2));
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
