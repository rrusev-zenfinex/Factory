import type { Failure, Finding } from './domain.js';

/**
 * Pure transition table. No I/O, no LLM calls. The runner (runner.ts) executes the
 * handler for the current state, turns its outcome into an Event, and asks this
 * module for the next state. Loop caps, gates and escalations live here, so agents
 * cannot skip or extend them.
 */
export type RunState =
  | 'planning'
  | 'awaiting_input'
  | 'awaiting_plan_gate'
  | 'building'
  | 'integration'
  | 'gates'
  | 'pr_open'
  | 'review'
  | 'ui_verify'
  | 'ci_wait'
  | 'merging'
  | 'merged'
  | 'awaiting_human'
  | 'escalated'
  | 'failed';

export const TERMINAL_STATES: ReadonlySet<RunState> = new Set(['merged', 'awaiting_human', 'escalated', 'failed']);

export type LoopName = 'integration' | 'gates' | 'review' | 'ui' | 'ci';

export interface RunCtx {
  /** Failed rounds so far, per loop. */
  counters: Record<LoopName, number>;
  uiAffected: boolean;
  /** PR reference (URL or dry-run marker), set when the PR is opened. */
  prRef?: string;
  /** Failures to fix, classified by the arbiter; consumed by the next `building`. */
  pendingFailures: Failure[];
  /** Reviewer / UI findings to address; consumed by the next `building`. */
  pendingFindings: Finding[];
  escalationReason?: string;
  /** Set when a human clicked "Merge now": a dry-run PR service then merges the branch locally. */
  manualMerge?: boolean;
  /** Set while the run is paused because the machine, not the code, stopped a stage (port taken, tool missing, ...). Cleared on retry. */
  blocked?: string;
}

export interface Caps {
  integration: number;
  gates: number;
  review: number;
  ui: number;
  ci: number;
}
export const DEFAULT_CAPS: Caps = { integration: 2, gates: 2, review: 2, ui: 2, ci: 2 };

export type Event =
  | { type: 'plan_ready'; uiAffected: boolean; gateReasons: string[] }
  | { type: 'question' }
  | { type: 'answered' }
  | { type: 'gate_approved' }
  | { type: 'gate_rejected' }
  /** The human asked for changes to the plan; planning runs again with their feedback. */
  | { type: 'gate_revise' }
  | { type: 'build_done' }
  | { type: 'integration_pass' }
  | { type: 'integration_fail'; failures: Failure[] }
  | { type: 'gates_pass' }
  | { type: 'gates_fail'; failures: Failure[] }
  | { type: 'pr_created'; ref: string }
  | { type: 'review_approved' }
  | { type: 'review_changes'; findings: Finding[] }
  | { type: 'ui_pass' }
  | { type: 'ui_fail'; findings: Finding[] }
  | { type: 'ci_pass' }
  | { type: 'ci_fail'; failures: Failure[] }
  | { type: 'merged' }
  | { type: 'merge_blocked'; reason: string }
  /** A human asked to retry the merge of a run parked in awaiting_human. */
  | { type: 'merge_retry' }
  /** A human turned a dry run into a real one: open the PR now and continue with review, CI and merge. */
  | { type: 'continue_real' }
  | { type: 'plan_flaw'; reason: string }
  | { type: 'abort'; reason: string }
  | { type: 'error'; message: string };

export function newCtx(): RunCtx {
  return {
    counters: { integration: 0, gates: 0, review: 0, ui: 0, ci: 0 },
    uiAffected: false,
    pendingFailures: [],
    pendingFindings: [],
  };
}

export interface Transition {
  state: RunState;
  ctx: RunCtx;
}

const PLAN_FLAW_STATES: ReadonlySet<RunState> = new Set(['building', 'integration', 'gates', 'review', 'ui_verify']);

