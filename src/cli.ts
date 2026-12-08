#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { getAdapter } from './adapters.js';
import './github.js'; // registers the GitHub issue adapter
import { reportPostMergeFailure } from './github.js';
import { Memory } from './memory.js';
import { buildDeps } from './deps.js';
import { RunOptionsSchema } from './options.js';
import { SettingsStore } from './settings.js';
import { Worker } from './worker.js';
import { Queue } from './queue.js';
import { advance, type Deps } from './runner.js';
import { startServer } from './server.js';
import { Store } from './store.js';
import { TERMINAL_STATES, type RunState } from './machine.js';

const USAGE = `factory run "<prompt>" --target <repo> [--adapter prompt|github] [--model <id>] [--create-pr] [--review-plan] [--stubs] [--non-interactive] [--stop-after <state>] [--budget <usd>]
factory resume <runId> [same options]
factory answer <runId> "<text>"       answer an open question, plan gate or budget prompt, then resume
factory status [<runId>]
factory serve [--port 4317]           dashboard + API + queue worker (one work item at a time)
factory queue add "<prompt>" --target <repo> [--adapter prompt|github]
factory postmerge <runId>             check CI on the merge commit; on failure file a bug issue and queue it

--stubs      use canned agents (except the planner): no implementation, tests, review or merge happen
--create-pr  really push the branch, open the PR, post the review, wait for CI and merge. Without it the PR stage is a dry run.
Env: FACTORY_DB (default .factory.db), FACTORY_WORK (default .work), FACTORY_TOKEN (dashboard mutation token), SLACK_WEBHOOK_URL`;

interface Common {
  model?: string;
  createPr: boolean;
  reviewPlan: boolean;
  interactive: boolean;
  stubs: boolean;
  stopAfter?: RunState;
  budget: number;
}

