import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PromptAdapter } from './adapters.js';
import type { PlannerResult } from './agents.js';
import type { PlanBody } from './domain.js';
import { EnvironmentBlockedError } from './environment.js';
import { DryRunPrService } from './pr.js';
import { advance, type Deps } from './runner.js';
import { createStubAgents, type StubScript } from './stubs.js';
import { Store } from './store.js';
import { WorkspaceManager } from './workspace.js';

const sh = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' });

const body = (over: Partial<PlanBody> = {}): PlanBody => ({
  summary: 'Add DELETE /notes/{id}',
  requirements: [{ id: 'R1', text: 'Delete a note', acceptance: ['DELETE existing returns 204', 'DELETE unknown returns 404'] }],
  tasks: [{ id: 'T1', service: 'notes-api', stack: 'dotnet', description: 'Add endpoint', requirements: ['R1'], dependsOn: [] }],
  contracts: [{ service: 'notes-api', kind: 'openapi', path: 'services/notes-api/openapi.yaml', change: 'modified', endpoints: [] }],
  dependencies: [],
  uiAffected: false,
  risk: { level: 'low', triggers: [] },
  assumptions: [],
  decisions: [],
  ...over,
});
const planResult = (over: Partial<PlanBody> = {}): PlannerResult => ({ output: { kind: 'plan', understanding: '', questions: [], plan: body(over) } });
const questionResult = (q: string): PlannerResult => ({ output: { kind: 'question', understanding: 'u', questions: [{ text: q, why: 'matters', options: ['a', 'b'] }], plan: null } });

let tmp: string;
let target: string;
let store: Store;
let dbPath: string;
let prOut: string[];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'factory-test-'));
  target = join(tmp, 'target');
  mkdirSync(join(target, 'services', 'notes-api'), { recursive: true });
  writeFileSync(join(target, 'services', 'notes-api', 'service.yaml'), 'name: notes-api\nstack: dotnet\npath: services/notes-api\n');
  writeFileSync(join(target, 'README.md'), '# target\n');
  sh(target, 'init', '-b', 'main');
  sh(target, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
  sh(target, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init');
  sh(target, 'config', 'user.name', 't');
  sh(target, 'config', 'user.email', 't@t');
  dbPath = join(tmp, 'f.db');
  store = new Store(dbPath);
  prOut = [];
});
afterEach(() => store.close());

function deps(script: StubScript, over: Partial<Deps> = {}) {
  const agents = createStubAgents(script);
  const d: Deps = {
    store,
    agents,
    workspaces: new WorkspaceManager(join(tmp, 'work')),
    pr: new DryRunPrService((s) => prOut.push(s)),
    ...over,
  };
  return { d, agents };
}
async function newRun() {
  return store.createRun(await new PromptAdapter().fetch('Add DELETE /notes/{id}'), target);
}

