import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Agents, IntegrationOutcome, PlannerResult } from './agents.js';
import type { Failure, Finding } from './domain.js';
import { renderPlan } from './render.js';
import { git } from './workspace.js';

export interface StubScript {
  /** Planner results, consumed in order. */
  planner?: PlannerResult[];
  /** Integration outcomes, consumed in order; after exhaustion, pass. */
  integration?: IntegrationOutcome[];
  /** Arbiter verdict applied to every failure; default 'implementation'. */
  arbiterCause?: 'implementation' | 'test' | 'plan';
  checks?: { ok: boolean; failures: Failure[] }[];
  review?: Finding[][];
  ui?: { ok: boolean; findings: Finding[] }[];
  /** Throw once when a given agent is first called (crash simulation). */
  crashOnce?: Partial<Record<keyof Agents, boolean>>;
}

/**
 * Canned agents for every role except the planner. They exercise the state machine and
 * loops without LLM calls. The stub implementer commits the rendered plan into worktree A
 * so the dry-run PR has a real diff.
 */
export function createStubAgents(script: StubScript = {}, real: Partial<Agents> = {}): Agents & { calls: string[] } {
  const calls: string[] = [];
  const crashed = new Set<string>();
  const next = <T>(q: T[] | undefined, dflt: T): T => (q && q.length ? q.shift()! : dflt);
  const maybeCrash = (name: keyof Agents) => {
    if (script.crashOnce?.[name] && !crashed.has(name)) {
      crashed.add(name);
      throw new Error(`simulated crash in ${name}`);
    }
  };

  return {
    calls,
    planner: real.planner ?? (async () => next(script.planner, undefined as never)),
    implementer:
      real.implementer ??
      (async ({ plan, ws, failures, findings }) => {
        calls.push(`implementer(failures=${failures.length},findings=${findings.length})`);
        maybeCrash('implementer');
        const dir = join(ws.a, '.factory');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `plan-v${plan.planVersion}.md`), renderPlan(plan));
        git(ws.a, 'add', '-A');
        try {
          git(ws.a, 'commit', '-m', `factory: stub implementation (${failures.length} failures, ${findings.length} findings)`);
        } catch {
          /* nothing new to commit on a retry */
        }
      }),
    tester:
      real.tester ??
      (async ({ corrections }) => {
        calls.push(`tester(corrections=${corrections.length})`);
      }),
    runIntegration:
      real.runIntegration ??
      (async () => {
        calls.push('runIntegration');
        maybeCrash('runIntegration');
        return next(script.integration, { outcome: 'pass', failures: [] });
      }),
    arbiter:
      real.arbiter ??
      (async ({ failures }) => {
        calls.push('arbiter');
        return failures.map((f) => ({ ...f, cause: script.arbiterCause ?? 'implementation' }));
      }),
    runChecks:
      real.runChecks ??
      (async () => {
        calls.push('runChecks');
        return next(script.checks, { ok: true, failures: [] });
      }),
    reviewer:
      real.reviewer ??
      (async () => {
        calls.push('reviewer');
        return { findings: next(script.review, []), proposedRules: [] };
      }),
    uiVerify:
      real.uiVerify ??
      (async () => {
        calls.push('uiVerify');
        return next(script.ui, { ok: true, findings: [] });
      }),
  };
}
