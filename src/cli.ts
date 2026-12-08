#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { getAdapter } from './adapters.js';
import { createStubAgents } from './stubs.js';
import { createSdkPlanner } from './planner.js';
import { DryRunPrService, GhPrService } from './pr.js';
import { advance, type Deps } from './runner.js';
import { Store } from './store.js';
import { WorkspaceManager } from './workspace.js';
import type { RunState } from './machine.js';

const USAGE = `factory run "<prompt>" --target <repo> [--adapter prompt] [--model <id>] [--create-pr] [--non-interactive] [--stop-after <state>]
factory resume <runId> [--non-interactive]
factory answer <runId> "<text>"      (answer an open question or plan gate, then resume)
factory status [<runId>]

Env: FACTORY_DB (default .factory.db), FACTORY_WORK (default .work)`;

function makeDeps(store: Store, opts: { model?: string; createPr: boolean; interactive: boolean; stopAfter?: RunState }): { deps: Deps; close: () => void } {
  const rl = opts.interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const deps: Deps = {
    store,
    // Phase 1: real planner, stubbed implementer/tester/reviewer/UI.
    agents: createStubAgents({}, { planner: createSdkPlanner({ model: opts.model }) }),
    workspaces: new WorkspaceManager(resolve(process.env.FACTORY_WORK ?? '.work')),
    pr: opts.createPr ? new GhPrService() : new DryRunPrService(),
    ask: rl ? async (q) => (await rl.question(`\n${q}\n> `)).trim() : undefined,
    stopAfter: opts.stopAfter,
    log: (m) => console.error(m),
  };
  return { deps, close: () => rl?.close() };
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
      'non-interactive': { type: 'boolean', default: false },
      'stop-after': { type: 'string' },
    },
  });
  const store = new Store(resolve(process.env.FACTORY_DB ?? '.factory.db'));
  const common = {
    model: values.model,
    createPr: values['create-pr']!,
    interactive: !values['non-interactive'],
    stopAfter: values['stop-after'] as RunState | undefined,
  };

  try {
    if (cmd === 'run') {
      const ref = positionals[0];
      if (!ref || !values.target) throw new Error(USAGE);
      const workItem = await getAdapter(values.adapter!).fetch(ref);
      const run = store.createRun(workItem, resolve(values.target));
      console.error(`Run ${run.id} created for "${workItem.title}"`);
      const { deps, close } = makeDeps(store, common);
      try {
        const done = await advance(run.id, deps);
        console.error(`Run ${done.id}: state=${done.state} status=${done.status} cost=$${done.costUsd.toFixed(4)}`);
        if (done.ctx.escalationReason) console.error(`Reason: ${done.ctx.escalationReason}`);
      } finally {
        close();
      }
    } else if (cmd === 'resume') {
      const id = positionals[0];
      if (!id) throw new Error(USAGE);
      const { deps, close } = makeDeps(store, common);
      try {
        const done = await advance(id, deps);
        console.error(`Run ${done.id}: state=${done.state} status=${done.status} cost=$${done.costUsd.toFixed(4)}`);
      } finally {
        close();
      }
    } else if (cmd === 'answer') {
      // Answer the run's open clarifying question or plan gate out-of-band; then `resume` continues.
      const [id, ...text] = positionals;
      const run = id ? store.getRun(id) : undefined;
      if (!run || !text.length) throw new Error(USAGE);
      const q = store.openQuestion(run.id, run.state === 'awaiting_plan_gate' ? 'gate' : 'clarify');
      if (!q) throw new Error(`Run ${run.id} has no open question (state=${run.state})`);
      store.answerQuestion(q.id, text.join(' '));
      console.error(`Answered question ${q.id} for run ${run.id}`);
    } else if (cmd === 'status') {
      const id = positionals[0];
      const runs = id ? [store.getRun(id)].filter((r) => !!r) : store.listRuns();
      for (const r of runs) {
        console.log(`${r!.id}  ${r!.state.padEnd(20)} ${r!.status.padEnd(8)} $${r!.costUsd.toFixed(4)}  ${r!.workItem.title}`);
        if (id) for (const t of store.transitions(r!.id)) console.log(`   ${t.at}  ${t.from} --${t.event}--> ${t.to}`);
      }
    } else {
      console.log(USAGE);
    }
  } finally {
    store.close();
  }
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