describe('runner (no LLM calls)', () => {
  it('happy path: plan -> build -> integration -> gates -> PR -> review -> ci -> merge attempt', async () => {
    const { d, agents } = deps({ planner: [planResult()] });
    const run = await newRun();
    const done = await advance(run.id, d);
    // Dry-run PR service never merges, so the run ends awaiting a human, not merged.
    expect(done.state).toBe('awaiting_human');
    expect(store.transitions(run.id).map((t) => t.to)).toEqual(['building', 'integration', 'gates', 'pr_open', 'review', 'ci_wait', 'merging', 'awaiting_human']);
    expect(agents.calls).toContain('reviewer');
    expect(prOut.join('\n')).toContain('DRY RUN');
    expect(prOut.join('\n')).toContain('.factory/plan-v1.md'); // stub implementer's real commit shows in the diff
  });

  it('a cancel request aborts the run at the next stage boundary; log lines are persisted', async () => {
    const { d } = deps({ planner: [planResult()] }, { stopAfter: 'building' });
    const run = await newRun();
    await advance(run.id, d);
    store.requestCancel(run.id);
    store.setStatus(run.id, 'running');
    const done = await advance(run.id, { ...d, stopAfter: undefined });
    expect(done.state).toBe('escalated');
    expect(done.ctx.escalationReason).toMatch(/cancelled/);
    expect(store.getLog(run.id).length).toBeGreaterThan(0);
  });
  it('batched questions are stored with options and round; planning resumes only when all are answered', async () => {
    const batch: PlannerResult = { output: { kind: 'question', understanding: 'delete a note', questions: [{ text: 'Soft or hard?', why: 'data loss', options: ['soft', 'hard'] }, { text: 'Auth?', why: 'security', options: [] }], plan: null } };
    const { d } = deps({ planner: [batch, planResult()] });
    const run = await newRun();
    await advance(run.id, d);
    const open = store.questions(run.id).filter((q) => q.kind === 'clarify');
    expect(open).toHaveLength(2);
    expect(open[0]!.meta).toMatchObject({ options: ['soft', 'hard'], round: 1, understanding: 'delete a note' });
    store.answerQuestion(open[0]!.id, 'soft');
    expect(store.openCount(run.id, 'clarify')).toBe(1);
    store.answerQuestion(open[1]!.id, 'none');
    const done = await advance(run.id, d);
    expect(done.state).toBe('awaiting_human');
  });

  it('assumptions are put to the human one question each, the plan is not accepted until they are settled, then they become decisions', async () => {
    const withAssumptions = planResult({ assumptions: ['Notes are deleted permanently', 'No authentication is required'] });
    const reworded = planResult({ assumptions: ['Deletion of notes is permanent'], decisions: [{ title: 'Existing', rationale: 'r' }] });
    const { d } = deps({ planner: [withAssumptions, reworded] });
    const run = await newRun();
    const first = await advance(run.id, d);
    expect(first.state).toBe('awaiting_input');
    expect(store.latestPlan(run.id)).toBeFalsy(); // the plan with assumptions was not accepted
    const qs = store.questions(run.id).filter((q) => q.kind === 'clarify');
    expect(qs).toHaveLength(2);
    expect(qs[0]!.meta).toMatchObject({ assumption: 'Notes are deleted permanently', round: 1 });
    store.answerQuestion(qs[0]!.id, 'Yes, that is right');
    store.answerQuestion(qs[1]!.id, 'No, instead: use basic auth');
    const done = await advance(run.id, d);
    expect(done.state).toBe('awaiting_human');
    const p = store.latestPlan(run.id)!;
    expect(p.assumptions).toEqual([]); // the re-worded, already-confirmed assumption is settled, not asked again
    expect(p.decisions.map((x) => x.title)).toContain('Deletion of notes is permanent');
    expect(store.questions(run.id).filter((q) => q.kind === 'clarify')).toHaveLength(2);
  });

  it('reviewPlan stops at the gate even for a low-risk plan; "revise:" re-plans with the feedback and the previous plan', async () => {
    const seen: { qa: number; prev: boolean }[] = [];
    const agents = createStubAgents({ planner: [planResult(), planResult({ summary: 'v2' })] }, { planner: async (i) => {
      seen.push({ qa: i.qa.length, prev: !!i.previousPlan });
      return planResult(seen.length === 1 ? {} : { summary: 'v2' });
    } });
    const d: Deps = { store, agents, workspaces: new WorkspaceManager(join(tmp, 'work')), pr: new DryRunPrService((s) => prOut.push(s)) };
    const run = store.createRun(await new PromptAdapter().fetch('Add DELETE /notes/{id}'), target, { reviewPlan: true });
    await advance(run.id, d);
    expect(store.getRun(run.id)!.state).toBe('awaiting_plan_gate');
    const gate = store.openQuestion(run.id, 'gate')!;
    expect(gate.question).toContain('you asked to review every plan');
    store.answerQuestion(gate.id, 'revise: also return the deleted note');
    await advance(run.id, d); // re-plans, then parks at the gate again
    expect(seen[1]).toEqual({ qa: 1, prev: true });
    expect(store.latestPlan(run.id)!.planVersion).toBe(2);
    const gate2 = store.openQuestion(run.id, 'gate')!;
    expect(gate2.question).toContain('[plan v2]');
    store.answerQuestion(gate2.id, 'no');
    const done = await advance(run.id, d);
    expect(done.ctx.escalationReason).toMatch(/rejected/);
  });
  it('integration fails twice then escalates; implementer gets failure reports, not test source', async () => {
    const f = { id: 'f1', request: 'DELETE /notes/1', expected: '204', actual: '500', planRef: 'R1' };
    const { d, agents } = deps({
      planner: [planResult()],
      integration: [
        { outcome: 'fail', failures: [f] },
        { outcome: 'fail', failures: [f] },
      ],
    });
    const run = await newRun();
    const done = await advance(run.id, d);
    expect(done.state).toBe('escalated');
    expect(done.ctx.escalationReason).toMatch(/integration loop reached its cap/);
    expect(agents.calls.filter((c) => c === 'runIntegration')).toHaveLength(2);
    expect(agents.calls).toContain('implementer(failures=1,findings=0)');
  });

  it('a plan flaw reported by the arbiter escalates immediately', async () => {
    const f = { id: 'f1', request: 'x', expected: 'a', actual: 'b', planRef: 'R1' };
    const { d, agents } = deps({ planner: [planResult()], integration: [{ outcome: 'fail', failures: [f] }], arbiterCause: 'plan' });
    const run = await newRun();
    const done = await advance(run.id, d);
    expect(done.state).toBe('escalated');
    expect(done.ctx.escalationReason).toMatch(/plan flaw/);
    expect(agents.calls.filter((c) => c === 'runIntegration')).toHaveLength(1);
  });

  it('an environment problem (port taken) pauses for a human, counts no failed attempt, and a retry continues', async () => {
    const { d, agents } = deps({ planner: [planResult()] });
    const real = agents.runIntegration.bind(agents);
    let calls = 0;
    d.agents.runIntegration = async (i) => {
      if (calls++ === 0) throw new EnvironmentBlockedError('port 5001 is already in use');
      return real(i);
    };
    const run = await newRun();
    const paused = await advance(run.id, d);
    expect(paused.state).toBe('integration');
    expect(paused.status).toBe('paused');
    expect(paused.ctx.blocked).toMatch(/port 5001/);
    expect(paused.ctx.counters.integration).toBe(0);
    const done = await advance(run.id, d); // the human clicked Retry
    expect(done.state).toBe('awaiting_human');
    expect(done.ctx.blocked).toBeUndefined();
    expect(done.ctx.counters.integration).toBe(0);
  });

  it('a crash mid-stage resumes from the persisted checkpoint (new Store instance = restart)', async () => {
    const script: StubScript = { planner: [planResult()], crashOnce: { runIntegration: true } };
    const first = deps(script);
    const run = await newRun();
    await expect(advance(run.id, first.d)).rejects.toThrow(/simulated crash/);
    expect(store.getRun(run.id)!.state).toBe('integration');
    expect(store.getRun(run.id)!.status).toBe('paused');
    store.close();

    store = new Store(dbPath); // simulate process restart
    const second = deps({}, { store });
    // The stub agents' crash flag lives in `first`; reuse them so the planner queue / crash state carry over.
    second.d.agents = first.agents;
    const done = await advance(run.id, second.d);
    expect(done.state).toBe('awaiting_human');
    expect(first.agents.calls.filter((c) => c === 'implementer(failures=0,findings=0)')).toHaveLength(1); // build not repeated
  });

  it('a planner question survives a restart and is answered on resume', async () => {
    const { d } = deps({ planner: [questionResult('Soft or hard delete?'), planResult()] });
    const run = await newRun();
    const paused = await advance(run.id, d); // no `ask` => no human available
    expect(paused.state).toBe('awaiting_input');
    expect(paused.status).toBe('paused');
    store.close();

    store = new Store(dbPath);
    expect(store.openQuestion(run.id, 'clarify')?.question).toBe('Soft or hard delete?');
    const second = deps({ planner: [planResult()] }, { store, ask: async () => 'Hard delete.' });
    const done = await advance(run.id, second.d);
    expect(done.state).toBe('awaiting_human');
    expect(store.answeredQuestions(run.id, 'clarify').map((q) => q.answer)).toEqual(['Hard delete.']);
  });

  it('a risky plan stops at the human gate and rejection escalates', async () => {
    const risky = planResult({ risk: { level: 'high', triggers: ['auth'] } });
    const { d } = deps({ planner: [risky] });
    const run = await newRun();
    expect((await advance(run.id, d)).state).toBe('awaiting_plan_gate');

    const approve = deps({}, { ask: async () => 'no' });
    expect((await advance(run.id, approve.d)).state).toBe('escalated');
  });

  it('a gate answered out-of-band (factory answer) is picked up on resume without a duplicate question', async () => {
    const { d } = deps({ planner: [planResult({ risk: { level: 'high', triggers: ['auth'] } })] });
    const run = await newRun();
    expect((await advance(run.id, d)).state).toBe('awaiting_plan_gate');
    store.answerQuestion(store.openQuestion(run.id, 'gate')!.id, 'yes');
    const done = await advance(run.id, deps({}).d);
    expect(done.state).toBe('awaiting_human'); // gate passed, ran to the (dry-run) end
    expect(store.answeredQuestions(run.id, 'gate')).toHaveLength(1);
  });

  it('an invalid planner plan fails the run', async () => {
    const bad = { output: { kind: 'plan', understanding: '', questions: [], plan: { ...body(), requirements: [] } } } as unknown as PlannerResult;
    const { d } = deps({ planner: [bad] });
    const run = await newRun();
    const done = await advance(run.id, d);
    expect(done.state).toBe('failed');
  });

  it('stopAfter pr_open stops with the PR described and nothing merged', async () => {
    const { d } = deps({ planner: [planResult()] }, { stopAfter: 'pr_open' });
    const run = await newRun();
    const done = await advance(run.id, d);
    expect(done.status).toBe('stopped');
    expect(store.transitions(run.id).at(-1)!.from).toBe('pr_open');
    expect(prOut.length).toBe(1);
  });
});

describe('workspaces', () => {
  it('workspace B is blind: empty dir with only the contract slice, not a checkout of the target', async () => {
    const { d } = deps({ planner: [planResult()] }, { stopAfter: 'building' });
    const run = await newRun();
    await advance(run.id, d);
    const ws = d.workspaces.create(run.id, target);
    expect(readdirSync(ws.b).sort()).toEqual(['README.md', 'contract.json', 'helpers.mjs']);
    expect(existsSync(join(ws.b, 'services'))).toBe(false);
    expect(existsSync(join(ws.b, '.git'))).toBe(false);
    const slice = JSON.parse(String(execFileSync('node', ['-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(join(ws.b, 'contract.json'))}))`])));
    expect(Object.keys(slice).sort()).toEqual(['acceptance', 'contracts', 'dependencies']); // no tasks, no code
    expect(existsSync(join(ws.a, 'services', 'notes-api', 'service.yaml'))).toBe(true); // A is a real checkout
  });
});
