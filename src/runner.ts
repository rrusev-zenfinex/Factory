import type { Agents, Workspace } from './agents.js';
import { slices } from './agents.js';
import { evaluateGates, type GateRules, DEFAULT_GATE_RULES } from './gates.js';
import { DEFAULT_CAPS, TERMINAL_STATES, transition, type Caps, type Event, type RunState } from './machine.js';
import type { PrService } from './pr.js';
import { PlanSchema, type Plan } from './domain.js';
import { renderPlan } from './render.js';
import { loadServices } from './services.js';
import type { RunRow, Store } from './store.js';
import { git, type WorkspaceManager } from './workspace.js';

export interface Deps {
  store: Store;
  agents: Agents;
  workspaces: WorkspaceManager;
  pr: PrService;
  /** Ask the human. Return null when no human is available; the run then pauses and is resumable. */
  ask?: (question: string) => Promise<string | null>;
  caps?: Caps;
  gateRules?: GateRules;
  /** Run this state's handler, record its transition, then stop (status 'stopped'). */
  stopAfter?: RunState;
  log?: (msg: string) => void;
}

/** Thrown by a handler for failures that make the run unrecoverable (maps to the `failed` state). */
export class FatalRunError extends Error {}

type Outcome = Event | { pause: true };

export async function advance(runId: string, deps: Deps): Promise<RunRow> {
  const { store } = deps;
  const log = deps.log ?? (() => {});
  const caps = deps.caps ?? DEFAULT_CAPS;

  for (;;) {
    const run = store.getRun(runId);
    if (!run) throw new Error(`Unknown run ${runId}`);
    if (TERMINAL_STATES.has(run.state)) {
      store.setStatus(runId, 'done');
      return store.getRun(runId)!;
    }
    store.setStatus(runId, 'running');
    log(`[${run.id}] state=${run.state}`);

    let outcome: Outcome;
    try {
      outcome = await handlers[run.state]!(run, deps);
    } catch (e) {
      if (e instanceof FatalRunError) {
        outcome = { type: 'error', message: e.message };
      } else {
        // Unexpected failure (crash, network, ...): leave the persisted state untouched so `resume` retries this stage.
        store.setStatus(runId, 'paused');
        throw e;
      }
    }

    if ('pause' in outcome) {
      store.setStatus(runId, 'paused');
      return store.getRun(runId)!;
    }

    const next = transition(run.state, outcome, run.ctx, caps);
    store.recordTransition(runId, run.state, next.state, outcome, next.ctx);
    log(`[${run.id}] ${run.state} --${outcome.type}--> ${next.state}`);

    if (deps.stopAfter === run.state) {
      store.setStatus(runId, 'stopped');
      return store.getRun(runId)!;
    }
  }
}

function plan(run: RunRow, store: Store): Plan {
  const p = store.latestPlan(run.id);
  if (!p) throw new FatalRunError(`Run ${run.id} has no plan`);
  return p;
}

function workspace(run: RunRow, deps: Deps, p: Plan): Workspace {
  const ws = deps.workspaces.create(run.id, run.target);
  deps.workspaces.seedTester(ws, p);
  return ws;
}

