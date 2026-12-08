import type { Failure, Finding, Plan, PlanBody, PlannerOutput, ServiceDescriptor, WorkItem } from './domain.js';

/** Static description of a role: who it is, which model, which tools it may use. */
export interface RoleSpec {
  name: string;
  model: string;
  /** Allowlist of tools. Enforced by the SDK call; roles never get git/GitHub credentials. */
  tools: string[];
}

export const ROLES = {
  planner: { name: 'planner', model: 'claude-opus-5-5', tools: ['Read', 'Glob', 'Grep'] },
  implementer: { name: 'implementer', model: 'claude-sonnet-5-5', tools: ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'PowerShell'] },
  tester: { name: 'tester', model: 'claude-sonnet-5-5', tools: ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'PowerShell'] },
  arbiter: { name: 'arbiter', model: 'claude-opus-5-5', tools: [] },
  reviewer: { name: 'reviewer', model: 'claude-opus-5-5', tools: ['Read', 'Glob', 'Grep'] },
  uiTester: { name: 'ui-tester', model: 'claude-sonnet-5-5', tools: ['Read', 'Write', 'Edit', 'Bash', 'PowerShell'] },
  uxExpert: { name: 'ux-expert', model: 'claude-opus-5-5', tools: ['Read'] },
} satisfies Record<string, RoleSpec>;

// ---------- Input slices (spec §7): each role sees only what it needs ----------
export const slices = {
  implementer: (p: Plan) => ({ requirements: p.requirements, tasks: p.tasks, contracts: p.contracts }),
  tester: (p: Plan) => ({
    // Blind tester: public contract + acceptance criteria + dependency strategy. No tasks, no code.
    contracts: p.contracts,
    acceptance: p.requirements.map((r) => ({ id: r.id, acceptance: r.acceptance })),
    dependencies: p.dependencies,
  }),
  reviewer: (p: Plan) => p,
  uiTester: (p: Plan) => ({
    uiAffected: p.uiAffected,
    acceptance: p.requirements.map((r) => ({ id: r.id, acceptance: r.acceptance })),
    contracts: p.contracts,
  }),
};

// ---------- Workspace handed to agents ----------
export interface Workspace {
  runId: string;
  /** The target repository (main checkout). Read-only for agents; used for descriptors and git metadata. */
  target: string;
  branch: string;
  /** Worktree A: the real checkout; implementer works here. */
  a: string;
  /** Workspace B: empty dir seeded only with the contract slice; the blind tester works here. */
  b: string;
  /** Branch of the target repo the run was cut from, and the fork-point commit. */
  baseBranch: string;
  base: string;
}

// ---------- Agent interface used by the runner ----------
export interface PlannerInput {
  runId: string;
  target: string;
  workItem: WorkItem;
  services: ServiceDescriptor[];
  /** Previous clarifying Q&A, so a resumed run does not re-ask. */
  qa: { question: string; answer: string }[];
  /** Relevant prior decisions from system memory, rendered as text. */
  memory?: string;
  /** The latest plan when the human asked for changes; the planner revises it instead of starting over. */
  previousPlan?: unknown;
  /** 1-based clarification round (how many question batches have been asked so far + 1). */
  round?: number;
}
export interface AgentUsage {
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
}
export interface PlannerResult {
  output: PlannerOutput;
  usage?: AgentUsage;
  raw?: string;
}

export interface IntegrationOutcome {
  outcome: 'pass' | 'fail' | 'plan_flaw';
  failures: Failure[];
  reason?: string;
}

export interface ReviewResult {
  findings: Finding[];
  proposedRules: { stack: string; rule: string }[];
  usage?: AgentUsage;
}

export interface Agents {
  planner(i: PlannerInput): Promise<PlannerResult>;
  /** Implements tasks (or fixes `failures` / `findings`) in worktree A. Unit tests only. */
  implementer(i: { plan: Plan; ws: Workspace; failures: Failure[]; findings: Finding[] }): Promise<void>;
  /** Writes integration tests in workspace B from the contract slice only. */
  tester(i: { plan: Plan; ws: Workspace; corrections: Failure[] }): Promise<void>;
  /** Runs the integration suite against the built implementation. */
  runIntegration(i: { plan: Plan; ws: Workspace }): Promise<IntegrationOutcome>;
  /** Classifies each failure as implementation bug, test bug, or plan flaw. */
  arbiter(i: { plan: Plan; ws: Workspace; failures: Failure[] }): Promise<Failure[]>;
  /** Deterministic gates: build, lint, unit, audit, contract diff, scope. */
  runChecks(i: { plan: Plan; ws: Workspace }): Promise<{ ok: boolean; failures: Failure[] }>;
  /** Fresh-context review: plan + original prompt + diff only. May propose new per-stack rules. */
  reviewer(i: { plan: Plan; prompt: string; diff: string; ws: Workspace }): Promise<ReviewResult>;
  uiVerify(i: { plan: Plan; ws: Workspace }): Promise<{ ok: boolean; findings: Finding[] }>;
}

export type PlanBodyOrPlan = PlanBody | Plan;
