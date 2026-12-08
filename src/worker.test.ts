import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlanBody } from './domain.js';
import { Memory } from './memory.js';
import { DryRunPrService } from './pr.js';
import { Queue } from './queue.js';
import { SettingsStore } from './settings.js';
import { Store } from './store.js';
import { createStubAgents } from './stubs.js';
import { WorkspaceManager } from './workspace.js';
import { Worker } from './worker.js';

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' });
const plan: PlanBody = {
  summary: 's',
  requirements: [{ id: 'R1', text: 't', acceptance: ['a'] }],
  tasks: [{ id: 'T1', service: 'notes-api', stack: 'dotnet', description: 'd', requirements: ['R1'], dependsOn: [] }],
  contracts: [],
  dependencies: [],
  uiAffected: false,
  risk: { level: 'low', triggers: [] },
  assumptions: [],
  decisions: [],
};

let tmp: string;
let store: Store;
let queue: Queue;
let settings: SettingsStore;
let worker: Worker;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'worker-test-'));
  const target = join(tmp, 'target');
  mkdirSync(join(target, 'services', 'notes-api'), { recursive: true });
  writeFileSync(join(target, 'services', 'notes-api', 'service.yaml'), 'name: notes-api\nstack: dotnet\npath: services/notes-api\n');
  git(target, 'init', '-b', 'main');
  git(target, 'config', 'user.name', 't');
  git(target, 'config', 'user.email', 't@t');
  git(target, 'add', '-A');
  git(target, 'commit', '-m', 'init');
  store = new Store(':memory:');
  queue = new Queue(store.raw);
  settings = new SettingsStore(store.raw);
  settings.set({ targets: [{ name: 'tgt', path: target }] });
  worker = new Worker({
    store,
    queue,
    memory: new Memory(store.raw),
    settings,
    makeDeps: () => ({
      store,
      agents: createStubAgents({ planner: [{ output: { kind: 'plan', question: null, plan } }] }),
      workspaces: new WorkspaceManager(join(tmp, 'work')),
      pr: new DryRunPrService(() => {}),
    }),
  });
});
afterEach(() => store.close());

describe('queue', () => {
  it('persists options and only cancels queued items', () => {
    const a = queue.enqueue({ adapter: 'prompt', ref: 'x', target: 't', options: { budgetUsd: 2 } });
    expect(queue.get(a.id)!.options.budgetUsd).toBe(2);
    expect(queue.cancel(a.id)).toBe(true);
    expect(queue.cancel(a.id)).toBe(false);
    expect(queue.next()).toBeUndefined();
  });
});

describe('worker', () => {
  it('takes a queued item through to a terminal run with its options persisted', async () => {
    queue.enqueue({ adapter: 'prompt', ref: 'Add DELETE', target: settings.resolveTarget('tgt')!, options: { budgetUsd: 7 } });
    await worker.tick();
    const [run] = store.listRuns();
    expect(run!.options.budgetUsd).toBe(7);
    expect(queue.list()[0]!.runId).toBe(run!.id);
    expect(run!.state).toBe('awaiting_human');
    expect(queue.list()[0]!.status).toBe('done');
    expect(worker.status().active).toBeNull();
  });

  it('does not take work while disabled', async () => {
    settings.set({ ...settings.get(), workerEnabled: false });
    queue.enqueue({ adapter: 'prompt', ref: 'x', target: settings.resolveTarget('tgt')! });
    await worker.tick();
    expect(store.listRuns()).toHaveLength(0);
  });

  it('requeue creates a new queued item carrying the guidance and options', () => {
    const run = store.createRun({ id: 'w', source: 'prompt', type: 'feature', title: 'Add delete', description: 'details', links: [], sourceRef: null }, 'T', { budgetUsd: 4 });
    const r = worker.requeue(run.id, 'use soft delete');
    const item = queue.get(r.queueId!)!;
    expect(item.ref).toContain('use soft delete');
    expect(item.ref).toContain('Add delete');
    expect(item.options.budgetUsd).toBe(4);
  });

  it('resume refuses terminal runs and a second concurrent run', () => {
    const a = store.createRun({ id: 'a', source: 'prompt', type: 'feature', title: 'A', description: '', links: [], sourceRef: null }, 'T');
    const b = store.createRun({ id: 'b', source: 'prompt', type: 'feature', title: 'B', description: '', links: [], sourceRef: null }, 'T');
    expect(worker.resume(a.id).ok).toBe(true);
    expect(worker.resume(b.id).ok).toBe(false);
    expect(worker.resume('nope').ok).toBe(false);
  });
});
describe('continue a dry run as a real run', () => {
  async function finishedDryRun() {
    queue.enqueue({ adapter: 'prompt', ref: 'Add DELETE', target: settings.resolveTarget('tgt')!, options: { createPr: false } });
    await worker.tick();
    return store.listRuns()[0]!;
  }

  it('refuses without an origin remote, then flips to a real run, clears the dry-run PR and goes back to pr_open', async () => {
    const run = await finishedDryRun();
    expect(run.state).toBe('awaiting_human');
    expect(run.ctx.prRef).toMatch(/^dry-run:/);
    expect(worker.continueReal(run.id).ok).toBe(false); // no origin remote in the test repo
    git(run.target, 'remote', 'add', 'origin', 'https://example.invalid/x.git');
    const r = worker.continueReal(run.id);
    expect(r.ok).toBe(true);
    while (worker.status().running || worker.status().active) await new Promise((res) => setTimeout(res, 20)); // let the woken worker finish before the store closes
    const after = store.getRun(run.id)!;
    expect(after.options.createPr).toBe(true);
    expect(store.transitions(run.id).some((t) => t.event === 'continue_real' && t.from === 'awaiting_human' && t.to === 'pr_open')).toBe(true);
    expect(worker.continueReal(run.id).ok).toBe(false); // already real
  });

  it('refuses merged runs', async () => {
    const run = await finishedDryRun();
    store.recordTransition(run.id, 'awaiting_human', 'merged', { type: 'merged' }, run.ctx);
    expect(worker.continueReal(run.id).message).toMatch(/already merged locally/);
  });
});

describe('role skills', () => {
  it('stores skills and renders enabled ones per role only', () => {
    settings.setSkills([
      { role: 'implementer', name: 'Errors', instructions: 'Use RFC7807', enabled: true },
      { role: 'implementer', name: 'Off', instructions: 'ignored', enabled: false },
      { role: 'reviewer', name: 'Sec', instructions: 'Check authz', enabled: true },
    ]);
    expect(settings.promptFor('implementer')).toContain('Use RFC7807');
    expect(settings.promptFor('implementer')).not.toContain('ignored');
    expect(settings.promptFor('implementer')).not.toContain('Check authz');
    expect(settings.promptFor('planner')).toBe('');
    expect(() => settings.setSkills([{ role: 'bogus', name: 'x', instructions: 'y' }])).toThrow();
    expect(settings.skills()).toHaveLength(3);
  });
});