const handlers: Record<RunState, (run: RunRow, deps: Deps) => Promise<Outcome>> = {
  async planning(run, { store, agents, gateRules }) {
    const qa = store.answeredQuestions(run.id, 'clarify').map((q) => ({ question: q.question, answer: q.answer! }));
    const result = await agents.planner({
      runId: run.id,
      target: run.target,
      workItem: run.workItem,
      services: loadServices(run.target),
      qa,
    });
    store.addMessage(run.id, 'planner', 'out', result.raw ?? JSON.stringify(result.output), result.usage);

    if (result.output.kind === 'question') {
      store.addQuestion(run.id, 'clarify', result.output.question!);
      return { type: 'question' };
    }
    const version = (store.latestPlan(run.id)?.planVersion ?? 0) + 1;
    const parsed = PlanSchema.safeParse({ ...result.output.plan, planVersion: version, workItemId: run.workItem.id });
    if (!parsed.success) throw new FatalRunError(`Planner produced an invalid plan: ${parsed.error.message}`);
    store.savePlan(run.id, parsed.data);
    return {
      type: 'plan_ready',
      uiAffected: parsed.data.uiAffected,
      gateReasons: evaluateGates(parsed.data, gateRules ?? DEFAULT_GATE_RULES),
    };
  },

  async awaiting_input(run, { store, ask }) {
    const q = store.openQuestion(run.id, 'clarify');
    if (!q) return { type: 'answered' }; // answered out-of-band (e.g. via dashboard) before resume
    const answer = ask ? await ask(q.question) : null;
    if (answer === null) return { pause: true };
    store.answerQuestion(q.id, answer);
    return { type: 'answered' };
  },

  async awaiting_plan_gate(run, { store, ask, gateRules }) {
    const p = plan(run, store);
    const reasons = evaluateGates(p, gateRules ?? DEFAULT_GATE_RULES);
    // One gate question per plan version; an answer given out-of-band (`factory answer`) is picked up here.
    const prefix = `[plan v${p.planVersion}] `;
    let q = store.findQuestion(run.id, 'gate', prefix);
    if (!q) {
      store.addQuestion(run.id, 'gate', `${prefix}Human review required (${reasons.join(', ')}).\n\n${renderPlan(p)}\nApprove this plan? (yes/no)`);
      q = store.findQuestion(run.id, 'gate', prefix)!;
    }
    let answer = q.answer;
    if (answer === null) {
      answer = ask ? await ask(q.question) : null;
      if (answer === null) return { pause: true };
      store.answerQuestion(q.id, answer);
    }
    return /^y(es)?$/i.test(answer.trim()) ? { type: 'gate_approved' } : { type: 'gate_rejected' };
  },

  async building(run, deps) {
    const p = plan(run, deps.store);
    const ws = workspace(run, deps, p);
    const { pendingFailures: failures, pendingFindings: findings } = run.ctx;
    const first = failures.length === 0 && findings.length === 0;
    const implFailures = failures.filter((f) => f.cause !== 'test');
    const testFailures = failures.filter((f) => f.cause === 'test');
    await Promise.all([
      first || implFailures.length || findings.length
        ? deps.agents.implementer({ plan: p, ws, failures: implFailures, findings })
        : Promise.resolve(),
      first || testFailures.length ? deps.agents.tester({ plan: p, ws, corrections: testFailures }) : Promise.resolve(),
    ]);
    return { type: 'build_done' };
  },

  async integration(run, deps) {
    const p = plan(run, deps.store);
    const ws = workspace(run, deps, p);
    const res = await deps.agents.runIntegration({ plan: p, ws });
    if (res.outcome === 'pass') return { type: 'integration_pass' };
    if (res.outcome === 'plan_flaw') return { type: 'plan_flaw', reason: res.reason ?? 'unspecified' };
    const classified = await deps.agents.arbiter({ plan: p, failures: res.failures });
    const flaw = classified.find((f) => f.cause === 'plan');
    if (flaw) return { type: 'plan_flaw', reason: `${flaw.id}: ${flaw.actual}` };
    return { type: 'integration_fail', failures: classified };
  },

  async gates(run, deps) {
    const p = plan(run, deps.store);
    const res = await deps.agents.runChecks({ plan: p, ws: workspace(run, deps, p) });
    return res.ok ? { type: 'gates_pass' } : { type: 'gates_fail', failures: res.failures };
  },

  async pr_open(run, deps) {
    const p = plan(run, deps.store);
    const ws = workspace(run, deps, p);
    const base = git(run.target, 'rev-parse', '--abbrev-ref', 'HEAD');
    const ref = await deps.pr.open({ target: run.target, ws, plan: p, workItem: run.workItem, base });
    deps.store.addMessage(run.id, 'orchestrator', 'out', `PR: ${ref}`);
    return { type: 'pr_created' };
  },

  async review(run, deps) {
    const p = plan(run, deps.store);
    const ws = workspace(run, deps, p);
    const base = git(run.target, 'rev-parse', '--abbrev-ref', 'HEAD');
    // Reviewer sees the plan, the original prompt and the diff. Never the implementer/tester conversation.
    const findings = await deps.agents.reviewer({
      plan: slices.reviewer(p),
      prompt: run.workItem.description,
      diff: deps.pr.diff({ target: run.target, ws, base }),
    });
    const major = findings.filter((f) => f.severity === 'blocker' || f.severity === 'major');
    return major.length ? { type: 'review_changes', findings: major } : { type: 'review_approved' };
  },

  async ui_verify(run, deps) {
    const p = plan(run, deps.store);
    const res = await deps.agents.uiVerify({ plan: p, ws: workspace(run, deps, p) });
    return res.ok ? { type: 'ui_pass' } : { type: 'ui_fail', findings: res.findings };
  },

  async ci_wait(run, deps) {
    const res = await deps.pr.checks({ prRef: run.id });
    return res.ok ? { type: 'ci_pass' } : { type: 'ci_fail', failures: res.failures };
  },

  async merging(run, deps) {
    const res = await deps.pr.merge({ prRef: run.id });
    return res.merged ? { type: 'merged' } : { type: 'merge_blocked', reason: res.reason ?? 'merge blocked' };
  },

  // Terminal states have no handler work; `advance` returns before calling these.
  async merged() { return { pause: true }; },
  async awaiting_human() { return { pause: true }; },
  async escalated() { return { pause: true }; },
  async failed() { return { pause: true }; },
};
