import { describe, expect, it } from 'vitest';
import { DEFAULT_CAPS, newCtx, transition, type Event, type RunState } from './machine.js';

function walk(start: RunState, events: Event[], caps = DEFAULT_CAPS) {
  let state = start;
  let ctx = newCtx();
  const trail: RunState[] = [state];
  for (const e of events) {
    ({ state, ctx } = transition(state, e, ctx, caps));
    trail.push(state);
  }
  return { state, ctx, trail };
}

const fail = { id: 'f1', request: 'GET /x', expected: '200', actual: '500', planRef: 'R1', cause: 'implementation' as const };

describe('state machine', () => {
  it('happy path reaches merged, skipping ui_verify when UI is not affected', () => {
    const { trail } = walk('planning', [
      { type: 'plan_ready', uiAffected: false, gateReasons: [] },
      { type: 'build_done' },
      { type: 'integration_pass' },
      { type: 'gates_pass' },
      { type: 'pr_created', ref: 'pr-1' },
      { type: 'review_approved' },
      { type: 'ci_pass' },
      { type: 'merged' },
    ]);
    expect(trail).toEqual(['planning', 'building', 'integration', 'gates', 'pr_open', 'review', 'ci_wait', 'merging', 'merged']);
  });

  it('routes through ui_verify when the plan declares UI affected', () => {
    const { trail } = walk('planning', [
      { type: 'plan_ready', uiAffected: true, gateReasons: [] },
      { type: 'build_done' },
      { type: 'integration_pass' },
      { type: 'gates_pass' },
      { type: 'pr_created', ref: 'pr-1' },
      { type: 'review_approved' },
      { type: 'ui_pass' },
    ]);
    expect(trail.at(-1)).toBe('ci_wait');
    expect(trail).toContain('ui_verify');
  });

  it('a risk gate pauses before building', () => {
    const { state } = walk('planning', [{ type: 'plan_ready', uiAffected: false, gateReasons: ['auth'] }]);
    expect(state).toBe('awaiting_plan_gate');
    expect(walk('awaiting_plan_gate', [{ type: 'gate_approved' }]).state).toBe('building');
    expect(walk('awaiting_plan_gate', [{ type: 'gate_rejected' }]).state).toBe('escalated');
  });

  it('integration: first failure loops to building, second failure (cap=2) escalates', () => {
    const { state, ctx, trail } = walk('integration', [
      { type: 'integration_fail', failures: [fail] },
      { type: 'build_done' },
      { type: 'integration_fail', failures: [fail] },
    ]);
    expect(trail).toEqual(['integration', 'building', 'integration', 'escalated']);
    expect(state).toBe('escalated');
    expect(ctx.escalationReason).toMatch(/integration loop reached its cap of 2/);
  });

  it('a plan flaw escalates immediately from any build-phase state', () => {
    for (const s of ['building', 'integration', 'gates', 'review', 'ui_verify'] as RunState[]) {
      const { state, ctx } = walk(s, [{ type: 'plan_flaw', reason: 'contract contradicts acceptance' }]);
      expect(state).toBe('escalated');
      expect(ctx.escalationReason).toMatch(/plan flaw/);
    }
  });

  it('a revise request at the plan gate returns to planning', () => {
    const { trail } = walk('awaiting_plan_gate', [{ type: 'gate_revise' }]);
    expect(trail).toContain('planning');
  });

  it('planner questions park the run in awaiting_input and return to planning', () => {
    const { trail } = walk('planning', [{ type: 'question' }, { type: 'answered' }]);
    expect(trail).toEqual(['planning', 'awaiting_input', 'planning']);
  });

  it('review loops are capped independently of integration loops', () => {
    const f = [{ severity: 'major' as const, text: 'x' }];
    const { state } = walk('review', [{ type: 'review_changes', findings: f }, { type: 'build_done' }, { type: 'integration_pass' }, { type: 'gates_pass' }, { type: 'pr_created', ref: 'pr-1' }, { type: 'review_changes', findings: f }]);
    expect(state).toBe('escalated');
  });

  it('merge blocked by branch protection stops at awaiting_human', () => {
    expect(walk('merging', [{ type: 'merge_blocked', reason: 'approval required' }]).state).toBe('awaiting_human');
  });

  it('rejects invalid edges and any event after a terminal state', () => {
    expect(() => transition('planning', { type: 'build_done' }, newCtx())).toThrow(/Invalid transition/);
    expect(() => transition('merged', { type: 'build_done' }, newCtx())).toThrow(/terminal/);
  });
});
