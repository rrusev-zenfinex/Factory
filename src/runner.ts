import type { Agents, Workspace } from './agents.js';
import { slices } from './agents.js';
import { DEFAULT_GATE_RULES, evaluateGates, type GateRules } from './gates.js';
import { DEFAULT_CAPS, TERMINAL_STATES, transition, type Caps, type Event, type RunState } from './machine.js';
import { EnvironmentBlockedError } from './environment.js';
import type { Memory } from './memory.js';
import type { Notifier } from './notify.js';
import type { PrService } from './pr.js';
import { PlanSchema, type Plan } from './domain.js';
import { renderPlan } from './render.js';
import { FatalRunError } from './sdkAgent.js';
import { loadServices } from './services.js';
import type { RunRow, Store } from './store.js';
import type { WorkspaceManager } from './workspace.js';

export { FatalRunError };

export interface Deps {
  store: Store;
  agents: Agents;
  workspaces: WorkspaceManager;
  pr: PrService;
  memory?: Memory;
  notifier?: Notifier;
  /** Ask the human. Return null when no human is available; the run then pauses and is resumable. */
  ask?: (question: string) => Promise<string | null>;
  caps?: Caps;
  gateRules?: GateRules;
  /** Cost threshold (USD). Crossing it (and each multiple of it) pauses the run for a human to continue or stop. */
  softBudgetUsd?: number;
  /** Run this state's handler, record its transition, then stop (status 'stopped'). */
  stopAfter?: RunState;
  log?: (msg: string) => void;
}

/** `blocked`: the stage could not run because of the environment; a human fixes it and clicks Retry (no failed attempt is counted). */
type Outcome = Event | { pause: true; blocked?: string };

