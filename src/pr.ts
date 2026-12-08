import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Failure, Finding, Plan, WorkItem } from './domain.js';
import type { Workspace } from './agents.js';
import { renderPlan } from './render.js';
import { git } from './workspace.js';

export interface PrService {
  /** Open (or, in dry-run, describe) the PR. Returns a URL or a dry-run marker. */
  open(i: { ws: Workspace; plan: Plan; workItem: WorkItem }): Promise<string>;
  diff(i: { ws: Workspace }): string;
  /** Post the reviewer's findings on the PR (inline where a line is known). */
  postReview(i: { ws: Workspace; ref: string; findings: Finding[]; approved: boolean }): Promise<void>;
  /** Wait for required checks. No checks configured counts as passing. */
  checks(i: { ws: Workspace; ref: string }): Promise<{ ok: boolean; failures: Failure[] }>;
  /** Merge if branch protection allows; otherwise report why not. */
  merge(i: { ws: Workspace; ref: string; manual?: boolean }): Promise<{ merged: boolean; reason?: string }>;
  changedFiles(i: { ws: Workspace; ref: string }): string[];
}

export function prTitle(w: WorkItem): string {
  return `[factory] ${w.title}`.slice(0, 100);
}
export function prBody(plan: Plan, w: WorkItem): string {
  return `Work item: ${w.id} (${w.source})\n\n${renderPlan(plan)}\n_Opened by the software factory._\n`;
}

export function renderReview(findings: Finding[], approved: boolean): string {
  const head = approved ? 'Factory review: **approved**' : 'Factory review: **changes requested**';
  if (!findings.length) return `${head}\n\nNo findings.`;
  return `${head}\n\n${findings.map((f) => `- **${f.severity}**${f.file ? ` \`${f.file}${f.line ? `:${f.line}` : ''}\`` : ''}: ${f.text}`).join('\n')}`;
}

/** Default: prints what would be opened and never touches the remote. */
export class DryRunPrService implements PrService {
  constructor(protected readonly out: (s: string) => void = console.log) {}

  diff({ ws }: { ws: Workspace }): string {
    return git(ws.a, 'diff', `${ws.base}...HEAD`);
  }
  async open({ ws, plan, workItem }: { ws: Workspace; plan: Plan; workItem: WorkItem }): Promise<string> {
    this.out(`--- DRY RUN: PR would be created ---\nbranch: ${ws.branch} -> ${ws.baseBranch}\ntitle: ${prTitle(workItem)}\n\n${prBody(plan, workItem)}\n--- diff ---\n${this.diff({ ws })}\n--- end dry run ---`);
    return `dry-run:${ws.branch}`;
  }
  async postReview({ findings, approved }: { findings: Finding[]; approved: boolean }): Promise<void> {
    this.out(`--- DRY RUN: review would be posted ---\n${renderReview(findings, approved)}`);
  }
  async checks(_i: { ws: Workspace; ref: string }): Promise<{ ok: boolean; failures: Failure[] }> {
    return { ok: true, failures: [] };
  }
  async merge({ ws, manual }: { ws: Workspace; ref: string; manual?: boolean }): Promise<{ merged: boolean; reason?: string }> {
    if (!manual) return { merged: false, reason: 'dry-run: merge not performed' };
    // A human clicked "Merge now": merge the factory branch into the target's current branch, locally only (nothing is pushed).
    try {
      if (git(ws.target, 'rev-parse', '--abbrev-ref', 'HEAD') !== ws.baseBranch) return { merged: false, reason: `target repo is no longer on ${ws.baseBranch}; check it out and retry` };
      git(ws.target, 'merge', '--no-ff', '-m', `Merge ${ws.branch} (factory)`, ws.branch);
      return { merged: true };
    } catch (e) {
      try { git(ws.target, 'merge', '--abort'); } catch { /* nothing to abort */ }
      return { merged: false, reason: `local merge failed: ${String((e as { stderr?: unknown }).stderr ?? (e as Error).message).slice(0, 400)}` };
    }
  }
  changedFiles({ ws }: { ws: Workspace; ref?: string }): string[] {
    return git(ws.a, 'diff', '--name-only', `${ws.base}...HEAD`).split(/\r?\n/).filter(Boolean);
  }
}

