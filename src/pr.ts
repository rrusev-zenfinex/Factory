import { execFileSync } from 'node:child_process';
import type { Plan, WorkItem } from './domain.js';
import type { Workspace } from './agents.js';
import { renderPlan } from './render.js';
import { git } from './workspace.js';

export interface PrService {
  /** Open (or, in dry-run, describe) the PR. Returns a URL or a dry-run marker. */
  open(i: { target: string; ws: Workspace; plan: Plan; workItem: WorkItem; base: string }): Promise<string>;
  diff(i: { target: string; ws: Workspace; base: string }): string;
  checks(i: { prRef: string }): Promise<{ ok: boolean; failures: [] }>;
  merge(i: { prRef: string }): Promise<{ merged: boolean; reason?: string }>;
}

export function prTitle(w: WorkItem): string {
  return `[factory] ${w.title}`.slice(0, 100);
}
export function prBody(plan: Plan, w: WorkItem): string {
  return `Work item: ${w.id} (${w.source})\n\n${renderPlan(plan)}\n_Opened by the software factory._\n`;
}

/** Default: prints what would be opened and never touches the remote. */
export class DryRunPrService implements PrService {
  constructor(private readonly out: (s: string) => void = console.log) {}

  diff({ ws, base }: { target: string; ws: Workspace; base: string }): string {
    return git(ws.a, 'diff', `${base}...HEAD`);
  }

  async open({ ws, plan, workItem, base, target }: Parameters<PrService['open']>[0]): Promise<string> {
    this.out(`--- DRY RUN: PR would be created ---\nbranch: ${ws.branch} -> ${base}\ntitle: ${prTitle(workItem)}\n\n${prBody(plan, workItem)}\n--- diff ---\n${this.diff({ target, ws, base })}\n--- end dry run ---`);
    return `dry-run:${ws.branch}`;
  }
  async checks(): Promise<{ ok: boolean; failures: [] }> {
    return { ok: true, failures: [] };
  }
  async merge(): Promise<{ merged: boolean; reason?: string }> {
    return { merged: false, reason: 'dry-run: merge not performed' };
  }
}

/** Real PR via the `gh` CLI using the user's own login. Only used with --create-pr. */
export class GhPrService extends DryRunPrService {
  async open({ ws, plan, workItem, base, target }: Parameters<PrService['open']>[0]): Promise<string> {
    git(ws.a, 'push', '-u', 'origin', ws.branch);
    return execFileSync(
      'gh',
      ['pr', 'create', '--base', base, '--head', ws.branch, '--title', prTitle(workItem), '--body', prBody(plan, workItem)],
      { cwd: target, encoding: 'utf8' },
    ).trim();
  }
}
