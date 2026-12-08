import type { InputAdapter, RunEvent } from './adapters.js';
import { registerAdapter } from './adapters.js';
import type { WorkItem } from './domain.js';
import { gh as realGh, parsePrUrl } from './pr.js';
import type { Queue } from './queue.js';

type Gh = (cwd: string, ...args: string[]) => string;

/** Parses "owner/repo#12" or an issue URL. */
export function parseIssueRef(ref: string): { repo: string; number: number } {
  const u = /github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(ref);
  if (u) return { repo: u[1]!, number: Number(u[2]) };
  const s = /^([^/\s]+\/[^#\s]+)#(\d+)$/.exec(ref.trim());
  if (s) return { repo: s[1]!, number: Number(s[2]) };
  throw new Error(`Not a GitHub issue reference: "${ref}" (use owner/repo#123 or an issue URL)`);
}

/** GitHub issue as a work item source; write-back posts progress as issue comments. */
export class GitHubIssueAdapter implements InputAdapter {
  readonly name = 'github';
  constructor(private readonly gh: Gh = realGh, private readonly cwd = process.cwd()) {}

  async fetch(ref: string): Promise<WorkItem> {
    const { repo, number } = parseIssueRef(ref);
    const j = JSON.parse(this.gh(this.cwd, 'issue', 'view', String(number), '-R', repo, '--json', 'number,title,body,labels,url,comments')) as {
      number: number;
      title: string;
      body: string;
      url: string;
      labels: { name: string }[];
      comments: { body: string }[];
    };
    const isBug = j.labels.some((l) => /bug/i.test(l.name));
    // Comments often carry the clarifications; include human ones after the body.
    const extra = j.comments.map((c) => c.body).filter((b) => !b.startsWith('[factory]')).join('\n\n---\n\n');
    return {
      id: `gh-${repo.replace('/', '-')}-${j.number}`,
      source: this.name,
      type: isBug ? 'bug' : 'feature',
      title: j.title,
      description: extra ? `${j.body}\n\n## Discussion\n${extra}` : j.body,
      links: [j.url],
      sourceRef: `${repo}#${j.number}`,
    };
  }

  async report(workItem: WorkItem, event: RunEvent): Promise<void> {
    if (!workItem.sourceRef) return;
    const { repo, number } = parseIssueRef(workItem.sourceRef);
    this.gh(this.cwd, 'issue', 'comment', String(number), '-R', repo, '--body', `[factory] ${event.type}: ${event.message}`);
  }
}

registerAdapter(new GitHubIssueAdapter());

// ---------- post-merge failure -> bug report -> new work item ----------
export interface PostMergeResult {
  checked: number;
  failed: string[];
  issueUrl?: string;
  queuedId?: number;
}

/**
 * After a merge, look at the checks CI ran on the merge commit. If any failed, open a GitHub issue with the evidence and
 * queue it as a new work item (it passes through the normal gates, so high-risk rules still apply).
 */
export function reportPostMergeFailure(i: { prRef: string; runId: string; title: string; target: string; queue: Queue; gh?: Gh }): PostMergeResult {
  const gh = i.gh ?? realGh;
  const { owner, repo, number } = parsePrUrl(i.prRef);
  const sha = (JSON.parse(gh(i.target, 'pr', 'view', i.prRef, '--json', 'mergeCommit')) as { mergeCommit?: { oid?: string } }).mergeCommit?.oid;
  if (!sha) return { checked: 0, failed: [] };
  const raw = JSON.parse(gh(i.target, 'api', `repos/${owner}/${repo}/commits/${sha}/check-runs`)) as { check_runs: { name: string; conclusion: string | null; html_url: string }[] };
  const failed = raw.check_runs.filter((c) => c.conclusion === 'failure' || c.conclusion === 'timed_out' || c.conclusion === 'cancelled');
  if (!failed.length) return { checked: raw.check_runs.length, failed: [] };

  const body = [
    `Post-merge CI failed on \`${sha.slice(0, 8)}\` after the factory merged #${number} (run \`${i.runId}\`: ${i.title}).`,
    '',
    ...failed.map((c) => `- **${c.name}**: ${c.conclusion} (${c.html_url})`),
    '',
    'Expected: all tests pass in CI before merge. Please find the cause and fix it; do not weaken the failing check.',
    '',
    'Labels: bug',
  ].join('\n');
  const issueUrl = gh(i.target, 'issue', 'create', '-R', `${owner}/${repo}`, '--title', `Post-merge CI failure after #${number}`, '--body', body, '--label', 'bug');
  const item = i.queue.enqueue({ adapter: 'github', ref: issueUrl, target: i.target });
  return { checked: raw.check_runs.length, failed: failed.map((c) => c.name), issueUrl, queuedId: item.id };
}