export async function advance(runId: string, deps: Deps): Promise<RunRow> {
  const { store } = deps;
  // Every log line is also persisted so the dashboard can show a run's history.
  const log = (m: string) => {
    store.addLog(runId, m);
    deps.log?.(m);
  };
  const caps = deps.caps ?? DEFAULT_CAPS;

  const finish = async (run: RunRow): Promise<RunRow> => {
    store.setStatus(runId, 'done');
    const done = store.getRun(runId)!;
    const kind = ({ merged: 'merged', awaiting_human: 'awaiting_human', escalated: 'escalated', failed: 'failed' } as const)[done.state as 'merged'];
    if (kind && run.status !== 'done') await deps.notifier?.notify({ runId, kind, title: `${done.workItem.title} → ${done.state}`, text: done.ctx.escalationReason ?? (done.ctx.prRef ?? '') });
    return done;
  };

  for (;;) {
    const run = store.getRun(runId);
    if (!run) throw new Error(`Unknown run ${runId}`);
    if (TERMINAL_STATES.has(run.state)) return finish(run);
    store.setStatus(runId, 'running');
    if (run.ctx.blocked) {
      // A retry after the human fixed the environment: clear the marker and run the stage again.
      run.ctx = { ...run.ctx, blocked: undefined };
      store.setCtx(runId, run.ctx);
    }
    log(`[${run.id}] state=${run.state}`);

    let outcome: Outcome;
    try {
      // A cancel request wins over everything, including a run that is parked waiting for a human.
      outcome = run.cancelRequested ? { type: 'abort', reason: 'cancelled by a human' } : (await budgetCheck(run, deps)) ?? (await handlers[run.state]!(run, deps));
    } catch (e) {
      if (e instanceof EnvironmentBlockedError) {
        outcome = { pause: true, blocked: e.message };
      } else if (e instanceof FatalRunError) {
        log(`[${run.id}] fatal: ${e.message.split('\n')[0]}`);
        outcome = { type: 'error', message: e.message };
      } else {
        log(`[${run.id}] crashed in ${run.state}: ${(e as Error).message.split('\n')[0]} (the run can be resumed)`);
        // Unexpected failure (crash, network, ...): leave the persisted state untouched so `resume` retries this stage.
        store.setStatus(runId, 'paused');
        throw e;
      }
    }

    if ('pause' in outcome && outcome.blocked) {
      store.setCtx(runId, { ...run.ctx, blocked: outcome.blocked });
      store.setStatus(runId, 'paused');
      log(`[${run.id}] blocked in ${run.state} by the environment (not counted as a failed attempt): ${outcome.blocked.split('\n')[0]}`);
      await deps.notifier?.notify({ runId, kind: 'input_needed', title: `Action needed: ${run.workItem.title}`, text: `${outcome.blocked.slice(0, 1400)}\n\nFix it, then click Retry on the run.` });
      return store.getRun(runId)!;
    }

    if ('pause' in outcome) {
      store.setStatus(runId, 'paused');
      log(`[${run.id}] waiting for a human in ${run.state}`);
      const q = store.openQuestion(runId, 'gate') ?? store.openQuestion(runId, 'clarify') ?? store.openQuestion(runId, 'budget');
      if (q) await deps.notifier?.notify({ runId, kind: q.kind === 'budget' ? 'budget' : 'input_needed', title: `Input needed: ${run.workItem.title}`, text: q.question.slice(0, 1500) });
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

/** Soft budget: never aborts silently. At each multiple of the limit, ask a human whether to continue. */
async function budgetCheck(run: RunRow, deps: Deps): Promise<Outcome | undefined> {
  const limit = deps.softBudgetUsd;
  if (!limit || limit <= 0) return undefined;
  const level = Math.floor(run.costUsd / limit);
  if (level < 1) return undefined;
  const prefix = `[budget ${level}] `;
  const { store } = deps;
  let q = store.findQuestion(run.id, 'budget', prefix);
  if (!q) {
    store.addQuestion(run.id, 'budget', `${prefix}Run cost is $${run.costUsd.toFixed(2)}, past the soft limit of $${(limit * level).toFixed(2)}. Continue? (yes/no)`);
    q = store.findQuestion(run.id, 'budget', prefix)!;
  }
  let answer = q.answer;
  if (answer === null) {
    answer = deps.ask ? await deps.ask(q.question) : null;
    if (answer === null) return { pause: true };
    store.answerQuestion(q.id, answer);
  }
  return /^y(es)?$/i.test(answer.trim()) ? undefined : { type: 'abort', reason: `stopped at the budget limit ($${run.costUsd.toFixed(2)})` };
}

/** Risk-derived gate reasons, plus one when the human asked to review every plan. */
function gateReasonsFor(run: RunRow, p: Plan, rules: GateRules | undefined): string[] {
  const reasons = evaluateGates(p, rules ?? DEFAULT_GATE_RULES);
  return run.options.reviewPlan && reasons.length === 0 ? ['you asked to review every plan'] : reasons;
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

export const ASSUMPTION_YES = 'Yes, that is right';
export const ASSUMPTION_NO = 'No, instead: ';

/** Loose match (word overlap) so a re-worded assumption still counts as the one already discussed. */
export function sameAssumption(a: string, b: string): boolean {
  const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2).map((w) => w.slice(0, 5))); // 5-letter stems: delete/deleted/deletion match
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return a.trim().toLowerCase() === b.trim().toLowerCase();
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both) >= 0.6;
}

const handlers: Record<RunState, (run: RunRow, deps: Deps) => Promise<Outcome>> = {
  async planning(run, { store, agents, gateRules, memory }) {
    const qa = store.answeredQuestions(run.id, 'clarify').map((q) => ({ question: q.question, answer: q.answer! }));
    const round = Math.max(0, ...store.questions(run.id).filter((q) => q.kind === 'clarify').map((q) => q.meta?.round ?? 0)) + 1;
    // Re-index from git HEAD so the planner never works from a stale picture of the system.
    const services = memory ? memory.reindex(run.target).services : loadServices(run.target);
    const result = await agents.planner({ runId: run.id, target: run.target, workItem: run.workItem, services, qa, memory: memory?.planningContext(run.workItem), previousPlan: store.latestPlan(run.id) ?? undefined, round });
    store.addMessage(run.id, 'planner', 'out', result.raw ?? JSON.stringify(result.output), result.usage);

    if (result.output.kind === 'question') {
      for (const q of result.output.questions) store.addQuestion(run.id, 'clarify', q.text, { options: q.options, why: q.why, round, understanding: result.output.understanding });
      return { type: 'question' };
    }
    const version = (store.latestPlan(run.id)?.planVersion ?? 0) + 1;
    const parsed = PlanSchema.safeParse({ ...result.output.plan, planVersion: version, workItemId: run.workItem.id });
    if (!parsed.success) throw new FatalRunError(`Planner produced an invalid plan: ${parsed.error.message}`);

    // Every assumption is discussed with the human before a plan is accepted: each becomes a question (shown one by one in the
    // dashboard) and the planner runs again with the answers. Assumptions the human already confirmed are settled as decisions.
    const asked = store.questions(run.id).filter((q) => q.kind === 'clarify' && q.meta?.assumption);
    const unsettled: string[] = [];
    const settled: string[] = [];
    for (const a of parsed.data.assumptions) {
      const prior = asked.filter((q) => sameAssumption(q.meta!.assumption!, a));
      const confirmed = prior.some((q) => q.answer !== null && /^yes\b/i.test(q.answer.trim()));
      (confirmed || prior.length >= 3 ? settled : unsettled).push(a); // asked 3 times already: stop looping on a stubborn wording
    }
    if (unsettled.length) {
      for (const a of unsettled) {
        store.addQuestion(run.id, 'clarify', `I would assume: ${a}\n\nIs that right?`, {
          options: [ASSUMPTION_YES, ASSUMPTION_NO],
          why: 'You asked for every assumption to be discussed with you instead of guessed.',
          round,
          understanding: result.output.understanding,
          assumption: a,
        });
      }
      return { type: 'question' };
    }
    parsed.data.assumptions = [];
    parsed.data.decisions = [...parsed.data.decisions, ...settled.map((a) => ({ title: a.slice(0, 160), rationale: 'Assumed by the planner, confirmed by the human during planning.' }))];
    store.savePlan(run.id, parsed.data);
    return { type: 'plan_ready', uiAffected: parsed.data.uiAffected, gateReasons: gateReasonsFor(run, parsed.data, gateRules) };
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
    const reasons = gateReasonsFor(run, p, gateRules);
    // One gate question per plan version; an answer given out-of-band (`factory answer`, dashboard) is picked up here.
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
    if (/^y(es)?$/i.test(answer.trim())) return { type: 'gate_approved' };
    const revise = /^revise:\s*([\s\S]+)$/i.exec(answer.trim());
    if (revise) {
      // The feedback becomes an answered clarification, so the planner sees it (with the previous plan) on the next round.
      const id = store.addQuestion(run.id, 'clarify', `Feedback on plan v${p.planVersion}`, { round: 0 });
      store.answerQuestion(id, revise[1]!.trim());
      return { type: 'gate_revise' };
    }
    return { type: 'gate_rejected' };
  },

  async building(run, deps) {
    const p = plan(run, deps.store);
    const ws = workspace(run, deps, p);
    const { pendingFailures: failures, pendingFindings: findings } = run.ctx;
    const first = failures.length === 0 && findings.length === 0;
    const implFailures = failures.filter((f) => f.cause !== 'test');
    const testFailures = failures.filter((f) => f.cause === 'test');
    // Implementer and blind tester work in parallel, in separate workspaces.
    await Promise.all([
      first || implFailures.length || findings.length ? deps.agents.implementer({ plan: p, ws, failures: implFailures, findings }) : Promise.resolve(),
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
    const classified = await deps.agents.arbiter({ plan: p, ws, failures: res.failures });
    deps.store.addMessage(run.id, 'arbiter', 'out', JSON.stringify(classified));
    const flaw = classified.find((f) => f.cause === 'plan');
    if (flaw) return { type: 'plan_flaw', reason: `${flaw.id}: ${flaw.actual}` };
    return { type: 'integration_fail', failures: classified };
  },

  async gates(run, deps) {
    const p = plan(run, deps.store);
    const res = await deps.agents.runChecks({ plan: p, ws: workspace(run, deps, p) });
    if (!res.ok) deps.store.addMessage(run.id, 'checks', 'out', JSON.stringify(res.failures));
    return res.ok ? { type: 'gates_pass' } : { type: 'gates_fail', failures: res.failures };
  },

  async pr_open(run, deps) {
    const p = plan(run, deps.store);
    const ws = workspace(run, deps, p);
    // After a review/UI/CI loop the branch already has a PR: new commits simply update it.
    const ref = run.ctx.prRef ?? (await deps.pr.open({ ws, plan: p, workItem: run.workItem }));
    deps.store.addMessage(run.id, 'orchestrator', 'out', `PR: ${ref}`);
    return { type: 'pr_created', ref };
  },

  async review(run, deps) {
    const p = plan(run, deps.store);
    const ws = workspace(run, deps, p);
    // The reviewer sees the plan, the original prompt and the diff. Never the implementer/tester conversation.
    const res = await deps.agents.reviewer({ plan: slices.reviewer(p), prompt: run.workItem.description, diff: deps.pr.diff({ ws }), ws });
    deps.store.addMessage(run.id, 'reviewer', 'out', JSON.stringify(res.findings), res.usage);
    for (const r of res.proposedRules) deps.memory?.proposeConvention(r.stack, r.rule, `review:${run.id}`);
    const major = res.findings.filter((f) => f.severity === 'blocker' || f.severity === 'major');
    await deps.pr.postReview({ ws, ref: run.ctx.prRef!, findings: res.findings, approved: major.length === 0 });
    return major.length ? { type: 'review_changes', findings: major } : { type: 'review_approved' };
  },

  async ui_verify(run, deps) {
    const p = plan(run, deps.store);
    const res = await deps.agents.uiVerify({ plan: p, ws: workspace(run, deps, p) });
    return res.ok ? { type: 'ui_pass' } : { type: 'ui_fail', findings: res.findings };
  },

  async ci_wait(run, deps) {
    const p = plan(run, deps.store);
    const res = await deps.pr.checks({ ws: workspace(run, deps, p), ref: run.ctx.prRef! });
    return res.ok ? { type: 'ci_pass' } : { type: 'ci_fail', failures: res.failures };
  },

  async merging(run, deps) {
    const p = plan(run, deps.store);
    const ws = workspace(run, deps, p);
    const ref = run.ctx.prRef!;
    const files = deps.pr.changedFiles({ ws, ref }); // read before merging: the branch may be deleted afterwards
    const res = await deps.pr.merge({ ws, ref, manual: run.ctx.manualMerge });
    if (!res.merged) return { type: 'merge_blocked', reason: res.reason ?? 'merge blocked' };
    // Only merged outcomes become memory.
    deps.memory?.recordMerged(run.id, p, files);
    return { type: 'merged' };
  },

  // Terminal states have no handler work; `advance` returns before calling these.
  async merged() { return { pause: true }; },
  async awaiting_human() { return { pause: true }; },
  async escalated() { return { pause: true }; },
  async failed() { return { pause: true }; },
};