/** A failed round either loops back to `building` or, at the cap, escalates. */
function loop(ctx: RunCtx, name: LoopName, caps: Caps, patch: Partial<RunCtx>): Transition {
  const counters = { ...ctx.counters, [name]: ctx.counters[name] + 1 };
  if (counters[name] >= caps[name]) {
    return {
      state: 'escalated',
      ctx: { ...ctx, ...patch, counters, escalationReason: `${name} loop reached its cap of ${caps[name]} rounds` },
    };
  }
  return { state: 'building', ctx: { ...ctx, ...patch, counters } };
}

export function transition(state: RunState, event: Event, ctx: RunCtx, caps: Caps = DEFAULT_CAPS): Transition {
  if (TERMINAL_STATES.has(state)) throw new Error(`Run is already terminal (${state}); cannot apply ${event.type}`);

  // Edges valid from several states.
  if (event.type === 'error') return { state: 'failed', ctx: { ...ctx, escalationReason: event.message } };
  if (event.type === 'abort') return { state: 'escalated', ctx: { ...ctx, escalationReason: event.reason } };
  if (event.type === 'plan_flaw') {
    if (!PLAN_FLAW_STATES.has(state)) throw invalid(state, event);
    return { state: 'escalated', ctx: { ...ctx, escalationReason: `plan flaw: ${event.reason}` } };
  }

  switch (state) {
    case 'planning':
      if (event.type === 'question') return { state: 'awaiting_input', ctx };
      if (event.type === 'plan_ready') {
        const next: RunCtx = { ...ctx, uiAffected: event.uiAffected };
        return { state: event.gateReasons.length > 0 ? 'awaiting_plan_gate' : 'building', ctx: next };
      }
      break;
    case 'awaiting_input':
      if (event.type === 'answered') return { state: 'planning', ctx };
      break;
    case 'awaiting_plan_gate':
      if (event.type === 'gate_approved') return { state: 'building', ctx };
      if (event.type === 'gate_revise') return { state: 'planning', ctx };
      if (event.type === 'gate_rejected')
        return { state: 'escalated', ctx: { ...ctx, escalationReason: 'plan rejected at human gate' } };
      break;
    case 'building':
      if (event.type === 'build_done') return { state: 'integration', ctx: { ...ctx, pendingFailures: [], pendingFindings: [] } };
      break;
    case 'integration':
      if (event.type === 'integration_pass') return { state: 'gates', ctx };
      if (event.type === 'integration_fail') return loop(ctx, 'integration', caps, { pendingFailures: event.failures });
      break;
    case 'gates':
      if (event.type === 'gates_pass') return { state: 'pr_open', ctx };
      if (event.type === 'gates_fail') return loop(ctx, 'gates', caps, { pendingFailures: event.failures });
      break;
    case 'pr_open':
      if (event.type === 'pr_created') return { state: 'review', ctx: { ...ctx, prRef: event.ref } };
      break;
    case 'review':
      if (event.type === 'review_approved') return { state: ctx.uiAffected ? 'ui_verify' : 'ci_wait', ctx };
      if (event.type === 'review_changes') return loop(ctx, 'review', caps, { pendingFindings: event.findings });
      break;
    case 'ui_verify':
      if (event.type === 'ui_pass') return { state: 'ci_wait', ctx };
      if (event.type === 'ui_fail') return loop(ctx, 'ui', caps, { pendingFindings: event.findings });
      break;
    case 'ci_wait':
      if (event.type === 'ci_pass') return { state: 'merging', ctx };
      if (event.type === 'ci_fail') return loop(ctx, 'ci', caps, { pendingFailures: event.failures });
      break;
    case 'merging':
      if (event.type === 'merged') return { state: 'merged', ctx };
      if (event.type === 'merge_blocked')
        return { state: 'awaiting_human', ctx: { ...ctx, escalationReason: event.reason } };
      break;
  }
  throw invalid(state, event);
}

function invalid(state: RunState, event: Event): Error {
  return new Error(`Invalid transition: ${event.type} in state ${state}`);
}
