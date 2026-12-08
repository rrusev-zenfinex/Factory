import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Memory } from './memory.js';
import { Queue } from './queue.js';
import { SettingsStore } from './settings.js';
import { startServer, type RunningServer } from './server.js';
import { Store } from './store.js';

let store: Store;
let srv: RunningServer;
let base: string;
let answered: string[];
let staticDir: string;
let controllerCalls: string[];

const workItem = { id: 'w1', source: 'prompt', type: 'feature' as const, title: 'Add delete', description: 'd', links: [], sourceRef: null };

async function boot(token?: string) {
  store = new Store(':memory:');
  answered = [];
  controllerCalls = [];
  staticDir = mkdtempSync(join(tmpdir(), 'dash-'));
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>dash</title>');
  mkdirSync(join(staticDir, 'assets'));
  writeFileSync(join(staticDir, 'assets', 'a.js'), 'console.log(1)');
  srv = await startServer({ store, memory: new Memory(store.raw), queue: new Queue(store.raw), settings: new SettingsStore(store.raw), controller: { wake: () => controllerCalls.push('wake'), status: () => ({ enabled: true, running: false, active: null }), resume: (id) => (controllerCalls.push('resume ' + id), { ok: true, message: 'resuming' }), cancel: (id) => (controllerCalls.push('cancel ' + id), { ok: true, message: 'cancelling' }), requeue: (id, g) => (controllerCalls.push('requeue ' + id + ' ' + g), { ok: true, message: 'queued', queueId: 1 }) }, workRoot: staticDir, port: 0, token, onAnswer: (id) => answered.push(id), staticDir });
  base = `http://127.0.0.1:${srv.port}`;
  new SettingsStore(store.raw).set({ targets: [{ name: 'T', path: 'T' }, { name: 'D:\\Sandbox', path: 'D:\\Sandbox' }] });
}
const json = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

/** Raw request so the path is NOT normalised by fetch/URL. */
function raw(path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: srv.port, path, method: 'GET' }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    r.on('error', reject);
    r.end();
  });
}

afterEach(async () => {
  await srv.close();
  store.close();
});

