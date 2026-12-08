import { describe, expect, it } from 'vitest';
import { GitHubIssueAdapter, parseIssueRef, reportPostMergeFailure } from './github.js';
import { Queue } from './queue.js';
import { Store } from './store.js';

describe('GitHubIssueAdapter', () => {
  it('parses refs', () => {
    expect(parseIssueRef('o/r#12')).toEqual({ repo: 'o/r', number: 12 });
    expect(parseIssueRef('https://github.com/o/r/issues/7')).toEqual({ repo: 'o/r', number: 7 });
    expect(() => parseIssueRef('nope')).toThrow();
  });

  it('normalizes an issue to a WorkItem (bug label -> bug, human comments appended, factory comments skipped) and writes back', async () => {
    const calls: string[][] = [];
    const gh = (_cwd: string, ...a: string[]) => {
      calls.push(a);
      return JSON.stringify({ number: 3, title: 'Crash on delete', body: 'It 500s', url: 'u', labels: [{ name: 'bug' }], comments: [{ body: 'happens with empty title' }, { body: '[factory] planning: started' }] });
    };
    const adapter = new GitHubIssueAdapter(gh, '.');
    const w = await adapter.fetch('o/r#3');
    expect(w).toMatchObject({ type: 'bug', title: 'Crash on delete', sourceRef: 'o/r#3' });
    expect(w.description).toContain('happens with empty title');
    expect(w.description).not.toContain('[factory]');
    await adapter.report(w, { type: 'merged', message: 'done' });
    expect(calls.at(-1)).toEqual(['issue', 'comment', '3', '-R', 'o/r', '--body', '[factory] merged: done']);
  });
});

describe('post-merge failure', () => {
  const store = new Store(':memory:');
  const queue = new Queue(store.raw);
  const prRef = 'https://github.com/o/r/pull/5';

  it('files a bug issue and queues it when CI failed on the merge commit', () => {
    const gh = (_c: string, ...a: string[]) => {
      if (a[0] === 'pr') return JSON.stringify({ mergeCommit: { oid: 'abcdef1234' } });
      if (a[0] === 'api') return JSON.stringify({ check_runs: [{ name: 'build', conclusion: 'success', html_url: 'x' }, { name: 'tests', conclusion: 'failure', html_url: 'http://ci/1' }] });
      return 'https://github.com/o/r/issues/9';
    };
    const r = reportPostMergeFailure({ prRef, runId: 'run1', title: 'Add delete', target: 'T', queue, gh });
    expect(r).toMatchObject({ failed: ['tests'], issueUrl: 'https://github.com/o/r/issues/9' });
    expect(queue.list()[0]).toMatchObject({ adapter: 'github', ref: 'https://github.com/o/r/issues/9', status: 'queued' });
  });

  it('does nothing when CI is green', () => {
    const gh = (_c: string, ...a: string[]) => (a[0] === 'pr' ? JSON.stringify({ mergeCommit: { oid: 'abc' } }) : JSON.stringify({ check_runs: [{ name: 'build', conclusion: 'success', html_url: 'x' }] }));
    expect(reportPostMergeFailure({ prRef, runId: 'r', title: 't', target: 'T', queue, gh })).toEqual({ checked: 1, failed: [] });
  });
});