function makeDeps(store: Store, o: Common): { deps: Deps; memory: Memory; close: () => void } {
  const memory = new Memory(store.raw);
  const rl = o.interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const options = RunOptionsSchema.parse({ createPr: o.createPr, reviewPlan: o.reviewPlan, stubs: o.stubs, stopAfter: o.stopAfter ?? null, budgetUsd: o.budget, model: o.model ?? null });
  const deps = buildDeps(store, memory, options, new SettingsStore(store.raw).get(), {
    ask: rl ? async (q) => (await rl.question(`\n${q}\n> `)).trim() : undefined,
    log: (m) => console.error(m),
  });
  return { deps, memory, close: () => rl?.close() };
}
async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      target: { type: 'string' },
      adapter: { type: 'string', default: 'prompt' },
      model: { type: 'string' },
      'create-pr': { type: 'boolean', default: false },
      'review-plan': { type: 'boolean', default: false },
      stubs: { type: 'boolean', default: false },
      'non-interactive': { type: 'boolean', default: false },
      'stop-after': { type: 'string' },
      budget: { type: 'string', default: '5' },
      port: { type: 'string', default: '4317' },
    },
  });
  const store = new Store(resolve(process.env.FACTORY_DB ?? '.factory.db'));
  const common: Common = {
    model: values.model,
    createPr: values['create-pr']!,
    reviewPlan: values['review-plan']!,
    interactive: !values['non-interactive'],
    stubs: values.stubs!,
    stopAfter: values['stop-after'] as RunState | undefined,
    budget: Number(values.budget),
  };
  const report = (r: { id: string; state: string; status: string; costUsd: number; ctx: { escalationReason?: string } }) => {
    console.error(`Run ${r.id}: state=${r.state} status=${r.status} cost=$${r.costUsd.toFixed(4)}`);
    if (r.ctx.escalationReason) console.error(`Reason: ${r.ctx.escalationReason}`);
  };

  let keepOpen = false;
  try {
    if (cmd === 'run') {
      const ref = positionals[0];
      if (!ref || !values.target) throw new Error(USAGE);
      const workItem = await getAdapter(values.adapter!).fetch(ref);
      const run = store.createRun(workItem, resolve(values.target), { createPr: common.createPr, reviewPlan: common.reviewPlan, stubs: common.stubs, stopAfter: common.stopAfter ?? null, budgetUsd: common.budget, model: common.model ?? null });
      console.error(`Run ${run.id} created for "${workItem.title}"`);
      const { deps, close } = makeDeps(store, common);
      try {
        report(await advance(run.id, deps));
      } finally {
        close();
      }
    } else if (cmd === 'resume') {
      const id = positionals[0];
      if (!id) throw new Error(USAGE);
      const { deps, close } = makeDeps(store, common);
      try {
        report(await advance(id, deps));
      } finally {
        close();
      }
    } else if (cmd === 'answer') {
      const [id, ...text] = positionals;
      const run = id ? store.getRun(id) : undefined;
      if (!run || !text.length) throw new Error(USAGE);
      const q = store.openQuestion(run.id, 'budget') ?? store.openQuestion(run.id, run.state === 'awaiting_plan_gate' ? 'gate' : 'clarify');
      if (!q) throw new Error(`Run ${run.id} has no open question (state=${run.state})`);
      store.answerQuestion(q.id, text.join(' '));
      console.error(`Answered ${q.kind} question ${q.id} for run ${run.id}; run "factory resume ${run.id}" to continue`);
    } else if (cmd === 'status') {
      const id = positionals[0];
      const runs = id ? [store.getRun(id)].filter((r) => !!r) : store.listRuns();
      for (const r of runs) {
        console.log(`${r!.id}  ${r!.state.padEnd(20)} ${r!.status.padEnd(8)} $${r!.costUsd.toFixed(4)}  ${r!.workItem.title}`);
        if (id) for (const t of store.transitions(r!.id)) console.log(`   ${t.at}  ${t.from} --${t.event}--> ${t.to}`);
      }
    } else if (cmd === 'queue' && positionals[0] === 'add') {
      const ref = positionals[1];
      if (!ref || !values.target) throw new Error(USAGE);
      const item = new Queue(store.raw).enqueue({ adapter: values.adapter!, ref, target: resolve(values.target) });
      console.error(`Queued item ${item.id}`);
    } else if (cmd === 'postmerge') {
      const run = positionals[0] ? store.getRun(positionals[0]) : undefined;
      if (!run?.ctx.prRef?.startsWith('http')) throw new Error('postmerge needs the id of a run that opened a real PR');
      const res = reportPostMergeFailure({ prRef: run.ctx.prRef, runId: run.id, title: run.workItem.title, target: run.target, queue: new Queue(store.raw) });
      console.error(res.failed.length ? `CI failed (${res.failed.join(', ')}); issue ${res.issueUrl} filed and queued as item ${res.queuedId}` : `No failing checks (${res.checked} checked)`);
    } else if (cmd === 'serve') {
      keepOpen = true;
      await serve(store, Number(values.port));
    } else {
      console.log(USAGE);
    }
  } finally {
    if (!keepOpen) store.close();
  }
}

/** Dashboard API + a single worker that takes queued items one at a time and drives them with `advance`. */
async function serve(store: Store, port: number): Promise<void> {
  const queue = new Queue(store.raw);
  const memory = new Memory(store.raw);
  const settings = new SettingsStore(store.raw);
  const worker = new Worker({ store, queue, memory, settings, log: (m) => console.error(m) });
  worker.start();
  const srv = await startServer({
    store, memory, queue, settings, controller: worker, port,
    token: process.env.FACTORY_TOKEN,
    workRoot: resolve(process.env.FACTORY_WORK ?? '.work'),
  });
  console.error(`Dashboard and API on http://127.0.0.1:${srv.port}  (worker polling every 2s; Ctrl+C to stop)`);
  process.once('SIGINT', () => {
    worker.stop();
    void srv.close().then(() => {
      store.close();
      process.exit(0);
    });
  });
  await new Promise(() => {}); // run until SIGINT
}
main().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