describe('server', () => {
  beforeEach(() => boot());

  it('lists runs and returns run detail with transitions, messages, plans and questions', async () => {
    const run = store.createRun(workItem, 'T');
    store.addMessage(run.id, 'planner', 'out', 'plan json', { tokensIn: 10, tokensOut: 20, costUsd: 0.5 });
    store.addQuestion(run.id, 'clarify', 'Soft or hard?');
    store.recordTransition(run.id, 'planning', 'awaiting_input', { type: 'question' }, run.ctx);

    const list = (await (await json('GET', '/api/runs')).json()) as { id: string; state: string; costUsd: number; title: string }[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: run.id, state: 'awaiting_input', costUsd: 0.5, title: 'Add delete' });

    const d = (await (await json('GET', `/api/runs/${run.id}`)).json()) as { transitions: unknown[]; messages: unknown[]; questions: { question: string }[]; plans: unknown[] };
    expect(d.transitions).toHaveLength(1);
    expect(d.messages).toHaveLength(1);
    expect(d.questions[0]!.question).toBe('Soft or hard?');
    expect((await json('GET', '/api/runs/nope')).status).toBe(404);
  });

  it('inbox lists unanswered questions; answering stores the answer and calls onAnswer', async () => {
    const run = store.createRun(workItem, 'T');
    store.addQuestion(run.id, 'clarify', 'Soft or hard?');
    const inbox = (await (await json('GET', '/api/inbox')).json()) as { runId: string; kind: string; title: string }[];
    expect(inbox).toEqual([expect.objectContaining({ runId: run.id, kind: 'clarify', title: 'Add delete' })]);

    expect((await json('POST', `/api/runs/${run.id}/answer`, { answer: '' })).status).toBe(400);
    const res = await json('POST', `/api/runs/${run.id}/answer`, { answer: 'Hard delete' });
    expect(res.status).toBe(200);
    expect(answered).toEqual([run.id]);
    expect(store.answeredQuestions(run.id, 'clarify')[0]!.answer).toBe('Hard delete');
    expect(await (await json('GET', '/api/inbox')).json()).toEqual([]);
    expect((await json('POST', `/api/runs/${run.id}/answer`, { answer: 'again' })).status).toBe(409);
  });

  it('answers a plan gate when the run is parked at awaiting_plan_gate', async () => {
    const run = store.createRun(workItem, 'T');
    store.recordTransition(run.id, 'planning', 'awaiting_plan_gate', { type: 'plan_ready', uiAffected: false, gateReasons: ['auth'] }, run.ctx);
    store.addQuestion(run.id, 'gate', '[plan v1] Approve?');
    store.addQuestion(run.id, 'clarify', 'stray');
    await json('POST', `/api/runs/${run.id}/answer`, { answer: 'yes' });
    expect(store.answeredQuestions(run.id, 'gate')).toHaveLength(1);
    expect(store.openQuestion(run.id, 'clarify')).toBeDefined();
  });

  it('stats aggregate cost per day and per role plus loop counters', async () => {
    const run = store.createRun(workItem, 'T');
    store.addMessage(run.id, 'planner', 'out', 'x', { costUsd: 0.25 });
    store.addMessage(run.id, 'reviewer', 'out', 'y', { costUsd: 0.75 });
    const s = (await (await json('GET', '/api/stats')).json()) as { totalCostUsd: number; perRole: { role: string; costUsd: number }[]; perDay: { costUsd: number }[]; runs: number };
    expect(s.runs).toBe(1);
    expect(s.totalCostUsd).toBeCloseTo(1);
    expect(s.perRole.map((r) => r.role)).toEqual(['reviewer', 'planner']);
    expect(s.perDay[0]!.costUsd).toBeCloseTo(1);
  });

  it('queue: enqueue via POST, list via GET, validates input', async () => {
    const res = await json('POST', '/api/queue', { adapter: 'prompt', ref: 'Add X', target: 'D:\\Sandbox' });
    expect(res.status).toBe(201);
    expect(await (await json('GET', '/api/queue')).json()).toEqual([expect.objectContaining({ ref: 'Add X', status: 'queued' })]);
    expect((await json('POST', '/api/queue', { adapter: 'prompt' })).status).toBe(400);
  });

  it('memory: decisions CRUD, conventions accept/reject, services, search', async () => {
    const created = (await (await json('POST', '/api/memory/decisions', { title: 'Hard delete notes', rationale: 'no undo needed' })).json()) as { id: number };
    expect(created.id).toBeGreaterThan(0);
    const patched = (await (await json('PATCH', `/api/memory/decisions/${created.id}`, { rationale: 'no undo required, keeps store simple', status: 'superseded' })).json()) as { status: string; rationale: string };
    expect(patched).toMatchObject({ status: 'superseded', rationale: 'no undo required, keeps store simple' });
    expect(((await (await json('GET', '/api/memory/decisions?status=superseded')).json()) as unknown[]).length).toBe(1);
    expect(((await (await json('GET', '/api/memory/search?q=simple+store+undo')).json()) as unknown[]).length).toBe(1);
    expect((await json('PATCH', `/api/memory/decisions/${created.id}`, { status: 'bogus' })).status).toBe(400);
    expect((await json('DELETE', `/api/memory/decisions/${created.id}`)).status).toBe(200);
    expect((await json('GET', `/api/memory/decisions/${created.id}`)).status).toBe(404);

    const conv = (await (await json('POST', '/api/memory/conventions', { stack: 'dotnet', rule: 'Use records for DTOs' })).json()) as { id: number; status: string };
    expect(conv.status).toBe('proposed');
    const acc = (await (await json('PATCH', `/api/memory/conventions/${conv.id}`, { status: 'accepted' })).json()) as { status: string };
    expect(acc.status).toBe('accepted');
    expect(await (await json('GET', '/api/memory/services')).json()).toEqual([]);
  });

  it('rejects non-JSON bodies and oversized bodies', async () => {
    const wrongType = await fetch(base + '/api/queue', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hi' });
    expect(wrongType.status).toBe(415);
    const badJson = await fetch(base + '/api/queue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
    expect(badJson.status).toBe(400);
    const big = JSON.stringify({ adapter: 'prompt', ref: 'x'.repeat(2 * 1024 * 1024), target: 'T' });
    // The server may answer 413 or drop the connection while the client is still sending; either way it must not accept it.
    const outcome = await fetch(base + '/api/queue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: big }).then(
      (r) => r.status,
      () => 'connection-error' as const,
    );
    expect([413, 'connection-error']).toContain(outcome);
    expect(await (await json('GET', '/api/queue')).json()).toEqual([]);
  });

  it('refuses cross-origin mutating requests and sends no CORS headers', async () => {
    const res = await json('POST', '/api/queue', { adapter: 'prompt', ref: 'x', target: 'T' }, { origin: 'http://evil.example' });
    expect(res.status).toBe(403);
    const ok = await json('GET', '/api/runs');
    expect(ok.headers.get('access-control-allow-origin')).toBeNull();
    const same = await json('POST', '/api/queue', { adapter: 'prompt', ref: 'x', target: 'T' }, { origin: base });
    expect(same.status).toBe(201);
  });

  it('serves the dashboard but never files outside its directory', async () => {
    expect((await raw('/')).body).toContain('<title>dash</title>');
    expect((await raw('/assets/a.js')).body).toBe('console.log(1)');
    expect((await raw('/runs/some-spa-route')).body).toContain('<title>dash</title>'); // SPA fallback
    for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/assets/../../package.json', '/%2e%2e%2f%2e%2e%2fpackage.json']) {
      const r = await raw(p);
      expect(r.body, p).not.toContain('software-factory');
      expect(r.body, p).not.toContain('"name"');
    }
    expect((await raw('/missing.js')).status).toBe(404);
  });
});