// ---------- real GitHub, through the `gh` CLI with the user's own login ----------
export function gh(cwd: string, ...args: string[]): string {
  try {
    return execFileSync('gh', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    const err = e as { stderr?: Buffer | string; stdout?: Buffer | string; message: string };
    throw new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${String(err.stderr ?? '') || String(err.stdout ?? '') || err.message}`.trim());
  }
}

export function parsePrUrl(url: string): { owner: string; repo: string; number: number } {
  const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url);
  if (!m) throw new Error(`Not a GitHub PR URL: ${url}`);
  return { owner: m[1]!, repo: m[2]!, number: Number(m[3]) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class GhPrService extends DryRunPrService {
  constructor(private readonly opts: { checkPollMs?: number; checkTimeoutMs?: number; out?: (s: string) => void } = {}) {
    super(opts.out);
  }

  override async open({ ws, plan, workItem }: { ws: Workspace; plan: Plan; workItem: WorkItem }): Promise<string> {
    git(ws.a, 'push', '-u', 'origin', ws.branch);
    return gh(ws.target, 'pr', 'create', '--base', ws.baseBranch, '--head', ws.branch, '--title', prTitle(workItem), '--body', prBody(plan, workItem));
  }

  override async postReview({ ws, ref, findings, approved }: { ws: Workspace; ref: string; findings: Finding[]; approved: boolean }): Promise<void> {
    const { owner, repo, number } = parsePrUrl(ref);
    const body = renderReview(findings, approved);
    const inline = findings.filter((f) => f.file && f.line).map((f) => ({ path: f.file!, line: f.line!, side: 'RIGHT', body: `**${f.severity}**: ${f.text}` }));
    const post = (payload: unknown) => {
      const f = join(mkdtempSync(join(tmpdir(), 'review-')), 'review.json');
      writeFileSync(f, JSON.stringify(payload));
      gh(ws.target, 'api', '-X', 'POST', `repos/${owner}/${repo}/pulls/${number}/reviews`, '--input', f);
    };
    // COMMENT, not APPROVE/REQUEST_CHANGES: the factory acts as the user's own account, which cannot review its own PR.
    try {
      post({ body, event: 'COMMENT', comments: inline });
    } catch {
      post({ body: `${body}\n\n(inline placement failed; findings listed above)`, event: 'COMMENT' });
    }
  }

  override async checks({ ws, ref }: { ws: Workspace; ref: string }): Promise<{ ok: boolean; failures: Failure[] }> {
    const timeout = this.opts.checkTimeoutMs ?? 15 * 60_000;
    const poll = this.opts.checkPollMs ?? 15_000;
    const deadline = Date.now() + timeout;
    for (;;) {
      let rows: { name: string; bucket: string; link?: string }[] = [];
      try {
        rows = JSON.parse(gh(ws.target, 'pr', 'checks', ref, '--json', 'name,bucket,link') || '[]');
      } catch (e) {
        if (/no checks reported/i.test((e as Error).message)) return { ok: true, failures: [] };
        // gh exits non-zero while checks are pending or failing but still prints JSON; fall through only if we can't parse.
        const m = /\[[\s\S]*\]/.exec((e as Error).message);
        if (!m) throw e;
        rows = JSON.parse(m[0]);
      }
      const bad = rows.filter((r) => r.bucket === 'fail' || r.bucket === 'cancel');
      if (bad.length) {
        return { ok: false, failures: bad.map((r) => ({ id: `ci: ${r.name}`, request: r.name, expected: 'check passes', actual: `check ${r.bucket}${r.link ? ` (${r.link})` : ''}`, planRef: '-', cause: 'implementation' as const })) };
      }
      if (!rows.some((r) => r.bucket === 'pending')) return { ok: true, failures: [] };
      if (Date.now() > deadline) return { ok: false, failures: [{ id: 'ci: timeout', request: 'gh pr checks', expected: 'checks complete', actual: `still pending after ${Math.round(timeout / 60000)} minutes`, planRef: '-' }] };
      await sleep(poll);
    }
  }

  override async merge({ ws, ref }: { ws: Workspace; ref: string; manual?: boolean }): Promise<{ merged: boolean; reason?: string }> {
    const state = () => (JSON.parse(gh(ws.target, 'pr', 'view', ref, '--json', 'state')) as { state: string }).state;
    if (state() === 'MERGED') return { merged: true }; // idempotent across a crash/resume
    try {
      gh(ws.target, 'pr', 'merge', ref, '--squash', '--delete-branch');
      return { merged: true };
    } catch (e) {
      // `gh pr merge` can merge remotely and still fail while deleting the local branch (it is checked out in a worktree).
      if (state() === 'MERGED') return { merged: true };
      return { merged: false, reason: (e as Error).message.slice(0, 500) };
    }
  }

  override changedFiles({ ws, ref }: { ws: Workspace; ref: string }): string[] {
    try {
      return gh(ws.target, 'pr', 'diff', ref, '--name-only').split(/\r?\n/).filter(Boolean);
    } catch {
      return super.changedFiles({ ws, ref });
    }
  }
}