describe('server with token', () => {
  beforeEach(() => boot('s3cret'));

  it('requires x-factory-token on mutating requests only', async () => {
    expect((await json('GET', '/api/runs')).status).toBe(200);
    const body = { adapter: 'prompt', ref: 'x', target: 'T' };
    expect((await json('POST', '/api/queue', body)).status).toBe(401);
    expect((await json('POST', '/api/queue', body, { 'x-factory-token': 'wrong' })).status).toBe(401);
    expect((await json('POST', '/api/queue', body, { 'x-factory-token': 's3cret' })).status).toBe(201);
    const run = store.createRun(workItem, 'T');
    store.addQuestion(run.id, 'clarify', 'q?');
    expect((await json('POST', `/api/runs/${run.id}/answer`, { answer: 'a' })).status).toBe(401);
    expect(answered).toEqual([]);
  });
});

describe('control plane', () => {
  beforeEach(() => boot());
  const putSettings = (s: unknown) => json('PUT', '/api/settings', s);

  it('settings round-trip, validate, and reject duplicates', async () => {
    const def = (await (await json('GET', '/api/settings')).json()) as { defaults: { budgetUsd: number }; caps: { review: number } };
    expect(def.defaults.budgetUsd).toBe(5);
    expect(def.caps.review).toBe(2);
    const ok = await putSettings({ targets: [{ name: 'sandbox', path: 'D:/x' }], defaults: { createPr: true, budgetUsd: 9 } });
    expect(ok.status).toBe(200);
    expect(((await (await json('GET', '/api/settings')).json()) as { defaults: { budgetUsd: number } }).defaults.budgetUsd).toBe(9);
    expect((await putSettings({ targets: [{ name: 'a', path: 'p' }, { name: 'a', path: 'q' }] })).status).toBe(400);
    expect((await putSettings({ caps: { review: 99 } })).status).toBe(400);
  });

  it('queue refuses unregistered targets, resolves names, stores options, and cancels', async () => {
    expect((await json('POST', '/api/queue', { adapter: 'prompt', ref: 'x', target: 'C:/Windows' })).status).toBe(400);
    await putSettings({ targets: [{ name: 'sandbox', path: 'D:/sandbox' }] }); // replaces the fixture targets
    const r = await json('POST', '/api/queue', { adapter: 'prompt', ref: 'Add thing', target: 'sandbox', options: { budgetUsd: 3, model: 'claude-sonnet-5-5' } });
    expect(r.status).toBe(201);
    const item = (await r.json()) as { id: number; target: string; options: { budgetUsd: number; model: string } };
    expect(item.target).toBe('D:/sandbox');
    expect(item.options).toMatchObject({ budgetUsd: 3, model: 'claude-sonnet-5-5' });
    expect(controllerCalls).toContain('wake');
    expect((await json('POST', `/api/queue/${item.id}/cancel`)).status).toBe(200);
    expect((await json('POST', `/api/queue/${item.id}/cancel`)).status).toBe(409);
    expect(((await (await json('GET', '/api/queue')).json()) as { status: string }[])[0]!.status).toBe('cancelled');
  });

  it('run controls delegate to the controller; unknown runs are 404', async () => {
    const run = store.createRun(workItem, 'T');
    expect((await json('POST', `/api/runs/${run.id}/resume`)).status).toBe(200);
    expect((await json('POST', `/api/runs/${run.id}/cancel`)).status).toBe(200);
    expect((await json('POST', `/api/runs/${run.id}/requeue`, { guidance: 'use soft delete' })).status).toBe(200);
    expect(controllerCalls).toEqual([`resume ${run.id}`, `cancel ${run.id}`, `requeue ${run.id} use soft delete`]);
    expect((await json('POST', '/api/runs/nope/resume')).status).toBe(404);
  });

  it('serves the run log incrementally', async () => {
    const run = store.createRun(workItem, 'T');
    store.addLog(run.id, 'one');
    store.addLog(run.id, 'two');
    const all = (await (await json('GET', `/api/runs/${run.id}/log`)).json()) as { id: number; line: string }[];
    expect(all.map((l) => l.line)).toEqual(['one', 'two']);
    const rest = (await (await json('GET', `/api/runs/${run.id}/log?after=${all[0]!.id}`)).json()) as { line: string }[];
    expect(rest.map((l) => l.line)).toEqual(['two']);
  });

  it('artifacts only serve bare png names from the run artifacts dir', async () => {
    const run = store.createRun(workItem, 'T');
    const dir = join(staticDir, run.id, 'c', 'artifacts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'after.png'), 'PNG');
    writeFileSync(join(staticDir, 'secret.png'), 'nope');
    expect(((await (await json('GET', `/api/runs/${run.id}/artifacts`)).json()) as string[])).toEqual(['after.png']);
    expect((await raw(`/api/runs/${run.id}/artifacts/after.png`)).body).toBe('PNG');
    expect((await raw(`/api/runs/${run.id}/artifacts/..%2F..%2F..%2Fsecret.png`)).status).toBe(404);
    expect((await raw(`/api/runs/${run.id}/artifacts/missing.png`)).status).toBe(404);
  });

  it('answers a question by id; plan gates need an explicit action', async () => {
    const run = store.createRun(workItem, 'T');
    const c = store.addQuestion(run.id, 'clarify', 'Soft or hard?', { options: ['soft', 'hard'], round: 1 });
    const g = store.addQuestion(run.id, 'gate', '[plan v1] Approve?');
    expect((await json('POST', `/api/questions/${c}/answer`, { answer: '' })).status).toBe(400);
    expect((await json('POST', `/api/questions/${c}/answer`, { answer: 'soft' })).status).toBe(200);
    expect((await json('POST', `/api/questions/${c}/answer`, { answer: 'again' })).status).toBe(409);
    expect(store.getQuestion(c)!.answer).toBe('soft');
    expect((await json('POST', `/api/questions/${g}/answer`, { answer: 'yes' })).status).toBe(400); // no guessing from prose
    expect((await json('POST', `/api/questions/${g}/answer`, { action: 'revise' })).status).toBe(400);
    expect((await json('POST', `/api/questions/${g}/answer`, { action: 'revise', answer: 'add auth' })).status).toBe(200);
    expect(store.getQuestion(g)!.answer).toBe('revise: add auth');
    const d = (await (await json('GET', `/api/runs/${run.id}`)).json()) as { questions: { meta: { options: string[] } | null }[] };
    expect(d.questions[0]!.meta!.options).toEqual(['soft', 'hard']);
  });

  it('skills round-trip and validate the role', async () => {
    const ok = await json('PUT', '/api/skills', [{ role: 'reviewer', name: 'Sec', instructions: 'Check authz' }]);
    expect(ok.status).toBe(200);
    expect(((await (await json('GET', '/api/skills')).json()) as { enabled: boolean }[])[0]!.enabled).toBe(true);
    expect((await json('PUT', '/api/skills', [{ role: 'nope', name: 'a', instructions: 'b' }])).status).toBe(400);
  });

  it('target validation, doctor and worker toggle', async () => {
    const bad = (await (await json('POST', '/api/targets/validate', { path: tmpdir() })).json()) as { ok: boolean };
    expect(bad.ok).toBe(false);
    const doc = (await (await json('GET', '/api/doctor')).json()) as { name: string; ok: boolean }[];
    expect(doc.find((c) => c.name === 'Node.js')?.ok).toBe(true);
    await json('POST', '/api/worker', { enabled: false });
    expect(((await (await json('GET', '/api/worker')).json()) as { enabled: boolean }).enabled).toBe(false);
  });
});